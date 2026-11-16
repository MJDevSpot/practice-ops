/**
 * Phase 4 acceptance check 4 (package 4.X): carrier feedback. A text Twilio reports undelivered with error 30003
 * (unreachable handset) marks the Send Failed with the code, records an Undelivered event and suppresses the number
 * CarrierInvalid; a later text to that number is Blocked suppressed_carrier and never reaches the provider.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../../src/db/client';
import { at, D, MIN, NOW } from './kit';
import {
  acceptedFor, contactByEmail, dispatchAt, fillForm, post, readyText, sendTextBroadcast, setupTexts, statusHook, teardownTexts, textForm, textSends,
  type P4Kit,
} from './p4-helpers';

let k: P4Kit;
beforeAll(async () => { k = await setupTexts(); }, 60_000);
afterAll(() => teardownTexts());

describe('carrier feedback', () => {
  it('undelivered 30003 suppresses the number; a later text is Blocked suppressed_carrier', async () => {
    const { ctx, db, fake, ids } = k;
    const form = await textForm(ctx, ids.news);
    const email = 'lee.park@fabrikam-labs.example';
    const phone = '+17372184459';
    await fillForm(db, form, { email, first: 'Lee', mobile: '+1 737 218 4459', sms: 'on' }, NOW);
    const contactId = (await contactByEmail(db, email))!.id as string;
    await dispatchAt(ctx, at(MIN));
    const [confirmation] = await textSends(db, phone);
    expect(confirmation).toMatchObject({ origin: 'Confirmation', status: 'Sent' });
    expect(await post(db, statusHook(fake, confirmation!.provider_message_id as string, 'delivered'), at(2 * MIN))).toBe(200);
    expect(await rows(db, sql`select 1 from "number_suppression" where "phone" = ${phone}`)).toHaveLength(0);

    // A marketing text goes; Twilio later reports it sent, then undelivered with 30003.
    const first = await sendTextBroadcast(ctx, [contactId], await readyText(ctx, 'Invite', 'Join us Friday for the Q4 ops workshop.'), at(10 * MIN));
    await dispatchAt(ctx, at(10 * MIN));
    const [s] = await rows<Row>(db, sql`select * from "send" where "broadcast_id" = ${first}`);
    expect(s).toMatchObject({ status: 'Sent' });
    const sid = s!.provider_message_id as string;
    expect(sid).toMatch(/^SM[0-9a-f]{32}$/);
    expect(await post(db, statusHook(fake, sid, 'sent'), at(11 * MIN))).toBe(200);
    expect(await post(db, statusHook(fake, sid, 'undelivered', '30003'), at(12 * MIN))).toBe(200);

    expect((await rows<Row>(db, sql`select * from "send" where "id" = ${s!.id}`))[0]).toMatchObject({ status: 'Failed', error_code: '30003' });
    const ev = await rows<Row>(db, sql`select "type", "source", "provider_event_id" from "message_event" where "send_id" = ${s!.id} order by "occurred_at"`);
    expect(ev).toEqual([{ type: 'Undelivered', source: 'Twilio', provider_event_id: `${sid}:undelivered` }]);
    const sup = await rows<Row>(db, sql`select * from "number_suppression" where "phone" = ${phone}`);
    expect(sup).toEqual([expect.objectContaining({ reason: 'CarrierInvalid', error_code: '30003', lifted_at: null })]);
    // A carrier error is not an opt-out: consent history is untouched.
    expect((await rows<Row>(db, sql`select "action" from "text_consent_event" where "phone" = ${phone}`)).map((r) => r.action)).toEqual(['OptIn']);

    // A later text to the number is Blocked suppressed_carrier.
    const later = await sendTextBroadcast(ctx, [contactId], await readyText(ctx, 'Recap', 'Thanks for a great workshop, slides inside.'), at(D));
    const [b] = await rows<Row>(db, sql`select * from "send" where "broadcast_id" = ${later}`);
    expect(b).toMatchObject({ status: 'Blocked', block_reason: 'suppressed_carrier', medium: 'Text' });
    await dispatchAt(ctx, at(D + MIN));
    expect(acceptedFor(fake, phone)).toHaveLength(2); // the confirmation and the undelivered invite only
  });
});
