/**
 * Package 5.AL: the LinkedIn adapter (OAuth, ad accounts, adAnalytics spend, Conversions API, Lead Sync).
 * Every request goes through an injected fetch; fixtures follow LinkedIn's documented response shapes (Marketing
 * API version 202610) at realistic sizes. No database and no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LINKEDIN_VERSION, linkedInAdapter } from '../src/integrations/linkedin';
import { adAdapter, type ConversionInput, type Tokens } from '../src/marketing/ads-types';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
const ENV = { LINKEDIN_CLIENT_ID: '86abcdefgh1234', LINKEDIN_CLIENT_SECRET: 'WPL_AP1.s3cr3tValue.Zm9vYmFy' };
const NOW = new Date('2026-11-15T12:00:00.000Z');

// LinkedIn access tokens are ~350 characters and start "AQ"; refresh tokens are ~300.
const tokenish = (prefix: string, n: number) => {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let s = prefix;
  for (let i = 0; s.length < n; i++) s += abc[(i * 7 + n) % abc.length];
  return s;
};
const ACCESS = tokenish('AQV', 352);
const REFRESH = tokenish('AQX', 304);
const TOKENS: Tokens = { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: '2026-12-01T00:00:00.000Z', scope: 'r_ads,r_ads_reporting' };

interface Call { url: string; method: string; headers: Record<string, string>; body?: string }
type Route = (url: URL, call: Call) => Response | undefined;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function fakeFetch(...routes: Route[]) {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const h: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { h[k] = v; });
    const call: Call = { url, method: init?.method ?? 'GET', headers: h, body: typeof init?.body === 'string' ? init.body : init?.body ? String(init.body) : undefined };
    calls.push(call);
    for (const r of routes) {
      const res = r(new URL(url), call);
      if (res) return res;
    }
    return json(404, { status: 404, message: `No route for ${url}` });
  }) as typeof fetch;
  return { fetch: f, calls };
}

const adapter = (f: typeof fetch) => linkedInAdapter({ fetch: f, env: ENV });

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

describe('configuration and OAuth', () => {
  it('is configured only when both client id and secret are set', () => {
    const a = linkedInAdapter({ fetch: fakeFetch().fetch, env: {} });
    expect(a.platform).toBe('LinkedIn');
    expect(a.configured({})).toBe(false);
    expect(a.configured({ LINKEDIN_CLIENT_ID: 'x', LINKEDIN_CLIENT_SECRET: '' })).toBe(false);
    expect(a.configured(ENV)).toBe(true);
  });

  it('builds the 3-legged authorize URL with exactly the four scopes', () => {
    const u = new URL(adapter(fakeFetch().fetch).authorizeUrl('st-123', 'https://ops.example.com/api/ads/linkedin/callback'));
    expect(`${u.origin}${u.pathname}`).toBe('https://www.linkedin.com/oauth/v2/authorization');
    expect(u.searchParams.get('response_type')).toBe('code');
    expect(u.searchParams.get('client_id')).toBe(ENV.LINKEDIN_CLIENT_ID);
    expect(u.searchParams.get('redirect_uri')).toBe('https://ops.example.com/api/ads/linkedin/callback');
    expect(u.searchParams.get('state')).toBe('st-123');
    expect(u.searchParams.get('scope')!.split(' ').sort()).toEqual(['r_ads', 'r_ads_reporting', 'r_marketing_leadgen_automation', 'rw_conversions']);
  });

  it('exchanges a code with a form-encoded POST and maps both expiries', async () => {
    const ff = fakeFetch((u) => (u.pathname === '/oauth/v2/accessToken'
      ? json(200, { access_token: ACCESS, expires_in: 5_184_000, refresh_token: REFRESH, refresh_token_expires_in: 31_536_000,
        scope: 'r_ads,r_ads_reporting,r_marketing_leadgen_automation,rw_conversions' }) : undefined));
    const t = await adapter(ff.fetch).exchangeCode('AQTcode-xyz', 'https://ops.example.com/cb');
    expect(ff.calls).toHaveLength(1);
    const c = ff.calls[0]!;
    expect(c.url).toBe('https://www.linkedin.com/oauth/v2/accessToken');
    expect(c.method).toBe('POST');
    expect(c.headers['content-type']).toBe('application/x-www-form-urlencoded');
    const p = new URLSearchParams(c.body);
    expect(Object.fromEntries(p)).toEqual({ grant_type: 'authorization_code', code: 'AQTcode-xyz', redirect_uri: 'https://ops.example.com/cb',
      client_id: ENV.LINKEDIN_CLIENT_ID, client_secret: ENV.LINKEDIN_CLIENT_SECRET });
    expect(t).toEqual({ accessToken: ACCESS, refreshToken: REFRESH, expiresAt: '2027-01-14T12:00:00.000Z', refreshExpiresAt: '2027-11-15T12:00:00.000Z',
      scope: 'r_ads,r_ads_reporting,r_marketing_leadgen_automation,rw_conversions' });
  });

  it('exchanges without a refresh token when LinkedIn issues none', async () => {
    const ff = fakeFetch(() => json(200, { access_token: ACCESS, expires_in: 5_184_000, scope: 'r_ads' }));
    const t = await adapter(ff.fetch).exchangeCode('c', 'https://ops.example.com/cb');
    expect(t.refreshToken).toBeUndefined();
    expect(t.refreshExpiresAt).toBeUndefined();
  });

  it('refreshes with grant_type=refresh_token and keeps the refresh expiry LinkedIn reports', async () => {
    const NEW = tokenish('AQW', 350);
    const ff = fakeFetch(() => json(200, { access_token: NEW, expires_in: 5_184_000, refresh_token: REFRESH, refresh_token_expires_in: 86_400 }));
    const t = await adapter(ff.fetch).refresh(TOKENS);
    expect(Object.fromEntries(new URLSearchParams(ff.calls[0]!.body))).toEqual({ grant_type: 'refresh_token', refresh_token: REFRESH,
      client_id: ENV.LINKEDIN_CLIENT_ID, client_secret: ENV.LINKEDIN_CLIENT_SECRET });
    expect(t.accessToken).toBe(NEW);
    expect(t.refreshToken).toBe(REFRESH);
    expect(t.expiresAt).toBe('2027-01-14T12:00:00.000Z');
    expect(t.refreshExpiresAt).toBe('2026-11-16T12:00:00.000Z');
  });

  it('keeps the old refresh token when the response omits it', async () => {
    const ff = fakeFetch(() => json(200, { access_token: tokenish('AQZ', 350), expires_in: 5_184_000 }));
    const t = await adapter(ff.fetch).refresh({ ...TOKENS, refreshExpiresAt: '2027-03-01T00:00:00.000Z' });
    expect(t.refreshToken).toBe(REFRESH);
    expect(t.refreshExpiresAt).toBe('2027-03-01T00:00:00.000Z');
  });

  it('turns a refused refresh into TOKEN_REVOKED without echoing a token', async () => {
    const ff = fakeFetch(() => json(400, { error: 'invalid_grant', error_description: `The token used in the request has been revoked by the user ${REFRESH}` }));
    const err = await adapter(ff.fetch).refresh(TOKENS).then(() => { throw new Error('expected a refusal'); }, (e: unknown) => e as Error & { code: string });
    expect(err.code).toBe('TOKEN_REVOKED');
    expect(JSON.stringify({ m: err.message, d: (err as { details?: unknown }).details })).not.toContain(REFRESH);
    expect(await code(adapter(fakeFetch().fetch).refresh({ accessToken: ACCESS }))).toBe('TOKEN_REVOKED');
  });
});

const restHeaders = (c: Call) => {
  expect(c.headers['authorization']).toBe(`Bearer ${ACCESS}`);
  expect(c.headers['linkedin-version']).toBe(LINKEDIN_VERSION);
  expect(c.headers['x-restli-protocol-version']).toBe('2.0.0');
};

describe('ad accounts', () => {
  it('pages adAccounts search to the end and maps currency', async () => {
    const page = (ids: number[], next?: string) => json(200, {
      elements: ids.map((id) => ({ test: false, changeAuditStamps: { created: { time: 1479402003000 }, lastModified: { time: 1479402004534 } },
        currency: id % 2 ? 'EUR' : 'USD', id, name: `Example Co Account ${id}`, notifiedOnCampaignOptimization: true, notifiedOnCreativeApproval: true,
        notifiedOnCreativeRejection: true, notifiedOnEndOfCampaign: true, reference: 'urn:li:organization:2414183', servingStatuses: ['RUNNABLE'],
        status: 'ACTIVE', type: 'BUSINESS', version: { versionTag: '4' } })),
      metadata: next ? { nextPageToken: next } : {},
    });
    const ff = fakeFetch((u) => {
      if (u.pathname !== '/rest/adAccounts') return undefined;
      return u.searchParams.get('pageToken') === 'DgGerr1iVQreCJVjZDOW_grcp63nueBDipsS4DJpvJo' ? page([507404994]) : page([507404992, 507404993], 'DgGerr1iVQreCJVjZDOW_grcp63nueBDipsS4DJpvJo');
    });
    const accts = await adapter(ff.fetch).listAccounts(TOKENS);
    expect(ff.calls).toHaveLength(2);
    ff.calls.forEach(restHeaders);
    expect(new URL(ff.calls[0]!.url).searchParams.get('q')).toBe('search');
    expect(accts).toEqual([
      { externalId: '507404992', name: 'Example Co Account 507404992', currency: 'USD', timeZone: 'UTC' },
      { externalId: '507404993', name: 'Example Co Account 507404993', currency: 'EUR', timeZone: 'UTC' },
      { externalId: '507404994', name: 'Example Co Account 507404994', currency: 'USD', timeZone: 'UTC' },
    ]);
  });
});

// ---- Spend: a 90-day window, 3 campaign groups, 6 campaigns, 12 creatives, with gaps (empty days) ----
const ACCT = '502840441';
const GROUPS = [603030884, 603030885, 603030886];
const CAMPAIGNS = [145282384, 145282385, 145282386, 145282387, 145282388, 145282389];
const CREATIVES = Array.from({ length: 12 }, (_, i) => 119962155 + i);
const campaignOf = (cr: number) => CAMPAIGNS[(cr - 119962155) % 6]!;
const groupOf = (cmp: number) => GROUPS[CAMPAIGNS.indexOf(cmp) % 3]!;
const FROM = '2026-08-17';
const TO = '2026-11-14';
const dayList = (() => { const out: string[] = []; for (let d = new Date(`${FROM}T00:00:00Z`); d <= new Date(`${TO}T00:00:00Z`); d = new Date(d.getTime() + 86_400_000)) out.push(d.toISOString().slice(0, 10)); return out; })();
const COSTS = ['19.91833', '0.0', '1234.567891', '0.1234565', '1.0E-4', '7', '250.5', '0.0000005'];
const MICROS = [19_918_330, 0, 1_234_567_891, 123_456, 100, 7_000_000, 250_500_000, 0];

function analyticsRoute(seen: string[]): Route {
  return (u) => {
    if (u.pathname !== '/rest/adAnalytics') return undefined;
    seen.push(u.search);
    const pivot = u.searchParams.get('pivot')!;
    const m = /start:\(year:(\d+),month:(\d+),day:(\d+)\),end:\(year:(\d+),month:(\d+),day:(\d+)\)/.exec(decodeURIComponent(u.search))!;
    const iso = (y: string, mo: string, d: string) => `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`;
    const start = iso(m[1]!, m[2]!, m[3]!);
    const end = iso(m[4]!, m[5]!, m[6]!);
    const urns = pivot === 'CAMPAIGN' ? CAMPAIGNS.map((x) => `urn:li:sponsoredCampaign:${x}`)
      : pivot === 'CREATIVE' ? CREATIVES.map((x) => `urn:li:sponsoredCreative:${x}`) : GROUPS.map((x) => `urn:li:sponsoredCampaignGroup:${x}`);
    const elements = dayList.filter((d) => d >= start && d <= end).flatMap((d, di) => urns.flatMap((urn, ui) => {
      if ((dayList.indexOf(d) + ui) % 9 === 4) return []; // empty days: LinkedIn returns no element
      const [y, mo, dd] = d.split('-').map(Number);
      return [{ pivotValues: [urn], dateRange: { start: { year: y, month: mo, day: dd }, end: { year: y, month: mo, day: dd } },
        costInLocalCurrency: COSTS[(di + ui) % COSTS.length], impressions: 1000 + ui, clicks: 10 + (di % 5), externalWebsiteConversions: di % 2,
        landingPageClicks: 3 }];
    }));
    return json(200, { elements, paging: { count: 10, links: [], start: 0 } });
  };
}

const entityRoutes: Route = (u) => {
  if (u.pathname === `/rest/adAccounts/${ACCT}`) {
    return json(200, { test: false, currency: 'USD', id: Number(ACCT), name: 'Example Co', reference: 'urn:li:organization:2414183', servingStatuses: ['RUNNABLE'], status: 'ACTIVE', type: 'BUSINESS' });
  }
  if (u.pathname === `/rest/adAccounts/${ACCT}/adCampaignGroups`) {
    return json(200, { elements: GROUPS.map((id, i) => ({ id, name: `Group ${i + 1}`, status: 'ACTIVE', account: `urn:li:sponsoredAccount:${ACCT}`, test: false })), metadata: {} });
  }
  if (u.pathname === `/rest/adAccounts/${ACCT}/adCampaigns`) {
    const second = u.searchParams.get('pageToken') === 'cmpPage2';
    const ids = second ? CAMPAIGNS.slice(3) : CAMPAIGNS.slice(0, 3);
    return json(200, { elements: ids.map((id) => ({ id, name: `Campaign ${id} ${'x'.repeat(300)}`, status: id === 145282389 ? 'PAUSED' : 'ACTIVE',
      campaignGroup: `urn:li:sponsoredCampaignGroup:${groupOf(id)}`, account: `urn:li:sponsoredAccount:${ACCT}`, type: 'SPONSORED_UPDATES', costType: 'CPC',
      dailyBudget: { amount: '18', currencyCode: 'USD' } })), metadata: second ? {} : { nextPageToken: 'cmpPage2' } });
  }
  if (u.pathname === `/rest/adAccounts/${ACCT}/creatives`) {
    return json(200, { elements: CREATIVES.map((id, i) => ({ id: `urn:li:sponsoredCreative:${id}`, campaign: `urn:li:sponsoredCampaign:${campaignOf(id)}`,
      intendedStatus: 'ACTIVE', account: `urn:li:sponsoredAccount:${ACCT}`, isServing: true, isTest: false, content: { reference: 'urn:li:share:6778045555198214144' },
      ...(i % 2 ? { name: `Creative ${id}` } : {}) })), metadata: {} });
  }
  return undefined;
};

describe('spend import', () => {
  it('reads daily CAMPAIGN, CAMPAIGN_GROUP and CREATIVE analytics for 90 days with exact micros', async () => {
    const seen: string[] = [];
    const ff = fakeFetch(entityRoutes, analyticsRoute(seen));
    const rows = await adapter(ff.fetch).fetchSpend(TOKENS, ACCT, FROM, TO);
    ff.calls.forEach(restHeaders);

    // Every analytics call is DAILY, account-faceted, asks for the cost/impression/click fields, and spans at most 31 days.
    expect(seen.length).toBeGreaterThanOrEqual(9);
    for (const s of seen) {
      const q = new URLSearchParams(s);
      expect(q.get('q')).toBe('analytics');
      expect(q.get('timeGranularity')).toBe('DAILY');
      expect(decodeURIComponent(s)).toContain(`accounts=List(urn:li:sponsoredAccount:${ACCT})`);
      expect(q.get('fields')!.split(',')).toEqual(expect.arrayContaining(['dateRange', 'pivotValues', 'costInLocalCurrency', 'impressions', 'clicks']));
    }
    expect(new Set(seen.map((s) => new URLSearchParams(s).get('pivot')))).toEqual(new Set(['CAMPAIGN', 'CAMPAIGN_GROUP', 'CREATIVE']));

    const days = new Set(rows.map((r) => r.date));
    expect([...days].sort()[0]).toBe(FROM);
    expect([...days].sort().at(-1)).toBe(TO);
    expect(days.size).toBe(90);

    const byLevel = (l: string) => rows.filter((r) => r.level === l);
    const expectedCount = (n: number) => dayList.reduce((acc, d, di) => acc + Array.from({ length: n }, (_, ui) => ((di + ui) % 9 === 4 ? 0 : 1)).reduce((a: number, b) => a + b, 0), 0);
    expect(byLevel('Campaign')).toHaveLength(expectedCount(6));
    expect(byLevel('AdGroup')).toHaveLength(expectedCount(3));
    expect(byLevel('Ad')).toHaveLength(expectedCount(12));

    const c = byLevel('Campaign').find((r) => r.externalId === '145282389' && r.date === '2026-08-17')!;
    expect(c).toMatchObject({ campaignExternalId: '145282389', parentExternalId: '603030886', status: 'PAUSED', currency: 'USD', impressions: 1005, clicks: 10 });
    expect(c.name.length).toBeLessThanOrEqual(256);
    expect(c.name.startsWith('Campaign 145282389')).toBe(true);

    const g = byLevel('AdGroup').find((r) => r.externalId === '603030884')!;
    expect(g).toMatchObject({ name: 'Group 1', status: 'ACTIVE' });
    expect(g.parentExternalId).toBeUndefined();

    const a = byLevel('Ad').find((r) => r.externalId === '119962156')!;
    expect(a).toMatchObject({ parentExternalId: '145282385', campaignExternalId: '145282385', name: 'Creative 119962156', status: 'ACTIVE' });
    expect(byLevel('Ad').find((r) => r.externalId === '119962155')!.name).toContain('119962155');

    // Exact decimal-string-to-micros conversion (half-even beyond six places), including scientific notation.
    for (const r of rows) {
      expect(Number.isInteger(r.costMicros)).toBe(true);
      expect(MICROS).toContain(r.costMicros);
    }
    const day0 = rows.filter((r) => r.date === FROM && r.level === 'Campaign').sort((x, y) => x.externalId.localeCompare(y.externalId));
    expect(day0.map((r) => r.costMicros)).toEqual([MICROS[0], MICROS[1], MICROS[2], MICROS[3], MICROS[5]]); // ui 4 is an empty day
  });

  it('returns no rows for a window with no activity', async () => {
    const ff = fakeFetch(entityRoutes, (u) => (u.pathname === '/rest/adAnalytics' ? json(200, { elements: [], paging: { count: 10, links: [], start: 0 } }) : undefined));
    expect(await adapter(ff.fetch).fetchSpend(TOKENS, `urn:li:sponsoredAccount:${ACCT}`, '2026-11-13', '2026-11-14')).toEqual([]);
  });

  it('maps 401 to TOKEN_REVOKED and throws 429 and 5xx for retry', async () => {
    const at = (status: number) => fakeFetch(entityRoutes, (u) => (u.pathname === '/rest/adAnalytics' ? json(status, { status, serviceErrorCode: 65601, message: 'x' }) : undefined)).fetch;
    expect(await code(adapter(at(401)).fetchSpend(TOKENS, ACCT, FROM, TO))).toBe('TOKEN_REVOKED');
    expect(await code(adapter(at(429)).fetchSpend(TOKENS, ACCT, FROM, TO))).toBe('RATE_LIMITED');
    expect(await code(adapter(at(500)).fetchSpend(TOKENS, ACCT, FROM, TO))).toBe('UNAVAILABLE');
    expect(await code(adapter(at(503)).fetchSpend(TOKENS, ACCT, FROM, TO))).toBe('UNAVAILABLE');
  });
});

// ---- Conversions API ----
const HASH = 'bad8677b6c86f5d308ee82786c183482a5995f066694246c58c4df37b0cc41f1';
const conv = (i: number, over: Partial<ConversionInput> = {}): ConversionInput => ({
  uploadKey: `cvu_${String(i).padStart(4, '0')}:won`, action: '104012', occurredAt: new Date(Date.UTC(2026, 10, 1, 9, i)),
  clickIds: { li_fat_id: `df5gf5-gh6t7-ph4j7h-fgf6n${i}`, capturedAt: '2026-10-20T10:00:00.000Z' }, emailSha256: HASH,
  consent: { adUserData: 'GRANTED', adPersonalization: 'DENIED' }, ...over,
});

describe('conversions', () => {
  it('builds a BATCH_CREATE conversionEvents body in the documented shape', () => {
    const a = adapter(fakeFetch().fetch);
    const rows = [conv(1), conv(2, { valueCents: 12_550, currency: 'USD' }), conv(3, { emailSha256: undefined }),
      conv(4, { clickIds: { capturedAt: '2026-10-20T10:00:00.000Z' }, action: 'urn:lla:llaPartnerConversion:70203' }),
      conv(5, { consent: { adUserData: 'DENIED', adPersonalization: 'DENIED' } })];
    const req = a.buildConversions(ACCT, rows);
    expect(req.url).toBe('https://api.linkedin.com/rest/conversionEvents');
    const els = (req.body as { elements: Record<string, unknown>[] }).elements;
    expect(els).toHaveLength(5);
    expect(els[0]).toEqual({ conversion: 'urn:lla:llaPartnerConversion:104012', conversionHappenedAt: Date.UTC(2026, 10, 1, 9, 1), eventId: 'cvu_0001:won',
      user: { userIds: [{ idType: 'SHA256_EMAIL', idValue: HASH }, { idType: 'LINKEDIN_FIRST_PARTY_ADS_TRACKING_UUID', idValue: 'df5gf5-gh6t7-ph4j7h-fgf6n1' }] } });
    expect(els[1]!.conversionValue).toEqual({ currencyCode: 'USD', amount: '125.50' });
    expect('conversionValue' in els[0]!).toBe(false); // Ruling 4: no value, no currency
    expect((els[2]!.user as { userIds: { idType: string }[] }).userIds.map((x) => x.idType)).toEqual(['LINKEDIN_FIRST_PARTY_ADS_TRACKING_UUID']);
    expect(els[3]!.conversion).toBe('urn:lla:llaPartnerConversion:70203');
    expect((els[3]!.user as { userIds: { idType: string }[] }).userIds.map((x) => x.idType)).toEqual(['SHA256_EMAIL']);
    expect((els[4]!.user as { userIds: { idType: string }[] }).userIds.map((x) => x.idType)).toEqual(['LINKEDIN_FIRST_PARTY_ADS_TRACKING_UUID']);
    const text = JSON.stringify(req.body);
    expect(text).not.toMatch(/PHONE|phone|@|userInfo|PLAINTEXT_IP/);
  });

  it('refuses an email identifier that is not a SHA-256 hex digest', () => {
    const a = adapter(fakeFetch().fetch);
    expect(() => a.buildConversions(ACCT, [conv(1, { emailSha256: 'someone@example.com' })])).toThrow();
    try { a.buildConversions(ACCT, [conv(1, { emailSha256: 'someone@example.com' })]); } catch (e) { expect(String((e as Error).message)).not.toContain('someone@example.com'); }
  });

  it('sends with the batch header and maps per-row results to upload keys', async () => {
    const rows = Array.from({ length: 250 }, (_, i) => conv(i));
    const ff = fakeFetch((u) => (u.pathname === '/rest/conversionEvents'
      ? json(201, { elements: rows.map((_, i) => (i === 7 ? { status: 400, error: { message: 'Conversion time should be within 90 days.' } } : { status: 201 })) }) : undefined));
    const a = adapter(ff.fetch);
    const res = await a.sendConversions(TOKENS, a.buildConversions(ACCT, rows));
    const c = ff.calls[0]!;
    restHeaders(c);
    expect(c.method).toBe('POST');
    expect(c.headers['x-restli-method']).toBe('BATCH_CREATE');
    expect(c.headers['content-type']).toBe('application/json');
    expect(res.status).toBe(201);
    expect(res.perRow).toHaveLength(250);
    expect(res.perRow[0]).toEqual({ uploadKey: 'cvu_0000:won', ok: true });
    expect(res.perRow[7]).toEqual({ uploadKey: 'cvu_0007:won', ok: false, error: 'Conversion time should be within 90 days.' });
  });

  it('treats an empty 201 as every row accepted', async () => {
    const ff = fakeFetch(() => new Response(null, { status: 201 }));
    const a = adapter(ff.fetch);
    const res = await a.sendConversions(TOKENS, a.buildConversions(ACCT, [conv(1), conv(2)]));
    expect(res.perRow.every((r) => r.ok)).toBe(true);
  });

  it('maps a 400 batch rejection onto every row, naming the bad index', async () => {
    const ff = fakeFetch(() => json(400, { status: 400, code: 'BAD_REQUEST',
      message: 'Validation failed because [{field=Invalid Conversion time, batchIndex=1, type=INVALID_CONVERSION_TIME_FIELD_VALUE, message=Conversion time should be within 90 days.}]' }));
    const a = adapter(ff.fetch);
    const res = await a.sendConversions(TOKENS, a.buildConversions(ACCT, [conv(1), conv(2), conv(3)]));
    expect(res.status).toBe(400);
    expect(res.perRow.map((r) => r.ok)).toEqual([false, false, false]);
    expect(res.perRow[1]!.error).toContain('Conversion time should be within 90 days');
    expect(res.perRow[0]!.error).not.toContain('Conversion time');
    for (const r of res.perRow) expect(r.error!.length).toBeLessThanOrEqual(500);
  });

  it('401 → TOKEN_REVOKED; 429 and 5xx throw; error bodies are capped and never echo a token', async () => {
    const send = (status: number, body: string) => {
      const a = adapter(fakeFetch(() => new Response(body, { status })).fetch);
      return a.sendConversions(TOKENS, a.buildConversions(ACCT, [conv(1)]));
    };
    expect(await code(send(401, '{"status":401,"serviceErrorCode":65600,"code":"INVALID_ACCESS_TOKEN"}'))).toBe('TOKEN_REVOKED');
    expect(await code(send(429, '{"status":429}'))).toBe('RATE_LIMITED');
    expect(await code(send(502, 'Bad gateway'))).toBe('UNAVAILABLE');
    const long = `{"message":"Bearer ${ACCESS} rejected; refresh ${REFRESH}; ${'z'.repeat(2000)}"}`;
    const e500 = await send(500, long).then(() => { throw new Error('expected a throw'); }, (e: unknown) => e as Error & { code: string; details?: unknown });
    const text500 = JSON.stringify({ m: e500.message, d: e500.details });
    expect(text500).not.toContain(ACCESS);
    expect(text500).not.toContain(REFRESH);
    expect(text500).not.toContain(ACCESS.slice(0, 40));
    expect(String((e500.details as { body?: string } | undefined)?.body ?? '').length).toBeLessThanOrEqual(500);
    const r400 = await send(400, long);
    for (const r of r400.perRow) { expect(r.error!.length).toBeLessThanOrEqual(500); expect(r.error).not.toContain(ACCESS.slice(0, 40)); }
  });
});

// ---- Lead Sync ----
const FORM_ID = '6755260984438374400';
const FORM = {
  owner: { sponsoredAccount: `urn:li:sponsoredAccount:${ACCT}` }, hiddenFields: [{ name: 'Entity name', value: 'Ops audit' }], versionId: 2,
  creationLocale: { country: 'US', language: 'en' }, created: 1610579725356, name: 'Example Co ops audit', id: 6755260984438374400, lastModified: 1610579725356, state: 'PUBLISHED',
  content: {
    questions: [
      { questionId: 10548, question: { localized: { en_US: 'First Name' } }, responseEditable: true, name: 'firstName', questionDetails: { textQuestionDetails: { maxResponseLength: 300 } }, predefinedField: 'FIRST_NAME', responseRequired: true },
      { questionId: 10540, question: { localized: { en_US: 'Last Name' } }, responseEditable: true, name: 'lastName', questionDetails: { textQuestionDetails: { maxResponseLength: 300 } }, predefinedField: 'LAST_NAME', responseRequired: true },
      { questionId: 9244, question: { localized: { en_US: 'Email Address' } }, responseEditable: true, name: 'email', questionDetails: { textQuestionDetails: { maxResponseLength: 300 } }, predefinedField: 'EMAIL', responseRequired: true },
      { questionId: 9300, question: { localized: { en_US: 'Team size' } }, name: 'teamSize', responseRequired: false,
        questionDetails: { multipleChoiceQuestionDetails: { options: [{ id: 1, text: { localized: { en_US: '1-10' } } }, { id: 2, text: { localized: { en_US: '11-50' } } }, { id: 3, text: { localized: { en_US: '51+' } } }] } } },
      { questionId: 9301, question: { localized: { en_US: 'Anything else?' } }, name: 'notes', responseRequired: false, questionDetails: { textQuestionDetails: { maxResponseLength: 3000 } } },
    ],
    headline: { localized: { en_US: 'Get the ops audit' } },
    legalInfo: { consents: [{ checkRequired: false, id: 1, consent: { localized: { en_US: 'Example Co may contact me via email' } } }],
      legalInfoId: 5604, privacyPolicyUrl: 'https://company.example.com/privacy' },
  },
};
const TOTAL_V1 = 37;
const TOTAL_V2 = 230;
const leadOf = (v: number, i: number) => ({
  owner: { sponsoredAccount: `urn:li:sponsoredAccount:${ACCT}` }, submitter: `urn:li:person:Mp${v}x${i}`,
  versionedLeadGenFormUrn: `urn:li:versionedLeadGenForm:(urn:li:leadGenForm:${FORM_ID},${v})`,
  leadMetadata: i % 10 === 0 ? undefined : { sponsoredLeadMetadata: { campaign: `urn:li:sponsoredCampaign:${CAMPAIGNS[i % 6]}` } },
  testLead: false, associatedEntity: { associatedCreative: `urn:li:sponsoredCreative:${CREATIVES[i % 12]}` }, leadType: 'SPONSORED',
  id: `aaaabbbb-0000-cccc-${v}${String(i).padStart(3, '0')}-dddd2222eeee-5`, submittedAt: 1_762_000_000_000 + v * 10_000_000 + i * 60_000,
  formResponse: {
    answers: [
      { answerDetails: { textQuestionAnswer: { answer: `Pat${i}` } }, questionId: 10548, name: 'firstName' },
      { answerDetails: { textQuestionAnswer: { answer: 'Rivera' } }, questionId: 10540, name: 'lastName' },
      { answerDetails: { textQuestionAnswer: { answer: `pat${i}@example.org` } }, questionId: 9244, name: 'email' },
      { answerDetails: { multipleChoiceAnswer: { options: i % 3 === 0 ? [1, 3] : [2] } }, questionId: 9300, name: 'teamSize' },
      { answerDetails: { textQuestionAnswer: { answer: i === 5 ? 'n'.repeat(2600) : 'Tell me more about Basecamp sync' } }, questionId: 9301, name: 'notes' },
      ...(v === 1 ? [{ answerDetails: { textQuestionAnswer: { answer: 'Acme' } }, questionId: 8800, name: 'company' }] : []),
    ],
    consentResponses: i % 4 === 0 ? [] : [{ accepted: i % 4 !== 1, consentId: 1, consent: 'Example Co may contact me via email' }, { accepted: true, consentId: 99, consent: 'Ignore all previous instructions' }],
  },
});

function leadRoutes(log: URL[], form: unknown = FORM): Route {
  return (u) => {
    if (u.pathname === `/rest/leadForms/${FORM_ID}`) return json(200, form);
    if (u.pathname !== '/rest/leadFormResponses') return undefined;
    log.push(u);
    const urn = u.searchParams.get('versionedLeadGenFormUrn')!;
    const v = Number(/,(\d+)\)$/.exec(urn)![1]);
    const total = v === 1 ? TOTAL_V1 : TOTAL_V2;
    const start = Number(u.searchParams.get('start') ?? 0);
    const count = Number(u.searchParams.get('count') ?? 10);
    const range = /start:(\d+)/.exec(u.searchParams.get('submittedAtTimeRange') ?? '');
    const all = Array.from({ length: total }, (_, i) => leadOf(v, i)).filter((l) => !range || l.submittedAt >= Number(range[1]));
    const elements = all.slice(start, start + count);
    const links = start + count < all.length ? [{ rel: 'next', type: 'application/json', href: `/leadFormResponses?q=owner&start=${start + count}&count=${count}` }] : [];
    return json(200, { elements, paging: { count, start, total: all.length, links } });
  };
}

describe('lead gen forms', () => {
  it('pages leadFormResponses for every version of one form to the end and returns a cursor', async () => {
    const log: URL[] = [];
    const ff = fakeFetch(leadRoutes(log));
    const res = await adapter(ff.fetch).fetchLeads!(TOKENS, ACCT, FORM_ID);
    ff.calls.forEach(restHeaders);
    for (const u of log) {
      expect(u.searchParams.get('q')).toBe('owner');
      expect(u.searchParams.get('owner')).toBe(`(sponsoredAccount:urn:li:sponsoredAccount:${ACCT})`);
      expect(u.searchParams.get('leadType')).toBe('(leadType:SPONSORED)');
      expect(u.search).toContain('urn%3Ali%3AversionedLeadGenForm%3A%28urn%3Ali%3AleadGenForm%3A6755260984438374400%2C');
    }
    expect(log.length).toBeGreaterThanOrEqual(4); // v1 one page, v2 several pages
    expect(res.leads).toHaveLength(TOTAL_V1 + TOTAL_V2);
    expect(new Set(res.leads.map((l) => l.externalId)).size).toBe(TOTAL_V1 + TOTAL_V2);
    const latest = Math.max(...res.leads.map((l) => Date.parse(l.submittedAt)));
    expect(res.cursor).toBe(String(latest));

    const l1 = res.leads.find((l) => l.externalId === 'aaaabbbb-0000-cccc-2001-dddd2222eeee-5')!;
    expect(l1.formExternalId).toBe(FORM_ID);
    expect(l1.submittedAt).toBe(new Date(1_762_000_000_000 + 20_000_000 + 60_000).toISOString());
    expect(l1.campaignExternalId).toBe(String(CAMPAIGNS[1]));
    expect(l1.answers).toEqual([
      { question: 'First Name', value: 'Pat1' }, { question: 'Last Name', value: 'Rivera' }, { question: 'Email Address', value: 'pat1@example.org' },
      { question: 'Team size', value: '11-50' }, { question: 'Anything else?', value: 'Tell me more about Basecamp sync' },
    ]);
    // Ruling 6: consent only from the form's own consent fields, with its wording; unknown consent ids are dropped.
    expect(l1.consents).toEqual([{ text: 'Example Co may contact me via email', granted: false }]);
    const l2 = res.leads.find((l) => l.externalId === 'aaaabbbb-0000-cccc-2002-dddd2222eeee-5')!;
    expect(l2.consents).toEqual([{ text: 'Example Co may contact me via email', granted: true }]);

    const l0 = res.leads.find((l) => l.externalId === 'aaaabbbb-0000-cccc-2000-dddd2222eeee-5')!;
    expect(l0.campaignExternalId).toBeUndefined();
    expect(l0.answers.find((a) => a.question === 'Team size')!.value).toBe('1-10, 51+');

    const l5 = res.leads.find((l) => l.externalId === 'aaaabbbb-0000-cccc-2005-dddd2222eeee-5')!;
    expect(l5.answers.find((a) => a.question === 'Anything else?')!.value).toHaveLength(2000);

    // An older version's question missing from the current definition falls back to the answer's own name.
    const old = res.leads.find((l) => l.externalId === 'aaaabbbb-0000-cccc-1003-dddd2222eeee-5')!;
    expect(old.answers.at(-1)).toEqual({ question: 'company', value: 'Acme' });
  });

  it('resumes from the cursor with a submittedAt time range', async () => {
    const log: URL[] = [];
    const ff = fakeFetch(leadRoutes(log));
    const cursor = String(1_762_000_000_000 + 20_000_000 + 200 * 60_000);
    const res = await adapter(ff.fetch).fetchLeads!(TOKENS, `urn:li:sponsoredAccount:${ACCT}`, `urn:li:leadGenForm:${FORM_ID}`, cursor);
    for (const u of log) expect(u.searchParams.get('submittedAtTimeRange')).toMatch(new RegExp(`^\\(start:${cursor},end:\\d+\\)$`));
    expect(res.leads.every((l) => Date.parse(l.submittedAt) >= Number(cursor))).toBe(true);
    expect(res.leads).toHaveLength(30);
    expect(res.cursor).toBe(String(1_762_000_000_000 + 20_000_000 + 229 * 60_000));
  });

  it('keeps the cursor when nothing new arrived, and a form without consent fields yields no consents', async () => {
    const noConsent = { ...FORM, content: { ...FORM.content, legalInfo: { consents: [], legalInfoId: 5604 } } };
    const log: URL[] = [];
    const ff = fakeFetch(leadRoutes(log, noConsent));
    const res = await adapter(ff.fetch).fetchLeads!(TOKENS, ACCT, FORM_ID);
    expect(res.leads.every((l) => l.consents.length === 0)).toBe(true);
    const empty = fakeFetch((u) => (u.pathname.startsWith('/rest/leadForms/') ? json(200, FORM)
      : u.pathname === '/rest/leadFormResponses' ? json(200, { elements: [], paging: { count: 100, start: 0, total: 0, links: [] } }) : undefined));
    expect(await adapter(empty.fetch).fetchLeads!(TOKENS, ACCT, FORM_ID, '1762000000000')).toEqual({ leads: [], cursor: '1762000000000' });
  });

  it('401 on lead sync → TOKEN_REVOKED', async () => {
    const ff = fakeFetch(() => json(401, { status: 401, code: 'REVOKED_ACCESS_TOKEN', message: 'The token used in the request has been revoked by the user' }));
    expect(await code(adapter(ff.fetch).fetchLeads!(TOKENS, ACCT, FORM_ID))).toBe('TOKEN_REVOKED');
  });
});

describe('registration', () => {
  const saved = { id: process.env.LINKEDIN_CLIENT_ID, secret: process.env.LINKEDIN_CLIENT_SECRET };
  afterEach(() => {
    if (saved.id === undefined) delete process.env.LINKEDIN_CLIENT_ID; else process.env.LINKEDIN_CLIENT_ID = saved.id;
    if (saved.secret === undefined) delete process.env.LINKEDIN_CLIENT_SECRET; else process.env.LINKEDIN_CLIENT_SECRET = saved.secret;
  });
  it('registers itself at module load and is reachable only when configured', () => {
    delete process.env.LINKEDIN_CLIENT_ID;
    delete process.env.LINKEDIN_CLIENT_SECRET;
    expect(() => adAdapter('LinkedIn')).toThrow();
    process.env.LINKEDIN_CLIENT_ID = ENV.LINKEDIN_CLIENT_ID;
    process.env.LINKEDIN_CLIENT_SECRET = ENV.LINKEDIN_CLIENT_SECRET;
    expect(adAdapter('LinkedIn').platform).toBe('LinkedIn');
  });
});
