/** Package 3.B1: website booking intake. Signed body to Booking, Meeting activity, sequence exit and Booking web event. */
import { createHmac, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { intakePost } from '../src/app/p/book/handlers';
import { rows, type Row } from '../src/db/client';
import { finishConnect, setMailboxProvider, startConnect, type MailboxProvider, type Tokens } from '../src/integrations/mailbox';
import { ingestBooking } from '../src/marketing/booking-intake';
import { activateSequence, createSequence, enroll, saveStep } from '../src/marketing/sequences';
import type { Ctx } from '../src/platform/context';
import { tick as runJobs } from '../src/platform/jobs';
import { create } from '../src/platform/records';
import { publicRoute } from '../src/public/route';
import { world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z');
const MIN = 60_000;
const H = 60 * MIN;
const SECRET = 'booking-intake-secret-fixture-0123456789abcdef';
const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const hex = (n: number) => randomBytes(n).toString('hex').slice(0, n);
const SCOPE = 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly '
  + 'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/gmail.send';
const ENV: Record<string, string> = {
  OPS_BOOKING_INTAKE_SECRET: SECRET, GOOGLE_OAUTH_CLIENT_ID: 'fixture-client.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-client-secret',
  OPS_BASE_URL: 'https://ops.example.test', VERCEL_ENV: 'preview',
};
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; } });
afterEach(() => { for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const tok = (): Tokens => ({
  accessToken: `ya29.a0AfB_byC${hex(8)}${'x7Kq2Lm9'.repeat(30)}`, refreshToken: `1//0g${hex(4)}${'Zr8Tn3Wq'.repeat(14)}`,
  expiresAt: '2030-01-01T00:00:00.000Z', scope: SCOPE,
});
const provider: MailboxProvider = {
  name: 'Google',
  authUrl: (state) => `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}`,
  async exchangeCode() { return { ...tok(), email: 'seller@acme-sales.test' }; },
  async refresh() { return tok(); },
  async revoke() { /* nothing */ },
  async listMessages() { return { items: [], cursor: '0', done: true }; },
  async getBody() { return null; },
  async listEvents() { return { items: [], cursor: null, done: true }; },
};

let w: World;
let ctx: Ctx;
let seq = 0;
let salesSequence = '';
let mailbox = '';
const db = () => w.handle.db;
const uniq = (p: string) => `${p}${++seq}-${hex(5)}`;
const at = (ms: number) => new Date(NOW.getTime() + ms);

type Body = { externalId: string; email: string; name: string; startAt: string; endAt: string; timeZone: string; title: string; answers: Record<string, unknown>; cancelled?: boolean };
/** A body like the website worker sends: UTM-laden answers, a long title, an ISO time pair. */
function body(over: Partial<Body> = {}): Body {
  return {
    externalId: `cal_${hex(24)}`, email: `${uniq('pat.lee')}@Northwind-Aero.example`, name: 'Pat Lee', startAt: at(3 * 24 * H).toISOString(), endAt: at(3 * 24 * H + 30 * MIN).toISOString(),
    timeZone: 'America/Chicago', title: 'Example Co intro call with Pat Lee and the Northwind operations team',
    answers: { company: 'Northwind Aero', role: 'Director of Flight Operations', notes: 'We run 14 aircraft across three bases and want to talk through CRM and scheduling. '.repeat(10), utm_source: 'linkedin', utm_campaign: 'q4-ops-leaders' },
    ...over,
  };
}
const sign = (raw: string, t = Math.floor(NOW.getTime() / 1000), secret = SECRET) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
const send = (b: object, opts: { now?: Date; t?: number } = {}) => {
  const raw = JSON.stringify(b);
  return { raw, sig: sign(raw, opts.t), now: opts.now ?? NOW };
};
const ingest = (b: object, opts: { now?: Date; t?: number } = {}) => { const s = send(b, opts); return ingestBooking(db(), s.raw, s.sig, { now: s.now }); };
const later = (ms: number) => ({ now: at(ms), t: Math.floor(at(ms).getTime() / 1000) });
const contactByEmail = (email: string) => rows<Row>(db(), sql`select * from "contact" where lower("email") = lower(${email}) and not "is_deleted"`);
const bookings = (externalId: string) => rows<Row>(db(), sql`select * from "booking" where "external_id" = ${externalId}`);
const meetingsFor = (contactId: string) => rows<Row>(db(), sql`select a.* from "activity" a join "activity_link" l on l."activity_id" = a."id"
  where l."target_type" = 'Contact' and l."target_id" = ${contactId} and a."type" = 'Meeting' and not a."is_deleted"`);
const eventsFor = (externalId: string) => rows<Row>(db(), sql`select * from "web_event" where "event_key" like ${`booking:${externalId}:%`} order by "event_key"`);
const enrolmentOf = async (contactId: string) => (await rows<Row>(db(), sql`select * from "enrollment" where "contact_id" = ${contactId} and "sequence_id" = ${salesSequence}`))[0]!;

beforeAll(async () => {
  for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
  w = await world(NOW.toISOString());
  ctx = w.owner;
  setMailboxProvider(provider);
  const state = new URL(await startConnect(ctx)).searchParams.get('state')!;
  mailbox = (await finishConnect(ctx, { code: 'fixture-code', state })).Id as string;
  const s = await createSequence(ctx, { name: 'Booking outbound', kind: 'Sales' });
  await saveStep(ctx, s.Id as string, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 7 * 24 * 60, body: 'Hi', subject: 'Quick question' });
  await activateSequence(ctx, s.Id as string);
  salesSequence = s.Id as string;
  for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});
afterAll(() => { setMailboxProvider(null); });

describe('signature', () => {
  it('refuses a missing, malformed, wrong-secret or tampered signature and writes nothing', async () => {
    const b = body();
    const raw = JSON.stringify(b);
    expect(await code(ingestBooking(db(), raw, null, { now: NOW }))).toBe('UNAUTHENTICATED');
    expect(await code(ingestBooking(db(), raw, 'garbage', { now: NOW }))).toBe('UNAUTHENTICATED');
    expect(await code(ingestBooking(db(), raw, sign(raw, undefined, 'another-secret-entirely-0123456789'), { now: NOW }))).toBe('UNAUTHENTICATED');
    expect(await code(ingestBooking(db(), `${raw} `, sign(raw), { now: NOW }))).toBe('UNAUTHENTICATED');
    expect(await bookings(b.externalId)).toHaveLength(0);
    expect(await contactByEmail(b.email)).toHaveLength(0);
  });

  it('refuses a stale or future timestamp beyond five minutes and accepts one inside the window', async () => {
    const t = Math.floor(NOW.getTime() / 1000);
    expect(await code(ingest(body(), { t: t - 6 * 60 }))).toBe('UNAUTHENTICATED');
    expect(await code(ingest(body(), { t: t + 6 * 60 }))).toBe('UNAUTHENTICATED');
    expect(await code(ingest(body(), { t: t - 4 * 60 }))).toBe('OK');
  });

  it('is unavailable, not open, when the secret is not configured', async () => {
    delete process.env.OPS_BOOKING_INTAKE_SECRET;
    expect(await code(ingest(body()))).toBe('UNAVAILABLE');
  });

  it('caps the body at 16 KB and rejects non-JSON or missing fields', async () => {
    const big = body({ answers: { notes: 'x'.repeat(17 * 1024) } });
    expect(await code(ingest(big))).toBe('VALIDATION');
    const raw = 'not json at all';
    expect(await code(ingestBooking(db(), raw, sign(raw), { now: NOW }))).toBe('VALIDATION');
    expect(await code(ingest({ ...body(), email: 'not-an-email' }))).toBe('VALIDATION');
    expect(await code(ingest({ ...body(), startAt: 'tomorrow' }))).toBe('VALIDATION');
    const { externalId: _drop, ...noId } = body();
    expect(await code(ingest(noId))).toBe('VALIDATION');
  });
});

describe('a new booking', () => {
  it('creates a Source Booking contact, one Booking, one Meeting activity linked to it and one Booking web event', async () => {
    const b = body();
    const r = await ingest(b);
    expect(r.status).toBe('Confirmed');
    const [bk] = await bookings(b.externalId);
    expect(bk).toMatchObject({ id: r.bookingId, status: 'Confirmed', source: 'Intake', time_zone: 'America/Chicago' });
    expect(new Date(bk!.start_at as string).toISOString()).toBe(b.startAt);
    const [c] = await contactByEmail(b.email);
    expect(c).toMatchObject({ source: 'Booking', first_name: 'Pat', last_name: 'Lee' });
    expect(c!.email).toBe(b.email.toLowerCase());
    expect(bk!.contact_id).toBe(c!.id);
    const meetings = await meetingsFor(c!.id as string);
    expect(meetings).toHaveLength(1);
    expect(bk!.activity_id).toBe(meetings[0]!.id);
    expect(new Date(meetings[0]!.start_at as string).toISOString()).toBe(b.startAt);
    const ev = await eventsFor(b.externalId);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: 'Booking', name: 'Booking', source: 'Booking', contact_id: c!.id, event_key: `booking:${b.externalId}:Confirmed` });
  });

  it('exits an active sales enrolment as Booked through the Phase 2 listener', async () => {
    const email = `${uniq('exit')}@prospect.example`;
    const c = await create(ctx, 'Contact', { FirstName: 'Eli', LastName: 'Prospect', Email: email }, SYS);
    expect((await enroll(ctx, { sequenceId: salesSequence, contactIds: [c.Id as string], mailboxConnectionId: mailbox, now: NOW })).enrolled).toBe(1);
    expect((await enrolmentOf(c.Id as string)).status).toBe('Active');
    await ingest(body({ email: email.toUpperCase() }), later(H));
    await runJobs(db(), { now: at(H + MIN), limit: 100 });
    const e = await enrolmentOf(c.Id as string);
    expect([e.status, e.exit_reason]).toEqual(['Exited', 'Booked']);
  });

  it('matches an existing contact by lower-case email and never overwrites its fields', async () => {
    const email = `${uniq('match')}@northwind-aero.example`;
    const c = await create(ctx, 'Contact', { FirstName: 'Patricia', LastName: 'Existing', Email: email, Source: 'Referral' }, SYS);
    const b = body({ email: email.toUpperCase(), name: 'Pat Lee' });
    await ingest(b);
    const found = await contactByEmail(email);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ id: c.Id, first_name: 'Patricia', last_name: 'Existing', source: 'Referral' });
    expect((await bookings(b.externalId))[0]!.contact_id).toBe(c.Id);
  });

  it('fills a blank first name on a matched contact', async () => {
    const email = `${uniq('blank')}@northwind-aero.example`;
    const c = await create(ctx, 'Contact', { LastName: 'Lee', Email: email }, SYS);
    await ingest(body({ email, name: 'Pat Different' }));
    const [row] = await contactByEmail(email);
    expect(row).toMatchObject({ id: c.Id, first_name: 'Pat', last_name: 'Lee' });
  });
});

describe('event.received wiring (3.W)', () => {
  it('a confirmed booking emits one event.received signal for the contact; a replay adds none', async () => {
    const b = body();
    await ingest(b);
    const [c] = await contactByEmail(b.email);
    const sig = () => rows<Row>(db(), sql`select * from "automation_signal" where "kind" = 'event.received' and "contact_id" = ${c!.id}`);
    const got = await sig();
    expect(got).toHaveLength(1);
    expect(got[0]!.dedupe_key).toBe(`ev:booking:${b.externalId}:Confirmed`);
    await ingest(b);
    expect(await sig()).toHaveLength(1);
  });
});

describe('replay and updates', () => {
  it('a replay of the same signed request is a no-op that returns the same booking', async () => {
    const b = body();
    const s = send(b);
    const first = await ingestBooking(db(), s.raw, s.sig, { now: NOW });
    const again = await ingestBooking(db(), s.raw, s.sig, { now: at(2 * MIN) });
    expect(again).toEqual(first);
    const [c] = await contactByEmail(b.email);
    expect(await bookings(b.externalId)).toHaveLength(1);
    expect(await meetingsFor(c!.id as string)).toHaveLength(1);
    expect(await eventsFor(b.externalId)).toHaveLength(1);
  });

  it('the same ExternalId signed again updates the booking and never duplicates it or the activity', async () => {
    const b = body();
    const first = await ingest(b);
    const moved = { ...b, startAt: at(5 * 24 * H).toISOString(), endAt: at(5 * 24 * H + 45 * MIN).toISOString(), timeZone: 'America/New_York' };
    const second = await ingest(moved, later(MIN));
    expect(second.bookingId).toBe(first.bookingId);
    const list = await bookings(b.externalId);
    expect(list).toHaveLength(1);
    expect(new Date(list[0]!.start_at as string).toISOString()).toBe(moved.startAt);
    expect(new Date(list[0]!.end_at as string).toISOString()).toBe(moved.endAt);
    expect(list[0]!.time_zone).toBe('America/New_York');
    const [c] = await contactByEmail(b.email);
    expect(await meetingsFor(c!.id as string)).toHaveLength(1);
    expect(await eventsFor(b.externalId)).toHaveLength(1);
  });
});

describe('older requests', () => {
  it('replaying an older signed request after a newer one changes nothing', async () => {
    const b = body();
    const a = send(b);
    await ingestBooking(db(), a.raw, a.sig, { now: NOW });
    const moved = { ...b, startAt: at(6 * 24 * H).toISOString(), endAt: at(6 * 24 * H + 30 * MIN).toISOString() };
    const second = await ingest({ ...moved, cancelled: true }, later(MIN));
    const snap = async () => JSON.stringify([await bookings(b.externalId), await eventsFor(b.externalId),
      await rows<Row>(db(), sql`select "id" from "activity" order by "id"`), await rows<Row>(db(), sql`select "id" from "contact" order by "id"`)]);
    const before = await snap();
    const again = await ingestBooking(db(), a.raw, a.sig, { now: at(2 * MIN) });
    expect(again).toEqual(second);
    expect(await snap()).toBe(before);
    expect((await bookings(b.externalId))[0]!.status).toBe('Cancelled');
  });
});

describe('cancellation', () => {
  it('sets Cancelled and CancelledAt, logs no new activity and records one Cancelled web event', async () => {
    const b = body();
    await ingest(b);
    const r = await ingest({ ...b, cancelled: true }, later(10 * MIN));
    expect(r.status).toBe('Cancelled');
    const [bk] = await bookings(b.externalId);
    expect(bk!.status).toBe('Cancelled');
    expect(new Date(bk!.cancelled_at as string).toISOString()).toBe(at(10 * MIN).toISOString());
    const [c] = await contactByEmail(b.email);
    expect(await meetingsFor(c!.id as string)).toHaveLength(1);
    expect((await eventsFor(b.externalId)).map((e) => e.event_key)).toEqual([`booking:${b.externalId}:Cancelled`, `booking:${b.externalId}:Confirmed`]);
  });

  it('a cancellation for a booking never seen is recorded as Cancelled without an activity', async () => {
    const b = body({ cancelled: true });
    const r = await ingest(b);
    expect(r.status).toBe('Cancelled');
    const [c] = await contactByEmail(b.email);
    expect(await meetingsFor(c!.id as string)).toHaveLength(0);
  });
});

describe('what is stored', () => {
  it('caps every stored string and never audits visitor-supplied booking text', async () => {
    const marker = `audit-canary-${hex(8)}`;
    const b = body({ title: `${marker} ${'T'.repeat(2000)}`, name: `${'N'.repeat(600)} Lee`, answers: { notes: `${marker} ${'a'.repeat(6000)}`, other: 'ok' } });
    await ingest(b);
    const [bk] = await bookings(b.externalId);
    expect(JSON.stringify(bk!.answers).length).toBeLessThanOrEqual(4096);
    const [c] = await contactByEmail(b.email);
    expect(String(c!.first_name).length).toBeLessThanOrEqual(255);
    const [a] = await meetingsFor(c!.id as string);
    expect(String(a!.name).length).toBeLessThanOrEqual(255);
    const audit = await rows<Row>(db(), sql`select count(*)::int as n from "audit_event" where "after"::text like ${`%${marker}%`} or "before"::text like ${`%${marker}%`}`);
    expect(audit[0]!.n).toBe(0);
  });

  it('stores no raw IP anywhere', async () => {
    const b = body();
    const ip = '198.51.100.77';
    const route = publicRoute(intakePost, { getDb: async () => db() });
    const raw = JSON.stringify(b);
    const res = await route(new Request('https://ops.example.test/p/book/intake', {
      method: 'POST', body: raw, headers: { 'x-ops-signature': sign(raw, Math.floor(Date.now() / 1000)), 'x-forwarded-for': ip, 'content-type': 'application/json' },
    }));
    expect(res.status).toBe(200);
    for (const t of ['booking', 'web_event', 'activity', 'contact']) {
      const hit = await rows<Row>(db(), sql.raw(`select count(*)::int as n from "${t}" x where x::text like '%${ip}%'`));
      expect(hit[0]!.n, t).toBe(0);
    }
  });
});

describe('the route', () => {
  it('answers 401 in the envelope for a bad or missing signature', async () => {
    const route = publicRoute(intakePost, { getDb: async () => db() });
    const raw = JSON.stringify(body());
    const bad = await route(new Request('https://ops.example.test/p/book/intake', { method: 'POST', body: raw, headers: { 'x-ops-signature': 't=1,v1=00' } }));
    expect(bad.status).toBe(401);
    expect(((await bad.json()) as { ok: boolean; error: { code: string } }).error.code).toBe('UNAUTHENTICATED');
    const none = await route(new Request('https://ops.example.test/p/book/intake', { method: 'POST', body: raw }));
    expect(none.status).toBe(401);
  });
});
