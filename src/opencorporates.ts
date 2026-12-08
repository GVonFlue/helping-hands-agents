// LLC members from OpenCorporates, a licensed company-data provider (Kansas: jurisdiction `us_ks`).
// This replaces the Kansas SOS search, which sits behind a human CAPTCHA that we never get around.
// OpenCorporates sources the registry data itself; we only call its API with our own key.
//
// Off until OPENCORPORATES_API_KEY is set. Rules:
//  - Only an exact name match (after normalising punctuation and LLC/Inc spellings) in Kansas counts.
//  - Two different exact matches = ambiguous: nothing is written.
//  - Officers whose role has ended are skipped. Nobody is contacted; names go to staging for review.
import { RetryableError } from './ai.ts';
import type { EntityMember, EntityRecord, EntitySource } from './handlers/entityLookup.ts';

const BASE = 'https://api.opencorporates.com/v0.4';

const SUFFIXES = [
  'limited liability company', 'l l c', 'llc', 'l c', 'lc', 'incorporated', 'inc', 'corporation', 'corp',
  'company', 'co', 'limited partnership', 'l p', 'lp', 'limited', 'ltd', 'pllc', 'p l l c', 'llp', 'l l p',
];

/** Lowercase, '&' → 'and', punctuation dropped, trailing entity-type words removed, a leading "the" dropped. */
export function normEntityName(name: string): string {
  let s = ` ${name.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
  let changed = true;
  while (changed) {
    changed = false;
    for (const suf of SUFFIXES) {
      if (s.endsWith(` ${suf} `)) {
        s = s.slice(0, s.length - suf.length - 1);
        changed = true;
      }
    }
  }
  return s.trim().replace(/^the /, '');
}

type OcCompany = {
  name?: string;
  company_number?: string;
  current_status?: string | null;
  inactive?: boolean | null;
  opencorporates_url?: string;
  registry_url?: string | null;
};
type OcOfficer = { name?: string; position?: string | null; end_date?: string | null; inactive?: boolean | null };

/** Picks the one Kansas company whose name matches exactly. Null when none, or when two different ones do. */
export function pickCompany(entityName: string, companies: OcCompany[]): OcCompany | null {
  const want = normEntityName(entityName);
  if (!want) return null;
  const exact = companies.filter((c) => c.name && c.company_number && normEntityName(c.name) === want);
  const distinct = new Map(exact.map((c) => [c.company_number!, c]));
  if (distinct.size === 1) return [...distinct.values()][0]!;
  if (distinct.size > 1) {
    // Same name twice (an old forfeited one and a live one, say): only the single active one counts.
    const active = [...distinct.values()].filter((c) => c.inactive !== true);
    return active.length === 1 ? active[0]! : null;
  }
  return null;
}

export function currentOfficers(officers: OcOfficer[]): EntityMember[] {
  const seen = new Set<string>();
  const out: EntityMember[] = [];
  for (const o of officers) {
    if (!o.name || o.end_date || o.inactive === true) continue;
    const name = o.name.replace(/\s+/g, ' ').trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push({ name, title: o.position?.trim() || null });
  }
  return out;
}

export function opencorporatesSource(apiKey: string, fetchImpl: typeof fetch = fetch): EntitySource {
  async function get(path: string, params: Record<string, string>) {
    const url = new URL(BASE + path);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set('api_token', apiKey);
    const res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
    if (res.status === 429 || res.status >= 500) throw new RetryableError(`company data provider busy (${res.status})`, 900);
    if (res.status === 401 || res.status === 403) throw new Error('company data provider refused the key (check OPENCORPORATES_API_KEY)');
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`company data provider error ${res.status}`);
    return (await res.json()) as any;
  }
  return {
    name: 'opencorporates',
    async lookup(entityName: string): Promise<EntityRecord | null> {
      const search = await get('/companies/search', { q: entityName, jurisdiction_code: 'us_ks', per_page: '30' });
      const companies: OcCompany[] = (search?.results?.companies ?? []).map((x: { company: OcCompany }) => x.company);
      const hit = pickCompany(entityName, companies);
      if (!hit) return null;
      const detail = await get(`/companies/us_ks/${encodeURIComponent(hit.company_number!)}`, {});
      const company = detail?.results?.company ?? hit;
      const officers: OcOfficer[] = (company.officers ?? []).map((x: { officer: OcOfficer }) => x.officer);
      return {
        sosId: hit.company_number ?? null,
        status: company.current_status ?? hit.current_status ?? null,
        filingUrl: company.registry_url ?? hit.registry_url ?? null,
        members: currentOfficers(officers),
        sourceUrl: company.opencorporates_url ?? hit.opencorporates_url ?? `https://opencorporates.com/companies/us_ks/${hit.company_number}`,
      };
    },
  };
}
