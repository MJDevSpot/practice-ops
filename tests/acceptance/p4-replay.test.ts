/**
 * Phase 4 acceptance check 6 (package 4.X): replay. Twilio retries webhooks; every inbound and status webhook delivered
 * once and then replayed twice (later, as Twilio would) leaves every table unchanged: inbound replies (linked, unknown
 * number, emoji, 1,600+ characters), STOP, START and HELP with Ops keyword replies, a reply that wakes a journey wait, and
 * statuses sent, delivered, undelivered with a carrier error, out of order.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enrolManually, tickAutomations } from '../../src/automation/engine';
import { matchSignals } from '../../src/automation/signals';
import { activateAutomation, createAutomation } from '../../src/automation/versions';
import { rows, type Row } from '../../src/db/client';
import { update } from '../../src/platform/records';
import { at, D, H, MIN, NOW, tableHashes } from './kit';
import { runsOf } from './p3-helpers';
import {
  contactByEmail, dispatchAt, fillForm, inboundHook, post, readyText, REPLAY_TABLES, sendTextBroadcast, setupTexts, statusHook, teardownTexts,
  textForm, textSends, type Hook, type P4Kit,
} from './p4-helpers';

let k: P4Kit;
beforeAll(async () => { k = await setupTexts(); }, 60_000);
afterAll(() => teardownTexts());

describe('replay', () => {
  it('every inbound and status webhook replayed twice leaves every table unchanged', async () => {
    const { ctx, db, fake, ids } = k;
    await update(ctx, 'TextSettings', k.settingsId, { KeywordReplies: 'Ops' });
    const form = await textForm(ctx, ids.news);
    const people: { id: string; phone: string }[] = [];
    for (const [i, typed, phone] of [[1, '(512) 471-3380', '+15124713380'], [2, '(512) 471-3381', '+15124713381'], [3, '(512) 471-3382', '+15124713382']] as const) {
      const email = `replay${i}@tailspin-toys.example`;
      await fillForm(db, form, { email, first: `Rae${i}`, mobile: typed, sms: 'on' }, NOW);
      people.push({ id: (await contactByEmail(db, email))!.id as string, phone });
    }
    const [a, b, c] = people as [typeof people[0], typeof people[0], typeof people[0]];
    await dispatchAt(ctx, at(MIN)); // the three confirmations
    const blast = await sendTextBroadcast(ctx, people.map((p) => p.id), await readyText(ctx, 'Invite', 'Join us Friday for the Q4 ops workshop.'), at(5 * MIN));
    await dispatchAt(ctx, at(5 * MIN));
    const sends = await rows<Row>(db, sql`select * from "send" where "broadcast_id" = ${blast} order by "contact_id"`);
    expect(sends.map((s) => s.status)).toEqual(['Sent', 'Sent', 'Sent']);
    const sidOf = (p: { id: string }) => sends.find((s) => s.contact_id === p.id)!.provider_message_id as string;

    // A journey waits for a text reply from A containing "yes".
    const draft = await createAutomation(ctx, {
      name: 'Waits for yes', kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'manual', kind: 'manual' }],
      graph: { start: 'w', steps: {
        w: { id: 'w', type: 'wait_for_event', config: { match: { type: 'TextReply', contains: 'yes' }, timeoutMinutes: 3 * 24 * 60 }, yes: 'y', no: 'n' },
        y: { id: 'y', type: 'exit', config: {} }, n: { id: 'n', type: 'exit', config: {} },
      } },
    });
    const journey = (await activateAutomation(ctx, draft.Id as string)).Id as string;
    await enrolManually(ctx, { automationId: journey, subjectIds: [a.id], now: at(6 * MIN) });
    await tickAutomations(ctx, { now: at(6 * MIN) });

    // ── Every webhook once ──
    const long = `${'Thanks! Can you tell me more about the workshop agenda and parking? '.repeat(30)}🚗`;
    const hooks: Hook[] = [
      statusHook(fake, sidOf(a), 'delivered'), // out of order: delivered before sent
      statusHook(fake, sidOf(a), 'sent'),
      statusHook(fake, sidOf(b), 'sent'),
      statusHook(fake, sidOf(b), 'undelivered', '30005'),
      statusHook(fake, sidOf(c), 'delivered'),
      inboundHook(fake, a.phone, 'Yes please, count me in 🙌'),
      inboundHook(fake, a.phone, long),
      inboundHook(fake, '+19725550187', 'Who is this? Please remove me'),
      inboundHook(fake, c.phone, 'HELP'),
      inboundHook(fake, c.phone, 'stop', { optOutType: 'STOP' }),
      inboundHook(fake, c.phone, 'Unstop'),
    ];
    let t = 10;
    for (const h of hooks) expect(await post(db, h, at(t++ * MIN))).toBe(200);
    // The jobs settle what the webhooks queued: the reply wakes the wait, the Ops keyword replies go out.
    await matchSignals(ctx, { now: at(30 * MIN) });
    await tickAutomations(ctx, { now: at(30 * MIN) });
    await dispatchAt(ctx, at(31 * MIN));

    // Sanity: the first delivery had its effects.
    expect((await runsOf(db, journey))[0]).toMatchObject({ status: 'Completed' });
    expect(await rows(db, sql`select 1 from "inbound_text"`)).toHaveLength(6);
    expect((await rows<Row>(db, sql`select "body" from "inbound_text" where "provider_message_id" = ${hooks[6]!.params.MessageSid}`))[0]!.body).toHaveLength(1600);
    expect((await rows<Row>(db, sql`select "reason" from "number_suppression" where "phone" = ${b.phone}`)).map((r) => r.reason)).toEqual(['CarrierInvalid']);
    expect((await rows<Row>(db, sql`select "action" from "text_consent_event" where "phone" = ${c.phone} order by "occurred_at"`)).map((r) => r.action))
      .toEqual(['OptIn', 'OptOut', 'Resubscribe']);
    const keywordReplies = (await textSends(db, c.phone)).filter((s) => s.origin === 'Keyword');
    expect(keywordReplies).toHaveLength(3);
    expect((await rows<Row>(db, sql`select * from "send" where "id" = ${sends.find((s) => s.contact_id === a.id)!.id}`))[0]).toMatchObject({ status: 'Sent' });
    expect(await rows(db, sql`select 1 from "contact" where "text_number" = '+19725550187'`)).toHaveLength(0);
    const accepted = fake.accepted().length;

    // ── Every webhook replayed twice, later, as Twilio retries ──
    const before = await tableHashes(db, REPLAY_TABLES);
    for (const round of [1, 2]) {
      for (const h of hooks) expect(await post(db, h, at(H * round + t++ * MIN))).toBe(200);
    }
    expect(await tableHashes(db, REPLAY_TABLES)).toEqual(before);
    // And the jobs find nothing new to do because of them.
    await matchSignals(ctx, { now: at(D) });
    await tickAutomations(ctx, { now: at(D) });
    await dispatchAt(ctx, at(D));
    expect(fake.accepted()).toHaveLength(accepted);
    expect(await rows(db, sql`select 1 from "automation_signal" where "status" = 'Pending'`)).toHaveLength(0);
  });
});
