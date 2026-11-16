/**
 * Phase 3 acceptance check 6 (package 3.X): booking. A website booking (signed intake) logs a Meeting and ends the
 * contact's active sales sequence. A hosted booking page books a free slot, refuses a busy one and a double-book race,
 * and creates one calendar event per booking. A Google connection without the calendar write scope keeps syncing mail
 * and calendar with no forced reconnect, and its page offers no slots. Google is a fake transport behind the real adapter.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows, type Row } from '../../src/db/client';
import { canWriteCalendar, createGoogleProvider, finishConnect, setMailboxProvider, startConnect, syncConnection } from '../../src/integrations/mailbox';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { book, saveBookingPage, slots } from '../../src/marketing/booking';
import { ingestBooking } from '../../src/marketing/booking-intake';
import { activateSequence, createSequence, enroll, saveStep } from '../../src/marketing/sequences';
import type { Ctx } from '../../src/platform/context';
import { tick as runJobs } from '../../src/platform/jobs';
import { create } from '../../src/platform/records';
import { at, code, D, H, MIN, NOW, restoreEnv, setEnv, setup, SYS, type Kit } from './kit';
import { BOOKING_SECRET, clientKey, EVENTS_URL, FULL_SCOPE, g, googleFetch as fetchFn, id22, inserts, restoreP3Env, SEND_SCOPE, setP3Env, sign } from './p3-helpers';

let k: Kit;
let full = '';
let readOnly = '';
async function connect(ctx: Ctx, scope: string, email: string): Promise<string> {
  g.grant = { email, scope };
  const state = new URL(await startConnect(ctx)).searchParams.get('state')!;
  return (await finishConnect(ctx, { code: 'fixture-code', state })).Id as string;
}
const WINDOWS = [1, 2, 3, 4, 5].map((day) => ({ day, startMinute: 540, endMinute: 1020 }));

beforeAll(async () => {
  setEnv();
  setP3Env();
  k = await setup();
  setEmailChannel(fakeProvider());
  setMailboxProvider(createGoogleProvider({ fetch: fetchFn, now: () => NOW }));
  full = await connect(k.ctx, FULL_SCOPE, 'morgan@example.test');
  readOnly = await connect(k.ctx, SEND_SCOPE, 'morgan.readonly@example.test');
});
beforeEach(() => { g.calls = []; g.busy = []; });
afterAll(() => { setEmailChannel(null); setMailboxProvider(null); restoreP3Env(); restoreEnv(); });

describe('booking', () => {
  it('a website booking logs a Meeting and ends the active sales sequence', async () => {
    const { ctx } = k;
    const db = k.w.handle.db;
    const seq = await createSequence(ctx, { name: 'Outbound to ops leaders', kind: 'Sales' });
    await saveStep(ctx, seq.Id as string, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 3 * 24 * 60, subject: 'Quick question', body: 'Hi {{ contact.FirstName }}' });
    await activateSequence(ctx, seq.Id as string);
    const c = await create(ctx, 'Contact', { FirstName: 'Pat', LastName: 'Lee', Email: 'pat.lee@northwind-aero.example' }, SYS);
    expect((await enroll(ctx, { sequenceId: seq.Id as string, contactIds: [c.Id as string], mailboxConnectionId: full, now: NOW })).enrolled).toBe(1);

    const body = JSON.stringify({
      externalId: `cal_${id22()}${id22()}`, email: 'Pat.Lee@Northwind-Aero.example', name: 'Pat Lee', startAt: at(4 * D).toISOString(), endAt: at(4 * D + 30 * MIN).toISOString(),
      timeZone: 'America/Chicago', title: 'Example Co intro call with Pat Lee and the Northwind operations team',
      answers: { company: 'Northwind Aero', role: 'Director of Flight Operations', notes: 'We run 14 aircraft across three bases and want to talk through CRM and scheduling. '.repeat(10) },
    });
    const r = await ingestBooking(db, body, sign(body, at(H), BOOKING_SECRET), { now: at(H) });
    expect(r.status).toBe('Confirmed');
    const meetings = await rows<Row>(db, sql`select a.* from "activity" a join "activity_link" l on l."activity_id" = a."id"
      where l."target_type" = 'Contact' and l."target_id" = ${c.Id} and a."type" = 'Meeting' and not a."is_deleted"`);
    expect(meetings).toHaveLength(1);
    await runJobs(db, { now: at(H + MIN), limit: 100 });
    const [e] = await rows<Row>(db, sql`select "status", "exit_reason" from "enrollment" where "contact_id" = ${c.Id} and "sequence_id" = ${seq.Id}`);
    expect([e!.status, e!.exit_reason]).toEqual(['Exited', 'Booked']);
  });

  it('a hosted page books a free slot, refuses a busy one and a race, and creates one calendar event per booking', async () => {
    const { ctx } = k;
    const db = k.w.handle.db;
    const page = await saveBookingPage(ctx, {
      name: 'Intro call', slug: 'intro-call', mailboxConnectionId: full, DurationMinutes: 30, BufferMinutes: 0, MinNoticeMinutes: 240, MaxDaysAhead: 30,
      Availability: { timeZone: 'America/Chicago', windows: WINDOWS }, Location: 'Meet', Questions: [{ id: 'topic', label: 'What would you like to cover?', required: true }], Status: 'Live',
    });
    const slug = page.Slug as string;
    const input = (startAt: string, name: string, email: string) => ({
      startAt, timeZone: 'America/Chicago', name, email, answers: { topic: 'Pipeline reporting and Q1 rollout timing.' }, clientKey: clientKey(), ip: '198.51.100.40', now: NOW,
    });

    // Monday 16 November: 09:00 CST is the website booking above (same owner), 10:00 is free.
    const mon = await slots(db, slug, { from: '2026-11-16', to: '2026-11-16', timeZone: 'America/Chicago', now: NOW });
    expect(mon.slots).not.toContain('2026-11-16T09:00:00-06:00');
    expect(mon.slots[0]).toBe('2026-11-16T09:30:00-06:00');
    expect(mon.slots).toContain('2026-11-16T10:00:00-06:00');
    const ok = await book(db, slug, input('2026-11-16T16:00:00Z', 'Dana Reyes', 'dana@fabrikam.example'));
    const [b] = await rows<Row>(db, sql`select * from "booking" where "id" = ${ok.bookingId}`);
    expect(b).toMatchObject({ status: 'Confirmed', source: 'Page' });
    expect(b!.calendar_event_id).toBeTruthy();
    expect(inserts()).toHaveLength(1);

    // Tuesday 09:00 is busy in Google: no slot, and a direct book is refused with nothing created.
    g.busy = [{ start: '2026-11-17T15:00:00Z', end: '2026-11-17T16:00:00Z' }];
    const tue = await slots(db, slug, { from: '2026-11-17', to: '2026-11-17', timeZone: 'America/Chicago', now: NOW });
    expect(tue.slots).not.toContain('2026-11-17T09:00:00-06:00');
    expect(tue.slots[0]).toBe('2026-11-17T10:00:00-06:00');
    expect(await code(book(db, slug, input('2026-11-17T15:00:00Z', 'Bea Busy', 'bea@fabrikam.example')))).toBe('CONFLICT');
    expect(inserts()).toHaveLength(1);
    expect(await rows(db, sql`select 1 from "booking" where "booking_page_id" = ${page.Id} and "start_at" = '2026-11-17T15:00:00Z'::timestamptz and "status" <> 'Cancelled'`)).toHaveLength(0);

    // Wednesday 09:00: two people at once make one booking and one SLOT_TAKEN.
    const race = await Promise.allSettled([
      book(db, slug, input('2026-11-18T15:00:00Z', 'First Racer', 'first@fabrikam.example')),
      book(db, slug, input('2026-11-18T15:00:00Z', 'Second Racer', 'second@fabrikam.example')),
    ]);
    expect(race.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const lost = race.filter((x): x is PromiseRejectedResult => x.status === 'rejected');
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toMatchObject({ code: 'CONFLICT', details: { reason: 'SLOT_TAKEN' } });
    const wed = await rows<Row>(db, sql`select "status", "calendar_event_id" from "booking" where "booking_page_id" = ${page.Id} and "start_at" = '2026-11-18T15:00:00Z'::timestamptz and "status" <> 'Cancelled'`);
    expect(wed).toHaveLength(1);
    expect(wed[0]!.status).toBe('Confirmed');
    expect(inserts()).toHaveLength(2);
    expect(inserts().filter((c) => (JSON.parse(c.body) as { start: { dateTime: string } }).start.dateTime.startsWith('2026-11-18T15:00'))).toHaveLength(1);
    expect(g.events.size).toBe(2);
  });

  it('a read-only Google connection keeps syncing with no forced reconnect, and its booking page offers nothing', async () => {
    const { ctx } = k;
    const db = k.w.handle.db;
    const conn = (await rows<Row>(db, sql`select * from "mailbox_connection" where "id" = ${readOnly}`))[0]!;
    expect(canWriteCalendar({ Status: conn.status, GrantedScopes: conn.granted_scopes })).toBe(false);
    const before = conn.token_ciphertext;
    const r = await syncConnection(ctx, readOnly, { now: NOW });
    expect(r.more).toBe(false);
    const after = (await rows<Row>(db, sql`select * from "mailbox_connection" where "id" = ${readOnly}`))[0]!;
    expect(after).toMatchObject({ status: 'Connected', last_error: null });
    expect(after.token_ciphertext).toBe(before);
    expect(g.calls.some((c) => c.method === 'GET' && c.url.pathname === EVENTS_URL)).toBe(true);
    expect(g.calls.filter((c) => c.url.host === 'www.googleapis.com' && c.method !== 'GET')).toHaveLength(0);

    const page = await saveBookingPage(ctx, { name: 'Read-only call', slug: 'read-only-call', mailboxConnectionId: readOnly, Availability: { timeZone: 'America/Chicago', windows: WINDOWS }, Status: 'Live' });
    const none = await slots(db, page.Slug as string, { from: '2026-11-16', to: '2026-11-20', timeZone: 'America/Chicago', now: NOW });
    expect(none.slots).toEqual([]);
    expect(none.reason).toBeTruthy();
    expect(await code(book(db, page.Slug as string, { startAt: '2026-11-16T15:00:00Z', timeZone: 'America/Chicago', name: 'No Way', email: 'no@fabrikam.example', clientKey: clientKey(), ip: '198.51.100.41', now: NOW }))).toBe('UNAVAILABLE');
    expect(inserts()).toHaveLength(0);
  });
});
