/** Package 5.1: ad account connections, OAuth state, token sealing and refresh, spend import, campaign mapping. */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import {
  ADS_PENDING_COOKIE, callbackResponse, chooseAccounts, disconnect, finishConnect, mapCampaign, pendingAccounts, setConversionSettings, startConnect, startResponse, withTokens,
} from '../src/marketing/ads';
import { importSpend, registerImportJob, spendByCampaign } from '../src/marketing/ads-import';
import { AD_PLATFORMS } from '../src/marketing/ads-objects';
import { fakeAdAdapter, setAdAdapter, type AdAdapter, type AdPlatform, type FakeSeed, type SpendRow, type Tokens } from '../src/marketing/ads-types';
import { createCampaign } from '../src/marketing/campaigns';
import type { Ctx } from '../src/platform/context';
import { enqueue, listSchedules, systemCtx, tick } from '../src/platform/jobs';
import { decryptSecret } from '../src/public/crypto';
import { signToken } from '../src/public/tokens';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const caught = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as Error & { code?: string; hint?: string; details?: unknown });

let w: World;
let marketing: Ctx;
let sales: Ctx;
let n = 0;
const uniq = (s: string) => `${s}-${++n}`;

// Real-length tokens: Google access tokens run to about 2 KB, refresh tokens about 100 characters.
const ACCESS = `ya29.a0${'AbCdEf0123'.repeat(150)}`;
const REFRESH = `1//0g${'RfTk9876'.repeat(12)}`;
const META_ACCESS = `EAA${'MetaTok42'.repeat(22)}`;
const NEEDLES = [ACCESS, REFRESH, META_ACCESS];

beforeAll(async () => {
  w = await world(); // 2026-11-12T15:00:00Z
  marketing = (await addUser(w, 'Marketa', 'Marketing')).ctx;
  sales = (await addUser(w, 'Salvo', 'Sales')).ctx;
});
afterEach(() => { for (const p of AD_PLATFORMS) setAdAdapter(p, null); });

const plus = (ctx: Ctx, ms: number): Ctx => ({ ...ctx, now: new Date(ctx.now.getTime() + ms) });
const MIN = 60_000;
const DAY = 86_400_000;

function fake(p: AdPlatform, seed: Partial<FakeSeed> = {}) {
  const tokens: Tokens = p === 'Meta'
    ? { accessToken: META_ACCESS, expiresAt: '2027-01-10T00:00:00.000Z', scope: 'ads_read' }
    : { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: '2027-01-10T00:00:00.000Z', scope: 'adwords' };
  const a = fakeAdAdapter(p, { tokens, ...seed });
  setAdAdapter(p, a);
  return a;
}

const stateOf = (url: string) => new URL(url).searchParams.get('state')!;

async function connect(ctx: Ctx, p: AdPlatform, seed: Partial<FakeSeed> = {}, choose?: string[]) {
  const a = fake(p, seed);
  const { url } = await startConnect(ctx, p);
  const done = await finishConnect(w.handle.db, { platform: p, code: uniq('code'), state: stateOf(url), now: ctx.now });
  const accounts = await chooseAccounts(ctx, done.pendingId, choose ?? done.accounts.map((x) => x.externalId));
  return { adapter: a, done, accounts };
}

const acct = (ext: string, extra: Partial<{ currency: string; timeZone: string; name: string }> = {}) =>
  ({ externalId: ext, name: extra.name ?? `Account ${ext}`, currency: extra.currency ?? 'USD', timeZone: extra.timeZone ?? 'America/Chicago' });

async function raw(id: string): Promise<Row> {
  const [r] = await rows(w.handle.db, sql`select * from "ad_account" where "id" = ${id}`);
  return r!;
}

/** Every table, every column, as text: none may hold a plain token. */
async function tokenHits(needles: string[] = NEEDLES): Promise<string[]> {
  const tables = await rows<{ t: string }>(w.handle.db, sql`select table_name as "t" from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`);
  const hits: string[] = [];
  for (const { t } of tables) {
    const [r] = await rows<{ j: string | null }>(w.handle.db, sql.raw(`select string_agg(row_to_json(x)::text, ' ') as "j" from "${t}" x`));
    for (const needle of needles) if (r?.j?.includes(needle)) hits.push(`${t}:${needle.slice(0, 8)}`);
  }
  return hits;
}

const noToken = (v: unknown) => { const s = JSON.stringify(v ?? null); for (const needle of NEEDLES) expect(s).not.toContain(needle.slice(7, 60)); };

describe('job registration', () => {
  it('registers no import job until a platform is configured', async () => {
    expect(listSchedules()).not.toContain('ads-import');
    expect(await code(enqueue(w.owner, 'ads.import', {}))).toBe('VALIDATION');
    setAdAdapter('Google', fakeAdAdapter('Google', { configured: false }));
    registerImportJob();
    expect(listSchedules()).not.toContain('ads-import');
    expect(await code(enqueue(w.owner, 'ads.import', {}))).toBe('VALIDATION');
    setAdAdapter('Google', fakeAdAdapter('Google'));
    registerImportJob();
    expect(listSchedules()).toContain('ads-import');
  });
});

describe('OAuth state', () => {
  it('signs a 10-minute state bound to the user and platform', async () => {
    fake('Google', { accounts: [acct(uniq('g'))] });
    expect(await code(startConnect(sales, 'Google'))).toBe('PERMISSION_DENIED');
    const { url } = await startConnect(w.owner, 'Google');
    const state = stateOf(url);
    expect(state).toBeTruthy();
    // Expires at 10 minutes.
    expect(await code(finishConnect(w.handle.db, { platform: 'Google', code: 'c', state, now: plus(w.owner, 10 * MIN).now }))).toBe('UNAUTHENTICATED');
    // Bound to the platform.
    fake('Meta', { accounts: [acct(uniq('m'))] });
    expect(await code(finishConnect(w.handle.db, { platform: 'Meta', code: 'c', state, now: w.owner.now }))).toBe('UNAUTHENTICATED');
    // Valid just before expiry.
    const ok = await finishConnect(w.handle.db, { platform: 'Google', code: 'c1', state, now: plus(w.owner, 9 * MIN + 59_000).now });
    expect(ok.accounts).toHaveLength(1);
    // Replayed.
    expect(await code(finishConnect(w.handle.db, { platform: 'Google', code: 'c2', state, now: plus(w.owner, MIN).now }))).toBe('UNAUTHENTICATED');
  });

  it('refuses forged states', async () => {
    fake('Google', { accounts: [acct(uniq('g'))] });
    const { url } = await startConnect(w.owner, 'Google');
    const state = stateOf(url);
    const [payload, sig] = state.split('.');
    const body = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8'));
    body.d.u = marketing.actor.userId;
    body.p = `ads-oauth:Google:${marketing.actor.userId}`;
    const tampered = `${Buffer.from(JSON.stringify(body)).toString('base64url')}.${sig}`;
    const at = w.owner.now;
    expect(await code(finishConnect(w.handle.db, { platform: 'Google', code: 'c', state: tampered, now: at }))).toBe('UNAUTHENTICATED');
    expect(await code(finishConnect(w.handle.db, { platform: 'Google', code: 'c', state: 'garbage', now: at }))).toBe('UNAUTHENTICATED');
    const otherPurpose = signToken('mailbox-oauth', { u: w.owner.actor.userId }, 600, at);
    expect(await code(finishConnect(w.handle.db, { platform: 'Google', code: 'c', state: otherPurpose, now: at }))).toBe('UNAUTHENTICATED');
    const mismatched = signToken(`ads-oauth:Google:${w.owner.actor.userId}`, { u: marketing.actor.userId }, 600, at);
    expect(await code(finishConnect(w.handle.db, { platform: 'Google', code: 'c', state: mismatched, now: at }))).toBe('UNAUTHENTICATED');
  });

  it('parks tokens for the user who started; another user cannot choose them', async () => {
    const ext = uniq('g');
    fake('Google', { accounts: [acct(ext), acct(uniq('g'))] });
    const { url } = await startConnect(w.owner, 'Google');
    const done = await finishConnect(w.handle.db, { platform: 'Google', code: 'cx', state: stateOf(url), now: w.owner.now });
    expect(done.accounts.map((a) => a.externalId)).toContain(ext);
    noToken(done);
    expect(await code(chooseAccounts(marketing, done.pendingId, [ext]))).toBe('UNAUTHENTICATED');
    expect(await code(chooseAccounts(w.owner, done.pendingId, ['not-listed']))).toBe('VALIDATION');
    expect(await code(chooseAccounts(plus(w.owner, 31 * MIN), done.pendingId, [ext]))).toBe('UNAUTHENTICATED');
    const [row] = await chooseAccounts(w.owner, done.pendingId, [ext]);
    expect(row!.ExternalAccountId).toBe(ext);
    expect(await code(chooseAccounts(w.owner, done.pendingId, [ext]))).toBe('UNAUTHENTICATED'); // single use
  });
});

describe('pending account names', () => {
  async function park(ids: string[]) {
    fake('Google', { accounts: ids.map((x) => acct(x, { name: `Name of ${x}`, currency: 'EUR' })) });
    const { url } = await startConnect(w.owner, 'Google');
    return finishConnect(w.handle.db, { platform: 'Google', code: uniq('code'), state: stateOf(url), now: w.owner.now });
  }

  it('lists names and currencies without using the pending id up, and never a token', async () => {
    const ids = [uniq('pa'), uniq('pa')];
    const done = await park(ids);
    const list = await pendingAccounts(w.owner, done.pendingId);
    expect(list).toEqual(ids.map((x) => ({ externalId: x, name: `Name of ${x}`, currency: 'EUR' })));
    noToken(list);
    expect(JSON.stringify(list)).not.toContain(done.pendingId);
    expect(await pendingAccounts(w.owner, done.pendingId)).toHaveLength(2); // not consumed
    expect(await chooseAccounts(w.owner, done.pendingId, [ids[0]!])).toHaveLength(1);
  });

  it('refuses another user, a used id, an expired id and a malformed id with NOT_FOUND', async () => {
    const ids = [uniq('pb'), uniq('pb')];
    const done = await park(ids);
    expect(await code(pendingAccounts(marketing, done.pendingId))).toBe('NOT_FOUND');
    expect(await code(pendingAccounts(plus(w.owner, 31 * MIN), done.pendingId))).toBe('NOT_FOUND');
    expect(await code(pendingAccounts(w.owner, 'apd_nope'))).toBe('NOT_FOUND');
    await chooseAccounts(w.owner, done.pendingId, [ids[0]!]);
    expect(await code(pendingAccounts(w.owner, done.pendingId))).toBe('NOT_FOUND');
  });

  it('carries no token in an error either', async () => {
    const done = await park([uniq('pc')]);
    const e = await caught(pendingAccounts(marketing, done.pendingId));
    noToken({ m: e?.message, h: e?.hint });
    expect(await tokenHits()).toEqual([]);
  });
});

describe('tokens', () => {
  it('stores tokens only as ciphertext and never returns them', async () => {
    const ext = uniq('g');
    const { accounts, done } = await connect(w.owner, 'Google', { accounts: [acct(ext)] });
    noToken(done);
    noToken(accounts);
    expect(accounts[0]!.TokenCiphertext).toBeUndefined();
    expect(accounts[0]).toMatchObject({ Platform: 'Google', ExternalAccountId: ext, Status: 'Connected', Currency: 'USD', TimeZone: 'America/Chicago', ConnectedById: w.owner.actor.userId });
    const r = await raw(accounts[0]!.Id as string);
    expect(r.token_ciphertext).toMatch(/^v1:/);
    expect(JSON.parse(decryptSecret(r.token_ciphertext)).accessToken.startsWith(ACCESS)).toBe(true);
    expect(await tokenHits()).toEqual([]);
  });

  it('refreshes within 5 minutes of expiry and re-seals', async () => {
    const soon = new Date(w.owner.now.getTime() + 4 * MIN).toISOString();
    const later = new Date(w.owner.now.getTime() + 10 * MIN).toISOString();
    const a1 = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'))], tokens: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: later } });
    const id1 = a1.accounts[0]!.Id as string;
    await withTokens(w.owner, id1, async (t) => t.accessToken.length);
    expect(a1.adapter.calls.filter((c) => c.method === 'refresh')).toHaveLength(0);

    const a2 = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'))], tokens: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: soon } });
    const id2 = a2.accounts[0]!.Id as string;
    const before = (await raw(id2)).token_ciphertext;
    const seen = await withTokens(w.owner, id2, async (t) => t.accessToken.slice(-3));
    expect(seen).toBe('~r1');
    const after = await raw(id2);
    expect(after.token_ciphertext).not.toBe(before);
    expect(JSON.parse(decryptSecret(after.token_ciphertext))).toMatchObject({ refreshToken: REFRESH, expiresAt: '2030-01-01T00:00:00.000Z' });
    expect(new Date(after.token_expires_at).toISOString()).toBe('2030-01-01T00:00:00.000Z');
    // Re-sealed: the next call does not refresh again.
    await withTokens(w.owner, id2, async () => 1);
    expect(a2.adapter.calls.filter((c) => c.method === 'refresh')).toHaveLength(1);
    expect(await tokenHits()).toEqual([]);
  });

  it('a refusal sets Needs attention, never leaks the token, and notifies once per day', async () => {
    const soon = new Date(w.owner.now.getTime() + MIN).toISOString();
    const { accounts } = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'))], tokens: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: soon }, revoked: true });
    const id = accounts[0]!.Id as string;
    const sys = await systemCtx(w.handle.db, w.owner.now);
    const e = await caught(withTokens(sys, id, async () => 1));
    expect(e?.code).toBe('TOKEN_REVOKED');
    noToken({ m: e?.message, h: e?.hint, d: e?.details });
    let r = await raw(id);
    expect(r.status).toBe('Needs attention');
    expect(r.last_error).toBeTruthy();
    noToken(r.last_error);
    expect(r.token_ciphertext).toMatch(/^v1:/); // kept: a reconnect replaces it
    expect(await code(withTokens(plus(sys, 2 * 3_600_000), id, async () => 1))).toBe('TOKEN_REVOKED');
    const notes = () => rows(w.handle.db, sql`select * from "notification" where "target_id" = ${id} and "user_id" = ${w.owner.actor.userId}`);
    expect(await notes()).toHaveLength(1);
    noToken(await notes());
    expect(await code(withTokens(plus(sys, DAY), id, async () => 1))).toBe('TOKEN_REVOKED');
    expect(await notes()).toHaveLength(2);
    // An adapter call refused mid-way counts the same.
    const ok = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'))] });
    const id2 = ok.accounts[0]!.Id as string;
    const { OpsError } = await import('../src/platform/errors');
    expect(await code(withTokens(sys, id2, async () => { throw new OpsError('TOKEN_REVOKED', 'Google refused.'); }))).toBe('TOKEN_REVOKED');
    r = await raw(id2);
    expect(r.status).toBe('Needs attention');
    expect(await tokenHits()).toEqual([]);
  });

  it('a refresh that fails without a refusal (5xx or thrown) keeps the account and leaks nothing', async () => {
    const soon = new Date(w.owner.now.getTime() + MIN).toISOString();
    const { accounts } = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'))], tokens: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: soon } });
    const id = accounts[0]!.Id as string;
    const before = await raw(id);
    const { OpsError } = await import('../src/platform/errors');
    const failing = (err: (t: Tokens) => unknown): AdAdapter => ({ ...fakeAdAdapter('Google'), async refresh(t) { throw err(t); } });
    for (const err of [
      (t: Tokens) => new OpsError('UNAVAILABLE', `Google answered 503 for ${t.refreshToken}`, undefined, { body: t.accessToken }),
      (t: Tokens) => new Error(`socket hang up refreshing ${t.accessToken} ${t.refreshToken}`),
      () => new OpsError('RATE_LIMITED', 'Google answered 429.'),
    ]) {
      setAdAdapter('Google', failing(err));
      const sys = await systemCtx(w.handle.db, w.owner.now);
      const e = await caught(withTokens(sys, id, async () => 1));
      expect(e).toBeTruthy();
      expect(e?.code).not.toBe('TOKEN_REVOKED');
      noToken({ m: e?.message, h: e?.hint, d: e?.details, s: String(e) });
      const r = await raw(id);
      expect(r.status).toBe('Connected'); // a transient failure is not a refusal
      expect(r.token_ciphertext).toBe(before.token_ciphertext);
    }
    expect(await rows(w.handle.db, sql`select 1 from "notification" where "target_id" = ${id}`)).toHaveLength(0);
    expect(await tokenHits()).toEqual([]);
  });

  it('parks a 2 KB Google token server-side behind a short cookie', async () => {
    const big = `ya29.a0${'Zq8Wv3Kp1L'.repeat(205)}`.slice(0, 2048);
    expect(big).toHaveLength(2048);
    const ids = [uniq('g'), uniq('g')];
    fake('Google', { accounts: ids.map((x) => acct(x)), tokens: { accessToken: big, refreshToken: REFRESH, expiresAt: '2027-01-10T00:00:00.000Z', scope: 'adwords datamanager' } });
    const s = await startConnect(w.owner, 'Google');
    const res = await callbackResponse(new Request(`http://localhost/api/ads/google/callback?code=big&state=${encodeURIComponent(stateOf(s.url))}`), 'google', async () => w.owner);
    const cookie = res.headers.get('set-cookie') ?? '';
    expect(cookie.length).toBeLessThan(200);
    const pendingId = decodeURIComponent(/ops_ads_pending=([^;]+)/.exec(cookie)![1]!);
    expect(res.headers.get('location')).not.toContain(pendingId);
    expect(await tokenHits([big, pendingId])).toEqual([]);
    // Expires at 30 minutes, belongs to its user, and is single use.
    expect(await code(chooseAccounts(plus(w.owner, 30 * MIN), pendingId, ids))).toBe('UNAUTHENTICATED');
    expect(await code(chooseAccounts(marketing, pendingId, ids))).toBe('UNAUTHENTICATED');
    const rowsOut = await chooseAccounts(plus(w.owner, 29 * MIN), pendingId, ids);
    expect(rowsOut).toHaveLength(2);
    const r = await raw(rowsOut[0]!.Id as string);
    expect(JSON.parse(decryptSecret(r.token_ciphertext)).accessToken).toBe(`${big}-big`);
    expect(await code(chooseAccounts(w.owner, pendingId, ids))).toBe('UNAUTHENTICATED');
    // Used rows keep no ciphertext.
    const left = await rows<{ s: string }>(w.handle.db, sql`select "summary_hash" as "s" from "confirmation_token" where "tool" = 'ads.pending' and "used_at" is not null`);
    expect(left.every((x) => x.s === 'used')).toBe(true);
    expect(await tokenHits([big])).toEqual([]);
  });

  it('an error that carries a token is replaced before it leaves', async () => {
    const { accounts } = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'))] });
    const e = await caught(withTokens(w.owner, accounts[0]!.Id as string, async (t) => { throw new Error(`boom ${t.accessToken}`); }));
    expect(e).toBeTruthy();
    noToken({ m: e?.message, s: String(e) });
  });

  it('Meta and LinkedIn tokens expiring within 7 days set Needs attention', async () => {
    const in3 = new Date(w.owner.now.getTime() + 3 * DAY).toISOString();
    const m = await connect(w.owner, 'Meta', { accounts: [acct(uniq('m'))], tokens: { accessToken: META_ACCESS, expiresAt: in3 } });
    expect(m.accounts[0]).toMatchObject({ Status: 'Needs attention' });
    expect(String(m.accounts[0]!.LastError)).toContain('Reconnect before 2026-11-15');
    const in30 = new Date(w.owner.now.getTime() + 30 * DAY).toISOString();
    const m2 = await connect(w.owner, 'Meta', { accounts: [acct(uniq('m'))], tokens: { accessToken: META_ACCESS, expiresAt: in30 } });
    expect(m2.accounts[0]).toMatchObject({ Status: 'Connected' });
    // Becomes Needs attention when used inside the 7 days.
    await withTokens(plus(w.owner, 25 * DAY), m2.accounts[0]!.Id as string, async () => 1);
    expect((await raw(m2.accounts[0]!.Id as string)).status).toBe('Needs attention');
    const l = await connect(w.owner, 'LinkedIn', {
      accounts: [acct(uniq('l'))], tokens: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: in30, refreshExpiresAt: in3 },
    });
    expect(l.accounts[0]).toMatchObject({ Status: 'Needs attention' });
    // Google tokens are not subject to it.
    const g = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'))], tokens: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: in3 } });
    expect(g.accounts[0]).toMatchObject({ Status: 'Connected' });
  });

  it('a cancelled or failed reconnect keeps the old token', async () => {
    const ext = uniq('g');
    const first = await connect(w.owner, 'Google', { accounts: [acct(ext)] });
    const id = first.accounts[0]!.Id as string;
    const before = (await raw(id)).token_ciphertext;
    // Consent cancelled at the platform.
    const { url } = await startConnect(w.owner, 'Google');
    const res = await callbackResponse(new Request(`http://localhost/api/ads/google/callback?error=access_denied&state=${encodeURIComponent(stateOf(url))}`), 'google', async () => w.owner);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('cancelled');
    // The code exchange fails.
    const broken: AdAdapter = { ...fakeAdAdapter('Google', { accounts: [acct(ext)] }), async exchangeCode() { throw new Error(`exchange failed for ${ACCESS}`); } };
    setAdAdapter('Google', broken);
    const s2 = await startConnect(w.owner, 'Google');
    const e = await caught(finishConnect(w.handle.db, { platform: 'Google', code: 'x', state: stateOf(s2.url), now: w.owner.now }));
    expect(e).toBeTruthy();
    noToken({ m: e?.message });
    // Consent finished but no account chosen.
    fake('Google', { accounts: [acct(ext)], tokens: { accessToken: `${ACCESS}NEW`, refreshToken: REFRESH, expiresAt: '2027-01-10T00:00:00.000Z' } });
    const s3 = await startConnect(w.owner, 'Google');
    await finishConnect(w.handle.db, { platform: 'Google', code: 'y', state: stateOf(s3.url), now: w.owner.now });
    expect((await raw(id)).token_ciphertext).toBe(before);
  });

  it('the callback route connects a single account and parks several behind a cookie', async () => {
    const ext = uniq('g');
    fake('Google', { accounts: [acct(ext)] });
    const start = await startResponse(new Request('http://localhost/api/ads/google/start'), 'google', async () => w.owner);
    expect(start.status).toBe(302);
    const state = stateOf(start.headers.get('location')!);
    const res = await callbackResponse(new Request(`http://localhost/api/ads/google/callback?code=abc&state=${encodeURIComponent(state)}`), 'google', async () => w.owner);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('connected');
    const [row] = await rows(w.handle.db, sql`select "status" from "ad_account" where "external_account_id" = ${ext}`);
    expect(row?.status).toBe('Connected');

    const pair = [uniq('g'), uniq('g')];
    fake('Google', { accounts: pair.map((x) => acct(x)) });
    const s2 = await startConnect(w.owner, 'Google');
    const many = await callbackResponse(new Request(`http://localhost/api/ads/google/callback?code=abc&state=${encodeURIComponent(stateOf(s2.url))}`), 'google', async () => w.owner);
    expect(many.status).toBe(302);
    expect(many.headers.get('location')).toContain('choose');
    const cookie = many.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`${ADS_PENDING_COOKIE}=`);
    expect(cookie.toLowerCase()).toContain('httponly');
    const pendingId = decodeURIComponent(/ops_ads_pending=([^;]+)/.exec(cookie)![1]!);
    expect(pendingId).toMatch(/^apd_[A-Za-z0-9_-]{32}$/); // a random id only: the sealed tokens stay server-side
    for (const u of [many.headers.get('location')!, s2.url, start.headers.get('location')!]) {
      expect(u).not.toContain(pendingId);
      expect(decodeURIComponent(u)).not.toContain(pendingId);
      expect(u).not.toContain('v1:');
    }
    // The parked rows hold no plain token and do not hold the id itself.
    expect(await tokenHits([pendingId, ...NEEDLES])).toEqual([]);
    // The choice screen redeems the cookie's id once.
    const chosen = await chooseAccounts(w.owner, pendingId, pair);
    expect(chosen.map((r) => r.ExternalAccountId)).toEqual(pair);
    expect(await code(chooseAccounts(w.owner, pendingId, pair))).toBe('UNAUTHENTICATED');

    expect((await startResponse(new Request('http://localhost/api/ads/tiktok/start'), 'tiktok', async () => w.owner)).status).toBe(404);
    const denied = await startResponse(new Request('http://localhost/api/ads/google/start'), 'google', async () => sales);
    expect(denied.status).toBe(403);
    noToken(await many.text());
  });

  it('disconnect wipes the ciphertext and keeps spend', async () => {
    const { accounts } = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'))] });
    const id = accounts[0]!.Id as string;
    await importSpend(w.owner, id);
    const count = async () => Number((await rows<{ c: string }>(w.handle.db, sql`select count(*) as "c" from "ad_spend_daily" where "ad_account_id" = ${id}`))[0]!.c);
    const spend = await count();
    expect(spend).toBeGreaterThan(0);
    expect(await code(disconnect(sales, id))).toBe('PERMISSION_DENIED');
    await setConversionSettings(w.owner, id, { enabled: true });
    const row = await disconnect(marketing, id);
    expect(row).toMatchObject({ Status: 'Disconnected', ConversionsEnabled: false });
    const r = await raw(id);
    expect(r.token_ciphertext).toBeNull();
    expect(await count()).toBe(spend);
    expect(await code(withTokens(w.owner, id, async () => 1))).toBe('UNAVAILABLE');
    expect(await code(importSpend(w.owner, id))).toBe('UNAVAILABLE');
    expect(await tokenHits()).toEqual([]);
  });
});

const day = (d: string, k: number) => new Date(Date.parse(`${d}T00:00:00Z`) + k * DAY).toISOString().slice(0, 10);
const spendRow = (over: Partial<SpendRow> & { date: string }): SpendRow => ({
  level: 'Campaign', externalId: 'c1', campaignExternalId: 'c1', name: 'Campaign one', currency: 'USD', costMicros: 10_000_000, impressions: 100, clicks: 5, conversions: 1, ...over,
});

describe('spend import', () => {
  it('first import covers 90 days through yesterday in the account time zone; a re-run changes nothing', async () => {
    const spend = Array.from({ length: 110 }, (_, k) => spendRow({ date: day('2026-08-01', k), costMicros: 1_000_000 * (k + 1) }));
    const { accounts, adapter } = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'))], spend });
    const id = accounts[0]!.Id as string;
    const first = await importSpend(w.owner, id);
    const fetch1 = adapter.calls.find((c) => c.method === 'fetchSpend')!;
    expect(fetch1.args.slice(2)).toEqual(['2026-08-14', '2026-11-11']);
    expect(first.upserted).toBe(90);
    expect(first.entities).toBe(1);
    const r = await raw(id);
    expect(r.last_import_date).toBeTruthy();
    const snapshot = await rows(w.handle.db, sql`select * from "ad_spend_daily" where "ad_account_id" = ${id} order by "date"`);
    expect(snapshot).toHaveLength(90);
    const second = await importSpend(plus(w.owner, 3_600_000), id);
    const fetch2 = adapter.calls.filter((c) => c.method === 'fetchSpend')[1]!;
    expect(fetch2.args.slice(2)).toEqual(['2026-11-05', '2026-11-11']);
    expect(second).toEqual({ upserted: 0, entities: 0 });
    expect(await rows(w.handle.db, sql`select * from "ad_spend_daily" where "ad_account_id" = ${id} order by "date"`)).toEqual(snapshot);
  });

  it('uses the account time zone for yesterday', async () => {
    const { accounts, adapter } = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'), { timeZone: 'Pacific/Auckland' })] });
    await importSpend(w.owner, accounts[0]!.Id as string); // 2026-11-12T15:00Z is 2026-11-13 04:00 in Auckland
    expect(adapter.calls.find((c) => c.method === 'fetchSpend')!.args.slice(2)).toEqual(['2026-08-15', '2026-11-12']);
  });

  it('upserts on the unique key; a restated day updates in place; rounds half-even; caps names', async () => {
    const ext = uniq('g');
    const long = 'N'.repeat(600);
    const seed: SpendRow[] = [
      spendRow({ date: '2026-11-09', costMicros: 12_345_000 }), // 1234.5 cents → 1234
      spendRow({ date: '2026-11-10', costMicros: 12_355_000 }), // 1235.5 cents → 1236
      spendRow({ date: '2026-11-10', level: 'Ad', externalId: 'ad1', parentExternalId: 'ag1', name: long, costMicros: 1_000_000, conversions: 1.5 }),
    ];
    const { accounts } = await connect(w.owner, 'Google', { accounts: [acct(ext)], spend: seed });
    const id = accounts[0]!.Id as string;
    const res = await importSpend(w.owner, id);
    expect(res).toEqual({ upserted: 3, entities: 2 });
    const spend = () => rows(w.handle.db, sql`select "id", "level", "entity_external_id", to_char("date", 'YYYY-MM-DD') as "date", "cost", "platform_conversions" from "ad_spend_daily" where "ad_account_id" = ${id} order by "date", "level"`);
    const s1 = await spend();
    expect(s1.map((r) => [r.date, r.level, r.cost])).toEqual([['2026-11-09', 'Campaign', 1234], ['2026-11-10', 'Ad', 100], ['2026-11-10', 'Campaign', 1236]]);
    expect(s1.find((r) => r.level === 'Ad')!.platform_conversions).toBe(150);
    const [ad] = await rows(w.handle.db, sql`select "name", "parent_external_id" from "ad_entity" where "ad_account_id" = ${id} and "level" = 'Ad'`);
    expect(ad!.name).toHaveLength(256);
    expect(ad!.parent_external_id).toBe('ag1');
    // Restated: the platform changes 2026-11-10.
    fake('Google', { accounts: [acct(ext)], spend: [seed[0]!, { ...seed[1]!, costMicros: 20_000_000 }, seed[2]!] });
    const again = await importSpend(plus(w.owner, DAY), id, { from: '2026-11-01', to: '2026-11-11' });
    expect(again.upserted).toBe(1);
    const s2 = await spend();
    expect(s2).toHaveLength(3);
    const restated = s2.find((r) => r.date === '2026-11-10' && r.level === 'Campaign')!;
    expect(restated.cost).toBe(2000);
    expect(restated.id).toBe(s1.find((r) => r.date === '2026-11-10' && r.level === 'Campaign')!.id);
    expect(await code(importSpend(sales, id))).toBe('PERMISSION_DENIED');
    expect(await code(importSpend(w.owner, id, { from: '2026-11-11', to: '2026-11-01' }))).toBe('VALIDATION');
  });

  it('imports 90 days of 200 ads', async () => {
    const spend: SpendRow[] = [];
    for (let d = 0; d < 90; d++) {
      const date = day('2026-08-14', d);
      for (let c = 0; c < 4; c++) spend.push(spendRow({ date, externalId: `cmp${c}`, campaignExternalId: `cmp${c}`, name: `Big campaign ${c}`, costMicros: 50_000_000 }));
      for (let a = 0; a < 200; a++) {
        spend.push(spendRow({ date, level: 'Ad', externalId: `ad${a}`, parentExternalId: `ag${a % 20}`, campaignExternalId: `cmp${a % 4}`, name: `Ad ${a}`, costMicros: 1_000_000 + a }));
      }
    }
    const { accounts } = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'))], spend });
    const id = accounts[0]!.Id as string;
    const res = await importSpend(w.owner, id);
    expect(res).toEqual({ upserted: 90 * 204, entities: 204 });
    expect(await importSpend(plus(w.owner, 3_600_000), id)).toEqual({ upserted: 0, entities: 0 });
  }, 120_000);

  it('flags accounts whose currency is not USD', async () => {
    const { accounts } = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'), { currency: 'EUR' })], spend: [spendRow({ date: '2026-11-11', externalId: 'eur1', campaignExternalId: 'eur1', name: uniq('Euro campaign'), currency: 'EUR' })] });
    await importSpend(w.owner, accounts[0]!.Id as string);
    const out = await spendByCampaign(w.owner, { from: '2026-11-11', to: '2026-11-11' });
    const unmapped = out.find((r) => r.CampaignId === null)!;
    expect(unmapped.NonUsd).toBe(true);
    expect(await code(spendByCampaign(sales, { from: '2026-11-11', to: '2026-11-11' }))).toBe('PERMISSION_DENIED');
  });
});

describe('campaign mapping', () => {
  it('maps by utm_campaign, then exact name; manual wins and survives re-import', async () => {
    const tag = uniq('m').replace(/\W/g, '');
    const spring = await createCampaign(w.owner, { name: `Spring ${tag}` });
    const brand = await createCampaign(w.owner, { name: `Brand ${tag}` });
    const other = await createCampaign(w.owner, { name: `Other ${tag}` });
    const date = '2026-11-11';
    const seed: SpendRow[] = [
      spendRow({ date, externalId: 'u1', campaignExternalId: 'u1', name: String(spring.UtmCampaign), costMicros: 10_000_000 }),
      { ...spendRow({ date, externalId: 'u2', campaignExternalId: 'u2', name: 'Tracking template campaign', costMicros: 5_000_000 }), utmCampaign: String(spring.UtmCampaign) } as SpendRow,
      spendRow({ date, externalId: 'n1', campaignExternalId: 'n1', name: `Brand ${tag}`, costMicros: 20_000_000 }),
      spendRow({ date, externalId: 'x1', campaignExternalId: 'x1', name: `Nothing ${tag}`, costMicros: 1_000_000 }),
    ];
    const ext = uniq('g');
    const { accounts } = await connect(w.owner, 'Google', { accounts: [acct(ext)], spend: seed });
    const id = accounts[0]!.Id as string;
    await importSpend(w.owner, id);
    const ents = async () => Object.fromEntries((await rows(w.handle.db, sql`select "id", "external_id", "campaign_id", "mapped_by" from "ad_entity" where "ad_account_id" = ${id}`)).map((r) => [r.external_id, r]));
    let e = await ents();
    expect(e.u1).toMatchObject({ campaign_id: spring.Id, mapped_by: 'Utm' });
    expect(e.u2).toMatchObject({ campaign_id: spring.Id, mapped_by: 'Utm' });
    expect(e.n1).toMatchObject({ campaign_id: brand.Id, mapped_by: 'Name' });
    expect(e.x1).toMatchObject({ campaign_id: null, mapped_by: null });

    expect(await code(mapCampaign(sales, e.n1.id, other.Id as string))).toBe('PERMISSION_DENIED');
    const mapped = await mapCampaign(marketing, e.n1.id, other.Id as string);
    expect(mapped).toMatchObject({ CampaignId: other.Id, MappedBy: 'Manual' });
    await mapCampaign(marketing, e.x1.id, brand.Id as string);
    // Re-import with a restated day: manual mappings stay.
    fake('Google', { accounts: [acct(ext)], spend: seed.map((r) => ({ ...r, costMicros: r.costMicros + 1_000_000 })) });
    await importSpend(plus(w.owner, DAY), id);
    e = await ents();
    expect(e.n1).toMatchObject({ campaign_id: other.Id, mapped_by: 'Manual' });
    expect(e.x1).toMatchObject({ campaign_id: brand.Id, mapped_by: 'Manual' });
    // Unmapping by hand is kept too.
    await mapCampaign(marketing, e.u1.id, null);
    await importSpend(plus(w.owner, 2 * DAY), id);
    e = await ents();
    expect(e.u1).toMatchObject({ campaign_id: null, mapped_by: 'Manual' });

    const out = await spendByCampaign(marketing, { from: date, to: date });
    const by = (cid: unknown) => out.find((r) => r.CampaignId === cid);
    expect(by(spring.Id)!.Cost).toBe(600); // u2 only: 5 + 1 dollars
    expect(by(other.Id)!.Cost).toBe(2100);
    expect(by(brand.Id)!.Cost).toBe(200);
    expect(by(spring.Id)!.NonUsd).toBe(false);
  });

  it('maps campaigns only', async () => {
    const { accounts } = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'))], spend: [spendRow({ date: '2026-11-11', level: 'Ad', externalId: 'adx', campaignExternalId: 'cx' })] });
    await importSpend(w.owner, accounts[0]!.Id as string);
    const [ad] = await rows(w.handle.db, sql`select "id" from "ad_entity" where "ad_account_id" = ${accounts[0]!.Id as string} and "level" = 'Ad'`);
    const c = await createCampaign(w.owner, { name: uniq('Ad level') });
    expect(await code(mapCampaign(w.owner, ad!.id, c.Id as string))).toBe('VALIDATION');
  });
});

describe('conversion settings', () => {
  it('needs ads.sendConversions to enable, leave dry run or send value', async () => {
    const { accounts } = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'))] });
    const id = accounts[0]!.Id as string;
    const map = { won: { action: 'customers/1/conversionActions/2' } };
    expect(await setConversionSettings(marketing, id, { map, dryRun: true })).toMatchObject({ ConversionMap: map, ConversionsDryRun: true, ConversionsEnabled: false });
    expect(await code(setConversionSettings(marketing, id, { enabled: true }))).toBe('PERMISSION_DENIED');
    expect(await code(setConversionSettings(marketing, id, { dryRun: false }))).toBe('PERMISSION_DENIED');
    expect(await code(setConversionSettings(marketing, id, { map: { won: { action: 'a', sendValue: true } } }))).toBe('PERMISSION_DENIED');
    expect(await code(setConversionSettings(marketing, id, { map: { won: { action: '' } } }))).toBe('VALIDATION');
    expect(await code(setConversionSettings(sales, id, { dryRun: true }))).toBe('PERMISSION_DENIED');
    expect(await setConversionSettings(w.owner, id, { enabled: true, dryRun: false, map: { won: { action: 'a', sendValue: true } } }))
      .toMatchObject({ ConversionsEnabled: true, ConversionsDryRun: false });
    // Turning things off needs only ads.connect.
    expect(await setConversionSettings(marketing, id, { enabled: false, dryRun: true })).toMatchObject({ ConversionsEnabled: false, ConversionsDryRun: true });
  });
});

describe('import job', () => {
  it('runs daily at 07:00 UTC for connected accounts; a refusal is recorded, not retried', async () => {
    fake('Google'); // registered by the first test; keep a configured platform present
    registerImportJob();
    const good = await connect(w.owner, 'Google', { accounts: [acct(uniq('g'))] });
    const goodId = good.accounts[0]!.Id as string;
    const soon = new Date(w.owner.now.getTime() + MIN).toISOString();
    const bad = await connect(w.owner, 'Meta', { accounts: [acct(uniq('m'))], tokens: { accessToken: META_ACCESS, expiresAt: soon }, revoked: true });
    const badId = bad.accounts[0]!.Id as string;
    setAdAdapter('Google', good.adapter);
    setAdAdapter('Meta', bad.adapter);
    await tick(w.handle.db, { now: new Date('2026-11-13T05:10:00Z') });
    expect((await raw(goodId)).last_import_at).toBeNull();
    for (let i = 0; i < 3; i++) await tick(w.handle.db, { now: new Date('2026-11-13T07:10:00Z') });
    expect((await raw(goodId)).last_import_at).not.toBeNull();
    expect((await raw(badId)).status).toBe('Needs attention');
    const jobs = await rows(w.handle.db, sql`select "status" from "job" where "kind" = 'ads.import' and "payload"->>'accountId' = ${badId}`);
    expect(jobs.map((j) => j.status)).toEqual(['Done']);
    expect(await tokenHits()).toEqual([]);
  });
});
