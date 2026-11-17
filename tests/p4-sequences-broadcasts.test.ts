/**
 * Package 4.7: text steps in sequences (AutoText), text broadcasts and their reports. An AutoText step texts a consented
 * contact and blocks an unconsented one with the reason while the enrolment continues; a text broadcast snapshots, defers
 * by each recipient's quiet hours and reports per-recipient reasons; a STOP mid-broadcast blocks that number's remaining
 * sends. Email broadcasts and sequences are covered unchanged by their own suites.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { getTextChannel, setTextChannel, type TextChannel } from '../src/integrations/outbound/text';
import { fakeTextProvider, FAKE_TEXT_NUMBER, twilioSid } from '../src/integrations/twilio';
import {
  cancelBroadcast, createBroadcast, exemptFromCap, prepareSchedule, refreshCounters, refreshTextBroadcasts, scheduleBroadcast, snapshotBroadcast,
  updateBroadcast,
} from '../src/marketing/broadcast';
import { dispatchDue } from '../src/marketing/dispatch';
import { recordEvent } from '../src/marketing/events';
import { addToList } from '../src/marketing/lists';
import { broadcastReport, campaignReport, recipientOutcomes, sequenceReport } from '../src/marketing/reports';
import { activateSequence, createSequence, enroll, saveStep, tickSequences } from '../src/marketing/sequences';
import { applyKeyword, recordTextConsent } from '../src/marketing/sms-consent';
import { createTextTemplate, markTextReady } from '../src/marketing/sms-content';
import { textSettingsRow } from '../src/marketing/sms-setup';
import type { Ctx } from '../src/platform/context';
import { systemCtx } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { addUser, seedLegacyMarketingSequence, seedSendingMailbox, world, type LegacyStep, type World } from './helpers';

const NOW = new Date('2026-11-12T19:00:00Z'); // Thursday: 14:00 New York, 13:00 Chicago, 11:00 Los Angeles
const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const SYS = { system: true } as const;
const SANDBOX = '+15125559876';
const iso = (d: Date | number) => new Date(d).toISOString();
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const FORM = 'Yes, text me Example Co news and event updates. Up to 2 msgs every 7 days. Msg & data rates may apply. Reply STOP to opt out.';

let w: World;
let o: Ctx;
let sys: Ctx;
let n = 0;
const ids = {} as Record<string, string>;
const savedEnv: Record<string, string | undefined> = {};
let originalChannel: TextChannel;
let fake: ReturnType<typeof fakeTextProvider>;

type Person = { id: string; phone: string };
const at = (d: Date, c: Ctx = sys): Ctx => ({ ...c, now: d });
const db = () => w.handle.db;
const num = (area = '512') => `+1${area}555${String(3000 + ++n).padStart(4, '0')}`;

async function person(area = '512', extra: Row = {}, withPhone = true): Promise<Person> {
  const phone = num(area);
  const c = await create(o, 'Contact', { FirstName: 'Tex', LastName: `Seq${n}`, Email: `seqtex${n}@example.test`, ...extra }, SYS);
  if (withPhone) await db().execute(sql`update "contact" set "text_number" = ${phone} where "id" = ${c.Id}`);
  return { id: c.Id as string, phone };
}
/** Opted in by form, confirmation Sent two days ago: a marketing text may go. */
async function ready(area = '512', extra: Row = {}): Promise<Person> {
  const p = await person(area, extra);
  await recordTextConsent(at(NOW), { phone: p.phone, contactId: p.id, action: 'OptIn', source: 'Form', wording: FORM, evidence: 'fsb_00000000000000000001' });
  const [c] = await rows<Row>(db(), sql`select "id" from "send" where "to_phone" = ${p.phone} and "origin" = 'Confirmation'`);
  await ledger.update(sys, 'Send', [c!.id as string], { Status: 'Sent', SentAt: iso(NOW.getTime() - 2 * D), SendingAt: iso(NOW.getTime() - 2 * D) });
  return p;
}
async function settings(patch: Row): Promise<void> {
  const s = await textSettingsRow(sys);
  await update(sys, 'TextSettings', s.Id as string, patch, SYS);
}
async function inbound(p: Person, body: string, when: Date, keyword = 'None'): Promise<string> {
  const [id] = await ledger.append(sys, 'InboundText', [{
    FromPhone: p.phone, ToPhone: FAKE_TEXT_NUMBER, ContactId: p.id, Body: body, NumMedia: 0, Keyword: keyword, Status: 'New',
    ProviderMessageId: twilioSid(), ReceivedAt: iso(when),
  }]);
  return id!;
}
async function stop(p: Person, when: Date): Promise<void> {
  const i = await inbound(p, 'STOP', when, 'Stop');
  await applyKeyword(at(when), { phone: p.phone, keyword: 'Stop', body: 'STOP', inboundTextId: i, at: when });
}
async function list(contactIds: string[]): Promise<string> {
  const l = await create(o, 'List', { Name: `Text list ${++n}`, Kind: 'Static' }, SYS);
  if (contactIds.length) await addToList(o, l.Id as string, contactIds);
  return l.Id as string;
}
const sendsOf = (broadcastId: string) => rows<Row>(db(), sql`select * from "send" where "broadcast_id" = ${broadcastId} order by "contact_id"`);
const sendsFor = (enrollmentId: string) => rows<Row>(db(), sql`select * from "send" where "enrollment_id" = ${enrollmentId} order by "step_number"`);
const enrolmentOf = async (sequenceId: string, contactId: string) =>
  (await rows<Row>(db(), sql`select * from "enrollment" where "sequence_id" = ${sequenceId} and "contact_id" = ${contactId}`))[0]!;
const accepted = (phone: string) => fake.accepted().filter((m) => m.tags.redirectedFrom === phone || m.to === phone);
/** Queued texts left by earlier tests are cancelled so each dispatch sees only its own. */
async function clearQueue(): Promise<void> {
  const q = await rows<{ id: string }>(db(), sql`select "id" from "send" where "medium" = 'Text' and "status" in ('Queued', 'Sending')`);
  await ledger.update(sys, 'Send', q.map((r) => r.id), { Status: 'Cancelled' });
}
const dispatchAt = (d: Date, limit?: number) => dispatchDue(at(d), { now: d, ...(limit ? { limit } : {}) });

beforeAll(async () => {
  for (const k of ['VERCEL_ENV', 'MKT_SMS_SANDBOX_NUMBER', 'OPS_BASE_URL']) savedEnv[k] = process.env[k];
  delete process.env.VERCEL_ENV;
  process.env.MKT_SMS_SANDBOX_NUMBER = SANDBOX;
  process.env.OPS_BASE_URL = 'https://ops.example.test';
  originalChannel = getTextChannel();
  fake = fakeTextProvider();
  setTextChannel(fake);

  w = await world(NOW.toISOString());
  o = w.owner;
  sys = await systemCtx(w.handle.db, NOW);
  await settings({
    Enabled: true, SenderNumber: FAKE_TEXT_NUMBER, BrandStatus: 'Verified', CampaignStatus: 'Verified', PerMinute: 1000, CapCount: 10,
    WebhookBaseUrl: 'https://ops.example.test',
  });
  const t = await createTextTemplate(o, { name: 'Fall event', body: 'Hi {{ contact.FirstName }}, our fall event is on Friday. Details: https://example.com/events' });
  ids.tpl = (await markTextReady(o, t.Id as string)).Id as string;
  const r = await createTextTemplate(o, { name: 'Evergreen', body: 'A quick tip from the team this week.' });
  ids.tpl2 = (await markTextReady(o, r.Id as string)).Id as string;
  ids.tplDraft = (await createTextTemplate(o, { name: 'Unapproved', body: 'Draft words.' })).Id as string;
});

afterAll(() => {
  setTextChannel(originalChannel);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// ── Sequences ────────────────────────────────────────────────────────────────────────────────────────

let salesMailbox: string | null = null;
/** A sales sequence (pace 0) sent from the owner's own mailbox, for the enrolment rules that only sales sequences still run. */
async function salesSequence(name: string, steps: Parameters<typeof saveStep>[2][]): Promise<string> {
  salesMailbox ??= await seedSendingMailbox(o, `owner-texts-${++n}@example.test`);
  const seq = (await createSequence(o, { name, kind: 'Sales' })).Id as string;
  await update(o, 'Sequence', seq, { PaceMinutes: 0 }, SYS);
  for (const s of steps) await saveStep(o, seq, s);
  await activateSequence(o, seq);
  return seq;
}
/**
 * P8.6: the text-step engine tests ran on a legacy marketing sequence; the engine now runs sales sequences only, so they run
 * on an active sales sequence (pace 0, `extra` Sequence fields) with these contacts enrolled now.
 */
async function running(name: string, steps: LegacyStep[], contactIds: string[], extra: Row = {}): Promise<string> {
  const seq = await salesSequence(name, steps as Parameters<typeof saveStep>[2][]);
  if (Object.keys(extra).length) await update(o, 'Sequence', seq, extra, SYS);
  await enroll(o, { sequenceId: seq, contactIds });
  return seq;
}
const retiredCode = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e.details?.code as string | undefined) ?? e.code ?? String(e));

describe('sequence AutoText steps', () => {
  it('a text step needs texting Enabled and a Ready template, to save and to activate; Marketing is retired', async () => {
    // #42: the save and activate checks run on a sales sequence (new marketing sequences are retired; see the end).
    const seq = (await createSequence(o, { name: `Text outreach ${++n}`, kind: 'Sales' })).Id as string;
    const step = { stepNumber: 1, type: 'AutoText' as const, delayMinutes: 0, textTemplateId: ids.tpl! };
    await settings({ Enabled: false });
    try {
      expect(await code(saveStep(o, seq, step))).toBe('VALIDATION');
    } finally {
      await settings({ Enabled: true });
    }
    expect(await code(saveStep(o, seq, { ...step, textTemplateId: ids.tplDraft! }))).toBe('VALIDATION');
    expect(await code(saveStep(o, seq, { stepNumber: 1, type: 'AutoText', delayMinutes: 0 } as never))).toBe('VALIDATION');
    expect(await code(saveStep(o, seq, { ...step, textTemplateId: 'ttp_00000000000000000000' }))).toBe('NOT_FOUND');
    const saved = await saveStep(o, seq, step);
    expect(saved).toMatchObject({ Type: 'AutoText', TextTemplateId: ids.tpl, EmailId: null });

    await settings({ Enabled: false });
    try {
      expect(await code(activateSequence(o, seq))).toBe('VALIDATION');
    } finally {
      await settings({ Enabled: true });
    }
    expect((await activateSequence(o, seq)).Status).toBe('Active');

    // Marketing (#42, Q1; P8.6): a new one cannot be created, and a legacy one takes no step and cannot be activated.
    expect(await retiredCode(createSequence(o, { name: `Text nurture ${++n}`, kind: 'Marketing' }))).toBe('MARKETING_SEQUENCES_RETIRED');
    const mkt = (await seedLegacyMarketingSequence(o, { name: `Text nurture ${++n}`, status: 'Draft', steps: [] })).sequenceId;
    expect(await retiredCode(saveStep(o, mkt, step))).toBe('MARKETING_SEQUENCES_RETIRED');
    expect(await retiredCode(activateSequence(o, mkt))).toBe('MARKETING_SEQUENCES_RETIRED');
    // A person without marketing.edit cannot add a text step to a marketing sequence (nor, without marketing.salesSequences, to a sales one).
    const contributor = (await addUser(w, `Cora${++n}`, 'Contributor')).ctx;
    expect(await code(saveStep(contributor, mkt, step))).toBe('PERMISSION_DENIED');
    expect(await code(saveStep(contributor, seq, step))).toBe('PERMISSION_DENIED');
  });

  it('texts a consented contact and blocks an unconsented one with the reason; both enrolments continue', async () => {
    await clearQueue();
    const good = await ready('512', { FirstName: 'Robin' });
    const bad = await person();
    const seq = await running(`Text then task ${++n}`, [{ stepNumber: 1, type: 'AutoText', delayMinutes: 0, textTemplateId: ids.tpl! },
      { stepNumber: 2, type: 'Task', delayMinutes: 60, taskTitle: 'Call them' }], [good.id, bad.id]);

    await tickSequences(o, { now: NOW });
    const eg = await enrolmentOf(seq, good.id);
    const eb = await enrolmentOf(seq, bad.id);
    const [sg] = await sendsFor(eg.id as string);
    const [sb] = await sendsFor(eb.id as string);
    expect(sg).toMatchObject({ medium: 'Text', channel: 'Twilio', origin: 'Sequence', step_number: 1, status: 'Queued', to_phone: good.phone, text_template_id: ids.tpl });
    expect(sb).toMatchObject({ medium: 'Text', status: 'Blocked', block_reason: 'no_text_consent' });
    expect(String(sb!.block_detail).length).toBeGreaterThan(10);
    for (const e of [eg, eb]) expect(e).toMatchObject({ status: 'Active', step_number: 2 });
    expect(new Date(eb.next_step_at as string).toISOString()).toBe(iso(NOW.getTime() + H));

    await dispatchAt(NOW);
    expect((await sendsFor(eg.id as string))[0]).toMatchObject({ status: 'Sent', from_phone: FAKE_TEXT_NUMBER });
    expect(accepted(good.phone)).toHaveLength(1);
    expect(accepted(good.phone)[0]!.body).toContain('Hi Robin, our fall event');
    expect(accepted(bad.phone)).toEqual([]);

    // A second tick does not send the step again; the next tick after the delay runs the task step and completes.
    await tickSequences(o, { now: new Date(NOW.getTime() + 61 * MIN) });
    expect(await sendsFor(eg.id as string)).toHaveLength(1);
    expect((await enrolmentOf(seq, good.id)).status).toBe('Completed');
    expect((await enrolmentOf(seq, bad.id)).status).toBe('Completed');

    const report = await sequenceReport(o, seq);
    expect(report.steps).toEqual([expect.objectContaining({ stepNumber: 1, sent: 1 })]);
    const out = await recipientOutcomes(o, { sequenceId: seq });
    const blocked = out.find((r) => r.ContactId === bad.id)!;
    expect(blocked).toMatchObject({ Status: 'Blocked', ReasonCode: 'no_text_consent', Reason: 'Skipped: there is no written consent to text this number.', Medium: 'Text' });
    expect(blocked.ToPhone).toBe(`•••••••${bad.phone.slice(-4)}`);
    expect(JSON.stringify(out)).not.toContain(bad.phone);
    expect(JSON.stringify(out)).not.toContain(good.phone.slice(2));
  });

  it('enrols a contact with only a text number; a contact without one is recorded invalid_number and moves on', async () => {
    await clearQueue();
    const phoneOnly = await ready('512', { Email: null });
    const emailOnly = await person('512', {}, false);
    const textSteps = [{ stepNumber: 1, type: 'AutoText' as const, delayMinutes: 0, textTemplateId: ids.tpl2! },
      { stepNumber: 2, type: 'AutoText' as const, delayMinutes: 2 * D, textTemplateId: ids.tpl! }];
    // The enrolment rule (a sequence with text steps takes a contact with only a text number), then the engine part on a
    // second sales sequence with both in it.
    const sales = await salesSequence(`Text only sales ${++n}`, textSteps);
    const r = await enroll(o, { sequenceId: sales, contactIds: [phoneOnly.id, emailOnly.id] });
    expect(r).toEqual({ enrolled: 2, skipped: [] });
    await w.handle.db.execute(sql`update "enrollment" set "status" = 'Exited', "exit_reason" = 'Manual', "next_step_at" = null where "sequence_id" = ${sales}`);
    const seq = await running(`Text only ${++n}`, textSteps, [phoneOnly.id, emailOnly.id]);
    await tickSequences(o, { now: NOW });
    const ep = await enrolmentOf(seq, phoneOnly.id);
    const ee = await enrolmentOf(seq, emailOnly.id);
    expect((await sendsFor(ep.id as string)).map((s) => s.status)).toEqual(['Queued']);
    expect(await sendsFor(ee.id as string)).toEqual([]);
    expect(ee).toMatchObject({ status: 'Active', step_number: 2 });
    expect((ee.variants as Row).textBlocks).toEqual({ 1: 'invalid_number' });
    // An email sequence still refuses a contact with no email address.
    const mail = await salesSequence(`Email only ${++n}`, [{ stepNumber: 1, type: 'Task', delayMinutes: 0 }]);
    expect((await enroll(o, { sequenceId: mail, contactIds: [phoneOnly.id] })).skipped).toEqual([{ contactId: phoneOnly.id, reason: 'invalid_address' }]);
  });

  it("applies the sequence's SendWindow to a text step: the text waits, and the next step counts from when it goes", async () => {
    await clearQueue();
    const p = await ready('512'); // Austin: America/Chicago
    const seq = await running(`Weekend texts ${++n}`, [{ stepNumber: 1, type: 'AutoText', delayMinutes: 0, textTemplateId: ids.tpl! },
      { stepNumber: 2, type: 'Task', delayMinutes: 30 }], [p.id], { SendWindow: { days: [6, 7], startMinute: 600, endMinute: 1020 } });
    await tickSequences(o, { now: NOW });
    const e = await enrolmentOf(seq, p.id);
    const [s] = await sendsFor(e.id as string);
    const saturday10 = new Date('2026-11-14T16:00:00Z'); // Saturday 10:00 Chicago
    expect(s).toMatchObject({ status: 'Queued', defer_reason: 'send_window' });
    expect(new Date(s!.scheduled_for as string).toISOString()).toBe(saturday10.toISOString());
    expect(e.step_number).toBe(2);
    expect(new Date(e.next_step_at as string).toISOString()).toBe(iso(saturday10.getTime() + 30 * MIN));
    await dispatchAt(NOW);
    expect((await sendsFor(e.id as string))[0]!.status).toBe('Queued');
  });
});

// ── Broadcasts ───────────────────────────────────────────────────────────────────────────────────────

async function textBroadcast(contactIds: string[], extra: { templateId?: string; campaignId?: string } = {}): Promise<string> {
  const listId = await list(contactIds);
  const b = await createBroadcast(o, { name: `Text broadcast ${++n}`, medium: 'Text', textTemplateId: extra.templateId ?? ids.tpl!, listId, ...(extra.campaignId ? { campaignId: extra.campaignId } : {}) });
  return b.Id as string;
}

describe('text broadcasts: drafts and approval', () => {
  it('drafts a Medium Text broadcast; email-only options are refused; Medium cannot change', async () => {
    const id = await textBroadcast([]);
    const b = (await rows<Row>(db(), sql`select * from "broadcast" where "id" = ${id}`))[0]!;
    expect(b).toMatchObject({ medium: 'Text', text_template_id: ids.tpl, email_id: null, status: 'Draft' });
    const listId = await list([]);
    expect(await code(createBroadcast(o, { name: 'No template', medium: 'Text', listId }))).toBe('VALIDATION');
    expect(await code(createBroadcast(o, { name: 'Both', medium: 'Text', textTemplateId: ids.tpl!, emailId: 'eml_00000000000000000000', listId }))).toBe('VALIDATION');
    expect(await code(createBroadcast(o, { name: 'Gone', medium: 'Text', textTemplateId: 'ttp_00000000000000000000', listId }))).toBe('NOT_FOUND');

    const ab = { variants: [{ key: 'A', subject: 'One' }, { key: 'B', subject: 'Two' }], samplePercent: 20, waitMinutes: 60 };
    expect(await code(updateBroadcast(o, id, { abTest: ab }))).toBe('VALIDATION');
    expect(await code(updateBroadcast(o, id, { includeUnengaged: true }))).toBe('VALIDATION');
    expect(await code(updateBroadcast(o, id, { emailId: 'eml_00000000000000000000' }))).toBe('VALIDATION');
    expect(await code(exemptFromCap(o, id, 'Urgent closure notice'))).toBe('VALIDATION');
    const changed = await updateBroadcast(o, id, { textTemplateId: ids.tpl2!, recipientTimeZone: true, throttlePerHour: 0, abTest: null, includeUnengaged: false });
    expect(changed).toMatchObject({ TextTemplateId: ids.tpl2, RecipientTimeZone: true });
    expect(await code(update(o, 'Broadcast', id, { Medium: 'Email' }, SYS))).toBe('VALIDATION');
  });

  it('scheduling needs marketing.send and a Ready template; the confirm summary counts text skips', async () => {
    const good = await ready();
    const none = await person();
    const nophone = await person('512', {}, false);
    const draft = await textBroadcast([good.id], { templateId: ids.tplDraft! });
    expect(await code(scheduleBroadcast(o, draft))).toBe('VALIDATION');

    const id = await textBroadcast([good.id, none.id, nophone.id]);
    await updateBroadcast(o, id, { scheduledAt: iso(NOW.getTime() + H) });
    const contributor = (await addUser(w, `Cal${++n}`, 'Contributor')).ctx;
    expect(await code(scheduleBroadcast(contributor, id))).toBe('PERMISSION_DENIED');
    const prep = await prepareSchedule(o, id);
    expect(prep.audience).toBe(3);
    expect(prep.skips).toEqual({ invalid_number: 1, no_text_consent: 1 });
    expect(prep.defaultConsentOnly).toBe(0);
    expect(prep.summary).toContain('text template "Fall event"');
    expect(prep.summary).toContain('About 1 would be sent.');
    expect(prep.summary).not.toMatch(/subject|A\/B|Unengaged/);
    const s = await scheduleBroadcast(o, id);
    expect(s).toMatchObject({ Status: 'Scheduled', ApprovedById: o.actor.userId, EmailVersionId: null });
    // Cancelling before the snapshot leaves nothing queued.
    await cancelBroadcast(o, id);
    expect(await sendsOf(id)).toEqual([]);
  });
});

describe('text broadcasts: snapshot, quiet hours, dispatch and counters', () => {
  it("snapshots through the gate, records blocks, and defers each recipient to the end of their own quiet hours", async () => {
    await clearQueue();
    const ny = await ready('212');
    const la = await ready('213');
    const none = await person('512');
    const nophone = await person('512', {}, false);
    const id = await textBroadcast([ny.id, la.id, none.id, nophone.id]);
    // 21:30 Chicago, in each recipient's own zone: 21:30 is quiet, so each waits until 08:00 local the next morning.
    await updateBroadcast(o, id, { scheduledAt: '2026-11-13T03:30:00Z', recipientTimeZone: true });
    await scheduleBroadcast(o, id);
    expect(await snapshotBroadcast(o, id)).toEqual({ queued: 2, blocked: 1 });
    expect(await snapshotBroadcast(o, id)).toEqual({ queued: 0, blocked: 0 });
    const all = await sendsOf(id);
    expect(all).toHaveLength(3);
    const by = new Map(all.map((s) => [s.contact_id as string, s]));
    expect(by.get(ny.id)).toMatchObject({ medium: 'Text', status: 'Queued', defer_reason: 'quiet_hours', origin: 'Broadcast', class: 'Marketing' });
    expect(new Date(by.get(ny.id)!.scheduled_for as string).toISOString()).toBe('2026-11-13T13:00:00.000Z');
    expect(new Date(by.get(la.id)!.scheduled_for as string).toISOString()).toBe('2026-11-13T16:00:00.000Z');
    expect(by.get(none.id)).toMatchObject({ status: 'Blocked', block_reason: 'no_text_consent' });
    let b = (await rows<Row>(db(), sql`select * from "broadcast" where "id" = ${id}`))[0]!;
    expect(b).toMatchObject({ status: 'Sending', recipients: 3, queued: 2, blocked: 1, sent: 0 });

    await dispatchAt(new Date('2026-11-13T13:00:00Z'));
    expect(accepted(ny.phone)).toHaveLength(1);
    expect(accepted(la.phone)).toHaveLength(0);
    await dispatchAt(new Date('2026-11-13T16:00:00Z'));
    expect(accepted(la.phone)).toHaveLength(1);
    await refreshTextBroadcasts(at(new Date('2026-11-13T16:01:00Z')));
    b = (await rows<Row>(db(), sql`select * from "broadcast" where "id" = ${id}`))[0]!;
    expect(b).toMatchObject({ status: 'Sent', recipients: 3, queued: 0, blocked: 1, sent: 2 });

    const out = await recipientOutcomes(o, { broadcastId: id });
    expect(out.find((r) => r.ContactId === none.id)).toMatchObject({ Reason: 'Skipped: there is no written consent to text this number.', ToAddress: null });
    expect(out.find((r) => r.ContactId === ny.id)).toMatchObject({ Status: 'Sent', ToPhone: `•••••••${ny.phone.slice(-4)}` });
  });

  it("a STOP mid-broadcast blocks that number's remaining queued send; counters count delivered, undelivered as bounced, clicks, replies and STOPs", async () => {
    await clearQueue();
    const people = [await ready(), await ready(), await ready()];
    const campaign = (await create(o, 'Campaign', { Name: `Text campaign ${++n}` }, SYS)).Id as string;
    const id = await textBroadcast(people.map((p) => p.id), { campaignId: campaign });
    await updateBroadcast(o, id, { scheduledAt: iso(NOW) });
    await scheduleBroadcast(o, id);
    expect(await snapshotBroadcast(o, id)).toEqual({ queued: 3, blocked: 0 });

    await dispatchAt(NOW, 2);
    let all = await sendsOf(id);
    const sent = all.filter((s) => s.status === 'Sent');
    const left = all.find((s) => s.status === 'Queued')!;
    expect(sent).toHaveLength(2);
    const leftPerson = people.find((p) => p.id === left.contact_id)!;
    await stop(leftPerson, new Date(NOW.getTime() + MIN));
    await dispatchAt(new Date(NOW.getTime() + 2 * MIN));
    all = await sendsOf(id);
    expect(all.find((s) => s.id === left.id)).toMatchObject({ status: 'Blocked', block_reason: 'suppressed_stop' });
    expect(accepted(leftPerson.phone)).toEqual([]);

    // Provider and person events on the two that went.
    const [s1, s2] = sent;
    const p1 = people.find((p) => p.id === s1!.contact_id)!;
    const later = new Date(NOW.getTime() + 5 * MIN);
    await recordEvent(db(), { SendId: s1!.id as string, Type: 'Delivered', Source: 'Twilio', ProviderEventId: `${s1!.provider_message_id}:delivered`, OccurredAt: iso(later) }, { now: later });
    await recordEvent(db(), { SendId: s2!.id as string, Type: 'Undelivered', Source: 'Twilio', ProviderEventId: `${s2!.provider_message_id}:undelivered`, OccurredAt: iso(later), Detail: { MessageStatus: 'undelivered', ErrorCode: '30005' } }, { now: later });
    await ledger.update(sys, 'Send', [s2!.id as string], { Status: 'Failed', ErrorCode: '30005' });
    await recordEvent(db(), { SendId: s1!.id as string, Type: 'Clicked', Source: 'Own', ProviderEventId: `click:${s1!.id}:0`, OccurredAt: iso(later), LinkIndex: 0 }, { now: later });
    await recordEvent(db(), { SendId: s1!.id as string, Type: 'Replied', Source: 'Twilio', ProviderEventId: `reply:${s1!.id}`, OccurredAt: iso(later) }, { now: later });
    await stop(p1, new Date(NOW.getTime() + 6 * MIN));

    await refreshCounters(at(new Date(NOW.getTime() + 7 * MIN)), [id]);
    const b = (await rows<Row>(db(), sql`select * from "broadcast" where "id" = ${id}`))[0]!;
    expect(b).toMatchObject({ recipients: 3, queued: 0, blocked: 1, sent: 2, delivered: 1, bounced: 1, clicked: 1, unsubscribed: 1 });

    const r = await broadcastReport(o, id);
    expect(r.totals).toMatchObject({ recipients: 3, blocked: 1, sent: 2, delivered: 1, bounced: 1, clicked: 1, replied: 1, stopped: 1 });
    expect(r.skips).toEqual({ suppressed_stop: 1 });
    const out = await recipientOutcomes(o, { broadcastId: id });
    expect(out.find((x) => x.Id === left.id)).toMatchObject({ ReasonCode: 'suppressed_stop', Reason: 'Skipped: this number replied STOP on 12 Nov 2026.' });

    const c = await campaignReport(o, campaign);
    expect(c.broadcasts).toEqual([expect.objectContaining({ Id: id, Medium: 'Text', totals: expect.objectContaining({ sent: 2, delivered: 1, stopped: 1 }) })]);
  });
});
