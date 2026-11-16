/**
 * Phase 4 acceptance check 2 (package 4.X): no implied consent. A contact who opted in to email on a form, gave a mobile
 * number and left the text consent box unticked has no text consent: a journey send_text step, a sequence AutoText
 * step and a text broadcast are each Blocked no_text_consent, no confirmation is queued, and nothing reaches the
 * provider. Email consent never grants text consent.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tickAutomations } from '../../src/automation/engine';
import { matchSignals } from '../../src/automation/signals';
import { rows, type Row } from '../../src/db/client';
import { consentState } from '../../src/marketing/consent';
import { textConsentState } from '../../src/marketing/sms-consent';
import { at, H, MIN, NOW } from './kit';
import { logsOf, runsOf } from './p3-helpers';
import {
  contactByEmail, dispatchAt, fillForm, readyText, runSequence, sendTextBroadcast, setupTexts, teardownTexts, textForm, textJourney, textSends,
  textSequence, type P4Kit,
} from './p4-helpers';

let k: P4Kit;
beforeAll(async () => { k = await setupTexts(); }, 60_000);
afterAll(() => teardownTexts());

describe('no implied consent', () => {
  it('an email opt-in with a phone number and no text consent gets no text on any path', async () => {
    const { ctx, db, fake, ids } = k;
    const tpl = await readyText(ctx, 'Event reminder', 'Hi {{ contact.FirstName }}, the Q4 ops workshop is Friday 10am CT.');
    const tpl2 = await readyText(ctx, 'Tip', 'A quick tip from the Example Co team this week.');
    const tpl3 = await readyText(ctx, 'Seats', 'Seats are filling up for Friday.');
    const form = await textForm(ctx, ids.news);
    const journey = await textJourney(ctx, tpl, [{ id: 'form', kind: 'form.submitted', formId: form.Id as string }]);

    const email = 'sam.ortiz@contoso-air.example';
    const phone = '+12146639021';
    const out = await fillForm(db, form, { email, first: 'Sam', last: 'Ortiz', mobile: '214-663-9021', consent: true }, NOW);
    expect(out.status).toBe('Accepted');
    const c = await contactByEmail(db, email);
    expect(c).toMatchObject({ text_number: phone });
    const contactId = c!.id as string;

    // Email consent is recorded; text consent is not, and no confirmation is queued.
    expect((await consentState(ctx, [email]))[email]!.types[ids.news]).toBe('in');
    expect(await rows(db, sql`select 1 from "consent_event" where lower("email_address") = ${email} and "action" = 'OptIn'`)).toHaveLength(1);
    expect(await rows(db, sql`select 1 from "text_consent_event" where "phone" = ${phone}`)).toHaveLength(0);
    expect((await textConsentState(ctx, [phone]))[phone]).toBe('none');
    expect(await textSends(db, phone)).toHaveLength(0);

    // Journey send_text: Blocked, logged, run continues.
    await matchSignals(ctx, { now: at(MIN) });
    await tickAutomations(ctx, { now: at(MIN) });
    const [run] = await runsOf(db, journey);
    expect(run).toMatchObject({ subject_id: contactId, status: 'Completed' });
    expect((await logsOf(db, run!.id as string)).map((l) => `${l.step_id}:${l.outcome}`)).toEqual(['text:Blocked', 'end:Done']);

    // Sequence AutoText and text broadcast: Blocked.
    await runSequence(ctx, db, await textSequence(ctx, tpl2), contactId, at(2 * MIN));
    await sendTextBroadcast(ctx, [contactId], tpl3, at(3 * MIN));

    const sends = await textSends(db, phone);
    expect(sends.map((s) => [s.origin, s.status, s.block_reason])).toEqual([
      ['Journey', 'Blocked', 'no_text_consent'], ['Sequence', 'Blocked', 'no_text_consent'], ['Broadcast', 'Blocked', 'no_text_consent'],
    ]);
    for (const s of sends as Row[]) expect(String(s.block_detail).length).toBeGreaterThan(10);

    await dispatchAt(ctx, at(5 * MIN));
    await dispatchAt(ctx, at(H));
    expect(fake.accepted()).toHaveLength(0);
    expect(await rows(db, sql`select 1 from "send" where "medium" = 'Text' and "status" not in ('Blocked')`)).toHaveLength(0);
  });
});
