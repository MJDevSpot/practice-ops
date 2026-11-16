/**
 * Phase 4 acceptance check 3 (package 4.X): quiet hours for texts (default 21:00 to 08:00 in the recipient's zone). A
 * contact in Pacific time sent a text broadcast at 07:00 local is deferred to 08:00 local while an Eastern contact gets
 * it at once; a number whose zone is unknown waits for the window that is daytime in every continental US zone.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../../src/db/client';
import {
  acceptedFor, contactByEmail, dispatchAt, fillForm, readyText, sendTextBroadcast, setupTexts, teardownTexts, textForm, textSends, type P4Kit,
} from './p4-helpers';

let k: P4Kit;
beforeAll(async () => { k = await setupTexts(); }, 60_000);
afterAll(() => teardownTexts());

const T = (iso: string) => new Date(iso);
const sendOf = async (broadcastId: string, contactId: string) =>
  (await rows<Row>(k.db, sql`select * from "send" where "broadcast_id" = ${broadcastId} and "contact_id" = ${contactId}`))[0]!;

describe('quiet hours', () => {
  it('Pacific at 07:00 local waits until 08:00 local; an unknown zone waits for the all-zones window', async () => {
    const { ctx, db, fake, ids } = k;
    const form = await textForm(ctx, ids.news);
    // Three people opt in at midday (12:00 Pacific, 15:00 Eastern): San Francisco, New York, and an area code with no known zone.
    const signupAt = T('2026-11-12T20:00:00Z');
    const people: Record<'pacific' | 'eastern' | 'unknown', { id: string; phone: string }> = {} as never;
    for (const [key, typed, phone] of [['pacific', '(415) 738-2216', '+14157382216'], ['eastern', '(212) 594-7730', '+12125947730'], ['unknown', '(235) 418-6627', '+12354186627']] as const) {
      const email = `${key}.texter@northwind-aero.example`;
      expect((await fillForm(db, form, { email, first: key, mobile: typed, sms: 'on' }, signupAt)).status).toBe('Accepted');
      const c = await contactByEmail(db, email);
      expect(c!.text_number).toBe(phone);
      people[key] = { id: c!.id as string, phone };
    }
    // Every confirmation goes at once: midday is daytime in every continental zone.
    await dispatchAt(ctx, signupAt);
    for (const p of Object.values(people)) {
      expect((await textSends(db, p.phone)).map((s) => [s.origin, s.status])).toEqual([['Confirmation', 'Sent']]);
    }

    // ── 07:00 Pacific (10:00 Eastern): the Pacific contact is deferred to 08:00 Pacific ──
    const seven = T('2026-11-13T15:00:00Z');
    const eight = T('2026-11-13T16:00:00Z');
    const morning = await sendTextBroadcast(ctx, [people.pacific.id, people.eastern.id], await readyText(ctx, 'Morning', 'Doors open at 9 for Friday’s workshop.'), seven);
    const pac = await sendOf(morning, people.pacific.id);
    expect(pac).toMatchObject({ status: 'Queued', defer_reason: 'quiet_hours' });
    expect(new Date(pac.scheduled_for as string).toISOString()).toBe(eight.toISOString());
    await dispatchAt(ctx, seven);
    expect(await sendOf(morning, people.eastern.id)).toMatchObject({ status: 'Sent' });
    expect(acceptedFor(fake, people.eastern.phone)).toHaveLength(2);
    await dispatchAt(ctx, T('2026-11-13T15:59:00Z'));
    expect(acceptedFor(fake, people.pacific.phone)).toHaveLength(1); // the confirmation only
    await dispatchAt(ctx, eight);
    const sent = await sendOf(morning, people.pacific.id);
    expect(sent.status).toBe('Sent');
    expect(new Date(sent.sent_at as string).toISOString()).toBe(eight.toISOString());
    expect(acceptedFor(fake, people.pacific.phone)).toHaveLength(2);

    // ── 21:30 Eastern (18:30 Pacific): the unknown zone waits until 08:00 Pacific, when it is daytime everywhere ──
    const evening = T('2026-11-14T02:30:00Z');
    const everywhere = T('2026-11-14T16:00:00Z');
    const late = await sendTextBroadcast(ctx, [people.unknown.id, people.pacific.id], await readyText(ctx, 'Evening', 'Last call: Friday workshop seats close tonight.'), evening);
    const unk = await sendOf(late, people.unknown.id);
    expect(unk).toMatchObject({ status: 'Queued', defer_reason: 'quiet_hours' });
    expect(new Date(unk.scheduled_for as string).toISOString()).toBe(everywhere.toISOString());
    await dispatchAt(ctx, evening);
    expect(await sendOf(late, people.pacific.id)).toMatchObject({ status: 'Sent' }); // 18:30 in San Francisco
    await dispatchAt(ctx, T('2026-11-14T13:00:00Z')); // 08:00 Eastern, 05:00 Pacific: still quiet somewhere
    expect(acceptedFor(fake, people.unknown.phone)).toHaveLength(1);
    await dispatchAt(ctx, everywhere);
    const went = await sendOf(late, people.unknown.id);
    expect(went.status).toBe('Sent');
    expect(new Date(went.sent_at as string).toISOString()).toBe(everywhere.toISOString());
    expect(acceptedFor(fake, people.unknown.phone)).toHaveLength(2);
  });
});
