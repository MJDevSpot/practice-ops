/** Package 6.SF1: fixes for the 6.SR1 security review findings (docs/build/reports/security-review.md). No network. */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The cookie-authenticated API routes import through the "@/" alias; screenCtx is counted so a refusal can be shown to
// happen before anyone is signed in.
let sessions = 0;
vi.mock('@/auth/session', () => ({ screenCtx: async () => { sessions += 1; return w.owner; } }));
vi.mock('@/services', async () => import('../src/services'));
vi.mock('@/platform/collab/http', async () => import('../src/platform/collab/http'));
vi.mock('@/crm/twenty-upload', async () => import('../src/crm/twenty-upload'));
vi.mock('@/auth/origin', async () => import('../src/auth/origin'));

import { POST as filesPost } from '../src/app/api/files/route';
import { POST as importPost } from '../src/app/api/crm/import/route';
import { POST as twentyPost } from '../src/app/api/crm/import-twenty/route';
import { bookPost, pageGet } from '../src/app/p/b/handlers';
import { GET as bookingPageGet } from '../src/app/p/b/[slug]/route';
import { GET as linkGet } from '../src/app/p/l/[code]/route';
import { GET as clickGet } from '../src/app/p/mkt/c/[token]/route';
import { explainRun } from '../src/automation/engine';
import { rows, type Row } from '../src/db/client';
import { createGoogleProvider, finishConnect, setMailboxProvider, startConnect, type GoogleFetch } from '../src/integrations/mailbox';
import { fakeTextProvider } from '../src/integrations/twilio';
import { renderToken, setBotVerifier } from '../src/integrations/turnstile';
import { book, cancelBooking, saveBookingPage } from '../src/marketing/booking';
import { checkVersion } from '../src/marketing/checks';
import { receiveInbound } from '../src/marketing/sms-inbound';
import { handleEvents } from '../src/marketing/web-events';
import { MARKETING_TOOLS } from '../src/mcp/marketing-tools';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, get, update } from '../src/platform/records';
import { keyedHash } from '../src/public/tokens';
import { addUser, world, type World } from './helpers';

const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
const env = { ...process.env };

let w: World;
let ctx: Ctx;
let marta: Ctx;
let sam: Ctx;
let n = 0;

/** Wednesday 28 October 2026, 10:00 in Chicago. */
const NOW = new Date('2026-10-28T15:00:00Z');
const LINKS = 'https://ops.example.test';
const ENV = {
  GOOGLE_OAUTH_CLIENT_ID: 'fixture-client.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-client-secret',
  OPS_BASE_URL: LINKS, MKT_SANDBOX_INBOX: 'sandbox@example.test',
};

// ── Google-shaped fake transport (token, freeBusy, events insert) ─────────────────────────────────────
const FULL_SCOPE = 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly '
  + 'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/calendar.events';
let issued = 0;
const gcalls: { method: string; path: string }[] = [];
const gjson = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const googleFetch: GoogleFetch = async (input, init) => {
  const url = new URL(input);
  gcalls.push({ method: init.method, path: url.pathname });
  if (url.host === 'oauth2.googleapis.com' && url.pathname === '/token') {
    issued += 1;
    const claims = { iss: 'https://accounts.google.com', email: 'host@example.test', email_verified: true };
    return gjson(200, {
      access_token: `ya29.a0AfB_byC${String(issued).padStart(4, '0')}${'x7Kq2Lm9'.repeat(30)}`, expires_in: 3599,
      refresh_token: `1//0g${String(issued).padStart(4, '0')}${'Zr8Tn3Wq'.repeat(14)}`, scope: FULL_SCOPE, token_type: 'Bearer',
      id_token: `eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.c2ln`,
    });
  }
  if (url.pathname === '/calendar/v3/freeBusy') {
    const req = JSON.parse(init.body ?? '{}') as { timeMin: string; timeMax: string };
    return gjson(200, { kind: 'calendar#freeBusy', timeMin: req.timeMin, timeMax: req.timeMax, calendars: { primary: { busy: [] } } });
  }
  if (url.pathname === '/calendar/v3/calendars/primary/events' && init.method === 'POST') {
    const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
    return gjson(200, { kind: 'calendar#event', id: body.id, status: 'confirmed', start: body.start, end: body.end, htmlLink: 'https://www.google.com/calendar/event?eid=x' });
  }
  if (init.method === 'DELETE') return gjson(204, undefined);
  throw new Error(`unexpected request ${init.method} ${input}`);
};
const inserts = () => gcalls.filter((c) => c.method === 'POST' && c.path.endsWith('/events')).length;

let connId = '';
beforeAll(async () => {
  w = await world(NOW.toISOString());
  ctx = w.owner;
  marta = (await addUser(w, 'Marta', 'Marketing')).ctx;
  sam = (await addUser(w, 'Sam', 'Sales')).ctx;
  for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
  setMailboxProvider(createGoogleProvider({ fetch: googleFetch, now: () => NOW }));
  const state = new URL(await startConnect(ctx)).searchParams.get('state')!;
  connId = (await finishConnect(ctx, { code: 'fixture-code', state })).Id as string;
}, 180_000); // a migrated PGlite world can take over a minute on a busy machine
beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
  setMailboxProvider(createGoogleProvider({ fetch: googleFetch, now: () => NOW }));
  setBotVerifier(null);
  gcalls.length = 0;
});
afterEach(() => { process.env = { ...env }; setBotVerifier(null); });
afterAll(() => setMailboxProvider(null));

// ── SR-1: pre-send link check ──────────────────────────────────────────────────────────────────────────

type Lookup = (host: string) => Promise<string[]>;
interface Call { url: string; method: string; redirect: string }

async function opsVersion(links: string[]): Promise<string> {
  n += 1;
  const html = `<html><body><p>Your receipt ${n}.</p>${links.map((l, i) => `<a href="${l}">link ${i}</a>`).join('')}</body></html>`;
  const email = await create(ctx, 'Email', { Name: `SF1 check ${n}`, Kind: 'Plain', Class: 'Operational', Subject: `Receipt ${n}` }, SYS);
  const version = await create(ctx, 'EmailVersion', { Name: `v${n}`, EmailId: email.Id, VersionNumber: 1, Document: {}, Subject: `Receipt ${n}`, Html: html, Text: 'Receipt' }, SYS);
  await update(ctx, 'Email', email.Id as string, { CurrentVersionId: version.Id }, SYS);
  return version.Id as string;
}

/** A fetch spy: `routes` maps a URL to a status and optional Location; anything else answers 200. */
function spy(routes: Record<string, { status: number; location?: string }> = {}): { f: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: String(init?.method), redirect: String(init?.redirect) });
    const r = routes[String(url)];
    if (!r) return new Response(null, { status: 200 });
    return new Response(null, { status: r.status, headers: r.location ? { location: r.location } : {} });
  }) as unknown as typeof fetch;
  return { f, calls };
}

const PUBLIC = '93.184.216.34';
const lookupOf = (table: Record<string, string[]>): Lookup => async (host) => table[host] ?? [PUBLIC];

describe('SR-1: the pre-send link check refuses private targets at every hop', () => {
  it('makes no request to loopback, private, link-local, CGNAT, metadata, localhost or privately-resolving hosts', async () => {
    const lookup = lookupOf({ 'internal.test': ['10.0.0.5'], 'mixed.test': [PUBLIC, '192.168.1.20'], 'v6.test': ['fd00::1'] });
    const bad = ['http://127.0.0.1/x', 'http://169.254.169.254/latest/meta-data/', 'https://internal.test/', 'http://[::1]/',
      'http://100.64.0.9/', 'https://localhost/admin', 'https://mixed.test/', 'https://v6.test/', 'http://172.16.0.1/', 'http://0.0.0.0/',
      'http://[::ffff:127.0.0.1]/', 'https://public.test:8443/'];
    const { f, calls } = spy();
    const versionId = await opsVersion(bad);
    const r = await checkVersion(ctx, versionId, { fetch: f, lookup });
    expect(calls).toEqual([]);
    const notChecked = r.filter((x) => x.code === 'link_not_checked');
    expect(notChecked).toHaveLength(bad.length);
    expect(notChecked.every((x) => x.level === 'warning' && /not checked: private address/.test(x.message))).toBe(true);
    expect(r.some((x) => x.code === 'broken_link')).toBe(false);
    expect(JSON.stringify(r)).not.toMatch(/status \d/);
    const stored = (await get(ctx, 'EmailVersion', versionId)).CheckResults as { code: string; message: string }[];
    expect(stored.filter((x) => x.code === 'link_not_checked')).toHaveLength(bad.length);
    expect(JSON.stringify(stored)).not.toMatch(/returned status|could not be reached/);
  });

  it('never follows a redirect to a private address and stores no status for it', async () => {
    const lookup = lookupOf({ 'sneaky.test': ['10.1.2.3'] });
    const { f, calls } = spy({
      'https://bounce.test/a': { status: 302, location: 'http://127.0.0.1:8080/admin' },
      'https://bounce.test/b': { status: 301, location: 'https://sneaky.test/x' },
      'https://bounce.test/c': { status: 307, location: 'file:///etc/passwd' },
    });
    const versionId = await opsVersion(['https://bounce.test/a', 'https://bounce.test/b', 'https://bounce.test/c']);
    const r = await checkVersion(ctx, versionId, { fetch: f, lookup });
    expect(calls.every((c) => c.url.startsWith('https://bounce.test/'))).toBe(true);
    expect(calls.every((c) => c.redirect === 'manual')).toBe(true);
    const notChecked = r.filter((x) => x.code === 'link_not_checked');
    expect(notChecked).toHaveLength(3);
    expect(notChecked.every((x) => x.level === 'warning')).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/status \d/);
  });

  it('follows public redirects itself and gives up after three hops', async () => {
    const { f, calls } = spy({
      'https://hop.test/1': { status: 301, location: '/2' },
      'https://hop.test/2': { status: 302, location: 'https://hop.test/3' },
      'https://hop.test/3': { status: 302, location: 'https://hop.test/4' },
      'https://loop.test/x': { status: 302, location: 'https://loop.test/x' },
    });
    const ok = await checkVersion(ctx, await opsVersion(['https://hop.test/1']), { fetch: f, lookup: lookupOf({}) });
    expect(ok.filter((x) => x.code === 'broken_link' || x.code === 'link_not_checked')).toEqual([]);
    expect(calls.map((c) => c.url)).toEqual(['https://hop.test/1', 'https://hop.test/2', 'https://hop.test/3', 'https://hop.test/4']);

    calls.length = 0;
    const looped = await checkVersion(ctx, await opsVersion(['https://loop.test/x']), { fetch: f, lookup: lookupOf({}) });
    expect(looped.filter((x) => x.code === 'broken_link')).toHaveLength(1);
    // HEAD and then GET, each at most the first request plus three redirects.
    expect(calls.filter((c) => c.method === 'HEAD').length).toBeLessThanOrEqual(4);
    expect(calls.filter((c) => c.method === 'GET').length).toBeLessThanOrEqual(4);
  });

  it('a host that cannot be resolved is reported as unreachable without a request', async () => {
    const { f, calls } = spy();
    const lookup: Lookup = async (host) => { if (host === 'nx.test') throw new Error('ENOTFOUND'); return [PUBLIC]; };
    const r = await checkVersion(ctx, await opsVersion(['https://nx.test/']), { fetch: f, lookup });
    expect(calls).toEqual([]);
    expect(r.filter((x) => x.code === 'broken_link')).toHaveLength(1);
  });

  it('needs marketing.edit: a view-only user is refused, an editor may run it', async () => {
    const versionId = await opsVersion(['https://fine.test/']);
    const { f } = spy();
    expect(await code(checkVersion(sam, versionId, { fetch: f, lookup: lookupOf({}) }))).toBe('PERMISSION_DENIED');
    expect(await code(checkVersion(marta, versionId, { fetch: f, lookup: lookupOf({}) }))).toBe('OK');
  });

  it('the check_email MCP tool is write-kind (it stores results)', () => {
    expect(MARKETING_TOOLS.find((t) => t.name === 'check_email')?.kind).toBe('write');
  });
});

// ── SR-2: public booking without Turnstile ─────────────────────────────────────────────────────────────

const WINDOWS = [1, 2, 3, 4, 5].map((day) => ({ day, startMinute: 540, endMinute: 1020 }));
async function livePage(): Promise<Row> {
  n += 1;
  return saveBookingPage(ctx, {
    name: `SF1 call ${n}`, slug: `sf1-call-${n}`, mailboxConnectionId: connId, DurationMinutes: 30, BufferMinutes: 0, MinNoticeMinutes: 60,
    MaxDaysAhead: 30, Availability: { timeZone: 'America/Chicago', windows: WINDOWS }, Location: 'Meet', Questions: [], Status: 'Live',
  });
}
const addr = () => `booker${++n}@prospect.example`;
const ck = () => randomBytes(12).toString('base64url');
const ipOf = () => `203.0.113.${(++n % 250) + 1}`;
const rendered = (msAgo = 10_000) => renderToken(new Date(NOW.getTime() - msAgo));
type BookInput = Parameters<typeof book>[2];
const input = (startAt: string, over: Partial<BookInput> = {}): BookInput =>
  ({ startAt, timeZone: 'UTC', name: 'Rae Booker', email: addr(), clientKey: ck(), ip: ipOf(), now: NOW, ...over });
/** A form post to /p/b/<slug>/book through the handler, as the hosted page sends it. */
function post(slug: string, fields: Record<string, string>, ip: string): Promise<Response> {
  const body = new URLSearchParams({ timeZone: 'America/Chicago', name: 'Robin Booker', clientKey: ck(), ...fields });
  return bookPost(new Request(`${LINKS}/p/b/${slug}/book`, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } }),
    { db: ctx.db, ip, now: NOW }) as Promise<Response>;
}
const bookingsOn = (pageId: string) => rows<Row>(ctx.db, sql`select * from "booking" where "booking_page_id" = ${pageId}`);

describe('SR-2: public booking has a bot check and volume limits without Turnstile', () => {
  it('the hosted page carries a honeypot and a signed render time when Turnstile is off', async () => {
    const page = await livePage();
    const res = (await pageGet(new Request(`${LINKS}/p/b/${String(page.Slug)}?tz=UTC`), { db: ctx.db, ip: ipOf(), now: NOW })) as Response;
    const html = await res.text();
    expect(html).toContain('name="fo_hp"');
    expect(html).toMatch(/name="renderedAt" value="[^"]+"/);
  });

  it('a filled honeypot, a post under 2 s after render, or a missing or forged render time books nothing', async () => {
    const page = await livePage();
    const slug = String(page.Slug);
    const tries: Record<string, string>[] = [
      { startAt: '2026-11-02T15:00:00Z', email: addr(), renderedAt: rendered(), fo_hp: 'https://spam.example' },
      { startAt: '2026-11-02T15:30:00Z', email: addr(), renderedAt: rendered(500) },
      { startAt: '2026-11-02T16:00:00Z', email: addr() },
      { startAt: '2026-11-02T16:30:00Z', email: addr(), renderedAt: 'forged.token' },
    ];
    for (const t of tries) {
      const res = await post(slug, t, ipOf());
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(/could not confirm this booking came from a person/);
    }
    expect(inserts()).toBe(0);
    expect(await bookingsOn(page.Id as string)).toHaveLength(0);

    const ok = await post(slug, { startAt: '2026-11-02T17:00:00Z', email: addr(), renderedAt: rendered() }, ipOf());
    expect(ok.status).toBe(200);
    expect(inserts()).toBe(1);
    const made = await bookingsOn(page.Id as string);
    expect(made.map((b) => b.status)).toEqual(['Confirmed']);
    expect(JSON.stringify(made[0]!.answers)).not.toMatch(/renderedAt|fo_hp/);
  });

  it('with Turnstile configured the honeypot is not required (unchanged behaviour)', async () => {
    setBotVerifier({ async verify() { return { ok: true }; } });
    const page = await livePage();
    const res = await post(String(page.Slug), { startAt: '2026-11-03T15:00:00Z', email: addr(), 'cf-turnstile-response': 'tok' }, ipOf());
    expect(res.status).toBe(200);
    expect(inserts()).toBe(1);
  });

  it('the 6th booking attempt in a minute from one client is RATE_LIMITED, across two pages', async () => {
    const [a, b] = [await livePage(), await livePage()];
    const ip = ipOf();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const page = i % 2 ? b : a;
      const res = await post(String(page.Slug), { startAt: `2026-11-04T${15 + i}:00:00Z`, email: addr(), renderedAt: rendered() }, ip);
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 5)).toEqual([200, 200, 200, 200, 200]);
    expect(statuses[5]).toBe(429);
    expect(inserts()).toBe(5);
    // Another client is not affected.
    expect((await post(String(a.Slug), { startAt: '2026-11-04T21:00:00Z', email: addr(), renderedAt: rendered() }, ipOf())).status).toBe(200);
  });

  it('a booking page takes at most 30 booking attempts an hour', async () => {
    const page = await livePage();
    const slug = String(page.Slug);
    for (let i = 0; i < 30; i++) expect(await code(book(ctx.db, slug, input('not-a-time')))).toBe('VALIDATION');
    expect(await code(book(ctx.db, slug, input('2026-11-05T15:00:00Z')))).toBe('RATE_LIMITED');
    expect(inserts()).toBe(0);
    const later = new Date(NOW.getTime() + 3_600_000);
    expect(await code(book(ctx.db, slug, input('2026-11-05T15:00:00Z', { now: later })))).toBe('OK');
  });

  it('one live booking per email address per page per day', async () => {
    const [page, other] = [await livePage(), await livePage()];
    const email = addr();
    const first = await book(ctx.db, String(page.Slug), input('2026-11-06T15:00:00Z', { email }));
    expect(await code(book(ctx.db, String(page.Slug), input('2026-11-06T16:00:00Z', { email: email.toUpperCase() })))).toBe('CONFLICT');
    expect(inserts()).toBe(1);
    // Another page, or the next day: allowed.
    expect(await code(book(ctx.db, String(other.Slug), input('2026-11-06T16:00:00Z', { email })))).toBe('OK');
    const tomorrow = new Date(NOW.getTime() + 86_400_000 + 60_000);
    expect(await code(book(ctx.db, String(page.Slug), input('2026-11-09T15:00:00Z', { email, now: tomorrow })))).toBe('OK');
    // A cancelled booking does not count.
    expect((await cancelBooking(ctx.db, first.manageToken, NOW)).cancelled).toBe(true);
    const third = await livePage();
    const e2 = addr();
    const one = await book(ctx.db, String(third.Slug), input('2026-11-10T15:00:00Z', { email: e2 }));
    await cancelBooking(ctx.db, one.manageToken, NOW);
    expect(await code(book(ctx.db, String(third.Slug), input('2026-11-10T16:00:00Z', { email: e2 })))).toBe('OK');
  });
});

// ── SR-3: public limiter buckets per route, not per path value ─────────────────────────────────────────

describe('SR-3: routes with a token, code or slug in the path share one bucket per client', () => {
  it('two different codes on one route from one client count against one bucket', async () => {
    const g = globalThis as unknown as { __practiceOps?: Promise<unknown> };
    const before = g.__practiceOps;
    g.__practiceOps = Promise.resolve(w.handle);
    try {
      const ip = '198.51.100.77';
      const headers = { 'x-forwarded-for': ip };
      await linkGet(new Request(`${LINKS}/p/l/AAAAAAAA`, { headers }));
      await linkGet(new Request(`${LINKS}/p/l/BBBBBBBB`, { headers }));
      await clickGet(new Request(`${LINKS}/p/mkt/c/not-a-token-1`, { headers }));
      await clickGet(new Request(`${LINKS}/p/mkt/c/not-a-token-2`, { headers }));
      await bookingPageGet(new Request(`${LINKS}/p/b/no-such-page-1`, { headers }));
      await bookingPageGet(new Request(`${LINKS}/p/b/no-such-page-2`, { headers }));
      const buckets = await rows<{ bucket: string; hits: number }>(ctx.db, sql`select "bucket", "hits" from "rate_limit" where "bucket" like ${`%:${keyedHash(ip)}`}`);
      expect(buckets).toHaveLength(3);
      expect(buckets.map((b) => b.hits)).toEqual([2, 2, 2]);
      expect(buckets.some((b) => /AAAAAAAA|not-a-token|no-such-page/.test(b.bucket))).toBe(false);
    } finally {
      g.__practiceOps = before;
    }
  });
});

// ── SR-5: the public fake Twilio token is trusted only under tests ─────────────────────────────────────

describe('SR-5: Twilio webhooks never accept the fake auth token outside NODE_ENV test or VITEST', () => {
  const stored = async (sid: string) => (await rows(ctx.db, sql`select 1 from "inbound_text" where "provider_message_id" = ${sid}`)).length;
  it('production or development without the test markers answers 403 and stores nothing', async () => {
    const penv = process.env as Record<string, string | undefined>; // read now: afterEach replaces process.env
    const fake = fakeTextProvider();
    delete penv.MKT_SMS_PROVIDER;
    delete penv.VERCEL_ENV;
    for (const nodeEnv of ['production', 'development']) {
      delete penv.VITEST;
      penv.NODE_ENV = nodeEnv;
      const s = fake.inbound('+14155550101', 'STOP');
      const r = await receiveInbound(ctx.db, { url: s.url, params: s.params as unknown as Record<string, string>, signature: s.signature, now: NOW });
      expect(r.status).toBe(403);
      expect(await stored(s.params.MessageSid)).toBe(0);
    }
    penv.VITEST = env.VITEST ?? 'true';
    penv.NODE_ENV = 'test';
    const ok = fake.inbound('+14155550102', 'Hello there');
    expect((await receiveInbound(ctx.db, { url: ok.url, params: ok.params as unknown as Record<string, string>, signature: ok.signature, now: NOW })).status).toBe(200);
    expect(await stored(ok.params.MessageSid)).toBe(1);
  });
});

// ── SR-8: the events API counts failed authentication like the REST API ───────────────────────────────

describe('SR-8: events API auth failures are limited per client', () => {
  it('the 21st request with a wrong key from one client is 429', async () => {
    const wrong = `fo_${'ABCDEFGH'}_${'0123456789ABCDEFGHJKMNPQRSTVWXYZ'}`;
    const req = () => new Request(`${LINKS}/api/v1/events`, {
      method: 'POST', body: JSON.stringify({ events: [] }),
      headers: { authorization: `Bearer ${wrong}`, 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.88' },
    });
    for (let i = 0; i < 20; i++) expect((await handleEvents(req(), { db: ctx.db, now: NOW })).status).toBe(401);
    const res = await handleEvents(req(), { db: ctx.db, now: NOW });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBeTruthy();
  });
});

// ── SR-10: explain_automation_run respects the subject's row scope ────────────────────────────────────

describe('SR-10: a run on a subject the caller cannot see is NOT_FOUND', () => {
  it('automation.view without visibility of the deal cannot read the run log', async () => {
    const cora = await addUser(w, 'Cora', 'Contributor');
    const viewer: Ctx = { ...cora.ctx, actor: { ...cora.ctx.actor, grants: new Map([...cora.ctx.actor.grants, ['automation.view', 'All']]) } };
    const [stage] = await rows<{ id: string; pipeline_id: string }>(ctx.db, sql`select "id", "pipeline_id" from "pipeline_stage" where not "is_deleted" limit 1`);
    const buyer = await create(ctx, 'Contact', { LastName: `Buyer${++n}`, Email: `buyer${n}@customer.example` }, SYS);
    const hidden = await create(ctx, 'Deal', { Name: `Hidden deal ${n}`, PipelineId: stage!.pipeline_id, StageId: stage!.id, PrimaryContactId: buyer.Id }, SYS);
    expect(await code(get(viewer, 'Deal', hidden.Id as string))).toBe('NOT_FOUND');
    const [runId] = await ledger.append(ctx, 'AutomationRun', [{
      AutomationId: 'aut_00000000000000000000000000', SubjectType: 'Deal', SubjectId: hidden.Id,
      Status: 'Completed', EntryNumber: 1, EnteredAt: NOW.toISOString(), ExitedAt: NOW.toISOString(),
    }]);
    expect(await code(explainRun(viewer, runId!))).toBe('NOT_FOUND');
    expect(await code(explainRun(ctx, runId!))).toBe('OK');
  });
});

// ── SR-12: cookie-authenticated POST routes check the Origin ───────────────────────────────────────────

describe('SR-12: /api/files and the CRM import routes refuse cross-site posts', () => {
  const routes = [
    { name: 'files', post: filesPost, path: '/api/files' },
    { name: 'import', post: importPost, path: '/api/crm/import' },
    { name: 'import-twenty', post: twentyPost, path: '/api/crm/import-twenty' },
  ];
  for (const r of routes) {
    it(`${r.name}: another site or a sibling subdomain is 403 before sign-in; the app's own origin gets through`, async () => {
      for (const origin of ['https://other.example', 'https://evil.example.test', 'null']) {
        const before = sessions;
        const res = await r.post(new Request(`${LINKS}${r.path}`, { method: 'POST', body: '{}', headers: { origin, 'content-type': 'application/json' } }));
        expect(res.status, origin).toBe(403);
        expect(sessions).toBe(before);
      }
      const before = sessions;
      const res = await r.post(new Request(`${LINKS}${r.path}`, { method: 'POST', body: '{}', headers: { origin: LINKS, 'content-type': 'application/json' } }));
      expect(res.status).not.toBe(403);
      expect(sessions).toBe(before + 1);
    });
  }

  it('the JSON import route refuses a text/plain body (a form post from another page)', async () => {
    const res = await importPost(new Request(`${LINKS}/api/crm/import`, { method: 'POST', body: '{"object":"Contact"}', headers: { origin: LINKS, 'content-type': 'text/plain' } }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/application\/json/);
  });
});
