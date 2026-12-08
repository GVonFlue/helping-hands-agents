import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentOfficers, normEntityName, opencorporatesSource, pickCompany } from '../src/opencorporates.ts';

test('entity names normalise across LLC/Inc spellings and punctuation', () => {
  assert.equal(normEntityName('Prairie Homes, L.L.C.'), 'prairie homes');
  assert.equal(normEntityName('PRAIRIE HOMES LLC'), 'prairie homes');
  assert.equal(normEntityName('The Prairie Homes Company'), 'prairie homes');
  assert.equal(normEntityName('A & B Rentals, Inc.'), 'a and b rentals');
  assert.notEqual(normEntityName('Prairie Homes II LLC'), normEntityName('Prairie Homes LLC'));
});

test('only one exact Kansas match counts; two different live ones = nothing', () => {
  const one = pickCompany('Prairie Homes LLC', [
    { name: 'PRAIRIE HOMES, L.L.C.', company_number: '111' },
    { name: 'PRAIRIE HOMES OF WICHITA LLC', company_number: '222' },
  ]);
  assert.equal(one?.company_number, '111');
  assert.equal(pickCompany('Prairie Homes LLC', [
    { name: 'Prairie Homes LLC', company_number: '111' },
    { name: 'PRAIRIE HOMES L.L.C.', company_number: '333' },
  ]), null, 'ambiguous');
  const liveOnly = pickCompany('Prairie Homes LLC', [
    { name: 'Prairie Homes LLC', company_number: '111', inactive: true },
    { name: 'PRAIRIE HOMES L.L.C.', company_number: '333', inactive: false },
  ]);
  assert.equal(liveOnly?.company_number, '333', 'the single active one wins over a forfeited twin');
  assert.equal(pickCompany('Prairie Homes LLC', [{ name: 'Prairie Holdings LLC', company_number: '9' }]), null, 'no near matches');
});

test('ended officers are skipped and names are de-duplicated', () => {
  assert.deepEqual(currentOfficers([
    { name: 'Pat  Prairie', position: 'member' },
    { name: 'PAT PRAIRIE', position: 'manager' },
    { name: 'Old Partner', position: 'member', end_date: '2019-01-01' },
    { name: 'Gone Away', position: 'member', inactive: true },
    { name: '', position: 'agent' },
  ]), [{ name: 'Pat Prairie', title: 'member' }]);
});

test('the adapter searches Kansas only, reads the officers and never logs the key in errors', async () => {
  const urls: string[] = [];
  const fake = (async (input: URL | string) => {
    const u = new URL(String(input));
    urls.push(u.pathname + '?' + [...u.searchParams.keys()].join(','));
    if (u.pathname.endsWith('/companies/search')) {
      assert.equal(u.searchParams.get('jurisdiction_code'), 'us_ks');
      return new Response(JSON.stringify({ results: { companies: [{ company: { name: 'Prairie Homes, LLC', company_number: '4455', current_status: 'Active' } }] } }), { status: 200 });
    }
    return new Response(JSON.stringify({ results: { company: {
      name: 'Prairie Homes, LLC', company_number: '4455', current_status: 'Active',
      opencorporates_url: 'https://opencorporates.com/companies/us_ks/4455',
      officers: [{ officer: { name: 'Pat Prairie', position: 'member' } }, { officer: { name: 'Ex Member', position: 'member', end_date: '2020-02-02' } }],
    } } }), { status: 200 });
  }) as typeof fetch;
  const rec = await opencorporatesSource('test-key', fake).lookup('PRAIRIE HOMES LLC');
  assert.equal(rec?.sosId, '4455');
  assert.equal(rec?.status, 'Active');
  assert.deepEqual(rec?.members, [{ name: 'Pat Prairie', title: 'member' }]);
  assert.equal(rec?.sourceUrl, 'https://opencorporates.com/companies/us_ks/4455');
  assert.deepEqual(urls, ['/v0.4/companies/search?q,jurisdiction_code,per_page,api_token', '/v0.4/companies/us_ks/4455?api_token']);

  const refused = opencorporatesSource('secret-123', (async () => new Response('', { status: 401 })) as typeof fetch);
  await assert.rejects(refused.lookup('X LLC'), (e: Error) => /refused the key/.test(e.message) && !e.message.includes('secret-123'));

  const none = opencorporatesSource('k', (async () => new Response(JSON.stringify({ results: { companies: [] } }), { status: 200 })) as typeof fetch);
  assert.equal(await none.lookup('Nobody LLC'), null);
});
