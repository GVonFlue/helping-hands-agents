import { test, before } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { admin, config, fakeSearch, HH, run } from './helpers.ts';
import type { Tracerfy } from '../src/tracerfy.ts';

// The CRM's AI team page calls agent_run_preview() as the signed-in user, where
// Supabase cuts any statement off at 8 seconds and every row read goes through RLS.
// On Francis's real list (28,586 rows) the first version timed out. This loads a
// list and job history about that size and holds the preview to a few seconds.
const IMP = '10000000-0000-0000-0000-0000000000d1';
const SQL = new URL('../crm-requests/agent_run_preview.sql', import.meta.url);

before(async () => {
  await admin.query(readFileSync(SQL, 'utf8'));
  const biz = await HH();
  await admin.query(`insert into public.list_imports (id, business_id, file_name, vendor, status, row_count)
                     values ($1, $2, 'speed-test.csv', 'vendor', 'done', 28600)`, [IMP, biz]);
  // 28,600 rows, 24,000 owners (some own several properties), a mix of kinds.
  await admin.query(
    `insert into public.list_rows (import_id, business_id, row_num, owner_name, mailing_address, mailing_city, mailing_state, mailing_zip,
       property_address, property_city, property_state, property_zip, vendor_rank, owner_key, property_key, bucket, mail_selected, raw)
     select $1, $2, g, 'OWNER ' || (g % 24000), '1 Mail St', 'WICHITA', 'KS', '67202', g || ' Speed St', 'WICHITA', 'KS', '67202',
            g, 'spd-' || (g % 24000), 'spdp-' || g,
            case when g % 5 = 0 then 'entity' else 'individual_investor' end, g % 97 = 0,
            case when g % 7 = 0 then '{"PROBATE ADDRESS ID":"1.0"}' else '{"FIRST NAME":"X","OWNER TOTAL PROPERTIES":"2"}' end::jsonb
       from generate_series(1, 28600) g`,
    [IMP, biz],
  );
  // About a month of history: 3,000 Facebook searches, 60 lookup batches of 20, 2,000 mailed pieces.
  await admin.query(
    `insert into public.agent_jobs (business_id, agent, job_type, status, idempotency_key, input)
     select $1::uuid, 'scrub', 'person.facebook', 'done', 'person.facebook:' || $1::text || ':spd-' || (g * 7 % 24000),
            jsonb_build_object('list_row_id', r.id)
       from generate_series(1, 3000) g
       join public.list_rows r on r.import_id = $2 and r.row_num = g * 7 % 28600 + 1`,
    [biz, IMP],
  );
  await admin.query(
    `insert into public.agent_jobs (business_id, agent, job_type, status, idempotency_key, input, result)
     select $1::uuid, 'scrub', 'skiptrace.submit', 'done', 'spd-submit-' || b,
            jsonb_build_object('trace_type', 'normal', 'list_row_ids',
              (select jsonb_agg(r.id) from public.list_rows r where r.import_id = $2 and r.row_num between b * 20 + 1 and b * 20 + 20)),
            '{}'::jsonb
       from generate_series(0, 59) b`,
    [biz, IMP],
  );
  const m = await admin.query(`insert into public.mailings (business_id, import_id, name) values ($1, $2, 'speed test') returning id`, [biz, IMP]);
  await admin.query(
    `insert into public.mailing_pieces (mailing_id, list_row_id, business_id)
     select $1, r.id, $2 from public.list_rows r where r.import_id = $3 and r.row_num % 14 = 3`,
    [m.rows[0].id, biz, IMP],
  );
  await admin.query('analyze');
});


async function timedPreview(rankTo: number): Promise<{ ms: number; p: any }> {
  const biz = await HH();
  const c = await admin.connect();
  try {
    await c.query('begin');
    await c.query(`select set_config('request.jwt.claims', json_build_object('sub', '00000000-0000-0000-0000-00000000f001', 'role', 'authenticated')::text, true)`);
    await c.query('set local role authenticated');
    await c.query(`set local statement_timeout = '8s'`); // Supabase's limit for signed-in users
    const t = Date.now();
    const r = await c.query(`select public.agent_run_preview($1, $2, 1, $3, array['person','company','estate'], false) as p`, [biz, IMP, rankTo]);
    return { ms: Date.now() - t, p: r.rows[0].p };
  } finally {
    await c.query('rollback');
    c.release();
  }
}

for (const rankTo of [100, 1000, 28600]) {
  test(`preview on a production-sized list answers fast: top ${rankTo.toLocaleString()}`, async () => {
    const { ms, p } = await timedPreview(rankTo);
    assert.ok(p.owners_in_ranks > 0);
    assert.ok(ms < 4000, `took ${ms}ms (Supabase stops it at 8,000)`);
  });
}

test('the worker picks the same owners as the preview on a production-sized list, and quickly', async () => {
  const before = await timedPreview(1000);
  const t = Date.now();
  const job = await run({ tracerfy: null, tracerfyPractice: {} as Tracerfy, search: fakeSearch(() => []), config: config({ tracerfyBase: 'https://tracerfy.com' }) }, {
    type: 'run.custom', agent: 'manager',
    input: { list_import_id: IMP, rank_from: 1, rank_to: 1000, owner_types: ['person', 'company', 'estate'], find: ['contact', 'facebook'], practice: true },
  });
  const ms = Date.now() - t;
  assert.equal(job.status, 'done', job.error);
  assert.ok(ms < 30_000, `run took ${ms}ms`);
  const p = before.p, r = job.result;
  for (const k of ['owners_in_ranks', 'owners_picked', 'skipped_mailed']) assert.equal(p[k], r[k], k);
  for (const k of ['to_look_up', 'people', 'companies_and_estates', 'already_looked_up', 'skipped_big_companies']) assert.equal(p.contact[k], r.contact[k], `contact.${k}`);
  for (const k of ['to_search', 'already_searched', 'not_people']) assert.equal(p.facebook[k], r.facebook[k], `facebook.${k}`);
  assert.ok(p.contact.already_looked_up > 0 && p.facebook.already_searched > 0 && p.skipped_mailed > 0, 'the history really was in play');
  await admin.query(`delete from public.agent_jobs where input ->> 'run_id' = $1::text or id = $1::uuid`, [job.id]);
});

test('preview speed: clean up test data', async () => {
  await admin.query(`delete from public.agent_jobs where idempotency_key like 'spd-%' or idempotency_key like 'person.facebook:%:spd-%'`);
  await admin.query(`delete from public.list_imports where id = $1`, [IMP]);
});
