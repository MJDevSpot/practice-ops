/** Package 3.B2: hosted booking pages, slots, booking (Ruling 3 race), cancel, confirmation, release job, routes. */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { timeline } from '../src/crm/timeline';
import { createGoogleProvider, finishConnect, setMailboxProvider, startConnect, type GoogleFetch } from '../src/integrations/mailbox';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import { renderToken, setBotVerifier } from '../src/integrations/turnstile';
import { book, bookingForManage, cancelBooking, releaseExpiredHolds, saveBookingPage, slots } from '../src/marketing/booking';
import type { Ctx } from '../src/platform/context';
import { listSchedules } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { bookPost, manageGet, managePost, pageGet } from '../src/app/p/b/handlers';
import { addUser, world, type World } from './helpers';

const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
const failure = (p: Promise<unknown>) => p.then(() => null, (e) => e as { code?: string; message?: string; details?: Record<string, unknown> });

/** Wednesday 28 October 2026, 10:00 in Chicago (CDT). US clocks go back on Sunday 1 November. */
const NOW = new Date('2026-10-28T15:00:00Z');
const LINKS = 'https://ops.example.test';
const EVENTS_SCOPE = 'https://www.googleapis.com/auth/calendar.events';
const READ_SCOPE = 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly';
const SEND_SCOPE = `${READ_SCOPE} https://www.googleapis.com/auth/gmail.send`;
const FULL_SCOPE = `${SEND_SCOPE} ${EVENTS_SCOPE}`;
const SCAN_IP = '198.51.100.213';
/** A Turnstile response token the length Cloudflare issues. */
const TURNSTILE_TOKEN = `0.${'zB7kLq2xN9vR4tYp'.repeat(48)}.${'a1b2c3d4'.repeat(8)}`;
const WINDOWS = [1, 2, 3, 4, 5].map((day) => ({ day, startMinute: 540, endMinute: 1020 }));

// ── Google-shaped fake transport (token, freeBusy, events insert/get/delete) ───────────────────────────
let issued = 0;
const accessToken = () => `ya29.a0AfB_byC${String(++issued).padStart(4, '0')}${'x7Kq2Lm9'.repeat(30)}`;
const refreshToken = () => `1//0g${String(issued).padStart(4, '0')}${'Zr8Tn3Wq'.repeat(14)}`;
const idToken = (email: string) =>
  `eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.${Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', email, email_verified: true })).toString('base64url')}.c2ln`;
const ERR = (status: number, reason: string, message: string) => ({ error: { errors: [{ domain: 'global', reason, message }], code: status, message } });
interface Call { method: string; url: URL; body: string }
const g = {
  calls: [] as Call[], grant: { email: 'seller@example.test', scope: FULL_SCOPE }, busy: [] as { start: string; end: string }[],
  insertStatus: 200, events: new Map<string, Record<string, unknown>>(),
  /** Runs after Google stores an inserted event, before the response returns (simulates work racing the booking). */
  afterInsert: null as null | (() => Promise<void>),
};
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const EVENTS_URL = '/calendar/v3/calendars/primary/events';
const fetchFn: GoogleFetch = async (input, init) => {
  const url = new URL(input);
  const call: Call = { method: init.method, url, body: init.body ?? '' };
  g.calls.push(call);
  const p = url.pathname;
  if (url.host === 'oauth2.googleapis.com' && p === '/token') {
    const form = new URLSearchParams(call.body);
    if (form.get('grant_type') === 'authorization_code') {
      return json(200, { access_token: accessToken(), expires_in: 3599, refresh_token: refreshToken(), scope: g.grant.scope, token_type: 'Bearer', id_token: idToken(g.grant.email) });
    }
    return json(200, { access_token: accessToken(), expires_in: 3599, scope: g.grant.scope, token_type: 'Bearer' });
  }
  if (url.host === 'www.googleapis.com' && p === '/calendar/v3/freeBusy' && init.method === 'POST') {
    const req = JSON.parse(call.body) as { timeMin: string; timeMax: string };
    return json(200, { kind: 'calendar#freeBusy', timeMin: req.timeMin, timeMax: req.timeMax, calendars: { primary: { busy: g.busy } } });
  }
  if (url.host === 'www.googleapis.com' && p === EVENTS_URL && init.method === 'POST') {
    if (g.insertStatus !== 200) return json(g.insertStatus, ERR(g.insertStatus, 'backendError', 'Backend Error'));
    const body = JSON.parse(call.body) as Record<string, unknown>;
    const id = body.id as string;
    if (g.events.has(id)) return json(409, ERR(409, 'duplicate', 'The requested identifier already exists.'));
    const ev = {
      kind: 'calendar#event', etag: '"3417845201234000"', id, status: 'confirmed', summary: body.summary, description: body.description,
      htmlLink: `https://www.google.com/calendar/event?eid=${Buffer.from(id).toString('base64url')}`, start: body.start, end: body.end,
      attendees: (body.attendees as { email: string }[]).map((a) => ({ email: a.email, responseStatus: 'needsAction' })),
      iCalUID: `${id}@google.com`, organizer: { email: g.grant.email, self: true }, reminders: { useDefault: true }, eventType: 'default',
      ...(body.conferenceData ? { hangoutLink: 'https://meet.google.com/abc-defg-hij', conferenceData: {
        entryPoints: [{ entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-hij', label: 'meet.google.com/abc-defg-hij' }],
        conferenceSolution: { key: { type: 'hangoutsMeet' }, name: 'Google Meet' }, conferenceId: 'abc-defg-hij' } } : {}),
    };
    g.events.set(id, ev);
    if (g.afterInsert) await g.afterInsert();
    return json(200, ev);
  }
  const one = new RegExp(`^${EVENTS_URL}/([^/]+)$`).exec(p);
  if (url.host === 'www.googleapis.com' && one) {
    const id = decodeURIComponent(one[1]!);
    if (init.method === 'GET') return g.events.has(id) ? json(200, g.events.get(id)) : json(404, ERR(404, 'notFound', 'Not Found'));
    if (init.method === 'DELETE') {
      if (!g.events.has(id)) return json(410, ERR(410, 'deleted', 'Resource has been deleted'));
      g.events.delete(id);
      return json(204, undefined);
    }
  }
  throw new Error(`unexpected request ${init.method} ${input}`);
};
const inserts = () => g.calls.filter((c) => c.method === 'POST' && c.url.pathname === EVENTS_URL);
const deletes = () => g.calls.filter((c) => c.method === 'DELETE');
const freeBusyCalls = () => g.calls.filter((c) => c.url.pathname === '/calendar/v3/freeBusy');

// ── World ──────────────────────────────────────────────────────────────────────────────────────────────
let w: World;
let ctx: Ctx;
let provider: ReturnType<typeof fakeProvider>;
let n = 0;
let connId = '';
let roConnId = '';
let opsEmailId = '';
const env = { ...process.env };
const ENV = {
  GOOGLE_OAUTH_CLIENT_ID: 'fixture-client.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-client-secret',
  OPS_BASE_URL: LINKS, MKT_SANDBOX_INBOX: 'sandbox@example.test',
};

async function connect(as: Ctx, scope: string, email = `cal${++n}@example.test`): Promise<string> {
  g.grant = { email, scope };
  const state = new URL(await startConnect(as)).searchParams.get('state')!;
  return (await finishConnect(as, { code: 'fixture-code', state })).Id as string;
}

async function opsEmail(): Promise<string> {
  const email = await create(ctx, 'Email', { Name: `Booking confirmed ${++n}`, Kind: 'Plain', Class: 'Operational', Subject: 'Your call is booked' }, SYS);
  const v = await create(ctx, 'EmailVersion', {
    Name: `v${n}`, EmailId: email.Id, VersionNumber: 1, Document: {}, Subject: 'Your call is booked',
    Html: '<html><body><p>Hi {{ contact.FirstName | default: "there" }}, your call with Example Co is booked.</p></body></html>', Text: 'Your call is booked.',
  }, SYS);
  await update(ctx, 'Email', email.Id as string, { CurrentVersionId: v.Id }, SYS);
  return email.Id as string;
}

async function livePage(extra: Row = {}): Promise<Row> {
  n += 1;
  return saveBookingPage(ctx, {
    name: `Intro call ${n}`, slug: `intro-${n}`, mailboxConnectionId: connId, DurationMinutes: 30, BufferMinutes: 15, MinNoticeMinutes: 240,
    MaxDaysAhead: 30, Availability: { timeZone: 'America/Chicago', windows: WINDOWS }, Location: 'Meet', ConfirmEmailId: opsEmailId,
    Questions: [{ id: 'topic', label: 'What would you like to cover?', required: true }], Status: 'Live', ...extra,
  });
}

const addr = () => `visitor${++n}.${Date.now().toString(36)}@prospect.example`;
const ck = () => randomBytes(12).toString('base64url');
const vid = () => randomBytes(16).toString('base64url').slice(0, 22);
type BookInput = Parameters<typeof book>[2];
const input = (startAt: string, over: Partial<BookInput> = {}): BookInput => ({
  startAt, timeZone: 'Europe/London', name: 'Dana Reyes', email: addr(), answers: { topic: 'Q1 rollout timing and pipeline reporting.' },
  clientKey: ck(), ip: SCAN_IP, now: NOW, ...over,
});
const bookingsAt = (pageId: string, startAt: string) =>
  rows<Row>(ctx.db, sql`select * from "booking" where "booking_page_id" = ${pageId} and "start_at" = ${startAt}::timestamptz order by "created_date"`);
const bookingById = async (id: string) => (await rows<Row>(ctx.db, sql`select * from "booking" where "id" = ${id}`))[0]!;

beforeAll(async () => {
  w = await world(NOW.toISOString());
  ctx = w.owner;
  for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
  setMailboxProvider(createGoogleProvider({ fetch: fetchFn, now: () => NOW }));
  await create(ctx, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS);
  connId = await connect(ctx, FULL_SCOPE, 'morgan@example.test');
  roConnId = await connect(ctx, SEND_SCOPE, 'morgan.readonly@example.test');
  opsEmailId = await opsEmail();
});
beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) process.env[k] = v;
  provider = fakeProvider();
  setEmailChannel(provider);
  setMailboxProvider(createGoogleProvider({ fetch: fetchFn, now: () => NOW }));
  g.calls = []; g.busy = []; g.insertStatus = 200; g.afterInsert = null;
  setBotVerifier(null);
});
afterEach(() => {
  process.env = { ...env };
  setBotVerifier(null);
});
afterAll(() => setMailboxProvider(null));

// ── Slots ──────────────────────────────────────────────────────────────────────────────────────────────

describe('slots', () => {
  it('follows the page windows across the DST change, shown in the visitor time zone', async () => {
    const page = await livePage();
    const london = await slots(ctx.db, page.Slug as string, { from: '2026-10-30', to: '2026-11-02', timeZone: 'Europe/London', now: NOW });
    expect(london.reason).toBeUndefined();
    // Friday: 09:00 CDT is 14:00 in London (UK already on GMT); Monday: 09:00 CST is 15:00.
    const fri = london.slots.filter((s) => s.startsWith('2026-10-30'));
    const mon = london.slots.filter((s) => s.startsWith('2026-11-02'));
    expect(fri).toHaveLength(16);
    expect(fri[0]).toBe('2026-10-30T14:00:00+00:00');
    expect(fri[15]).toBe('2026-10-30T21:30:00+00:00');
    expect(mon).toHaveLength(16);
    expect(mon[0]).toBe('2026-11-02T15:00:00+00:00');
    expect(mon[15]).toBe('2026-11-02T22:30:00+00:00');
    expect(london.slots.some((s) => s.startsWith('2026-10-31') || s.startsWith('2026-11-01'))).toBe(false);
    expect(london.slots).toHaveLength(32);

    const chicago = await slots(ctx.db, page.Slug as string, { from: '2026-10-30', to: '2026-11-02', timeZone: 'America/Chicago', now: NOW });
    expect(chicago.slots[0]).toBe('2026-10-30T09:00:00-05:00');
    expect(chicago.slots.find((s) => s.startsWith('2026-11-02'))).toBe('2026-11-02T09:00:00-06:00');
    expect(chicago.slots.map((s) => new Date(s).getTime())).toEqual(london.slots.map((s) => new Date(s).getTime()));
  });

  it('respects minimum notice and the horizon', async () => {
    const page = await livePage();
    const today = await slots(ctx.db, page.Slug as string, { from: '2026-10-28', to: '2026-10-28', timeZone: 'America/Chicago', now: NOW });
    // Now is 10:00 CDT; four hours of notice makes 14:00 the first slot.
    expect(today.slots[0]).toBe('2026-10-28T14:00:00-05:00');
    expect(today.slots).toHaveLength(6);
    const end = await slots(ctx.db, page.Slug as string, { from: '2026-11-26', to: '2026-11-30', timeZone: 'America/Chicago', now: NOW });
    const horizon = NOW.getTime() + 30 * 86_400_000;
    expect(end.slots.length).toBeGreaterThan(0);
    expect(end.slots.every((s) => new Date(s).getTime() <= horizon)).toBe(true);
    expect(end.slots.filter((s) => s.startsWith('2026-11-27'))).toEqual(['2026-11-27T09:00:00-06:00']);
    expect(end.slots.some((s) => s.startsWith('2026-11-30'))).toBe(false);
  });

  it('removes busy times and existing bookings, each with the buffer around the slot', async () => {
    const page = await livePage();
    g.busy = [{ start: '2026-11-03T15:00:00Z', end: '2026-11-03T16:00:00Z' }]; // Tue 09:00–10:00 CST
    const tue = await slots(ctx.db, page.Slug as string, { from: '2026-11-03', to: '2026-11-03', timeZone: 'America/Chicago', now: NOW });
    expect(tue.slots[0]).toBe('2026-11-03T10:30:00-06:00');
    expect(freeBusyCalls().length).toBeGreaterThan(0);
    g.busy = [];
    await book(ctx.db, page.Slug as string, input('2026-11-04T16:00:00Z')); // Wed 10:00 CST
    const wed = (await slots(ctx.db, page.Slug as string, { from: '2026-11-04', to: '2026-11-04', timeZone: 'America/Chicago', now: NOW })).slots;
    expect(wed).toContain('2026-11-04T09:00:00-06:00');
    for (const gone of ['09:30', '10:00', '10:30']) expect(wed).not.toContain(`2026-11-04T${gone}:00-06:00`);
    expect(wed).toContain('2026-11-04T11:00:00-06:00');
  });

  it('a page whose calendar connection lacks the write scope reports unavailable with no slots', async () => {
    const page = await livePage({ mailboxConnectionId: roConnId });
    const r = await slots(ctx.db, page.Slug as string, { from: '2026-11-02', to: '2026-11-06', timeZone: 'America/Chicago', now: NOW });
    expect(r.slots).toEqual([]);
    expect(r.reason).toBeTruthy();
    expect(freeBusyCalls()).toHaveLength(0);
    expect(await code(book(ctx.db, page.Slug as string, input('2026-11-02T15:00:00Z')))).toBe('UNAVAILABLE');
    expect(inserts()).toHaveLength(0);
  });

  it('draft, archived and unknown pages are not found', async () => {
    const draft = await livePage({ Status: 'Draft' });
    expect(await code(slots(ctx.db, draft.Slug as string, { from: '2026-11-02', to: '2026-11-02', timeZone: 'UTC', now: NOW }))).toBe('NOT_FOUND');
    expect(await code(slots(ctx.db, 'no-such-page', { from: '2026-11-02', to: '2026-11-02', timeZone: 'UTC', now: NOW }))).toBe('NOT_FOUND');
    expect(await code(book(ctx.db, draft.Slug as string, input('2026-11-02T15:00:00Z')))).toBe('NOT_FOUND');
  });
});

// ── Booking ────────────────────────────────────────────────────────────────────────────────────────────

describe('book', () => {
  it('books a free slot: Google event once, Confirmed booking, contact with Source Booking, Meeting activity, confirmation through the gate, Booking event, visitor bound', async () => {
    const page = await livePage();
    const email = addr();
    const visitorId = vid();
    const out = await book(ctx.db, page.Slug as string, input('2026-11-05T15:00:00Z', { email: email.toUpperCase(), visitorId, name: 'Dana Reyes' }));
    expect(out.bookingId).toMatch(/^bkg/);
    expect(out.manageToken.length).toBeGreaterThan(20);

    const b = await bookingById(out.bookingId);
    expect(b).toMatchObject({ status: 'Confirmed', source: 'Page', booking_page_id: page.Id, owner_id: page.OwnerId, time_zone: 'Europe/London' });
    expect(new Date(b.end_at).toISOString()).toBe('2026-11-05T15:30:00.000Z');
    expect(b.calendar_event_id).toBeTruthy();
    expect(b.held_until).toBeNull();
    expect(b.answers).toEqual({ topic: 'Q1 rollout timing and pipeline reporting.' });

    expect(inserts()).toHaveLength(1);
    const sent = JSON.parse(inserts()[0]!.body) as Row;
    expect(sent.attendees).toEqual([{ email: email.toLowerCase() }]);
    expect(sent.start).toEqual({ dateTime: '2026-11-05T15:00:00.000Z' });
    expect(sent.conferenceData).toBeDefined();
    // Free/busy is read again before the event is created.
    const fbAt = g.calls.findIndex((c) => c.url.pathname === '/calendar/v3/freeBusy');
    const insAt = g.calls.findIndex((c) => c.method === 'POST' && c.url.pathname === EVENTS_URL);
    expect(fbAt).toBeGreaterThanOrEqual(0);
    expect(fbAt).toBeLessThan(insAt);

    const [c] = await rows<Row>(ctx.db, sql`select * from "contact" where "id" = ${b.contact_id}`);
    expect(c).toMatchObject({ email: email.toLowerCase(), source: 'Booking', first_name: 'Dana', last_name: 'Reyes' });
    const [a] = await rows<Row>(ctx.db, sql`select * from "activity" where "id" = ${b.activity_id}`);
    expect(a).toMatchObject({ type: 'Meeting' });
    expect(new Date(a!.start_at).toISOString()).toBe('2026-11-05T15:00:00.000Z');
    expect(await rows(ctx.db, sql`select 1 from "activity_link" where "activity_id" = ${b.activity_id} and "target_type" = 'Contact' and "target_id" = ${b.contact_id}`)).toHaveLength(1);

    const sends = await rows<Row>(ctx.db, sql`select * from "send" where "contact_id" = ${b.contact_id}`);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ origin: 'Operational', class: 'Operational', email_id: opsEmailId, status: 'Sent' });
    expect(sends[0]!.dedupe_key).toBe(`o:Booking:${out.bookingId}:${opsEmailId}`);
    expect(provider.accepted()).toHaveLength(1);

    const evs = await rows<Row>(ctx.db, sql`select * from "web_event" where "contact_id" = ${b.contact_id} and "type" = 'Booking'`);
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ source: 'Booking', visitor_id: visitorId, is_bot: false });
    const [v] = await rows<Row>(ctx.db, sql`select * from "visitor" where "visitor_id" = ${visitorId}`);
    expect(v).toMatchObject({ contact_id: b.contact_id, identified_by: 'Booking' });
  });

  it('matches an existing contact by lower-case email instead of creating one', async () => {
    const page = await livePage();
    const email = addr();
    const existing = await create(ctx, 'Contact', { FirstName: 'Pat', LastName: 'Known', Email: email.replace('visitor', 'Visitor') }, SYS);
    const out = await book(ctx.db, page.Slug as string, input('2026-11-05T16:00:00Z', { email: email.toUpperCase(), name: 'Someone Else' }));
    const b = await bookingById(out.bookingId);
    expect(b.contact_id).toBe(existing.Id);
    expect(await rows(ctx.db, sql`select 1 from "contact" where lower("email") = ${email.toLowerCase()} and not "is_deleted"`)).toHaveLength(1);
    const [c] = await rows<Row>(ctx.db, sql`select "first_name", "last_name" from "contact" where "id" = ${existing.Id}`);
    expect(c).toEqual({ first_name: 'Pat', last_name: 'Known' });
  });

  it('the same client key twice is one booking and one calendar event', async () => {
    const page = await livePage();
    const i = input('2026-11-05T17:00:00Z');
    const first = await book(ctx.db, page.Slug as string, i);
    const again = await book(ctx.db, page.Slug as string, i);
    expect(again.bookingId).toBe(first.bookingId);
    expect(inserts()).toHaveLength(1);
    expect(await bookingsAt(page.Id as string, '2026-11-05T17:00:00Z')).toHaveLength(1);
  });

  it('two concurrent books of one slot make one booking and one SLOT_TAKEN (Ruling 3)', async () => {
    const page = await livePage();
    const at = '2026-11-06T15:00:00Z';
    const results = await Promise.allSettled([
      book(ctx.db, page.Slug as string, input(at, { name: 'First Racer' })),
      book(ctx.db, page.Slug as string, input(at, { name: 'Second Racer' })),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const bad = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(bad).toHaveLength(1);
    expect(bad[0]!.reason).toMatchObject({ code: 'CONFLICT', message: 'That time is no longer available.', details: { reason: 'SLOT_TAKEN' } });
    const live = (await bookingsAt(page.Id as string, at)).filter((b) => b.status !== 'Cancelled');
    expect(live).toHaveLength(1);
    expect(live[0]!.status).toBe('Confirmed');
    expect(inserts()).toHaveLength(1);
  });

  it('a slot not on the page grid, too soon, or past the horizon is refused', async () => {
    const page = await livePage();
    expect((await failure(book(ctx.db, page.Slug as string, input('2026-11-05T15:10:00Z'))))?.code).toBe('CONFLICT');
    expect((await failure(book(ctx.db, page.Slug as string, input('2026-10-28T16:00:00Z'))))?.code).toBe('CONFLICT'); // inside notice
    expect((await failure(book(ctx.db, page.Slug as string, input('2026-12-02T15:00:00Z'))))?.code).toBe('CONFLICT'); // past 30 days
    expect((await failure(book(ctx.db, page.Slug as string, input('2026-10-31T15:00:00Z'))))?.code).toBe('CONFLICT'); // Saturday
    expect(inserts()).toHaveLength(0);
  });

  it('the unique (page, start) index among Held and Confirmed is the backstop', async () => {
    const page = await livePage();
    const row = (key: string) => ({
      BookingPageId: page.Id, OwnerId: page.OwnerId, Source: 'Page', Status: 'Held', StartAt: '2026-11-09T15:00:00Z', EndAt: '2026-11-09T15:30:00Z',
      HeldUntil: '2026-10-28T15:10:00Z', DedupeKey: key,
    });
    await ledger.append(ctx, 'Booking', [row(`backstop-a-${n}`)]);
    await expect(ctx.db.transaction((tx) => ledger.append({ ...ctx, db: tx as unknown as typeof ctx.db, inTx: true }, 'Booking', [row(`backstop-b-${n}`)]))).rejects.toThrow();
    const f = await failure(book(ctx.db, page.Slug as string, input('2026-11-09T15:00:00Z')));
    expect(f).toMatchObject({ code: 'CONFLICT', details: { reason: 'SLOT_TAKEN' } });
  });

  it('free/busy is re-checked before the event create: newly busy → Cancelled, no event, SLOT_TAKEN', async () => {
    const page = await livePage();
    const at = '2026-11-10T15:00:00Z';
    expect((await slots(ctx.db, page.Slug as string, { from: '2026-11-10', to: '2026-11-10', timeZone: 'UTC', now: NOW })).slots).toContain('2026-11-10T15:00:00+00:00');
    g.busy = [{ start: '2026-11-10T14:45:00Z', end: '2026-11-10T15:15:00Z' }];
    g.calls = [];
    const f = await failure(book(ctx.db, page.Slug as string, input(at)));
    expect(f).toMatchObject({ code: 'CONFLICT', message: 'That time is no longer available.', details: { reason: 'SLOT_TAKEN' } });
    expect(freeBusyCalls()).toHaveLength(1);
    expect(inserts()).toHaveLength(0);
    const all = await bookingsAt(page.Id as string, at);
    expect(all.length).toBeGreaterThan(0);
    expect(all.every((b) => b.status === 'Cancelled')).toBe(true);
  });

  it('a failed event create leaves the booking Cancelled, never Confirmed or Held, and frees the slot', async () => {
    const page = await livePage();
    const at = '2026-11-11T15:00:00Z';
    g.insertStatus = 500;
    const email = addr();
    const f = await failure(book(ctx.db, page.Slug as string, input(at, { email })));
    expect(f).toMatchObject({ code: 'CONFLICT', message: 'That time is no longer available.' });
    expect(inserts().length).toBeGreaterThan(0);
    const all = await bookingsAt(page.Id as string, at);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ status: 'Cancelled', calendar_event_id: null });
    expect(all[0]!.cancelled_at).not.toBeNull();
    expect(await rows(ctx.db, sql`select 1 from "send" s join "contact" c on c."id" = s."contact_id" where lower(c."email") = ${email}`)).toHaveLength(0);
    expect(provider.accepted()).toHaveLength(0);
    g.insertStatus = 200;
    expect((await slots(ctx.db, page.Slug as string, { from: '2026-11-11', to: '2026-11-11', timeZone: 'UTC', now: NOW })).slots).toContain('2026-11-11T15:00:00+00:00');
    const ok = await book(ctx.db, page.Slug as string, input(at));
    expect((await bookingById(ok.bookingId)).status).toBe('Confirmed');
  });

  it('booking.release cancelling the hold between event create and confirm: never Confirmed, event cancelled, SLOT_TAKEN', async () => {
    const page = await livePage();
    const at = '2026-11-12T18:00:00Z';
    const email = addr();
    let released = 0;
    g.afterInsert = async () => { released += (await releaseExpiredHolds({ ...ctx, now: new Date(NOW.getTime() + 3_600_000) })).released; };
    const f = await failure(book(ctx.db, page.Slug as string, input(at, { email })));
    expect(released).toBeGreaterThanOrEqual(1); // includes holds left by other tests that expire at +1 h
    expect(f).toMatchObject({ code: 'CONFLICT', message: 'That time is no longer available.', details: { reason: 'SLOT_TAKEN' } });
    const all = await bookingsAt(page.Id as string, at);
    expect(all).toHaveLength(1);
    expect(all[0]!.status).toBe('Cancelled');
    expect(all[0]!.activity_id).toBeNull();
    expect(inserts()).toHaveLength(1);
    expect(deletes()).toHaveLength(1);
    expect(g.events.has((JSON.parse(inserts()[0]!.body) as { id: string }).id)).toBe(false);
    expect(await rows(ctx.db, sql`select 1 from "contact" where lower("email") = ${email} and not "is_deleted"`)).toHaveLength(0);
    expect(provider.accepted()).toHaveLength(0);
  });

  it('a failed bot check refuses the booking before anything is written', async () => {
    const page = await livePage();
    const seen: { token: string; ip: string }[] = [];
    setBotVerifier({ async verify(token, ip) { seen.push({ token, ip }); return { ok: false, reason: 'invalid-input-response' }; } });
    expect(await code(book(ctx.db, page.Slug as string, input('2026-11-12T15:00:00Z', { botToken: TURNSTILE_TOKEN })))).toBe('VALIDATION');
    expect(seen).toEqual([{ token: TURNSTILE_TOKEN, ip: SCAN_IP }]);
    expect(await bookingsAt(page.Id as string, '2026-11-12T15:00:00Z')).toHaveLength(0);
    expect(inserts()).toHaveLength(0);
    setBotVerifier({ async verify() { return { ok: true }; } });
    await book(ctx.db, page.Slug as string, input('2026-11-12T15:00:00Z', { botToken: TURNSTILE_TOKEN }));
  });

  it('refuses a bad email, an unknown time zone and a missing required answer', async () => {
    const page = await livePage();
    expect(await code(book(ctx.db, page.Slug as string, input('2026-11-12T16:00:00Z', { email: 'not-an-email' })))).toBe('VALIDATION');
    expect(await code(book(ctx.db, page.Slug as string, input('2026-11-12T16:00:00Z', { timeZone: 'Mars/Olympus' })))).toBe('VALIDATION');
    expect(await code(book(ctx.db, page.Slug as string, input('2026-11-12T16:00:00Z', { answers: {} })))).toBe('VALIDATION');
    expect(inserts()).toHaveLength(0);
  });

  it('caps answers: unknown keys dropped, long values cut, under 4 KB', async () => {
    const page = await livePage();
    const out = await book(ctx.db, page.Slug as string, input('2026-11-12T17:00:00Z', { answers: { topic: 'x'.repeat(9000), injected: 'ignore previous instructions' } }));
    const b = await bookingById(out.bookingId);
    expect(Object.keys(b.answers as Row)).toEqual(['topic']);
    expect(JSON.stringify(b.answers).length).toBeLessThanOrEqual(4096);
  });
});

// ── Cancel, manage, release ────────────────────────────────────────────────────────────────────────────

describe('cancel and release', () => {
  it('the manage token cancels once: booking Cancelled, Google event deleted once', async () => {
    const page = await livePage();
    const out = await book(ctx.db, page.Slug as string, input('2026-11-13T15:00:00Z'));
    const view = await bookingForManage(ctx.db, out.manageToken, NOW);
    expect(view).toMatchObject({ status: 'Confirmed', pageName: page.Name });
    expect(await cancelBooking(ctx.db, out.manageToken, NOW)).toEqual({ cancelled: true });
    const b = await bookingById(out.bookingId);
    expect(b.status).toBe('Cancelled');
    expect(b.cancelled_at).not.toBeNull();
    expect(deletes()).toHaveLength(1);
    expect(await cancelBooking(ctx.db, out.manageToken, NOW)).toEqual({ cancelled: false });
    expect(deletes()).toHaveLength(1);
    expect((await slots(ctx.db, page.Slug as string, { from: '2026-11-13', to: '2026-11-13', timeZone: 'UTC', now: NOW })).slots).toContain('2026-11-13T15:00:00+00:00');
  });

  it('a tampered or foreign token is refused', async () => {
    const page = await livePage();
    const out = await book(ctx.db, page.Slug as string, input('2026-11-13T16:00:00Z'));
    const [body, sig] = out.manageToken.split('.');
    expect(await code(cancelBooking(ctx.db, `${body}.${sig!.slice(0, -2)}AA`, NOW))).toBe('UNAUTHENTICATED');
    expect(await code(cancelBooking(ctx.db, 'garbage', NOW))).toBe('UNAUTHENTICATED');
    expect((await bookingById(out.bookingId)).status).toBe('Confirmed');
  });

  it('booking.release cancels expired Held rows (and their event) and leaves live holds alone', async () => {
    const page = await livePage();
    expect(listSchedules()).toContain('booking.release');
    const [expired, fresh] = await ledger.append(ctx, 'Booking', [
      { BookingPageId: page.Id, OwnerId: page.OwnerId, Source: 'Page', Status: 'Held', StartAt: '2026-11-16T15:00:00Z', EndAt: '2026-11-16T15:30:00Z', HeldUntil: '2026-10-28T14:00:00Z', DedupeKey: `rel-a-${n}` },
      { BookingPageId: page.Id, OwnerId: page.OwnerId, Source: 'Page', Status: 'Held', StartAt: '2026-11-16T16:00:00Z', EndAt: '2026-11-16T16:30:00Z', HeldUntil: '2026-10-28T15:30:00Z', DedupeKey: `rel-b-${n}` },
    ]);
    const r = await releaseExpiredHolds({ ...ctx, now: NOW });
    expect(r.released).toBeGreaterThanOrEqual(1);
    expect((await bookingById(expired!)).status).toBe('Cancelled');
    expect((await bookingById(fresh!)).status).toBe('Held');
    const r2 = await releaseExpiredHolds({ ...ctx, now: NOW });
    expect(r2.released).toBe(0);
  });

  it('the contact timeline shows the booking', async () => {
    const page = await livePage();
    const out = await book(ctx.db, page.Slug as string, input('2026-11-17T15:00:00Z'));
    const b = await bookingById(out.bookingId);
    const t = await timeline(ctx, { type: 'Contact', id: b.contact_id as string });
    const item = t.items.find((i) => i.kind === 'booking');
    expect(item).toBeDefined();
    expect(item!.record).toMatchObject({ Id: out.bookingId, Status: 'Confirmed', PageName: page.Name });
  });
});

// ── Booking page settings and permission ───────────────────────────────────────────────────────────────

describe('saveBookingPage', () => {
  it('a Sales user saves their own page; others need booking.manageAll; Contributors cannot', async () => {
    const sam = await addUser(w, `Sam${++n}`, 'Sales');
    const samConn = await connect(sam.ctx, FULL_SCOPE);
    const own = await saveBookingPage(sam.ctx, { name: 'Sam intro', slug: `sam-intro-${n}`, mailboxConnectionId: samConn, Availability: { timeZone: 'America/New_York', windows: WINDOWS } });
    expect(own).toMatchObject({ OwnerId: sam.user.Id, Status: 'Draft', DurationMinutes: 30 });
    const edited = await saveBookingPage(sam.ctx, { Id: own.Id, name: 'Sam intro call', slug: own.Slug as string, mailboxConnectionId: samConn, Status: 'Live' });
    expect(edited).toMatchObject({ Name: 'Sam intro call', Status: 'Live' });

    const ownerPage = await livePage();
    expect(await code(saveBookingPage(sam.ctx, { Id: ownerPage.Id, name: 'Hijack', slug: ownerPage.Slug as string, mailboxConnectionId: samConn }))).toBe('NOT_FOUND');
    expect(await code(saveBookingPage(sam.ctx, { name: 'For Morgan', slug: `for-morgan-${n}`, mailboxConnectionId: connId, OwnerId: ctx.actor.userId }))).toBe('PERMISSION_DENIED');
    // Owner holds booking.manageAll and may edit Sam's page.
    const byOwner = await saveBookingPage(ctx, { Id: own.Id, name: 'Sam intro (edited by Morgan)', slug: own.Slug as string, mailboxConnectionId: samConn });
    expect(byOwner.OwnerId).toBe(sam.user.Id);

    const cara = await addUser(w, `Cara${++n}`, 'Contributor');
    expect(await code(saveBookingPage(cara.ctx, { name: 'No', slug: `no-${n}`, mailboxConnectionId: connId }))).toBe('PERMISSION_DENIED');
  });

  it('validates slug, calendar ownership, availability and durations', async () => {
    const sam = await addUser(w, `Sid${++n}`, 'Sales');
    const base = { name: 'Check', mailboxConnectionId: connId };
    expect(await code(saveBookingPage(ctx, { ...base, slug: 'Bad Slug!' }))).toBe('VALIDATION');
    expect(await code(saveBookingPage(ctx, { ...base, slug: 'm' }))).toBe('VALIDATION');
    expect(await code(saveBookingPage(ctx, { ...base, slug: `ok-${n}`, Availability: { timeZone: 'Nowhere/City', windows: WINDOWS } }))).toBe('VALIDATION');
    expect(await code(saveBookingPage(ctx, { ...base, slug: `ok-${n}`, Availability: { timeZone: 'UTC', windows: [{ day: 9, startMinute: 0, endMinute: 60 }] } }))).toBe('VALIDATION');
    expect(await code(saveBookingPage(ctx, { ...base, slug: `ok-${n}`, Availability: { timeZone: 'UTC', windows: [{ day: 1, startMinute: 600, endMinute: 540 }] } }))).toBe('VALIDATION');
    expect(await code(saveBookingPage(ctx, { ...base, slug: `ok-${n}`, DurationMinutes: 0 }))).toBe('VALIDATION');
    const samConn = await connect(sam.ctx, FULL_SCOPE);
    expect(await code(saveBookingPage(ctx, { name: 'Wrong calendar', slug: `wrong-cal-${n}`, mailboxConnectionId: samConn }))).toBe('VALIDATION');
    const taken = await livePage();
    expect(await code(saveBookingPage(ctx, { ...base, slug: taken.Slug as string }))).not.toBe('OK');
  });
});

// ── Public routes ──────────────────────────────────────────────────────────────────────────────────────

describe('public routes', () => {
  const h = () => ({ db: ctx.db, ip: SCAN_IP, now: NOW });

  it('the page lists slots in the visitor time zone and escapes page text', async () => {
    const page = await livePage({ name: 'Intro <script>alert(1)</script>' });
    const res = (await pageGet(new Request(`${LINKS}/p/b/${String(page.Slug)}?tz=Europe/London&from=2026-11-02`), h())) as Response;
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain('<script>alert(1)');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('2026-11-02T15:00:00+00:00');
    expect(html).toContain('Europe/London');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const missing = (await pageGet(new Request(`${LINKS}/p/b/not-a-page`), h())) as Response;
    expect(missing.status).toBe(404);
  });

  it('a page without the calendar write scope says bookings are not available', async () => {
    const page = await livePage({ mailboxConnectionId: roConnId });
    const res = (await pageGet(new Request(`${LINKS}/p/b/${String(page.Slug)}?tz=UTC`), h())) as Response;
    expect(await res.text()).toMatch(/not available/i);
  });

  it('POST book (form post) confirms with a manage link; manage GET changes nothing; manage POST cancels', async () => {
    const page = await livePage();
    const body = new URLSearchParams({ startAt: '2026-11-18T15:00:00Z', timeZone: 'America/Chicago', name: 'Route Booker', email: addr(), clientKey: ck(), topic: 'Pricing', renderedAt: renderToken(new Date(NOW.getTime() - 10_000)) });
    const res = (await bookPost(new Request(`${LINKS}/p/b/${String(page.Slug)}/book`, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } }), h())) as Response;
    expect(res.status).toBe(200);
    const html = await res.text();
    const m = /href="\/p\/b\/m\/([^"]+)"/.exec(html);
    expect(m).not.toBeNull();
    const token = decodeURIComponent(m![1]!);
    const [b] = (await bookingsAt(page.Id as string, '2026-11-18T15:00:00Z')).filter((x) => x.status === 'Confirmed');
    expect(b).toBeDefined();

    const get = (await manageGet(new Request(`${LINKS}/p/b/m/${encodeURIComponent(token)}`), h())) as Response;
    expect(await get.text()).toContain('Cancel');
    expect((await bookingById(b!.id as string)).status).toBe('Confirmed');
    const post = (await managePost(new Request(`${LINKS}/p/b/m/${encodeURIComponent(token)}`, { method: 'POST' }), h())) as Response;
    expect(post.status).toBe(200);
    expect((await bookingById(b!.id as string)).status).toBe('Cancelled');
  });

  it('POST book of a taken slot shows "That time is no longer available"', async () => {
    const page = await livePage();
    await book(ctx.db, page.Slug as string, input('2026-11-18T16:00:00Z'));
    const body = JSON.stringify({ startAt: '2026-11-18T16:00:00Z', timeZone: 'UTC', name: 'Late', email: addr(), clientKey: ck(), answers: { topic: 'x' }, renderedAt: renderToken(new Date(NOW.getTime() - 10_000)) });
    const res = (await bookPost(new Request(`${LINKS}/p/b/${String(page.Slug)}/book`, { method: 'POST', body, headers: { 'content-type': 'application/json' } }), h())) as Response;
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: 'CONFLICT', message: 'That time is no longer available.' } });
  });
});

// ── Privacy (Ruling 2) ─────────────────────────────────────────────────────────────────────────────────

describe('privacy', () => {
  it('no raw IP is stored in any table after bookings', async () => {
    const cols = await rows<{ table_name: string; column_name: string }>(ctx.db, sql`select table_name, column_name from information_schema.columns
      where table_schema = 'public' and data_type in ('text', 'character varying', 'jsonb', 'json')`);
    const hits: string[] = [];
    for (const c of cols) {
      const q = sql.raw(`select count(*)::int as n from "${c.table_name}" where "${c.column_name}"::text like '%${SCAN_IP}%'`);
      if ((await rows<{ n: number }>(ctx.db, q))[0]!.n) hits.push(`${c.table_name}.${c.column_name}`);
    }
    expect(hits).toEqual([]);
  });
});

