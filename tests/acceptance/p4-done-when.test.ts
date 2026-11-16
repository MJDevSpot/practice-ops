/**
 * Phase 4 acceptance check 1 (package 4.X): the done-when. A contact opts in through a form's text consent box; the
 * opt-in confirmation is queued and Sent before the first marketing text (Addition A); a journey's send_text step texts
 * them once through the fake provider, redirected to the sandbox number outside production. They ask a question, then
 * reply STOP: a sequence AutoText step, a text broadcast, a journey step, an inbox reply and an MCP reply to that number
 * are each Blocked suppressed_stop and nothing reaches the provider. START restores sends; the timeline shows every
 * message in order.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { enrolManually, tickAutomations } from '../../src/automation/engine';
import { matchSignals } from '../../src/automation/signals';
import { timeline } from '../../src/crm/timeline';
import { rows, type Row } from '../../src/db/client';
import { FAKE_TEXT_NUMBER } from '../../src/integrations/twilio';
import { replyToText } from '../../src/marketing/sms-send';
import { runTool, TOOLS } from '../../src/mcp/tools';
import type { Ctx } from '../../src/platform/context';
import { MIN, NOW, at } from './kit';
import { logsOf, runsOf } from './p3-helpers';
import {
  acceptedFor, contactByEmail, dispatchAt, fillForm, readyText, runSequence, SANDBOX_PHONE, sendById, sendTextBroadcast, setupTexts, teardownTexts,
  textForm, textIn, textJourney, textSends, textSequence, TEXT_WORDING, when, type P4Kit,
} from './p4-helpers';

let k: P4Kit;
let mcp: Ctx;
const tool = (name: string) => {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`no MCP tool ${name}`);
  return t;
};

beforeAll(async () => {
  k = await setupTexts();
  mcp = await k.w.as('owner@example.test', 'MCP');
}, 60_000);
afterAll(() => teardownTexts());

describe('done when: a consented contact receives a text step, and a STOP suppresses that number on every path', () => {
  it('form opt-in → confirmation → journey text → STOP blocks every path → START restores → timeline in order', async () => {
    const { ctx, db, fake, ids } = k;
    const tpl = {
      welcome: await readyText(ctx, 'Welcome text', 'Hi {{ contact.FirstName }}, thanks for joining. Our Q4 ops workshop is Friday 10am CT.'),
      seq: await readyText(ctx, 'Nurture text', 'A quick tip from the Example Co team this week.'),
      blast: await readyText(ctx, 'Event blast', 'Seats are filling up for Friday. Reply with any questions.'),
      again: await readyText(ctx, 'Follow-up journey text', 'One more note from the team before Friday.'),
      back: await readyText(ctx, 'Welcome back', 'Welcome back {{ contact.FirstName }}: next event is 4 Dec.'),
    };
    const form = await textForm(ctx, ids.news);
    const journey = await textJourney(ctx, tpl.welcome, [{ id: 'form', kind: 'form.submitted', formId: form.Id as string }]);

    // ── The person ticks the unticked text consent box on the hosted form ──
    const email = 'dana.reyes@northwind-aero.example';
    const phone = '+15128674302';
    const out = await fillForm(db, form, { email, first: 'Dana', last: 'Reyes', mobile: '(512) 867-4302', consent: true, sms: 'on' }, NOW);
    expect(out.status).toBe('Accepted');
    const c = await contactByEmail(db, email);
    expect(c).toMatchObject({ first_name: 'Dana', text_number: phone });
    const contactId = c!.id as string;
    const consent = await rows<Row>(db, sql`select * from "text_consent_event" where "phone" = ${phone} order by "occurred_at", "id"`);
    expect(consent).toHaveLength(1);
    expect(consent[0]).toMatchObject({ action: 'OptIn', source: 'Form', wording: TEXT_WORDING, contact_id: contactId });
    const [confirmation, ...extra] = await textSends(db, phone);
    expect(extra).toHaveLength(0);
    expect(confirmation).toMatchObject({ origin: 'Confirmation', status: 'Queued', medium: 'Text', contact_id: contactId });
    expect(consent[0]!.confirmation_send_id).toBe(confirmation!.id);

    // ── The form starts the journey; its send_text step queues the text behind the confirmation ──
    expect((await matchSignals(ctx, { now: at(MIN) })).started).toBe(1);
    await tickAutomations(ctx, { now: at(MIN) });
    const [run, ...moreRuns] = await runsOf(db, journey);
    expect(moreRuns).toHaveLength(0);
    expect(run).toMatchObject({ subject_id: contactId, status: 'Completed' });
    const [hello] = await rows<Row>(db, sql`select * from "send" where "automation_run_id" = ${run!.id}`);
    expect(hello).toMatchObject({ origin: 'Journey', medium: 'Text', status: 'Queued', to_phone: phone, text_template_id: tpl.welcome });
    expect(fake.accepted()).toHaveLength(0);

    // ── Dispatch: the confirmation is Sent before the first marketing text ──
    await dispatchAt(ctx, at(2 * MIN));
    expect(await sendById(db, confirmation!.id as string)).toMatchObject({ status: 'Sent' });
    // The marketing text does not go in the confirmation's pass: it waits Queued (or Blocked awaiting_confirmation_text).
    const waiting = await sendById(db, hello!.id as string);
    expect(waiting.status).not.toBe('Sent');
    expect(
      waiting.status === 'Queued' || (waiting.status === 'Blocked' && waiting.block_reason === 'awaiting_confirmation_text'),
      `journey text after the first pass: ${String(waiting.status)} ${String(waiting.block_reason)}`,
    ).toBe(true);
    expect(acceptedFor(fake, phone)).toHaveLength(1);
    await dispatchAt(ctx, at(3 * MIN));
    await dispatchAt(ctx, at(4 * MIN)); // a further pass sends nothing twice
    const conf = await sendById(db, confirmation!.id as string);
    const sentHello = await sendById(db, hello!.id as string);
    expect(sentHello).toMatchObject({ status: 'Sent', from_phone: FAKE_TEXT_NUMBER });
    expect(new Date(conf.sent_at as string).getTime()).toBeLessThan(new Date(sentHello.sent_at as string).getTime());
    const got = acceptedFor(fake, phone);
    expect(got).toHaveLength(2);
    expect(fake.accepted()).toHaveLength(2);
    // Outside production every text goes to the sandbox number, with the original number in the prefix.
    for (const m of got) {
      expect(m.to).toBe(SANDBOX_PHONE);
      expect(m.body.startsWith(`[to ${phone}] `)).toBe(true);
    }
    expect(got[0]!.body).toMatch(/signed up for news and event updates texts/);
    expect(got[0]!.body).toMatch(/Reply STOP to opt out, HELP for help/);
    expect(got[1]!.body).toContain('Example Co: Hi Dana, thanks for joining.');
    expect(got[1]!.tags.send_id).toBe(hello!.id);
    expect((await logsOf(db, run!.id as string)).map((l) => `${l.step_id}:${l.outcome}`)).toEqual(['text:Done', 'end:Done']);

    // ── They ask a question, then reply STOP ──
    const question = await textIn(db, fake, phone, 'What time does the workshop start on Friday? 🙂', at(10 * MIN));
    expect(question).toMatchObject({ contact_id: contactId, keyword: 'None', status: 'New' });
    const stop = await textIn(db, fake, phone, 'Stop.', at(20 * MIN));
    expect(stop).toMatchObject({ keyword: 'Stop', contact_id: contactId });
    const sup = await rows<Row>(db, sql`select * from "number_suppression" where "phone" = ${phone}`);
    expect(sup).toEqual([expect.objectContaining({ reason: 'Stop', lifted_at: null })]);

    // ── Every path to that number is Blocked suppressed_stop ──
    const t30 = at(30 * MIN);
    const seq = await textSequence(ctx, tpl.seq);
    const seqSends = await runSequence(ctx, db, seq, contactId, t30);
    expect(seqSends).toEqual([expect.objectContaining({ status: 'Blocked', block_reason: 'suppressed_stop', medium: 'Text', origin: 'Sequence' })]);

    const blast = await sendTextBroadcast(ctx, [contactId], tpl.blast, t30);
    const blastSends = await rows<Row>(db, sql`select * from "send" where "broadcast_id" = ${blast}`);
    expect(blastSends).toEqual([expect.objectContaining({ status: 'Blocked', block_reason: 'suppressed_stop', medium: 'Text', origin: 'Broadcast' })]);

    const again = await textJourney(ctx, tpl.again, [{ id: 'manual', kind: 'manual' }]);
    expect((await enrolManually(when(ctx, t30), { automationId: again, subjectIds: [contactId], now: t30 })).entered).toBe(1);
    await tickAutomations(ctx, { now: t30 });
    const [run2] = await runsOf(db, again);
    expect((await logsOf(db, run2!.id as string)).map((l) => `${l.step_id}:${l.outcome}`)).toEqual(['text:Blocked', 'end:Done']);
    const journeySends = await rows<Row>(db, sql`select * from "send" where "automation_run_id" = ${run2!.id}`);
    expect(journeySends).toEqual([expect.objectContaining({ status: 'Blocked', block_reason: 'suppressed_stop', origin: 'Journey' })]);

    const inboxReply = await replyToText(when(ctx, t30), { inboundTextId: question.id as string, body: 'Hi Dana, it starts at 10am.' });
    expect(inboxReply).toMatchObject({ Status: 'Blocked', BlockReason: 'suppressed_stop', Origin: 'Reply' });

    // The agent's reply waits for a person's confirm, and once confirmed the gate still blocks it.
    const replyTool = tool('reply_to_text');
    const args = { inboundTextId: question.id as string, body: 'Hi Dana, the workshop starts at 10am CT.' };
    const prepared = await runTool(when(mcp, t30), replyTool, args) as Row;
    expect(prepared.status).toBe('confirmation_required');
    const done = await runTool(when(mcp, t30), replyTool, { ...args, confirmation_token: prepared.confirmation_token }) as Row;
    expect(done.status).toBe('done');
    const mcpReply = (await rows<Row>(db, sql`select * from "send" where "origin" = 'Reply' and "to_phone" = ${phone} and "id" <> ${inboxReply.Id}`));
    expect(mcpReply).toEqual([expect.objectContaining({ status: 'Blocked', block_reason: 'suppressed_stop' })]);

    await dispatchAt(ctx, at(31 * MIN));
    await dispatchAt(ctx, at(60 * MIN));
    expect(fake.accepted()).toHaveLength(2);

    // ── START restores sends ──
    const start = await textIn(db, fake, phone, 'START', at(90 * MIN));
    expect(start.keyword).toBe('Start');
    const events = await rows<Row>(db, sql`select "action", "source" from "text_consent_event" where "phone" = ${phone} order by "occurred_at", "id"`);
    expect(events).toEqual([{ action: 'OptIn', source: 'Form' }, { action: 'OptOut', source: 'Keyword' }, { action: 'Resubscribe', source: 'Keyword' }]);
    // START after STOP queues no second confirmation.
    expect((await textSends(db, phone)).filter((s) => s.origin === 'Confirmation')).toHaveLength(1);

    const t95 = at(95 * MIN);
    const back = await sendTextBroadcast(ctx, [contactId], tpl.back, t95);
    const answer = await replyToText(when(ctx, at(96 * MIN)), { inboundTextId: question.id as string, body: 'Thanks for coming back! The workshop starts at 10am CT.' });
    expect(answer).toMatchObject({ Status: 'Queued' });
    await dispatchAt(ctx, at(97 * MIN));
    const [backSend] = await rows<Row>(db, sql`select * from "send" where "broadcast_id" = ${back}`);
    expect(backSend).toMatchObject({ status: 'Sent' });
    expect(await sendById(db, answer.Id as string)).toMatchObject({ status: 'Sent' });
    const after = acceptedFor(fake, phone);
    expect(after).toHaveLength(4);
    expect(after[2]!.body).toContain('Welcome back Dana');
    expect(after[3]!.body).toBe(`[to ${phone}] Thanks for coming back! The workshop starts at 10am CT.`);

    // ── The timeline shows every message, in order ──
    const t = await timeline(ctx, { type: 'Contact', id: contactId, limit: 100 });
    const texts = t.items.filter((i) => i.kind === 'text-in' || i.kind === 'text-out').reverse();
    expect(texts.map((i) => `${String(i.record.Direction)}:${String(i.record.Origin ?? i.record.Keyword)}`)).toEqual([
      'out:Confirmation', 'out:Journey', 'in:None', 'in:Stop', 'in:Start', 'out:Broadcast', 'out:Reply',
    ]);
    const times = texts.map((i) => new Date(i.at).getTime());
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(String(texts[2]!.record.Body)).toContain('What time does the workshop start');
  });
});
