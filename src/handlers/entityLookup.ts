import { z } from 'zod';
import type { Tx } from '../db.ts';
import { UUID_RE, type Handler } from '../types.ts';
import { entityViaSkiptrace } from './skiptrace.ts';

const Input = z.object({ entity_id: z.string().regex(UUID_RE) });

// Where LLC members come from. The Kansas SOS search sits behind an AWS WAF
// CAPTCHA ("Human Verification"), so it can't be automated without getting
// around the CAPTCHA, which we don't do. Sources, in order:
//   1. OpenCorporates (licensed registry data), when OPENCORPORATES_API_KEY is set (src/opencorporates.ts)
//   2. Tracerfy's company trace (paid from Francis's lookup budget), when TRACERFY_API_KEY is set
//   3. Neither: the job parks as blocked with the reason.
export type EntityMember = { name: string; title: string | null };
export type EntityRecord = {
  sosId: string | null;
  status: string | null;
  filingUrl: string | null;
  members: EntityMember[];
  sourceUrl: string;
};
export interface EntitySource {
  readonly name: string;
  lookup(entityName: string): Promise<EntityRecord | null>;
}

// Set once at boot from the environment (src/index.ts), so the registry can stay a static map.
let configuredSource: EntitySource | null = null;
export function setEntitySource(s: EntitySource | null): void {
  configuredSource = s;
}

export function makeEntityLookup(fixedSource: EntitySource | null): Handler {
  return async (ctx) => {
    const source = fixedSource ?? configuredSource;
    const { db, job, config } = ctx;
    const parsed = Input.safeParse(job.input);
    if (!parsed.success) return { status: 'failed', error: 'input needs entity_id (uuid)' };
    const { rows } = await db.query(
      `select id, name, last_checked_at, last_checked_at > now() - make_interval(days => $2) as fresh
         from public.entities where id = $1`,
      [parsed.data.entity_id, config.entityCacheDays],
    );
    const entity = rows[0];
    if (!entity) return { status: 'failed', error: 'entity not found' };
    // Skip trace has its own never-twice check per owner; the 90-day cache is for SOS lookups.
    if (!source && ctx.tracerfy) return entityViaSkiptrace(ctx, entity.id);
    if (entity.fresh) {
      return { status: 'done', result: { skipped: 'checked within 90 days', last_checked_at: entity.last_checked_at } };
    }
    if (!source) {
      return {
        status: 'blocked',
        error:
          'LLC lookups are paused: the Kansas SOS search requires a human CAPTCHA, which we never get around. ' +
          'They start once OPENCORPORATES_API_KEY or TRACERFY_API_KEY is set.',
        result: { reason: 'sos_captcha', entity: entity.name },
      };
    }

    // Daily cap on provider lookups, so one list-wide click can't use the whole plan in a day.
    // Over the cap the job waits (no attempt used) and goes out tomorrow.
    const { rows: today } = await db.query(
      `select count(*)::int as n from public.agent_jobs
        where job_type = 'entity.lookup' and status = 'done' and result ->> 'source' = $1
          and finished_at >= date_trunc('day', now() at time zone 'America/Chicago') at time zone 'America/Chicago'`,
      [source.name],
    );
    if (Number(today[0]?.n ?? 0) >= config.entityDailyLimit) {
      return { status: 'wait', delaySec: 6 * 3600, result: { reason: 'entity_daily_limit', limit: config.entityDailyLimit } };
    }

    const rec = await source.lookup(entity.name);
    return {
      status: 'done',
      lockKey: `entity:${entity.id}`,
      result: { source: source.name, found: !!rec },
      write: async (tx: Tx) => {
        let added = 0;
        for (const m of rec?.members ?? []) {
          const r = await tx.query(
            `insert into public.entity_members (entity_id, member_name, title, source_url)
             values ($1, $2, $3, $4) on conflict (entity_id, member_name) do nothing`,
            [entity.id, m.name, m.title, rec!.sourceUrl],
          );
          added += r.rowCount ?? 0;
        }
        // Stamp the check even when nothing was found, so it isn't repeated for 90 days.
        await tx.query(
          `update public.entities
              set sos_id = coalesce($2, sos_id), sos_status = coalesce($3, sos_status),
                  filing_url = coalesce($4, filing_url), last_checked_at = now()
            where id = $1`,
          [entity.id, rec?.sosId ?? null, rec?.status ?? null, rec?.filingUrl ?? null],
        );
        return { members_added: added };
      },
    };
  };
}
