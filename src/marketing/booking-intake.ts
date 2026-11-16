/** Website booking intake (package 3.B1). */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { logActivity } from '../crm/activity';
import { withTx, type Ctx } from '../platform/context';
import { OpsError } from '../platform/errors';
import { systemCtx } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { create, update } from '../platform/records';
import { recordWebEvent } from './web-events';

const BODY_MAX = 16 * 1024;
const WINDOW_MS = 5 * 60_000;
const ANSWERS_MAX = 4096;
const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SYS = { system: true } as const;

/** Header problems all read the same to the caller: nothing says which part was wrong. */
const refused = () => new OpsError('UNAUTHENTICATED', 'The booking request is not signed correctly.', 'Sign the raw body with the booking intake secret and send it in X-Ops-Signature.');
const bad = (message: string) => new OpsError('VALIDATION', message, 'Check the booking body against the intake contract.');
const cap = (v: unknown, n: number): string => (typeof v === 'string' ? v.trim().slice(0, n) : '');

/** Verifies `t=<unix>,v1=<hex>` over `t.body` in constant time inside the five-minute window. */
function verify(raw: string, header: string | null, now: Date): number {
  const secret = process.env.OPS_BOOKING_INTAKE_SECRET;
  if (!secret) throw new OpsError('UNAVAILABLE', 'Website booking intake is not configured.', 'Set OPS_BOOKING_INTAKE_SECRET.');
  const m = /^t=(\d{1,12}),v1=([0-9a-fA-F]{64})$/.exec((header ?? '').trim());
  if (!m) throw refused();
  const expected = createHmac('sha256', secret).update(`${m[1]}.${raw}`).digest();
  const given = Buffer.from(m[2]!, 'hex');
  const ok = given.length === expected.length && timingSafeEqual(given, expected);
  if (!ok || Math.abs(now.getTime() - Number(m[1]) * 1000) > WINDOW_MS) throw refused();
  return Number(m[1]);
}

function when(v: unknown, label: string): Date {
  const d = typeof v === 'string' ? new Date(v) : new Date(NaN);
  if (!Number.isFinite(d.getTime())) throw bad(`${label} is not a valid date and time.`);
  return d;
}

/** Scalars only, short keys and values, at most 4 KB once serialised; the surplus is dropped, never stored. */
function cleanAnswers(v: unknown, title: string): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (title) out.title = title;
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 30)) {
      const key = k.slice(0, 64);
      if (!key || key === 'title') continue;
      if (typeof x === 'string') out[key] = x.slice(0, 500);
      else if (typeof x === 'number' && Number.isFinite(x)) out[key] = x;
      else if (typeof x === 'boolean') out[key] = x;
      if (JSON.stringify(out).length > ANSWERS_MAX) { delete out[key]; break; }
    }
  }
  return out;
}

function splitName(name: string, email: string): { first: string; last: string } {
  const parts = name.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first: '', last: email.split('@')[0]!.slice(0, 100) };
  if (parts.length === 1) return { first: '', last: parts[0]!.slice(0, 100) };
  return { first: parts.slice(0, -1).join(' ').slice(0, 100), last: parts[parts.length - 1]!.slice(0, 100) };
}

/** Contact.Source is an editable picklist that seeds without Booking; add it once (the PM may seed it later). */
async function ensureBookingSource(tx: Ctx): Promise<void> {
  const [has] = await rows(tx.db, sql`select 1 from "picklist_value" where "object_name" = 'Contact' and "field_name" = 'Source' and "name" = 'Booking' and not "is_deleted" limit 1`);
  if (has) return;
  const [n] = await rows<{ n: number }>(tx.db, sql`select coalesce(max("sort_order"), 0)::int + 1 as "n" from "picklist_value" where "object_name" = 'Contact' and "field_name" = 'Source' and not "is_deleted"`);
  await create(tx, 'PicklistValue', { Name: 'Booking', ObjectName: 'Contact', FieldName: 'Source', SortOrder: n?.n ?? 99, IsDefault: false }, SYS);
}

/** Website booking path: signed like submitIntake with OPS_BOOKING_INTAKE_SECRET. Body { externalId, email, name, startAt,
 *  endAt, timeZone, title?, answers?, cancelled? }. Matches or creates the contact, upserts Booking by ExternalId, logs
 *  a Meeting activity (which ends sequences through the Phase 2 listener), records a Booking web event. */
export async function ingestBooking(db: Db, rawBody: string, signature: string | null, opts?: { now?: Date }): Promise<{ bookingId: string; status: string }> {
  const now = opts?.now ?? new Date();
  if (typeof rawBody !== 'string' || Buffer.byteLength(rawBody) > BODY_MAX) throw bad('The booking body is too large.');
  const signedAt = verify(rawBody, signature, now);
  let input: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    input = parsed as Record<string, unknown>;
  } catch {
    throw bad('The booking body is not valid JSON.');
  }
  const externalId = cap(input.externalId, 128);
  const email = cap(input.email, 254).toLowerCase();
  if (!externalId) throw bad('The booking needs an externalId.');
  if (!ADDRESS.test(email)) throw bad('The booking needs a valid email address.');
  const startAt = when(input.startAt, 'startAt');
  const endAt = when(input.endAt, 'endAt');
  if (endAt.getTime() < startAt.getTime()) throw bad('endAt is before startAt.');
  const timeZone = cap(input.timeZone, 64) || null;
  const name = cap(input.name, 200);
  const answers = cleanAnswers(input.answers, cap(input.title, 200));
  const cancelled = input.cancelled === true;
  const status = cancelled ? 'Cancelled' : 'Confirmed';
  // `<t>:<hash>`: t zero-padded so keys sort; a request whose t is not after the stored t is a replay or older and is ignored.
  const stamp = String(signedAt).padStart(12, '0');
  const dedupeKey = `${stamp}:${createHash('sha256').update(signature ?? '').digest('hex')}`;

  const ctx = await systemCtx(db, now);
  return withTx(ctx, async (tx) => {
    const [seen] = await rows<{ id: string; status: string }>(tx.db, sql`select "id", "status" from "booking"
      where "dedupe_key" = ${dedupeKey} or ("external_id" = ${externalId} and split_part("dedupe_key", ':', 1) >= ${stamp}) limit 1`);
    if (seen) return { bookingId: seen.id, status: seen.status };

    let [c] = await rows<Row>(tx.db, sql`select "id", "owner_id", "first_name", "last_name" from "contact"
      where lower("email") = ${email} and not "is_deleted" order by "created_date" limit 1`);
    const n = splitName(name, email);
    if (!c) {
      await ensureBookingSource(tx);
      const made = await create(tx, 'Contact', { ...(n.first ? { FirstName: n.first } : {}), LastName: n.last, Email: email, Source: 'Booking' }, SYS);
      c = { id: made.Id, owner_id: made.OwnerId };
    } else {
      const fill: Row = {};
      if (!c.first_name && n.first) fill.FirstName = n.first;
      if (!c.last_name && name) fill.LastName = n.last;
      if (Object.keys(fill).length) await update(tx, 'Contact', c.id as string, fill, SYS);
    }
    const contactId = c.id as string;

    const [existing] = await rows<Row>(tx.db, sql`select "id", "activity_id" from "booking" where "external_id" = ${externalId}`);
    let activityId = (existing?.activity_id as string | null) ?? null;
    if (!cancelled && !activityId) {
      const a = await logActivity(tx, {
        type: 'Meeting', subject: 'Meeting booked on the website', links: [{ type: 'Contact', ref: contactId }],
        startAt: startAt.toISOString(), endAt: endAt.toISOString(),
      });
      activityId = a.Id as string;
    }
    const fields: Row = {
      ContactId: contactId, Status: status, StartAt: startAt.toISOString(), EndAt: endAt.toISOString(), TimeZone: timeZone, Answers: answers,
      ActivityId: activityId, CancelledAt: cancelled ? now.toISOString() : null, DedupeKey: dedupeKey,
    };
    let bookingId: string;
    if (existing) {
      bookingId = existing.id as string;
      await ledger.update(tx, 'Booking', [bookingId], fields);
    } else {
      const [made] = await ledger.append(tx, 'Booking', [{ ...fields, OwnerId: (c.owner_id as string | null) ?? tx.actor.userId, Source: 'Intake', ExternalId: externalId }]);
      bookingId = made!;
    }
    const event = {
      Type: 'Booking', Name: 'Booking', Source: 'Booking', ContactId: contactId, EventKey: `booking:${externalId}:${status}`,
      OccurredAt: now.toISOString(), ReceivedAt: now.toISOString(),
    };
    // A confirmed booking is a scored, signalled event; a cancellation is kept on the timeline only.
    if (cancelled) await ledger.upsert(tx, 'WebEvent', [event], ['EventKey']);
    else await recordWebEvent(tx, event);
    return { bookingId, status };
  });
}
