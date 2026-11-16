/**
 * Package 5.AG: the Google adapter (OAuth, Google Ads API v26 accounts and spend, Data Manager API v1 conversions).
 * No network: every request goes through an injected fetch that answers with fixtures in Google's documented shapes
 * (searchStream batches of up to 10,000 rows, int64 fields as strings, zero metrics omitted; Data Manager fast-fail
 * errors with google.rpc.BadRequest field violations) at real sizes and with real-length tokens.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { googleAdsAdapter } from '../src/integrations/google-ads';
import { adAdapter, setAdAdapter, type ConversionInput, type SpendRow, type Tokens } from '../src/marketing/ads-types';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const codeSync = (f: () => unknown) => { try { f(); return 'OK'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };

// Real-length credentials: Google access tokens are ~220 chars (ya29.), refresh tokens ~103 chars (1//), developer tokens 22 chars.
const fill = (seed: string, n: number) => {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  for (let i = 0; out.length < n; i++) out += abc[(seed.charCodeAt(i % seed.length) * 31 + i * 17) % abc.length];
  return out;
};
const ACCESS = `ya29.a0AeDClZ${fill('access', 210)}`;
const ACCESS_2 = `ya29.a0AeDClZ${fill('access-two', 210)}`;
const REFRESH = `1//0gFz${fill('refresh', 96)}`;
const CLIENT_ID = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com';
const CLIENT_SECRET = `GOCSPX-${fill('secret', 28)}`;
const DEV_TOKEN = fill('devtoken', 22);
const ENV = { GOOGLE_ADS_CLIENT_ID: CLIENT_ID, GOOGLE_ADS_CLIENT_SECRET: CLIENT_SECRET, GOOGLE_ADS_DEVELOPER_TOKEN: DEV_TOKEN, GOOGLE_ADS_LOGIN_CUSTOMER_ID: '987-654-3210' };
const TOKENS: Tokens = { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: '2026-11-15T13:00:00.000Z', scope: 'https://www.googleapis.com/auth/adwords https://www.googleapis.com/auth/datamanager' };
const SECRETS = [ACCESS, ACCESS_2, REFRESH, CLIENT_SECRET, DEV_TOKEN];

interface Call { url: string; method: string; headers: Record<string, string>; body?: string }
type Route = (c: Call) => Response | Promise<Response>;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=UTF-8' } });

/** A fetch that records each call and answers through `route`. */
function fakeFetch(route: Route) {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const c: Call = { url: String(input), method: init?.method ?? 'GET', headers, body: typeof init?.body === 'string' ? init.body : init?.body ? String(init.body) : undefined };
    calls.push(c);
    return route(c);
  }) as typeof fetch;
  return { f, calls };
}
const adapterWith = (route: Route, env: Record<string, string | undefined> = ENV) => {
  const ff = fakeFetch(route);
  return { a: googleAdsAdapter({ fetch: ff.f, env }), calls: ff.calls };
};
const noNetwork: Route = (c) => { throw new Error(`unexpected fetch ${c.url}`); };

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-15T12:00:00.000Z')); });
afterEach(() => { vi.useRealTimers(); });

// ---------------------------------------------------------------------------------------------------------------
describe('configuration and OAuth', () => {
  it('is configured only with client id, secret and developer token', () => {
    const a = googleAdsAdapter({ fetch: fakeFetch(noNetwork).f, env: ENV });
    expect(a.platform).toBe('Google');
    expect(a.configured(ENV)).toBe(true);
    expect(a.configured({ ...ENV, GOOGLE_ADS_LOGIN_CUSTOMER_ID: undefined })).toBe(true);
    for (const k of ['GOOGLE_ADS_CLIENT_ID', 'GOOGLE_ADS_CLIENT_SECRET', 'GOOGLE_ADS_DEVELOPER_TOKEN']) {
      expect(a.configured({ ...ENV, [k]: '' })).toBe(false);
    }
    expect(a.configured()).toBe(true); // falls back to the injected env
    expect(googleAdsAdapter({ fetch: fakeFetch(noNetwork).f, env: {} }).configured()).toBe(false);
  });

  it('builds the authorize URL with both scopes, offline access and a consent prompt', () => {
    const { a } = adapterWith(noNetwork);
    const state = fill('state', 180);
    const u = new URL(a.authorizeUrl(state, 'https://ops.example.test/api/ads/google/callback'));
    expect(`${u.origin}${u.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    const p = u.searchParams;
    expect(p.get('client_id')).toBe(CLIENT_ID);
    expect(p.get('redirect_uri')).toBe('https://ops.example.test/api/ads/google/callback');
    expect(p.get('response_type')).toBe('code');
    expect(p.get('scope')!.split(' ').sort()).toEqual(['https://www.googleapis.com/auth/adwords', 'https://www.googleapis.com/auth/datamanager']);
    expect(p.get('access_type')).toBe('offline');
    expect(p.get('prompt')).toBe('consent');
    expect(p.get('state')).toBe(state);
    expect(u.toString()).not.toContain(CLIENT_SECRET);
  });

  it('exchanges a code with a form POST to the token endpoint', async () => {
    const authCode = `4/0AanRRrt${fill('code', 62)}`;
    const { a, calls } = adapterWith(() => json(200, {
      access_token: ACCESS, expires_in: 3599, refresh_token: REFRESH, scope: TOKENS.scope, token_type: 'Bearer',
    }));
    const t = await a.exchangeCode(authCode, 'https://ops.example.test/api/ads/google/callback');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://oauth2.googleapis.com/token');
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.headers['content-type']).toContain('application/x-www-form-urlencoded');
    const form = new URLSearchParams(calls[0]!.body);
    expect(Object.fromEntries(form)).toEqual({
      code: authCode, client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
      redirect_uri: 'https://ops.example.test/api/ads/google/callback', grant_type: 'authorization_code',
    });
    expect(t).toEqual({ accessToken: ACCESS, refreshToken: REFRESH, expiresAt: '2026-11-15T12:59:59.000Z', scope: TOKENS.scope });
  });

  it('records a refresh-token expiry when Google sends one (apps in testing)', async () => {
    const { a } = adapterWith(() => json(200, { access_token: ACCESS, expires_in: 3599, refresh_token: REFRESH, refresh_token_expires_in: 604799, scope: TOKENS.scope, token_type: 'Bearer' }));
    const t = await a.exchangeCode('4/0Aan', 'https://ops.example.test/cb');
    expect(t.refreshExpiresAt).toBe('2026-11-22T11:59:59.000Z');
  });

  it('refreshes with grant_type refresh_token and keeps the refresh token Google does not resend', async () => {
    const { a, calls } = adapterWith(() => json(200, { access_token: ACCESS_2, expires_in: 3599, scope: TOKENS.scope, token_type: 'Bearer' }));
    const t = await a.refresh(TOKENS);
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body))).toEqual({
      grant_type: 'refresh_token', refresh_token: REFRESH, client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
    });
    expect(calls[0]!.url).toBe('https://oauth2.googleapis.com/token');
    expect(t).toEqual({ accessToken: ACCESS_2, refreshToken: REFRESH, expiresAt: '2026-11-15T12:59:59.000Z', scope: TOKENS.scope });
  });

  it('turns invalid_grant, a 401 or a missing refresh token into TOKEN_REVOKED without echoing a token', async () => {
    const revoked = adapterWith(() => json(400, { error: 'invalid_grant', error_description: `Token has been expired or revoked. ${REFRESH}` }));
    const err = await revoked.a.refresh(TOKENS).catch((e) => e);
    expect(err.code).toBe('TOKEN_REVOKED');
    expect(JSON.stringify({ m: err.message, h: err.hint, d: err.details })).not.toContain(REFRESH);
    expect(await code(adapterWith(() => json(401, { error: 'unauthorized_client' })).a.refresh(TOKENS))).toBe('TOKEN_REVOKED');
    const none = adapterWith(noNetwork);
    expect(await code(none.a.refresh({ accessToken: ACCESS }))).toBe('TOKEN_REVOKED');
    expect(none.calls).toHaveLength(0);
    expect(await code(adapterWith(() => json(503, { error: 'backendError' })).a.refresh(TOKENS))).toBe('UNAVAILABLE');
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('accounts', () => {
  const customer = (id: string, name: string, manager = false, currency = 'USD', tz = 'America/Chicago') => ({
    results: [{ customer: { resourceName: `customers/${id}`, id, descriptiveName: name, currencyCode: currency, timeZone: tz, manager } }],
    fieldMask: 'customer.id,customer.descriptiveName,customer.currencyCode,customer.timeZone,customer.manager',
    queryResourceConsumption: '24',
  });
  const route: Route = (c) => {
    if (c.url.endsWith('/v26/customers:listAccessibleCustomers')) {
      return json(200, { resourceNames: ['customers/9876543210', 'customers/1112223333', 'customers/4445556666'] });
    }
    const m = /\/v26\/customers\/(\d+)\/googleAds:search$/.exec(c.url);
    if (m) {
      const q = JSON.parse(c.body!).query as string;
      if (m[1] === '9876543210' && /FROM customer_client/.test(q)) {
        return json(200, {
          results: [
            { customerClient: { resourceName: 'customers/9876543210/customerClients/5550001111', clientCustomer: 'customers/5550001111', id: '5550001111', descriptiveName: 'Example Co Search', currencyCode: 'USD', timeZone: 'America/New_York', manager: false, level: '1', status: 'ENABLED' } },
            { customerClient: { resourceName: 'customers/9876543210/customerClients/1112223333', clientCustomer: 'customers/1112223333', id: '1112223333', descriptiveName: 'Example Co Brand', currencyCode: 'USD', timeZone: 'America/Chicago', manager: false, level: '1', status: 'ENABLED' } },
          ],
          fieldMask: 'customerClient.clientCustomer,customerClient.id,customerClient.descriptiveName,customerClient.currencyCode,customerClient.timeZone,customerClient.manager,customerClient.level,customerClient.status',
        });
      }
      if (m[1] === '9876543210') return json(200, customer('9876543210', 'Example Co MCC', true));
      if (m[1] === '1112223333') return json(200, customer('1112223333', 'Example Co Brand', false, 'USD', 'America/Chicago'));
      if (m[1] === '4445556666') {
        return json(403, { error: { code: 403, message: "The customer account can't be accessed because it is not yet enabled or has been deactivated.", status: 'PERMISSION_DENIED',
          details: [{ '@type': 'type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure', errors: [{ errorCode: { authorizationError: 'CUSTOMER_NOT_ENABLED' }, message: 'not enabled' }], requestId: 'xYz' }] } });
      }
    }
    throw new Error(`unexpected ${c.url}`);
  };

  it('lists accessible customers, expands a manager to its clients, and skips disabled ones', async () => {
    const { a, calls } = adapterWith(route);
    const list = await a.listAccounts(TOKENS);
    expect(list).toEqual([
      { externalId: '1112223333', name: 'Example Co Brand', currency: 'USD', timeZone: 'America/Chicago' },
      { externalId: '5550001111', name: 'Example Co Search', currency: 'USD', timeZone: 'America/New_York' },
    ]);
    expect(calls[0]!.method).toBe('GET');
    expect(calls[0]!.url).toBe('https://googleads.googleapis.com/v26/customers:listAccessibleCustomers');
    for (const c of calls) {
      expect(c.headers.authorization).toBe(`Bearer ${ACCESS}`);
      expect(c.headers['developer-token']).toBe(DEV_TOKEN);
    }
    const search = calls.filter((c) => c.url.endsWith('googleAds:search'));
    expect(search.every((c) => c.method === 'POST' && /^\d{10}$/.test(c.headers['login-customer-id'] ?? ''))).toBe(true);
    expect(JSON.parse(search[0]!.body!).query).toMatch(/SELECT .*customer\.currency_code.*customer\.time_zone.* FROM customer/);
  });

  it('maps 401 to TOKEN_REVOKED and 429 to a retryable throw', async () => {
    expect(await code(adapterWith(() => json(401, { error: { code: 401, status: 'UNAUTHENTICATED', message: 'Request had invalid authentication credentials.' } })).a.listAccounts(TOKENS))).toBe('TOKEN_REVOKED');
    expect(await code(adapterWith(() => json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Too many requests.' } })).a.listAccounts(TOKENS))).toBe('RATE_LIMITED');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// searchStream fixture: 10 campaigns, 40 ad groups, 200 ads, 90 days; every 7th ad-day has no traffic (omitted, as
// Google omits zero-metric rows). Batches hold at most 10,000 rows, the documented searchStream chunk size.
const FROM = '2026-08-17';
const TO = '2026-11-14';
const DAYS = Array.from({ length: 90 }, (_, i) => new Date(Date.UTC(2026, 7, 17 + i)).toISOString().slice(0, 10));
const CAMPAIGNS = Array.from({ length: 10 }, (_, i) => ({ id: String(20_000_000_000 + i), name: `Example Co | Search | Theme ${i}` }));
const GROUPS = Array.from({ length: 40 }, (_, i) => ({ id: String(150_000_000_000 + i), name: `AG ${i} - exact`, campaign: CAMPAIGNS[i % 10]! }));
const ADS = Array.from({ length: 200 }, (_, i) => ({ id: String(700_000_000_000 + i), name: i % 4 === 0 ? '' : `RSA ${i}`, group: GROUPS[i % 40]! }));
const empty = (adIndex: number, dayIndex: number) => (adIndex + dayIndex) % 7 === 0;
const cost = (adIndex: number, dayIndex: number) => 10_000 * ((adIndex * 13 + dayIndex * 7) % 97 + 1); // micros, multiples of 0.01

function adRows() {
  const out: Record<string, unknown>[] = [];
  ADS.forEach((ad, ai) => DAYS.forEach((date, di) => {
    if (empty(ai, di)) return;
    const clicks = (ai + di) % 5;
    const metrics: Record<string, unknown> = { costMicros: String(cost(ai, di)), impressions: String(100 + ai + di) };
    if (clicks) metrics.clicks = String(clicks); // zero metrics are omitted in JSON
    if ((ai + di) % 11 === 0) metrics.conversions = 1.5;
    out.push({
      customer: { resourceName: 'customers/1112223333', currencyCode: 'USD' },
      campaign: { resourceName: `customers/1112223333/campaigns/${ad.group.campaign.id}`, id: ad.group.campaign.id },
      adGroup: { resourceName: `customers/1112223333/adGroups/${ad.group.id}`, id: ad.group.id },
      adGroupAd: { resourceName: `customers/1112223333/adGroupAds/${ad.group.id}~${ad.id}`, status: ai % 9 === 0 ? 'PAUSED' : 'ENABLED',
        ad: { resourceName: `customers/1112223333/ads/${ad.id}`, id: ad.id, ...(ad.name ? { name: ad.name } : {}) } },
      metrics,
      segments: { date },
    });
  }));
  return out;
}
function groupRows() {
  const out: Record<string, unknown>[] = [];
  GROUPS.forEach((g, gi) => DAYS.forEach((date, di) => {
    out.push({
      customer: { resourceName: 'customers/1112223333', currencyCode: 'USD' },
      campaign: { resourceName: `customers/1112223333/campaigns/${g.campaign.id}`, id: g.campaign.id },
      adGroup: { resourceName: `customers/1112223333/adGroups/${g.id}`, id: g.id, name: g.name, status: 'ENABLED' },
      metrics: { costMicros: String(1_000_000 + gi * 10_000 + di), impressions: String(500 + gi), clicks: String(5 + (di % 3)), conversions: 0.5 },
      segments: { date },
    });
  }));
  return out;
}
function campaignRows() {
  const out: Record<string, unknown>[] = [];
  CAMPAIGNS.forEach((c, ci) => DAYS.forEach((date, di) => {
    if (di === 3) return; // an empty day for every campaign
    out.push({
      customer: { resourceName: 'customers/1112223333', currencyCode: 'USD' },
      campaign: { resourceName: `customers/1112223333/campaigns/${c.id}`, id: c.id, name: c.name, status: ci === 9 ? 'REMOVED' : 'ENABLED' },
      metrics: { costMicros: String(12_345_678_901 + ci), impressions: String(9000 + di), clicks: String(300 + ci), conversions: 12.25 },
      segments: { date },
    });
  }));
  return out;
}
const batches = (rows: Record<string, unknown>[], fieldMask: string) => {
  const out: unknown[] = [];
  for (let i = 0; i < rows.length; i += 10_000) out.push({ results: rows.slice(i, i + 10_000), fieldMask, requestId: `req-${i}-${fill('rq', 14)}` });
  return out.length ? out : [{ fieldMask, requestId: 'req-empty' }];
};
const spendRoute: Route = (c) => {
  const q = JSON.parse(c.body!).query as string;
  if (/FROM ad_group_ad\b/.test(q)) return json(200, batches(adRows(), 'customer.currencyCode,campaign.id,adGroup.id,adGroupAd.ad.id,adGroupAd.ad.name,adGroupAd.status,segments.date,metrics.costMicros,metrics.impressions,metrics.clicks,metrics.conversions'));
  if (/FROM ad_group\b/.test(q)) return json(200, batches(groupRows(), 'customer.currencyCode,campaign.id,adGroup.id,adGroup.name,adGroup.status,segments.date,metrics.costMicros,metrics.impressions,metrics.clicks,metrics.conversions'));
  if (/FROM campaign\b/.test(q)) return json(200, batches(campaignRows(), 'customer.currencyCode,campaign.id,campaign.name,campaign.status,segments.date,metrics.costMicros,metrics.impressions,metrics.clicks,metrics.conversions'));
  throw new Error(`unexpected query ${q}`);
};

describe('spend through searchStream', () => {
  let rows: SpendRow[];
  let calls: Call[];
  beforeEach(async () => {
    const x = adapterWith(spendRoute);
    rows = await x.a.fetchSpend(TOKENS, '111-222-3333', FROM, TO);
    calls = x.calls;
  });

  it('queries campaign, ad group and ad level with the documented headers and daily segments', () => {
    expect(calls).toHaveLength(3);
    for (const c of calls) {
      expect(c.method).toBe('POST');
      expect(c.url).toBe('https://googleads.googleapis.com/v26/customers/1112223333/googleAds:searchStream');
      expect(c.headers.authorization).toBe(`Bearer ${ACCESS}`);
      expect(c.headers['developer-token']).toBe(DEV_TOKEN);
      expect(c.headers['login-customer-id']).toBe('9876543210');
      expect(c.headers['content-type']).toContain('application/json');
      const q = JSON.parse(c.body!).query as string;
      for (const f of ['segments.date', 'metrics.cost_micros', 'metrics.impressions', 'metrics.clicks', 'metrics.conversions', 'customer.currency_code']) expect(q).toContain(f);
      expect(q).toContain(`segments.date BETWEEN '${FROM}' AND '${TO}'`);
    }
    const froms = calls.map((c) => /FROM (\w+)/.exec(JSON.parse(c.body!).query)![1]).sort();
    expect(froms).toEqual(['ad_group', 'ad_group_ad', 'campaign']);
  });

  it('parses every row of every batch, keeps micros exact and omits empty days', () => {
    const byLevel = (l: SpendRow['level']) => rows.filter((r) => r.level === l);
    const expectedAds = ADS.length * DAYS.length - ADS.reduce((n, _, ai) => n + DAYS.filter((_d, di) => empty(ai, di)).length, 0);
    expect(byLevel('Ad')).toHaveLength(expectedAds);
    expect(expectedAds).toBeGreaterThan(10_000); // more than one stream batch
    expect(byLevel('AdGroup')).toHaveLength(40 * 90);
    expect(byLevel('Campaign')).toHaveLength(10 * 89);
    expect(byLevel('Campaign').some((r) => r.date === DAYS[3])).toBe(false);

    const ad = byLevel('Ad').find((r) => r.externalId === ADS[5]!.id && r.date === DAYS[10])!;
    expect(ad).toEqual({
      level: 'Ad', externalId: ADS[5]!.id, parentExternalId: ADS[5]!.group.id, campaignExternalId: ADS[5]!.group.campaign.id,
      name: 'RSA 5', status: 'ENABLED', date: DAYS[10], currency: 'USD', costMicros: cost(5, 10), impressions: 115, clicks: 0, conversions: 0,
    });
    const unnamed = byLevel('Ad').find((r) => r.externalId === ADS[4]!.id)!;
    expect(unnamed.name).toBe(`Ad ${ADS[4]!.id}`);
    expect(byLevel('Ad').find((r) => r.externalId === ADS[0]!.id)!.status).toBe('PAUSED');
    const conv = byLevel('Ad').find((r) => r.externalId === ADS[1]!.id && r.date === DAYS[10])!;
    expect(conv.conversions).toBe(1.5);

    const g = byLevel('AdGroup').find((r) => r.externalId === GROUPS[3]!.id && r.date === DAYS[0])!;
    expect(g).toMatchObject({ parentExternalId: GROUPS[3]!.campaign.id, campaignExternalId: GROUPS[3]!.campaign.id, name: 'AG 3 - exact', costMicros: 1_030_000, clicks: 5, conversions: 0.5 });

    const c = byLevel('Campaign').find((r) => r.externalId === CAMPAIGNS[9]!.id && r.date === DAYS[0])!;
    expect(c).toEqual({ level: 'Campaign', externalId: CAMPAIGNS[9]!.id, campaignExternalId: CAMPAIGNS[9]!.id, name: CAMPAIGNS[9]!.name, status: 'REMOVED',
      date: DAYS[0], currency: 'USD', costMicros: 12_345_678_910, impressions: 9000, clicks: 309, conversions: 12.25 });
    expect(rows.every((r) => Number.isSafeInteger(r.costMicros) && Number.isSafeInteger(r.impressions) && Number.isSafeInteger(r.clicks))).toBe(true);
  });

  it('handles an empty stream (no traffic in the window)', async () => {
    const { a } = adapterWith(() => json(200, [{ fieldMask: 'campaign.id', requestId: 'r0' }]));
    expect(await a.fetchSpend(TOKENS, '1112223333', '2026-11-14', '2026-11-14')).toEqual([]);
    const { a: b } = adapterWith(() => json(200, []));
    expect(await b.fetchSpend(TOKENS, '1112223333', '2026-11-14', '2026-11-14')).toEqual([]);
  });

  it('uses the account itself as login-customer-id when no manager is configured', async () => {
    const { a, calls: cs } = adapterWith(() => json(200, []), { ...ENV, GOOGLE_ADS_LOGIN_CUSTOMER_ID: '' });
    await a.fetchSpend(TOKENS, '1112223333', FROM, TO);
    expect(cs.every((c) => c.headers['login-customer-id'] === '1112223333')).toBe(true);
  });

  it('refuses malformed dates and account ids before any request (no GAQL injection)', async () => {
    const { a, calls: cs } = adapterWith(noNetwork);
    expect(await code(a.fetchSpend(TOKENS, '1112223333', "2026-01-01' OR '1'='1", TO))).toBe('VALIDATION');
    expect(await code(a.fetchSpend(TOKENS, '1112223333', TO, FROM))).toBe('VALIDATION');
    expect(await code(a.fetchSpend(TOKENS, '111/../999', FROM, TO))).toBe('VALIDATION');
    expect(cs).toHaveLength(0);
  });

  it('throws on an error object inside the stream', async () => {
    const { a } = adapterWith(() => json(200, [{ results: [], fieldMask: 'campaign.id' }, { error: { code: 503, message: 'The service is currently unavailable.', status: 'UNAVAILABLE' } }]));
    expect(await code(a.fetchSpend(TOKENS, '1112223333', FROM, TO))).toBe('UNAVAILABLE');
  });

  it('maps 401, 429 and 5xx, and caps error bodies without echoing a token', async () => {
    expect(await code(adapterWith(() => json(401, { error: { code: 401, status: 'UNAUTHENTICATED' } })).a.fetchSpend(TOKENS, '1112223333', FROM, TO))).toBe('TOKEN_REVOKED');
    expect(await code(adapterWith(() => json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } })).a.fetchSpend(TOKENS, '1112223333', FROM, TO))).toBe('RATE_LIMITED');
    expect(await code(adapterWith(() => json(500, { error: { code: 500, status: 'INTERNAL' } })).a.fetchSpend(TOKENS, '1112223333', FROM, TO))).toBe('UNAVAILABLE');
    const huge = `${ACCESS} ${DEV_TOKEN} ${REFRESH} ${CLIENT_SECRET} ${'x'.repeat(5000)}`;
    for (const status of [400, 403, 429, 500, 502]) {
      const e = await adapterWith(() => new Response(huge, { status })).a.fetchSpend(TOKENS, '1112223333', FROM, TO).catch((x) => x);
      const text = JSON.stringify({ m: e.message, h: e.hint, d: e.details });
      for (const s of SECRETS) expect(text).not.toContain(s);
      expect(text).not.toMatch(/ya29\./);
      expect(e.message.length).toBeLessThanOrEqual(700);
      expect(String(e.details?.body ?? '').length).toBeLessThanOrEqual(500);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const at = new Date('2026-11-14T16:30:00.000Z');
const consent = { adUserData: 'GRANTED' as const, adPersonalization: 'DENIED' as const };
function batch(n: number): ConversionInput[] {
  return Array.from({ length: n }, (_, i) => ({
    uploadKey: `cvu_${String(i).padStart(4, '0')}_${fill(`k${i}`, 20)}`,
    action: i % 10 === 9 ? '6789012345' : '1234567890',
    occurredAt: new Date(at.getTime() + i * 60_000),
    ...(i % 3 === 0 ? { valueCents: 125_000 + i, currency: 'USD' } : {}),
    clickIds: i % 5 === 1 ? { gbraid: `0AAAAA${fill(`gb${i}`, 40)}`, capturedAt: '2026-10-01T00:00:00.000Z' }
      : i % 5 === 2 ? { wbraid: `CjkKC${fill(`wb${i}`, 60)}`, capturedAt: '2026-10-01T00:00:00.000Z' }
        : i % 5 === 3 ? { capturedAt: '2026-10-01T00:00:00.000Z' }
          : { gclid: `Cj0KCQjw${fill(`gc${i}`, 80)}`, gbraid: i % 2 ? `0AAAAA${fill(`x${i}`, 30)}` : undefined, capturedAt: '2026-10-01T00:00:00.000Z' },
    ...(i % 5 === 3 || i % 4 === 0 ? { emailSha256: sha(`person${i}@example.com`) } : {}),
    consent: i % 6 === 0 ? { adUserData: 'DENIED' as const, adPersonalization: 'DENIED' as const } : consent,
  }));
}

describe('conversions through the Data Manager API', () => {
  it('builds the documented events:ingest request for one row', () => {
    const { a } = adapterWith(noNetwork);
    const email = sha('ann@example.com');
    const req = a.buildConversions('111-222-3333', [{
      uploadKey: 'cvu_ABC123', action: '1234567890', occurredAt: at, valueCents: 250_050, currency: 'USD',
      clickIds: { gclid: 'Cj0KCQjwgclid', capturedAt: '2026-11-01T00:00:00.000Z' }, emailSha256: email, consent,
    }]);
    expect(req.url).toBe('https://datamanager.googleapis.com/v1/events:ingest');
    expect(req.body).toEqual({
      destinations: [{
        reference: '1234567890',
        operatingAccount: { accountType: 'GOOGLE_ADS', accountId: '1112223333' },
        loginAccount: { accountType: 'GOOGLE_ADS', accountId: '9876543210' },
        productDestinationId: '1234567890',
      }],
      encoding: 'HEX',
      events: [{
        destinationReferences: ['1234567890'],
        transactionId: 'cvu_ABC123',
        eventTimestamp: '2026-11-14T16:30:00.000Z',
        eventSource: 'WEB',
        adIdentifiers: { gclid: 'Cj0KCQjwgclid' },
        userData: { userIdentifiers: [{ emailAddress: email }] },
        conversionValue: 2500.5,
        currency: 'USD',
        consent: { adUserData: 'CONSENT_GRANTED', adPersonalization: 'CONSENT_DENIED' },
      }],
    });
  });

  it('builds a 100-row batch: dedupe key, hashed email only when given, value only when present, no phone', () => {
    const { a, calls } = adapterWith(noNetwork);
    const rows = batch(100);
    const req = a.buildConversions('1112223333', rows);
    expect(calls).toHaveLength(0); // pure
    const body = req.body as { destinations: { reference: string; productDestinationId: string }[]; events: Record<string, any>[] };
    expect(body.destinations.map((d) => d.productDestinationId).sort()).toEqual(['1234567890', '6789012345']);
    expect(body.events).toHaveLength(100);
    body.events.forEach((e, i) => {
      const r = rows[i]!;
      expect(e.transactionId).toBe(r.uploadKey);
      expect(e.destinationReferences).toEqual([body.destinations.find((d) => d.productDestinationId === r.action)!.reference]);
      expect(e.eventTimestamp).toBe(r.occurredAt.toISOString());
      if (r.valueCents !== undefined) { expect(e.conversionValue).toBe(r.valueCents / 100); expect(e.currency).toBe('USD'); }
      else { expect('conversionValue' in e).toBe(false); expect('currency' in e).toBe(false); }
      if (r.emailSha256) expect(e.userData).toEqual({ userIdentifiers: [{ emailAddress: r.emailSha256 }] });
      else expect('userData' in e).toBe(false);
      const ids = r.clickIds;
      const expected = ids.gclid ? { gclid: ids.gclid } : ids.gbraid ? { gbraid: ids.gbraid } : ids.wbraid ? { wbraid: ids.wbraid } : undefined;
      if (expected) expect(e.adIdentifiers).toEqual(expected);
      else expect('adIdentifiers' in e).toBe(false);
      expect(e.consent).toEqual({ adUserData: r.consent.adUserData === 'GRANTED' ? 'CONSENT_GRANTED' : 'CONSENT_DENIED', adPersonalization: 'CONSENT_DENIED' });
    });
    const text = JSON.stringify(req.body);
    expect(text).not.toMatch(/phone/i);
    expect(text).not.toContain('@');
  });

  it('refuses an unhashed email, a row with no identifier, a bad action and an oversized batch', () => {
    const { a } = adapterWith(noNetwork);
    const base = batch(1)[0]!;
    const err = (() => { try { a.buildConversions('1112223333', [{ ...base, emailSha256: 'ann@example.com' }]); } catch (e) { return e as Error; } })()!;
    expect((err as unknown as { code: string }).code).toBe('VALIDATION');
    expect(JSON.stringify({ m: err.message, d: (err as unknown as { details?: unknown }).details })).not.toContain('ann@example.com');
    expect(codeSync(() => a.buildConversions('1112223333', [{ ...base, emailSha256: undefined, clickIds: { capturedAt: base.clickIds.capturedAt } }]))).toBe('VALIDATION');
    expect(codeSync(() => a.buildConversions('1112223333', [{ ...base, action: 'purchase; drop' }]))).toBe('VALIDATION');
    expect(codeSync(() => a.buildConversions('acct', [base]))).toBe('VALIDATION');
    expect(codeSync(() => a.buildConversions('1112223333', batch(2001)))).toBe('VALIDATION');
    const ok = a.buildConversions('1112223333', [{ ...base, action: 'customers/1112223333/conversionActions/1234567890' }]);
    expect((ok.body as { destinations: { productDestinationId: string }[] }).destinations[0]!.productDestinationId).toBe('1234567890');
  });

  it('sends with the bearer token and reports every row ok on success', async () => {
    const { a, calls } = adapterWith(() => json(200, { requestId: 't-6bc8fb83-d648-4942-9c49-2604276638d8' }));
    const rows = batch(100);
    const req = a.buildConversions('1112223333', rows);
    const res = await a.sendConversions(TOKENS, req);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: 'https://datamanager.googleapis.com/v1/events:ingest', method: 'POST' });
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${ACCESS}`);
    expect(calls[0]!.headers['content-type']).toContain('application/json');
    expect(JSON.parse(calls[0]!.body!)).toEqual(req.body);
    expect(res.status).toBe(200);
    expect(res.perRow).toEqual(rows.map((r) => ({ uploadKey: r.uploadKey, ok: true })));
  });

  it('maps fast-fail field violations to upload keys and resends the other rows once', async () => {
    const rows = batch(100);
    const violation = (i: number, desc: string) => ({ field: `events.events[${i}].ad_identifiers.gclid`, description: desc, reason: 'INVALID_GCLID' });
    const bad = {
      error: {
        code: 400, message: 'There was a problem with the request.', status: 'INVALID_ARGUMENT',
        details: [
          { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'INVALID_ARGUMENT', domain: 'datamanager.googleapis.com', metadata: { requestId: 't-1' } },
          { '@type': 'type.googleapis.com/google.rpc.RequestInfo', requestId: 't-1' },
          { '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [
            violation(4, 'The gclid could not be decoded.'),
            { field: 'events.events[4].user_data.user_identifiers[0]', description: 'The HEX encoded value is malformed.', reason: 'INVALID_HEX_ENCODING' },
            violation(57, `x${'y'.repeat(2000)} ${ACCESS}`),
          ] },
        ],
      },
    };
    const { a, calls } = adapterWith((c) => (JSON.parse(c.body!).events.length === 100 ? json(400, bad) : json(200, { requestId: 't-2' })));
    const res = await a.sendConversions(TOKENS, a.buildConversions('1112223333', rows));
    expect(calls).toHaveLength(2);
    const resent = JSON.parse(calls[1]!.body!).events as { transactionId: string }[];
    expect(resent).toHaveLength(98);
    expect(resent.map((e) => e.transactionId)).not.toContain(rows[4]!.uploadKey);
    expect(res.status).toBe(200);
    expect(res.perRow).toHaveLength(100);
    const failed = res.perRow.filter((r) => !r.ok);
    expect(failed.map((r) => r.uploadKey)).toEqual([rows[4]!.uploadKey, rows[57]!.uploadKey]);
    expect(failed[0]!.error).toContain('The gclid could not be decoded.');
    expect(failed[0]!.error).toContain('The HEX encoded value is malformed.');
    expect(failed[1]!.error!.length).toBeLessThanOrEqual(500);
    expect(failed[1]!.error).not.toContain(ACCESS);
    expect(res.perRow.map((r) => r.uploadKey)).toEqual(rows.map((r) => r.uploadKey));
  });

  it('fails every row when the request is refused without row-level violations, and never resends', async () => {
    const rows = batch(10);
    const { a, calls } = adapterWith(() => json(403, { error: { code: 403, status: 'PERMISSION_DENIED', message: `The caller does not have permission ${ACCESS}` } }));
    const res = await a.sendConversions(TOKENS, a.buildConversions('1112223333', rows));
    expect(calls).toHaveLength(1);
    expect(res.status).toBe(403);
    expect(res.perRow.every((r) => !r.ok && r.error && r.error.length <= 500 && !r.error.includes(ACCESS))).toBe(true);
  });

  it('maps 401 to TOKEN_REVOKED and throws 429 and 5xx for retry', async () => {
    const req = (a: ReturnType<typeof googleAdsAdapter>) => a.buildConversions('1112223333', batch(3));
    const x401 = adapterWith(() => json(401, { error: { code: 401, status: 'UNAUTHENTICATED' } }));
    expect(await code(x401.a.sendConversions(TOKENS, req(x401.a)))).toBe('TOKEN_REVOKED');
    const x429 = adapterWith(() => json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }));
    expect(await code(x429.a.sendConversions(TOKENS, req(x429.a)))).toBe('RATE_LIMITED');
    for (const s of [500, 503]) {
      const x = adapterWith(() => new Response(`<html>${ACCESS}${'e'.repeat(3000)}</html>`, { status: s }));
      const e = await x.a.sendConversions(TOKENS, req(x.a)).catch((err) => err);
      expect(e.code).toBe('UNAVAILABLE');
      expect(JSON.stringify({ m: e.message, d: e.details })).not.toContain(ACCESS);
    }
  });

  it('sends only to the Data Manager endpoint', async () => {
    const { a, calls } = adapterWith(noNetwork);
    const req = a.buildConversions('1112223333', batch(2));
    expect(await code(a.sendConversions(TOKENS, { url: 'https://evil.example.com/v1/events:ingest', body: req.body }))).toBe('VALIDATION');
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('registration', () => {
  const saved = { ...process.env };
  afterEach(() => { for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it('registers the Google adapter at module load, available once configured', () => {
    for (const k of Object.keys(ENV)) delete process.env[k];
    expect(codeSync(() => adAdapter('Google'))).toBe('UNAVAILABLE');
    Object.assign(process.env, ENV);
    expect(adAdapter('Google').platform).toBe('Google');
    setAdAdapter('Google', null);
    expect(codeSync(() => adAdapter('Google'))).toBe('UNAVAILABLE');
  });
});
