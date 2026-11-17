/** Hosted booking pages: slots, booking, cancel, confirmation (package 3.B2). */
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { logActivity } from '../crm/activity';
import { registerTimelineSource, type TimelineItem } from '../crm/timeline';
import { canWriteCalendar, cancelCalendarEvent, createCalendarEvent, freeBusy } from '../integrations/mailbox';
import { botVerifier } from '../integrations/turnstile';
import { has, need, withTx, type Ctx } from '../platform/context';
import { denied, invalid, notFound, OpsError } from '../platform/errors';
import { register, schedule, systemCtx } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import * as rec from '../platform/records';
import { hit } from '../public/ratelimit';
import { signToken, verifyToken } from '../public/tokens';
import { identify } from './identity';
import { sendOperational } from './preview';
import { recordWebEvent } from './web-events';

const SYS = { system: true } as const;
const MIN_MS = 60_000;
const DAY_MS = 86_400_000;
/** A Held row blocks its slot this long while the calendar event is created; booking.release frees it afterwards. */
const HOLD_MS = 10 * MIN_MS;
/** Booking attempts per page per hour, and live bookings per email address per page per day. */
const PAGE_LIMIT = 30;
const PER_EMAIL_PER_DAY = 1;
const MAX_RANGE_DAYS = 62;
const ANSWERS_MAX = 4096;
const ANSWER_MAX = 500;
const MANAGE_PURPOSE = 'p3.book';
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** Slugs that collide with fixed routes under /p/b/. */
const RESERVED_SLUGS = new Set(['m']);
const EMAIL_RE = /^[^\s@<>(),;:"[\]]{1,64}@[^\s@<>(),;:"[\]]+\.[^\s@<>(),;:"[\]]+$/;
const CLIENT_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const VISITOR_RE = /^[A-Za-z0-9_-]{22}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const PAGE_FIELDS = ['DurationMinutes', 'BufferMinutes', 'MinNoticeMinutes', 'MaxDaysAhead', 'Availability', 'Questions', 'Location', 'LocationDetail',
  'ConfirmEmailId', 'Status', 'ServiceLine'] as const;

/** Ruling 3: the one answer a visitor gets when a slot cannot be booked. */
const slotTaken = () => new OpsError('CONFLICT', 'That time is no longer available.', 'Pick another time.', { reason: 'SLOT_TAKEN' });
const unavailable = () => new OpsError('UNAVAILABLE', 'This booking page is not taking bookings right now.', 'Try again later or contact us another way.');
const UNAVAILABLE_REASON = 'Bookings are not available on this page right now.';
const cap = (v: unknown, n: number): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n) : '');
const isUnique = (e: unknown) => { const x = e as { code?: string; cause?: { code?: string } }; return (x.code ?? x.cause?.code) === '23505'; };
const iso = (t: number) => new Date(t).toISOString();

// ── Time zones (Intl only, no dependencies) ─────────────────────────────────────────────────────────────

const FORMATS = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = FORMATS.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    FORMATS.set(tz, f);
  }
  return f;
}

/** True when `tz` is an IANA time zone this runtime knows. */
export function isTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { fmt(tz); return true; } catch { return false; }
}

interface Wall { y: number; m: number; d: number; minute: number; second: number }
function wall(tz: string, t: number): Wall {
  const p: Record<string, number> = {};
  for (const x of fmt(tz).formatToParts(new Date(t))) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p.year!, m: p.month!, d: p.day!, minute: (p.hour! % 24) * 60 + p.minute!, second: p.second! };
}
/** Minutes the zone is ahead of UTC at instant t. */
function offsetMinutes(tz: string, t: number): number {
  const w = wall(tz, t);
  return Math.round((Date.UTC(w.y, w.m - 1, w.d, 0, w.minute, w.second) - Math.floor(t / 1000) * 1000) / MIN_MS);
}
/** The instant of a local wall time, or null when the time does not exist there (a spring-forward gap). */
function localToUtc(tz: string, y: number, m: number, d: number, minute: number): number | null {
  const guess = Date.UTC(y, m - 1, d, 0, minute);
  let t = guess - offsetMinutes(tz, guess) * MIN_MS;
  const o2 = offsetMinutes(tz, t);
  t = guess - o2 * MIN_MS;
  const back = wall(tz, t);
  const want = new Date(Date.UTC(y, m - 1, d, 0, minute));
  if (back.y !== want.getUTCFullYear() || back.m !== want.getUTCMonth() + 1 || back.d !== want.getUTCDate() || back.minute !== want.getUTCHours() * 60 + want.getUTCMinutes()) return null;
  return t;
}
const pad = (v: number, n = 2) => String(Math.abs(v)).padStart(n, '0');
/** `2026-11-02T09:00:00-06:00`: the instant written as wall time in `tz` with its offset. */
export function formatInZone(t: number, tz: string): string {
  const w = wall(tz, t);
  const off = offsetMinutes(tz, t);
  return `${pad(w.y, 4)}-${pad(w.m)}-${pad(w.d)}T${pad(Math.floor(w.minute / 60))}:${pad(w.minute % 60)}:${pad(w.second)}${off < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

/** A range bound: a date (midnight in `tz`; `end` takes the next midnight) or an ISO instant. */
function bound(v: string, tz: string, end: boolean): number {
  const m = DATE_RE.exec(typeof v === 'string' ? v.trim() : '');
  if (m) {
    const day = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + (end ? 1 : 0)));
    const t = localToUtc(tz, day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 0) ?? localToUtc(tz, day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), 60);
    if (t !== null) return t;
  }
  const t = Date.parse(String(v));
  if (!Number.isFinite(t)) throw invalid(`"${String(v).slice(0, 40)}" is not a date.`, 'Use a date such as 2026-11-02 or an ISO time.');
  return t;
}

// ── Page model ──────────────────────────────────────────────────────────────────────────────────────────

interface Window { day: number; startMinute: number; endMinute: number }
interface Availability { timeZone: string; windows: Window[] }
interface Question { id: string; label: string; required?: boolean }

function availabilityOf(page: Row): Availability {
  const a = page.Availability as Partial<Availability> | null;
  const tz = isTimeZone(a?.timeZone) ? a!.timeZone! : 'UTC';
  const windows = Array.isArray(a?.windows) ? a!.windows.filter((w): w is Window => !!w && Number.isInteger(w.day) && Number.isInteger(w.startMinute) && Number.isInteger(w.endMinute)) : [];
  return { timeZone: tz, windows };
}
const questionsOf = (page: Row): Question[] => (Array.isArray(page.Questions) ? (page.Questions as Question[]).filter((q) => q && typeof q.id === 'string') : []);
const num = (v: unknown, dflt: number) => (typeof v === 'number' && Number.isFinite(v) ? v : dflt);
const rules = (page: Row) => ({
  duration: num(page.DurationMinutes, 30) * MIN_MS, buffer: num(page.BufferMinutes, 0) * MIN_MS,
  notice: num(page.MinNoticeMinutes, 240) * MIN_MS, horizon: num(page.MaxDaysAhead, 30) * DAY_MS,
});

async function livePage(db: Db, sys: Ctx, slug: string): Promise<Row> {
  const o = OBJECTS.BookingPage!;
  const s = typeof slug === 'string' ? slug.trim().toLowerCase() : '';
  const [r] = SLUG_RE.test(s) ? await rows<{ id: string }>(db, sql`select "id" from ${sql.raw(`"${o.table}"`)} where "slug" = ${s} and "status" = 'Live' and not "is_deleted" limit 1`) : [];
  const page = r ? await rec.loadRaw(sys, o, r.id, { unscoped: true }) : null;
  if (!page) throw notFound('booking page', s || String(slug).slice(0, 64));
  return page;
}
async function connectionOf(sys: Ctx, page: Row): Promise<Row | null> {
  return rec.loadRaw(sys, OBJECTS.MailboxConnection!, String(page.MailboxConnectionId), { unscoped: true });
}
/** The System actor standing in as the page owner, so the owner's own calendar connection is in scope. */
const asOwner = (sys: Ctx, page: Row): Ctx => ({ ...sys, actor: { ...sys.actor, userId: String(page.OwnerId) } });

/** Slot starts (ms) on the page grid inside [from, to), after minimum notice and inside the horizon. */
function grid(page: Row, from: number, to: number, now: number): number[] {
  const { timeZone, windows } = availabilityOf(page);
  const r = rules(page);
  const lo = Math.max(from, now + r.notice);
  const hi = Math.min(to, now + r.horizon + 1);
  if (hi <= lo || r.duration <= 0) return [];
  const out: number[] = [];
  const first = wall(timeZone, lo - DAY_MS);
  const last = wall(timeZone, hi + DAY_MS);
  const stop = Date.UTC(last.y, last.m - 1, last.d);
  for (let day = Date.UTC(first.y, first.m - 1, first.d); day <= stop; day += DAY_MS) {
    const dt = new Date(day);
    const dow = dt.getUTCDay();
    for (const w of windows) {
      if (w.day !== dow) continue;
      for (let m = w.startMinute; m + r.duration / MIN_MS <= w.endMinute; m += r.duration / MIN_MS) {
        const t = localToUtc(timeZone, dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), m);
        if (t !== null && t >= lo && t < hi) out.push(t);
      }
    }
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

type Block = { start: number; end: number };
/** Confirmed bookings and live holds of the page owner overlapping the range. */
async function bookedBlocks(db: Db, ownerId: string, from: number, to: number, now: Date): Promise<Block[]> {
  const found = await rows<{ start_at: string | Date; end_at: string | Date }>(db, sql`select "start_at", "end_at" from "booking"
    where "owner_id" = ${ownerId} and ("status" = 'Confirmed' or ("status" = 'Held' and "held_until" > ${now.toISOString()}::timestamptz))
      and "start_at" < ${iso(to)}::timestamptz and "end_at" > ${iso(from)}::timestamptz`);
  return found.map((b) => ({ start: new Date(b.start_at).getTime(), end: new Date(b.end_at).getTime() }));
}
const clashes = (start: number, page: Row, blocks: Block[]) => {
  const r = rules(page);
  return blocks.some((b) => start - r.buffer < b.end && start + r.duration + r.buffer > b.start);
};
const toBlocks = (busy: { start: string; end: string }[]): Block[] =>
  busy.map((b) => ({ start: Date.parse(b.start), end: Date.parse(b.end) })).filter((b) => Number.isFinite(b.start) && Number.isFinite(b.end));

// ── Settings ────────────────────────────────────────────────────────────────────────────────────────────

function checkInt(v: unknown, label: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw invalid(`${label} must be a whole number from ${min} to ${max}.`);
  return v;
}
function checkAvailability(v: unknown): Availability {
  const a = v as Partial<Availability> | null;
  if (!a || typeof a !== 'object' || Array.isArray(a)) throw invalid('Availability must be { timeZone, windows }.');
  if (!isTimeZone(a.timeZone)) throw invalid('Availability.timeZone is not a time zone this system knows.', 'Use an IANA name such as America/Chicago.');
  if (!Array.isArray(a.windows) || a.windows.length > 50) throw invalid('Availability.windows must be a list of up to 50 windows.');
  const windows = a.windows.map((w: Partial<Window>, i: number) => {
    const day = checkInt(w?.day, `Availability.windows[${i}].day`, 0, 6);
    const startMinute = checkInt(w?.startMinute, `Availability.windows[${i}].startMinute`, 0, 1439);
    const endMinute = checkInt(w?.endMinute, `Availability.windows[${i}].endMinute`, 1, 1440);
    if (endMinute <= startMinute) throw invalid(`Availability.windows[${i}] must end after it starts.`);
    return { day, startMinute, endMinute };
  });
  return { timeZone: a.timeZone, windows };
}
function checkQuestions(v: unknown): Question[] {
  if (!Array.isArray(v) || v.length > 10) throw invalid('Questions must be a list of up to 10 questions.');
  const seen = new Set<string>();
  return v.map((q: Partial<Question>, i: number) => {
    if (!q || typeof q.id !== 'string' || !/^[A-Za-z0-9_]{1,32}$/.test(q.id) || seen.has(q.id)) throw invalid(`Questions[${i}].id must be a unique short id (letters, digits, underscore).`);
    seen.add(q.id);
    const label = cap(q.label, 200);
    if (!label) throw invalid(`Questions[${i}] needs a label.`);
    return { id: q.id, label, required: q.required === true };
  });
}

/** Creates or changes the caller's booking page (booking.manage; others' pages need booking.manageAll). */
export async function saveBookingPage(ctx: Ctx, input: Partial<Row> & { name: string; slug: string; mailboxConnectionId: string }): Promise<Row> {
  need(ctx, 'booking.manage');
  const id = typeof input.Id === 'string' && input.Id ? input.Id : null;
  const prev = id ? await rec.get(ctx, 'BookingPage', id) : null; // row-scoped: someone else's page is NOT_FOUND without manageAll
  const ownerId = String(input.OwnerId ?? prev?.OwnerId ?? ctx.actor.userId);
  if (ownerId !== (prev?.OwnerId ?? ctx.actor.userId) && !has(ctx, 'booking.manageAll')) throw denied("manage other people's booking pages", "Edit anyone's booking pages and see all bookings");
  const name = cap(input.name, 200);
  if (!name) throw invalid('A booking page needs a name.');
  const slug = typeof input.slug === 'string' ? input.slug.trim().toLowerCase() : '';
  if (!SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug)) throw invalid('The slug must be lower-case letters, digits and dashes (up to 64), and not "m".', 'For example: intro-call.');
  const [conn] = await rows<{ user_id: string }>(ctx.db, sql`select "user_id" from "mailbox_connection" where "id" = ${String(input.mailboxConnectionId)} and not "is_deleted"`);
  if (!conn || conn.user_id !== ownerId) throw invalid('Pick a calendar the page owner has connected.', 'Connect the owner\'s Google account in Settings first.');

  const values: Row = { Name: name, Slug: slug, MailboxConnectionId: String(input.mailboxConnectionId) };
  for (const k of PAGE_FIELDS) if (input[k] !== undefined) values[k] = input[k];
  if (values.DurationMinutes !== undefined) checkInt(values.DurationMinutes, 'DurationMinutes', 5, 480);
  if (values.BufferMinutes !== undefined) checkInt(values.BufferMinutes, 'BufferMinutes', 0, 240);
  if (values.MinNoticeMinutes !== undefined) checkInt(values.MinNoticeMinutes, 'MinNoticeMinutes', 0, 60 * 24 * 60);
  if (values.MaxDaysAhead !== undefined) checkInt(values.MaxDaysAhead, 'MaxDaysAhead', 1, 365);
  if (values.Availability !== undefined && values.Availability !== null) values.Availability = checkAvailability(values.Availability);
  if (!prev && values.Availability == null) {
    values.Availability = { timeZone: isTimeZone(ctx.actor.timeZone) ? ctx.actor.timeZone : 'UTC', windows: [1, 2, 3, 4, 5].map((day) => ({ day, startMinute: 540, endMinute: 1020 })) };
  }
  if (values.Questions !== undefined && values.Questions !== null) values.Questions = checkQuestions(values.Questions);
  if (typeof values.ConfirmEmailId === 'string' && values.ConfirmEmailId) {
    const [e] = await rows<{ class: string }>(ctx.db, sql`select "class" from "email" where "id" = ${values.ConfirmEmailId} and not "is_deleted"`);
    if (!e || e.class !== 'Operational') throw invalid('The confirmation email must be an Operational email.');
  }
  if (prev) {
    if (input.OwnerId !== undefined) values.OwnerId = ownerId;
    return rec.update(ctx, 'BookingPage', prev.Id as string, values);
  }
  return rec.create(ctx, 'BookingPage', { ...values, OwnerId: ownerId });
}

/** The public face of a Live page: name, length, location and questions (never the owner's calendar). */
export async function publicPage(db: Db, slug: string): Promise<{ name: string; slug: string; durationMinutes: number; location: string; locationDetail: string | null; questions: Question[]; timeZone: string }> {
  const sys = await systemCtx(db);
  const page = await livePage(db, sys, slug);
  return {
    name: String(page.Name ?? ''), slug: String(page.Slug), durationMinutes: num(page.DurationMinutes, 30), location: String(page.Location ?? 'Meet'),
    locationDetail: page.Location === 'Meet' ? null : (page.LocationDetail as string | null) ?? null, questions: questionsOf(page), timeZone: availabilityOf(page).timeZone,
  };
}

// ── Slots ───────────────────────────────────────────────────────────────────────────────────────────────

/** Slots in the visitor's time zone: availability windows minus free/busy, Held and Confirmed bookings, buffers,
 *  minimum notice and the horizon. Unavailable (empty with a reason) when the connection cannot write the calendar. */
export async function slots(db: Db, slug: string, input: { from: string; to: string; timeZone: string; now?: Date }): Promise<{ slots: string[]; reason?: string }> {
  const now = input.now ?? new Date();
  if (!isTimeZone(input.timeZone)) throw invalid('That time zone is not one this system knows.', 'Use an IANA name such as Europe/London.');
  const sys = await systemCtx(db, now);
  const page = await livePage(db, sys, slug);
  const conn = await connectionOf(sys, page);
  if (!conn || !canWriteCalendar(conn)) return { slots: [], reason: UNAVAILABLE_REASON };
  const from = bound(input.from, input.timeZone, false);
  const to = Math.min(bound(input.to, input.timeZone, true), from + MAX_RANGE_DAYS * DAY_MS);
  const starts = grid(page, from, to, now.getTime());
  if (!starts.length) return { slots: [] };
  const r = rules(page);
  const lo = starts[0]! - r.buffer;
  const hi = starts[starts.length - 1]! + r.duration + r.buffer;
  let busy: Block[];
  try {
    busy = toBlocks(await freeBusy(asOwner(sys, page), String(page.MailboxConnectionId), new Date(lo), new Date(hi)));
  } catch (e) {
    console.error('[booking] free/busy failed', e instanceof OpsError ? e.message : 'error');
    return { slots: [], reason: UNAVAILABLE_REASON };
  }
  const blocks = [...busy, ...(await bookedBlocks(db, String(page.OwnerId), lo, hi, now))];
  return { slots: starts.filter((t) => !clashes(t, page, blocks)).map((t) => formatInZone(t, input.timeZone)) };
}

// ── Book ────────────────────────────────────────────────────────────────────────────────────────────────

function cleanAnswers(page: Row, raw: unknown): Record<string, string> {
  const given = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const out: Record<string, string> = {};
  for (const q of questionsOf(page)) {
    const v = cap(given[q.id], ANSWER_MAX);
    if (!v) {
      if (q.required) throw invalid(`Please answer "${q.label}".`);
      continue;
    }
    out[q.id] = v;
    if (JSON.stringify(out).length > ANSWERS_MAX) { delete out[q.id]; break; }
  }
  return out;
}

function splitName(name: string, email: string): { first: string; last: string } {
  const parts = name.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first: '', last: email.split('@')[0]!.slice(0, 100) };
  if (parts.length === 1) return { first: '', last: parts[0]!.slice(0, 100) };
  return { first: parts.slice(0, -1).join(' ').slice(0, 100), last: parts[parts.length - 1]!.slice(0, 100) };
}

/** Matches the contact by lower-case email (blank names filled only) or creates one with Source Booking, owned by the page owner. */
async function matchOrCreate(tx: Ctx, email: string, name: string, ownerId: string): Promise<string> {
  const n = splitName(name, email);
  const [c] = await rows<Row>(tx.db, sql`select "id", "first_name", "last_name" from "contact" where lower("email") = ${email} and not "is_deleted" order by "created_date" limit 1`);
  if (c) {
    const fill: Row = {};
    if (!c.first_name && n.first) fill.FirstName = n.first;
    if (!c.last_name && n.last) fill.LastName = n.last;
    if (Object.keys(fill).length) await rec.update(tx, 'Contact', c.id as string, fill, SYS);
    return c.id as string;
  }
  const made = await rec.create(tx, 'Contact', { ...(n.first ? { FirstName: n.first } : {}), LastName: n.last, Email: email, Source: 'Booking', OwnerId: ownerId }, SYS);
  return made.Id as string;
}

const manageToken = (bookingId: string, endAt: number, now: Date) =>
  signToken(MANAGE_PURPOSE, { b: bookingId }, Math.max(3600, Math.ceil((endAt - now.getTime()) / 1000) + 30 * 86_400), now);

async function cancelRow(ctx: Ctx, id: string): Promise<void> {
  await ledger.update(ctx, 'Booking', [id], { Status: 'Cancelled', CancelledAt: ctx.now.toISOString(), HeldUntil: null });
}

/** Under a per-page advisory lock: re-checks the slot, holds it, creates the calendar event, confirms, logs the Meeting
 *  activity, sends the Operational confirmation through the gate, identifies the visitor, emits the Booking event.
 *  At most 30 attempts per page per hour (RATE_LIMITED) and one live booking per email per page per 24 hours (CONFLICT). */
export async function book(db: Db, slug: string, input: { startAt: string; timeZone: string; name: string; email: string; answers?: Record<string, string>; visitorId?: string; botToken?: string; clientKey: string; ip: string; now?: Date }): Promise<{ bookingId: string; manageToken: string }> {
  const now = input.now ?? new Date();
  const sys = await systemCtx(db, now);
  const page = await livePage(db, sys, slug);
  const byPage = await hit(db, `book:page:${String(page.Id)}`, PAGE_LIMIT, 3600, now);
  if (!byPage.allowed) throw new OpsError('RATE_LIMITED', 'This booking page is busy right now.', 'Try again in an hour.');
  if (!isTimeZone(input.timeZone)) throw invalid('That time zone is not one this system knows.', 'Reload the page and try again.');
  const email = cap(input.email, 254).toLowerCase();
  if (!EMAIL_RE.test(email)) throw invalid('Please enter a valid email address.');
  const name = cap(input.name, 200);
  const start = Date.parse(String(input.startAt));
  if (!Number.isFinite(start)) throw invalid('Pick a time from the list.');
  if (typeof input.clientKey !== 'string' || !CLIENT_KEY_RE.test(input.clientKey)) throw invalid('The booking is missing its key.', 'Reload the page and try again.');
  const r = rules(page);
  const end = start + r.duration;
  const dedupeKey = `page:${String(page.Id)}:${input.clientKey}`;

  const replay = async (): Promise<{ bookingId: string; manageToken: string } | null> => {
    const [p] = await rows<{ id: string; status: string; end_at: string | Date }>(db, sql`select "id", "status", "end_at" from "booking" where "dedupe_key" = ${dedupeKey} limit 1`);
    if (!p) return null;
    if (p.status === 'Cancelled') throw slotTaken();
    return { bookingId: p.id, manageToken: manageToken(p.id, new Date(p.end_at).getTime(), now) };
  };
  const prior = await replay();
  if (prior) return prior;

  const answers = cleanAnswers(page, input.answers);
  const verifier = botVerifier();
  if (verifier) {
    const v = await verifier.verify(String(input.botToken ?? ''), String(input.ip ?? ''));
    if (!v.ok) throw invalid('We could not confirm this booking came from a person.', 'Reload the page and try again.');
  }
  const conn = await connectionOf(sys, page);
  if (!conn || !canWriteCalendar(conn)) throw unavailable();
  if (!grid(page, start, start + 1, now.getTime()).includes(start)) throw slotTaken();

  // Ruling 3: hold the slot under a row lock on the page; the (page, start) unique index is the backstop.
  let bookingId: string;
  try {
    bookingId = await withTx(sys, async (tx) => {
      await rows(tx.db, sql`select "id" from ${sql.raw(`"${OBJECTS.BookingPage!.table}"`)} where "id" = ${page.Id} for update`);
      if (clashes(start, page, await bookedBlocks(tx.db, String(page.OwnerId), start - r.buffer, end + r.buffer, now))) throw slotTaken();
      const [same] = await rows<{ n: number }>(tx.db, sql`select count(*)::int as "n" from "booking" b join "contact" c on c."id" = b."contact_id"
        where b."booking_page_id" = ${page.Id} and b."status" in ('Held', 'Confirmed') and lower(c."email") = ${email}
          and b."created_date" > ${iso(now.getTime() - DAY_MS)}::timestamptz`);
      if ((same?.n ?? 0) >= PER_EMAIL_PER_DAY) {
        throw new OpsError('CONFLICT', 'You already have a booking on this page.', 'Use the link in your confirmation email to change it, or try again tomorrow.');
      }
      const [id] = await ledger.append(tx, 'Booking', [{
        BookingPageId: page.Id, OwnerId: page.OwnerId, Source: 'Page', Status: 'Held', StartAt: iso(start), EndAt: iso(end), TimeZone: input.timeZone,
        Answers: answers, HeldUntil: iso(now.getTime() + HOLD_MS), DedupeKey: dedupeKey,
      }]);
      return id!;
    });
  } catch (e) {
    if (!isUnique(e)) throw e;
    const again = await replay();
    if (again) return again;
    throw slotTaken();
  }

  // Re-check Google free/busy, then create the event; any failure cancels the hold (never left Held or Confirmed).
  const owner = asOwner(sys, page);
  const connectionId = String(page.MailboxConnectionId);
  let eventId: string;
  try {
    const busy = toBlocks(await freeBusy(owner, connectionId, new Date(start - r.buffer), new Date(end + r.buffer)));
    if (clashes(start, page, busy)) throw slotTaken();
    const lines = questionsOf(page).filter((q) => answers[q.id]).map((q) => `${q.label}\n${answers[q.id]}`);
    if (page.Location !== 'Meet' && page.LocationDetail) lines.unshift(`Location: ${String(page.LocationDetail)}`);
    const ev = await createCalendarEvent(owner, connectionId, {
      summary: `${String(page.Name ?? 'Meeting')}: ${name || email}`, startAt: iso(start), endAt: iso(end), attendees: [email],
      description: lines.join('\n\n') || undefined, meet: page.Location === 'Meet', requestId: bookingId,
    });
    eventId = ev.eventId;
  } catch (e) {
    if (!(e instanceof OpsError && e.details?.reason === 'SLOT_TAKEN')) console.error('[booking] calendar step failed', e instanceof OpsError ? e.message : 'error');
    await cancelRow(sys, bookingId);
    throw slotTaken();
  }
  await ledger.update(sys, 'Booking', [bookingId], { CalendarEventId: eventId });

  let contactId: string;
  try {
    contactId = await withTx(sys, async (tx) => {
      // Confirm only a row that is still Held: booking.release may have cancelled the hold while Google was called.
      const [held] = await rows(tx.db, sql`select 1 from "booking" where "id" = ${bookingId} and "status" = 'Held' for update`);
      if (!held) throw slotTaken();
      const cid = await matchOrCreate(tx, email, name, String(page.OwnerId));
      const activity = await logActivity(tx, {
        type: 'Meeting', subject: `Booked: ${String(page.Name ?? 'meeting')}`.slice(0, 200), links: [{ type: 'Contact', ref: cid }], startAt: iso(start), endAt: iso(end),
      });
      await ledger.update(tx, 'Booking', [bookingId], { Status: 'Confirmed', ContactId: cid, ActivityId: activity.Id, HeldUntil: null });
      const visitorId = typeof input.visitorId === 'string' && VISITOR_RE.test(input.visitorId) ? input.visitorId : null;
      if (visitorId) await identify(tx, { visitorId, contactId: cid, by: 'Booking', at: now });
      await recordWebEvent(tx, {
        Type: 'Booking', Name: 'Booking', Source: 'Booking', ContactId: cid, VisitorId: visitorId, Path: `/p/b/${String(page.Slug)}`,
        Properties: { bookingPageId: page.Id, bookingId }, IsBot: false, EventKey: `booking:${bookingId}`, OccurredAt: now.toISOString(),
      });
      return cid;
    });
  } catch (e) {
    try { await cancelCalendarEvent(owner, connectionId, eventId); } catch { /* already gone, or logged by the next release run */ }
    const released = e instanceof OpsError && e.details?.reason === 'SLOT_TAKEN';
    if (!released) await cancelRow(sys, bookingId); // a released row is already Cancelled; leave its CancelledAt
    throw released ? slotTaken() : e;
  }
  if (typeof page.ConfirmEmailId === 'string' && page.ConfirmEmailId) {
    try {
      await sendOperational(sys, { emailId: page.ConfirmEmailId, contactId, recordType: 'Booking', recordId: bookingId });
    } catch (e) {
      console.error('[booking] confirmation send failed', e instanceof OpsError ? e.message : 'error');
    }
  }
  return { bookingId, manageToken: manageToken(bookingId, end, now) };
}

// ── Manage and cancel ───────────────────────────────────────────────────────────────────────────────────

function bookingIdOf(token: string, now: Date): string {
  const d = verifyToken<{ b?: unknown }>(MANAGE_PURPOSE, token, now);
  if (typeof d.b !== 'string') throw new OpsError('UNAUTHENTICATED', 'This link is not valid or has expired.', 'Ask for a new link.');
  return d.b;
}

/** What the manage page shows for a valid token: status, times, the page name. */
export async function bookingForManage(db: Db, manageToken: string, now?: Date): Promise<{ bookingId: string; status: string; startAt: string; endAt: string; timeZone: string; pageName: string; slug: string }> {
  const id = bookingIdOf(manageToken, now ?? new Date());
  const [b] = await rows<Row>(db, sql`select b."id", b."status", b."start_at", b."end_at", b."time_zone", p."name" as "page_name", p."slug"
    from "booking" b left join ${sql.raw(`"${OBJECTS.BookingPage!.table}"`)} p on p."id" = b."booking_page_id" where b."id" = ${id}`);
  if (!b) throw notFound('booking', id);
  return {
    bookingId: b.id, status: b.status, startAt: new Date(b.start_at).toISOString(), endAt: new Date(b.end_at).toISOString(),
    timeZone: isTimeZone(b.time_zone) ? b.time_zone : 'UTC', pageName: String(b.page_name ?? ''), slug: String(b.slug ?? ''),
  };
}

/** Cancels the booking and its calendar event; a manage token works once. */
export async function cancelBooking(db: Db, manageToken: string, now?: Date): Promise<{ cancelled: boolean }> {
  const at = now ?? new Date();
  const id = bookingIdOf(manageToken, at);
  const sys = await systemCtx(db, at);
  const found = await withTx(sys, async (tx) => {
    const [b] = await rows<Row>(tx.db, sql`select "id", "status", "calendar_event_id", "booking_page_id" from "booking" where "id" = ${id} for update`);
    if (!b || (b.status !== 'Confirmed' && b.status !== 'Held')) return null;
    await cancelRow(tx, id);
    return b;
  });
  if (!found) return { cancelled: false };
  await dropEvent(sys, found);
  return { cancelled: true };
}

/** Deletes a booking's Google event as the page owner; a failure is logged, never thrown (the booking is already Cancelled). */
async function dropEvent(sys: Ctx, b: Row): Promise<void> {
  if (!b.calendar_event_id || !b.booking_page_id) return;
  const page = await rec.loadRaw(sys, OBJECTS.BookingPage!, String(b.booking_page_id), { unscoped: true, deleted: true });
  if (!page) return;
  try {
    await cancelCalendarEvent(asOwner(sys, page), String(page.MailboxConnectionId), String(b.calendar_event_id));
  } catch (e) {
    console.error('[booking] calendar cancel failed', e instanceof OpsError ? e.message : 'error');
  }
}

// ── booking.release ─────────────────────────────────────────────────────────────────────────────────────

/** Cancels Held bookings whose hold has expired (and any event an interrupted booking made). Idempotent. */
export async function releaseExpiredHolds(ctx: Ctx): Promise<{ released: number }> {
  const due = await rows<Row>(ctx.db, sql`select "id", "calendar_event_id", "booking_page_id" from "booking"
    where "status" = 'Held' and "held_until" <= ${ctx.now.toISOString()}::timestamptz order by "held_until" limit 500`);
  let released = 0;
  for (const b of due) {
    const n = await withTx(ctx, async (tx) => {
      const [still] = await rows(tx.db, sql`select 1 from "booking" where "id" = ${b.id} and "status" = 'Held' for update`);
      if (!still) return 0;
      await cancelRow(tx, b.id as string);
      return 1;
    });
    if (!n) continue;
    released += 1;
    await dropEvent(ctx, b);
  }
  return { released };
}

register('booking.release', async (ctx) => { await releaseExpiredHolds(ctx); });
schedule('booking.release', 5, 'booking.release');

// ── Timeline source `booking` ───────────────────────────────────────────────────────────────────────────

const ISO = (c: string) => `to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** Timeline source `booking`: a contact's hosted and website bookings; own pages only without booking.manageAll or marketing.view. */
registerTimelineSource('booking', async (ctx, input): Promise<TimelineItem[]> => {
  const all = has(ctx, 'booking.manageAll') || has(ctx, 'marketing.view');
  if (!all && !has(ctx, 'booking.manage')) return [];
  const co = OBJECTS.Contact!;
  if (!rec.canRead(ctx, co)) return [];
  const scope = [sql`not "is_deleted"`, ...rec.rowScope(ctx, co)];
  const who = input.type === 'Contact' ? sql`"id" = ${input.id}`
    : input.type === 'Account' ? sql`"account_id" = ${input.id}`
    : sql`"id" = (select "primary_contact_id" from "deal" where "id" = ${input.id} and not "is_deleted")`;
  const contacts = sql`select "id" from "contact" where ${sql.join([...scope, who], sql` and `)}`;
  const cur = input.before;
  const found = await rows<Row>(ctx.db, sql`select b."id" as "Id", b."status" as "Status", b."source" as "Source", b."contact_id" as "ContactId",
      b."booking_page_id" as "BookingPageId", p."name" as "PageName", ${sql.raw(ISO('b."start_at"'))} as "StartAt", ${sql.raw(ISO('b."end_at"'))} as "EndAt",
      b."time_zone" as "TimeZone", ${sql.raw(ISO('b."created_date"'))} as "at"
    from "booking" b left join ${sql.raw(`"${OBJECTS.BookingPage!.table}"`)} p on p."id" = b."booking_page_id"
    where b."contact_id" in (${contacts}) ${all ? sql`` : sql`and b."owner_id" = ${ctx.actor.userId}`}
      ${cur ? sql`and (b."created_date", b."id" collate "C") < (${cur.at}::timestamptz, ${cur.id})` : sql``}
    order by b."created_date" desc, b."id" collate "C" desc limit ${input.limit}`);
  return found.map((r) => {
    const { at, ...record } = r;
    return { kind: 'booking', id: String(r.Id), at: String(at), record };
  });
});
