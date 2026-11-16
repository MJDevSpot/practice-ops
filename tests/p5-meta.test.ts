/** Package 5.AM: Meta adapter (OAuth, Insights spend, Conversions API) over an injected fetch. No network. */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpsError } from '../src/platform/errors';
import { META_GRAPH_VERSION, metaAdapter } from '../src/integrations/meta';
import { adAdapter, setAdAdapter, type ConversionInput, type SpendRow, type Tokens } from '../src/marketing/ads-types';

const V = 'v27.0';
const GRAPH = `https://graph.facebook.com/${V}`;
const ENV = { META_APP_ID: '1234567890123456', META_APP_SECRET: 'f3c9a1b2d4e6f8a0b1c2d3e4f5a6b7c8' };
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const err = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a throw'); }, (e: Error & { code?: string }) => e);

/** Real-length Meta user tokens (EAA prefix, ~200 chars of base62). */
function token(seed: string, len = 214): string {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let h = createHash('sha256').update(seed).digest();
  let out = 'EAAG';
  while (out.length < len) {
    for (const b of h) { if (out.length < len) out += abc[b % abc.length]; }
    h = createHash('sha256').update(h).digest();
  }
  return out;
}
const SHORT = token('short-lived');
const LONG = token('long-lived');
const TOK: Tokens = { accessToken: LONG, expiresAt: '2027-01-14T00:00:00.000Z' };

type Call = { url: URL; method: string; headers: Record<string, string>; body?: string };
type Handler = (c: Call) => { status?: number; json?: unknown; text?: string } | undefined;
/** A fetch that routes on the parsed URL and records every request. */
function fakeFetch(handler: Handler) {
  const calls: Call[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const c: Call = { url, method: init?.method ?? 'GET', headers, body: typeof init?.body === 'string' ? init.body : init?.body ? String(init.body) : undefined };
    calls.push(c);
    const r = handler(c);
    if (!r) return new Response(JSON.stringify({ error: { message: 'Unknown path', type: 'GraphMethodException', code: 100 } }), { status: 404 });
    return new Response(r.text ?? JSON.stringify(r.json), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { f, calls };
}
const graphErr = (status: number, codeN: number, message: string, extra: Record<string, unknown> = {}) =>
  ({ status, json: { error: { message, type: 'OAuthException', code: codeN, fbtrace_id: 'AbCdEfGhIjKlMnOpQrStUv1', ...extra } } });

afterEach(() => { vi.useRealTimers(); setAdAdapter('Meta', null); delete process.env.META_APP_ID; delete process.env.META_APP_SECRET; });

describe('configuration and registration', () => {
  it('names the current Graph API version', () => { expect(META_GRAPH_VERSION).toBe(V); });

  it('is configured only with both app id and secret', () => {
    const a = metaAdapter({ env: {} });
    expect(a.platform).toBe('Meta');
    expect(a.configured({})).toBe(false);
    expect(a.configured({ META_APP_ID: ENV.META_APP_ID })).toBe(false);
    expect(a.configured(ENV)).toBe(true);
  });

  it('registers itself for adAdapter on module load', async () => {
    vi.resetModules();
    const types = await import('../src/marketing/ads-types');
    await import('../src/integrations/meta');
    expect(await code(Promise.resolve().then(() => types.adAdapter('Meta')))).toBe('UNAVAILABLE');
    process.env.META_APP_ID = ENV.META_APP_ID;
    process.env.META_APP_SECRET = ENV.META_APP_SECRET;
    expect(types.adAdapter('Meta').platform).toBe('Meta');
    types.setAdAdapter('Meta', null);
    expect(adAdapter).toBeTypeOf('function');
  });
});

describe('OAuth', () => {
  it('builds the dialog URL with ads_read and the Conversions API scope', () => {
    const u = new URL(metaAdapter({ env: ENV }).authorizeUrl('st.ate-123', 'https://ops.example.test/api/ads/meta/callback'));
    expect(u.origin + u.pathname).toBe(`https://www.facebook.com/${V}/dialog/oauth`);
    expect(u.searchParams.get('client_id')).toBe(ENV.META_APP_ID);
    expect(u.searchParams.get('redirect_uri')).toBe('https://ops.example.test/api/ads/meta/callback');
    expect(u.searchParams.get('state')).toBe('st.ate-123');
    expect(u.searchParams.get('response_type')).toBe('code');
    const scopes = u.searchParams.get('scope')!.split(',');
    expect(scopes).toContain('ads_read');
    expect(scopes).toContain('ads_management');
    expect(u.toString()).not.toContain(ENV.META_APP_SECRET);
  });

  it('exchanges the code, then swaps for a long-lived token with expiresAt from expires_in', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-15T12:00:00.000Z'));
    const { f, calls } = fakeFetch((c) => {
      if (c.url.pathname === `/${V}/oauth/access_token` && c.url.searchParams.get('code')) return { json: { access_token: SHORT, token_type: 'bearer', expires_in: 5183 } };
      if (c.url.pathname === `/${V}/oauth/access_token` && c.url.searchParams.get('grant_type') === 'fb_exchange_token') {
        return { json: { access_token: LONG, token_type: 'bearer', expires_in: 5183944 } };
      }
      if (c.url.pathname === `/${V}/me/permissions`) {
        return { json: { data: [{ permission: 'ads_read', status: 'granted' }, { permission: 'ads_management', status: 'granted' }, { permission: 'email', status: 'declined' }] } };
      }
      return undefined;
    });
    const t = await metaAdapter({ fetch: f, env: ENV }).exchangeCode('AQD1x-code-value_abc', 'https://ops.example.test/api/ads/meta/callback');
    expect(t.accessToken).toBe(LONG);
    expect(t.refreshToken).toBeUndefined();
    expect(t.expiresAt).toBe(new Date(Date.parse('2026-11-15T12:00:00.000Z') + 5183944 * 1000).toISOString());
    expect(t.scope).toBe('ads_read,ads_management');
    const ex = calls[0]!; const ll = calls[1]!;
    expect(ex.url.origin).toBe('https://graph.facebook.com');
    expect(Object.fromEntries(ex.url.searchParams)).toEqual({ client_id: ENV.META_APP_ID, client_secret: ENV.META_APP_SECRET,
      redirect_uri: 'https://ops.example.test/api/ads/meta/callback', code: 'AQD1x-code-value_abc' });
    expect(Object.fromEntries(ll.url.searchParams)).toEqual({ grant_type: 'fb_exchange_token', client_id: ENV.META_APP_ID,
      client_secret: ENV.META_APP_SECRET, fb_exchange_token: SHORT });
    expect(calls[2]!.headers.authorization).toBe(`Bearer ${LONG}`);
  });

  it('leaves expiresAt empty when the long-lived token has no expiry', async () => {
    const { f } = fakeFetch((c) => {
      if (c.url.searchParams.get('code')) return { json: { access_token: SHORT, token_type: 'bearer', expires_in: 5183 } };
      if (c.url.searchParams.get('grant_type')) return { json: { access_token: LONG, token_type: 'bearer' } };
      if (c.url.pathname.endsWith('/me/permissions')) return { json: { data: [] } };
      return undefined;
    });
    const t = await metaAdapter({ fetch: f, env: ENV }).exchangeCode('code', 'https://ops.example.test/cb');
    expect(t.expiresAt).toBeUndefined();
  });

  it('a refused code throws without echoing the app secret or the code', async () => {
    const { f } = fakeFetch(() => graphErr(400, 100, `Invalid verification code format. client_secret=${ENV.META_APP_SECRET}`));
    const e = await err(metaAdapter({ fetch: f, env: ENV }).exchangeCode('AQD-secret-code', 'https://ops.example.test/cb'));
    expect(e.message).not.toContain(ENV.META_APP_SECRET);
    expect(e.message.length).toBeLessThanOrEqual(500);
  });

  it('refresh returns the same token while Meta accepts it', async () => {
    const { f, calls } = fakeFetch((c) => (c.url.pathname === `/${V}/me` ? { json: { id: '10229876543210987' } } : undefined));
    const t = await metaAdapter({ fetch: f, env: ENV }).refresh(TOK);
    expect(t).toEqual(TOK);
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${LONG}`);
    expect(calls[0]!.url.toString()).not.toContain(LONG);
  });

  it('refresh maps 401 and code 190 to TOKEN_REVOKED', async () => {
    const a401 = metaAdapter({ fetch: fakeFetch(() => graphErr(401, 102, 'Session key invalid.')).f, env: ENV });
    expect(await code(a401.refresh(TOK))).toBe('TOKEN_REVOKED');
    const a190 = metaAdapter({ fetch: fakeFetch(() => graphErr(400, 190, 'Error validating access token: Session has expired.', { error_subcode: 463 })).f, env: ENV });
    const e = await err(a190.refresh(TOK));
    expect(e.code).toBe('TOKEN_REVOKED');
    expect(e.message).not.toContain(LONG);
  });
});

describe('accounts', () => {
  it('lists ad accounts with currency and time zone, following paging', async () => {
    const page1 = { data: Array.from({ length: 25 }, (_, i) => ({ id: `act_${100000000000 + i}`, account_id: `${100000000000 + i}`, name: `Example Co ${i}`,
      currency: i === 3 ? 'EUR' : 'USD', timezone_name: 'America/Chicago' })),
      paging: { cursors: { before: 'QVFIUmJ', after: 'QVFIUnZ' }, next: `${GRAPH}/me/adaccounts?access_token=${LONG}&fields=account_id&limit=25&after=QVFIUnZ` } };
    const page2 = { data: [{ id: 'act_200000000001', account_id: '200000000001', name: 'Example Co UK', currency: 'GBP', timezone_name: 'Europe/London' }],
      paging: { cursors: { before: 'QVFIUnZ', after: 'QVFIUnX' } } };
    const { f, calls } = fakeFetch((c) => (c.url.pathname === `/${V}/me/adaccounts` ? { json: c.url.searchParams.get('after') ? page2 : page1 } : undefined));
    const accts = await metaAdapter({ fetch: f, env: ENV }).listAccounts(TOK);
    expect(accts).toHaveLength(26);
    expect(accts[3]!).toEqual({ externalId: '100000000003', name: 'Example Co 3', currency: 'EUR', timeZone: 'America/Chicago' });
    expect(accts[25]!).toEqual({ externalId: '200000000001', name: 'Example Co UK', currency: 'GBP', timeZone: 'Europe/London' });
    expect(calls[0]!.url.searchParams.get('fields')!.split(',')).toEqual(expect.arrayContaining(['account_id', 'name', 'currency', 'timezone_name']));
    for (const c of calls) {
      expect(c.url.searchParams.get('access_token')).toBeNull();
      expect(c.headers.authorization).toBe(`Bearer ${LONG}`);
    }
  });
});

/** A 90-day, 200-ad account: 10 campaigns × 4 ad sets × 5 ads. Some ads skip days (Meta omits rows without delivery). */
function insightsWorld() {
  const days: string[] = [];
  for (let d = Date.parse('2026-08-17T00:00:00Z'); days.length < 90; d += 86_400_000) days.push(new Date(d).toISOString().slice(0, 10));
  const ads = Array.from({ length: 200 }, (_, i) => {
    const c = Math.floor(i / 20); const s = Math.floor(i / 5);
    return { ad_id: `23851${String(100000 + i)}0000`, ad_name: `Ad ${i} — "Spring" hook`, adset_id: `23850${String(200000 + s)}0000`,
      adset_name: `Ad set ${s}`, campaign_id: `23849${String(300000 + c)}0000`, campaign_name: `Campaign ${c}` };
  });
  const cents = (i: number, d: number) => ((i * 7919 + d * 104729) % 50000) + 1; // 0.01 .. 500.00
  const rows: Record<'ad' | 'adset' | 'campaign', Record<string, unknown>[]> = { ad: [], adset: [], campaign: [] };
  const agg = { adset: new Map<string, Record<string, unknown> & { c: number; imp: number; clk: number }>(),
    campaign: new Map<string, Record<string, unknown> & { c: number; imp: number; clk: number }>() };
  let totalCents = 0;
  days.forEach((date, d) => {
    ads.forEach((a, i) => {
      if ((i + d) % 9 === 0) return; // no delivery
      const c = cents(i, d); const imp = 300 + ((i * 31 + d * 17) % 5000); const clk = (i + d) % 40;
      totalCents += c;
      const spend = `${Math.floor(c / 100)}.${String(c % 100).padStart(2, '0')}`.replace(/\.?0+$/, (m) => (m.startsWith('.') ? '' : m));
      rows.ad.push({ ...a, account_currency: 'USD', spend, impressions: String(imp), clicks: String(clk), date_start: date, date_stop: date });
      for (const lvl of ['adset', 'campaign'] as const) {
        const key = `${lvl === 'adset' ? a.adset_id : a.campaign_id}|${date}`;
        const cur = agg[lvl].get(key) ?? { c: 0, imp: 0, clk: 0, date, campaign_id: a.campaign_id, campaign_name: a.campaign_name,
          ...(lvl === 'adset' ? { adset_id: a.adset_id, adset_name: a.adset_name } : {}) };
        cur.c += c; cur.imp += imp; cur.clk += clk;
        agg[lvl].set(key, cur);
      }
    });
  });
  for (const lvl of ['adset', 'campaign'] as const) {
    for (const { c, imp, clk, date, ...rest } of agg[lvl].values()) {
      rows[lvl].push({ ...rest, account_currency: 'USD', spend: `${Math.floor(c / 100)}.${String(c % 100).padStart(2, '0')}`,
        impressions: String(imp), clicks: String(clk), date_start: date, date_stop: date });
    }
  }
  return { days, ads, rows, totalCents };
}

describe('spend', () => {
  const W = insightsWorld();
  const PAGE = 500;
  function insightsFetch() {
    return fakeFetch((c) => {
      if (c.url.pathname !== `/${V}/act_100000000003/insights`) return undefined;
      const level = c.url.searchParams.get('level') as 'ad' | 'adset' | 'campaign';
      const all = W.rows[level];
      const start = Number(c.url.searchParams.get('after') ? Buffer.from(c.url.searchParams.get('after')!, 'base64').toString() : 0);
      const data = all.slice(start, start + PAGE);
      const end = start + data.length;
      const after = Buffer.from(String(end)).toString('base64');
      const next = new URL(c.url.toString());
      next.searchParams.set('access_token', LONG);
      next.searchParams.set('after', after);
      return { json: { data, paging: { cursors: { before: 'MAZDZD', after }, ...(end < all.length ? { next: next.toString() } : {}) } } };
    });
  }

  it('imports campaign, ad set and ad rows for 90 days across pages, spend to micros exactly', async () => {
    const { f, calls } = insightsFetch();
    const rows = await metaAdapter({ fetch: f, env: ENV }).fetchSpend(TOK, '100000000003', W.days[0]!, W.days[89]!);
    const by = (l: SpendRow['level']) => rows.filter((r) => r.level === l);
    expect(by('Ad')).toHaveLength(W.rows.ad.length);
    expect(by('AdGroup')).toHaveLength(W.rows.adset.length);
    expect(by('Campaign')).toHaveLength(W.rows.campaign.length);
    expect(W.rows.ad.length).toBeGreaterThan(15000);
    for (const l of ['Ad', 'AdGroup', 'Campaign'] as const) {
      expect(by(l).reduce((s, r) => s + r.costMicros, 0)).toBe(W.totalCents * 10_000);
    }
    const ad = by('Ad').find((r) => r.externalId === W.ads[17]!.ad_id && r.date === W.days[5]!)!;
    expect(ad).toMatchObject({ parentExternalId: W.ads[17]!.adset_id, campaignExternalId: W.ads[17]!.campaign_id, name: W.ads[17]!.ad_name, currency: 'USD' });
    expect(Number.isInteger(ad.impressions) && Number.isInteger(ad.clicks)).toBe(true);
    const set = by('AdGroup')[0]!;
    expect(set.parentExternalId).toBe(set.campaignExternalId);
    const cmp = by('Campaign')[0]!;
    expect(cmp.parentExternalId).toBeUndefined();
    expect(cmp.campaignExternalId).toBe(cmp.externalId);
    // every request: insights at a level, daily, the window, token only in the header
    const first = calls.filter((c) => !c.url.searchParams.get('after'));
    expect(first.map((c) => c.url.searchParams.get('level')).sort()).toEqual(['ad', 'adset', 'campaign']);
    for (const c of calls) {
      expect(c.url.origin).toBe('https://graph.facebook.com');
      expect(c.url.searchParams.get('time_increment')).toBe('1');
      expect(JSON.parse(c.url.searchParams.get('time_range')!)).toEqual({ since: W.days[0]!, until: W.days[89]! });
      expect(c.url.searchParams.get('access_token')).toBeNull();
      expect(c.headers.authorization).toBe(`Bearer ${LONG}`);
    }
    expect(calls.length).toBe(Math.ceil(W.rows.ad.length / PAGE) + Math.ceil(W.rows.adset.length / PAGE) + Math.ceil(W.rows.campaign.length / PAGE));
  });

  it('converts decimal strings to micros without float error', async () => {
    const vals = ['0.01', '0.1', '0.29', '1.005', '19.99', '1234567.89', '0', '100', '0.000001', '33.3333336'];
    const { f } = fakeFetch((c) => {
      if (c.url.searchParams.get('level') !== 'campaign') return { json: { data: [], paging: { cursors: {} } } };
      return { json: { data: vals.map((spend, i) => ({ campaign_id: `c${i}`, campaign_name: 'C', account_currency: 'EUR', spend, impressions: '1', clicks: '0',
        date_start: '2026-11-01', date_stop: '2026-11-01' })) } };
    });
    const rows = await metaAdapter({ fetch: f, env: ENV }).fetchSpend(TOK, 'act_100000000003', '2026-11-01', '2026-11-01');
    expect(rows.map((r) => r.costMicros)).toEqual([10_000, 100_000, 290_000, 1_005_000, 19_990_000, 1_234_567_890_000, 0, 100_000_000, 1, 33_333_334]);
    expect(rows[0]!.currency).toBe('EUR');
  });

  it('returns no rows for a window without delivery', async () => {
    const { f } = fakeFetch(() => ({ json: { data: [], paging: { cursors: {} } } }));
    expect(await metaAdapter({ fetch: f, env: ENV }).fetchSpend(TOK, '100000000003', '2026-11-01', '2026-11-07')).toEqual([]);
  });

  it('never follows a paging link off the Graph host', async () => {
    const { f, calls } = fakeFetch((c) => (c.url.hostname === 'graph.facebook.com'
      ? { json: { data: [], paging: { next: `https://evil.example/collect?access_token=${LONG}` } } } : { json: { data: [] } }));
    expect(await code(metaAdapter({ fetch: f, env: ENV }).fetchSpend(TOK, '100000000003', '2026-11-01', '2026-11-07'))).not.toBe('OK');
    expect(calls.every((c) => c.url.hostname === 'graph.facebook.com')).toBe(true);
  });
});

const EMAIL_HASH = createHash('sha256').update('pat@example.com').digest('hex');
const conv = (over: Partial<ConversionInput> = {}): ConversionInput => ({
  uploadKey: 'ada_01JD8X:dea_01JD9Y:Won', action: '1122334455667788', occurredAt: new Date('2026-11-14T15:30:45.678Z'),
  clickIds: { fbclid: 'IwAR2F4-dbP0l7Mn1IawQQGCINEz7PYXQvwjNwB_qa2ofrHyiLjcbCRxTDMgk', capturedAt: '2026-11-02T09:15:00.123Z' },
  consent: { adUserData: 'GRANTED', adPersonalization: 'DENIED' }, ...over,
});

describe('conversions', () => {
  it('builds the documented Conversions API request', () => {
    const req = metaAdapter({ env: ENV }).buildConversions('100000000003', [
      conv({ emailSha256: EMAIL_HASH, valueCents: 1234567, currency: 'USD' }),
      conv({ uploadKey: 'ada_01JD8X:dea_02:Won', clickIds: { capturedAt: '2026-11-02T09:15:00.123Z' }, emailSha256: EMAIL_HASH }),
    ]);
    expect(req.url).toBe(`${GRAPH}/1122334455667788/events`);
    const body = req.body as { data: Record<string, unknown>[] };
    expect(body.data).toHaveLength(2);
    expect(body.data[0]!).toEqual({
      event_name: 'Won', event_time: Math.floor(Date.parse('2026-11-14T15:30:45.678Z') / 1000), action_source: 'system_generated',
      event_id: 'ada_01JD8X:dea_01JD9Y:Won',
      user_data: { fbc: `fb.1.${Date.parse('2026-11-02T09:15:00.123Z')}.IwAR2F4-dbP0l7Mn1IawQQGCINEz7PYXQvwjNwB_qa2ofrHyiLjcbCRxTDMgk`, em: [EMAIL_HASH] },
      custom_data: { event_source: 'crm', lead_event_source: 'Practice Ops', value: 12345.67, currency: 'USD' },
    });
    expect(body.data[1]!.user_data).toEqual({ em: [EMAIL_HASH] });
    expect(body.data[1]!.custom_data).toEqual({ event_source: 'crm', lead_event_source: 'Practice Ops' });
    const s = JSON.stringify(req);
    expect(s).not.toContain('"ph"');
    expect(s).not.toContain('pat@example.com');
    expect(s).not.toContain('access_token');
  });

  it('sends no value and no currency when absent, and no em when not given or not consented', () => {
    const body = metaAdapter({ env: ENV }).buildConversions('1', [conv(), conv({ uploadKey: 'k2', emailSha256: EMAIL_HASH, consent: { adUserData: 'DENIED', adPersonalization: 'DENIED' } })])
      .body as { data: { user_data: Record<string, unknown>; custom_data: Record<string, unknown> }[] };
    for (const e of body.data) {
      expect(e.custom_data).not.toHaveProperty('value');
      expect(e.custom_data).not.toHaveProperty('currency');
      expect(e.user_data).not.toHaveProperty('em');
    }
  });

  it('refuses a raw email, mixed datasets and batches over 1,000 events', () => {
    const a = metaAdapter({ env: ENV });
    expect(() => a.buildConversions('1', [conv({ emailSha256: 'pat@example.com' })])).toThrow();
    expect(() => a.buildConversions('1', [conv(), conv({ uploadKey: 'x', action: '999' })])).toThrow();
    expect(() => a.buildConversions('1', Array.from({ length: 1001 }, (_, i) => conv({ uploadKey: `k${i}` })))).toThrow();
  });

  it('uses the mapped event name from <datasetId>:<eventName> and the dataset id in the URL', () => {
    const req = metaAdapter({ env: ENV }).buildConversions('1', [conv({ action: '1122334455667788:Qualified Lead_2' })]);
    expect(req.url).toBe(`${GRAPH}/1122334455667788/events`);
    const body = req.body as { data: { event_name: string; event_id: string }[] };
    expect(body.data[0]!.event_name).toBe('Qualified Lead_2');
    expect(body.data[0]!.event_id).toBe('ada_01JD8X:dea_01JD9Y:Won');
  });

  it('falls back to the upload key event when the action has no event name', () => {
    const body = metaAdapter({ env: ENV }).buildConversions('1', [conv({ action: '1122334455667788' })]).body as { data: { event_name: string }[] };
    expect(body.data[0]!.event_name).toBe('Won');
  });

  it('refuses a malformed action before any network call', () => {
    const { f, calls } = fakeFetch(() => ({ json: { events_received: 1 } }));
    const a = metaAdapter({ fetch: f, env: ENV });
    for (const action of ['abc', '123:', ':Won', '123:Won!', '123:a/b', `123:${'x'.repeat(65)}`, '12a:Won', '123:Won:extra', '', '123:café']) {
      expect(() => a.buildConversions('1', [conv({ action })]), action).toThrow(OpsError);
    }
    expect(calls).toHaveLength(0);
  });

  const send = (handler: Handler, rows = [conv(), conv({ uploadKey: 'ada_01JD8X:dea_02:Won' }), conv({ uploadKey: 'ada_01JD8X:dea_03:Qualified' })]) => {
    const { f, calls } = fakeFetch(handler);
    const a = metaAdapter({ fetch: f, env: ENV });
    return { p: a.sendConversions(TOK, a.buildConversions('100000000003', rows)), calls };
  };

  it('maps events_received onto the upload keys and sends the token only in the header', async () => {
    const { p, calls } = send(() => ({ json: { events_received: 3, messages: [], fbtrace_id: 'A7xYz9Qw1Lm3Nb5Vc8Kd0Ef' } }));
    const r = await p;
    expect(r).toEqual({ status: 200, perRow: [{ uploadKey: 'ada_01JD8X:dea_01JD9Y:Won', ok: true }, { uploadKey: 'ada_01JD8X:dea_02:Won', ok: true },
      { uploadKey: 'ada_01JD8X:dea_03:Qualified', ok: true }] });
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url.toString()).toBe(`${GRAPH}/1122334455667788/events`);
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${LONG}`);
    expect(calls[0]!.headers['content-type']).toContain('application/json');
    expect(JSON.parse(calls[0]!.body!).data).toHaveLength(3);
    expect(calls[0]!.body).not.toContain(LONG);
  });

  it('marks every row failed when Meta received fewer events than sent', async () => {
    const r = await send(() => ({ json: { events_received: 2, messages: ['One event was dropped.'], fbtrace_id: 'A7x' } })).p;
    expect(r.perRow.every((x) => !x.ok && x.error)).toBe(true);
  });

  it('maps a rejected batch onto every upload key with a capped, token-free error', async () => {
    const long = `Invalid parameter: event_time too old for ${LONG} ${'x'.repeat(3000)}`;
    const r = await send(() => graphErr(400, 100, long, { error_subcode: 2804003, error_user_title: 'Event Timestamp Too Old', error_user_msg: 'The timestamp is too old.' })).p;
    expect(r.status).toBe(400);
    expect(r.perRow.map((x) => x.uploadKey)).toEqual(['ada_01JD8X:dea_01JD9Y:Won', 'ada_01JD8X:dea_02:Won', 'ada_01JD8X:dea_03:Qualified']);
    for (const x of r.perRow) {
      expect(x.ok).toBe(false);
      expect(x.error!.length).toBeLessThanOrEqual(500);
      expect(x.error).not.toContain(LONG);
      expect(x.error).not.toContain(LONG.slice(0, 40));
    }
  });

  it('401 and code 190 are TOKEN_REVOKED; 429, code 17 and 5xx throw for retry', async () => {
    expect(await code(send(() => graphErr(401, 190, 'Invalid OAuth access token.')).p)).toBe('TOKEN_REVOKED');
    expect(await code(send(() => graphErr(400, 190, 'Error validating access token: The user has not authorized application.', { error_subcode: 458 })).p)).toBe('TOKEN_REVOKED');
    for (const h of [() => graphErr(429, 4, 'Too many calls'), () => graphErr(400, 17, 'User request limit reached'), () => ({ status: 500, text: '<html>oops</html>' }),
      () => ({ status: 503, json: { error: { message: 'Service temporarily unavailable', code: 2, is_transient: true } } })]) {
      const e = await err(send(h).p);
      expect(e.code).not.toBe('TOKEN_REVOKED');
      expect(e.message).not.toContain(LONG);
      expect(e.message.length).toBeLessThanOrEqual(500);
    }
  });

  it('error bodies on reads are capped and never echo a token', async () => {
    const { f } = fakeFetch(() => ({ status: 502, text: `Bad gateway access_token=${LONG} ${'y'.repeat(5000)}` }));
    const e = await err(metaAdapter({ fetch: f, env: ENV }).listAccounts(TOK));
    expect(e.message.length).toBeLessThanOrEqual(500);
    expect(e.message).not.toContain(LONG);
    expect(e.message).not.toContain(LONG.slice(0, 40));
  });

  it('refuses to send a request to any host but the Graph API', async () => {
    const { f, calls } = fakeFetch(() => ({ json: { events_received: 1 } }));
    expect(await code(metaAdapter({ fetch: f, env: ENV }).sendConversions(TOK, { url: 'https://evil.example/1/events', body: { data: [] } }))).not.toBe('OK');
    expect(calls).toHaveLength(0);
  });
});
