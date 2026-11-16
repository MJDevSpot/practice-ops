/**
 * Package 4.8: the journey send_text step and TextReply / TextClick matching. send_text sends once per (run, step, entry)
 * under replay; a block logs the reason and the run continues; a defer keeps the Send Queued; wait_for_event and triggers
 * accept TextReply (with case-insensitive `contains`) and TextClick (with `linkId`); nothing under src/automation can
 * reach Twilio.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { enrolManually, setTickFault, tickAutomations } from '../src/automation/engine';
import { sendTextStep } from '../src/automation/send-step';
import { emitSignal, matchEvent, matchSignals } from '../src/automation/signals';
import type { AutomationGraph, Step, TriggerSpec } from '../src/automation/types';
import { activateAutomation, createAutomation, saveGraph, updateAutomationSettings, validateGraph } from '../src/automation/versions';
import { getTextChannel, setTextChannel, type TextChannel } from '../src/integrations/outbound/text';
import { fakeTextProvider, FAKE_TEXT_NUMBER } from '../src/integrations/twilio';
import { dispatchDue } from '../src/marketing/dispatch';
import { recordTextConsent } from '../src/marketing/sms-consent';
import { createTextTemplate, markTextReady } from '../src/marketing/sms-content';
import { textSettingsRow } from '../src/marketing/sms-setup';
import type { Ctx } from '../src/platform/context';
import { systemCtx } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { world, type World } from './helpers';

const NOW = new Date('2026-11-12T19:00:00Z'); // Thursday: 13:00 in Austin (area code 512)
const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const SYS = { system: true } as const;
const SANDBOX = '+15125559876';
const at = (ms: number) => new Date(NOW.getTime() + ms);
const iso = (d: Date | number) => new Date(d).toISOString();
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let o: Ctx;
let sys: Ctx;
let n = 0;
const tag = () => `t${++n}x${Math.random().toString(36).slice(2, 7)}`;
const ids = {} as Record<string, string>;
const savedEnv: Record<string, string | undefined> = {};
let originalChannel: TextChannel;
let fake: ReturnType<typeof fakeTextProvider>;

type Person = { id: string; phone: string };
const db = () => w.handle.db;
const FORM = 'Yes, text me Example Co news and event updates. Up to 2 msgs every 7 days. Msg & data rates may apply. Reply STOP to opt out.';

async function person(extra: Row = {}): Promise<Person> {
  const phone = `+1512555${String(3000 + ++n).padStart(4, '0')}`;
  const c = await create(o, 'Contact', { FirstName: 'Jo', LastName: `Texter ${tag()}`, Email: `${tag()}@example.test`, ...extra }, SYS);
  await db().execute(sql`update "contact" set "text_number" = ${phone} where "id" = ${c.Id}`);
  return { id: c.Id as string, phone };
}
/** Opted in through a form, confirmation Sent two days ago: a marketing text may go. */
async function ready(): Promise<Person> {
  const p = await person();
  await recordTextConsent({ ...sys, now: NOW }, { phone: p.phone, contactId: p.id, action: 'OptIn', source: 'Form', wording: FORM, evidence: 'fsb_00000000000000000001' });
  const [c] = await rows<Row>(db(), sql`select "id" from "send" where "to_phone" = ${p.phone} and "origin" = 'Confirmation'`);
  await ledger.update(sys, 'Send', [c!.id as string], { Status: 'Sent', SentAt: iso(NOW.getTime() - 2 * D), SendingAt: iso(NOW.getTime() - 2 * D) });
  return p;
}
const exit = (id: string): Step => ({ id, type: 'exit', config: {} });
/** send_text step `m`, then exit `end`. */
const textGraph = (templateId: string): AutomationGraph => ({
  start: 'm', steps: { m: { id: 'm', type: 'send_text', config: { templateId }, next: 'end' }, end: exit('end') },
});
const waitGraph = (match: Record<string, unknown>, timeoutMinutes = 60): AutomationGraph => ({
  start: 'w', steps: { w: { id: 'w', type: 'wait_for_event', config: { match, timeoutMinutes }, yes: 'y', no: 'n' }, y: exit('y'), n: exit('n') },
});
const manual: TriggerSpec[] = [{ id: 'manual', kind: 'manual' }];
async function live(triggers: TriggerSpec[], graph: AutomationGraph, settings?: Parameters<typeof updateAutomationSettings>[2]): Promise<string> {
  const a = await createAutomation(o, { name: `Text journey ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers, graph });
  if (settings) await updateAutomationSettings(o, a.Id as string, settings);
  return (await activateAutomation(o, a.Id as string)).Id as string;
}
const runsOf = (autId: string) => rows<Row>(db(), sql`select * from "automation_run" where "automation_id" = ${autId} order by "entry_number", "id"`);
const logsOf = (runId: string) => rows<Row>(db(), sql`select "step_id", "outcome", "detail", "send_id" from "automation_step_log"
  where "run_id" = ${runId} order by "occurred_at", "id"`);
const sendsOf = (runId: string) => rows<Row>(db(), sql`select * from "send" where "automation_run_id" = ${runId} order by "created_date", "id"`);
async function enterAndTick(autId: string, contactId: string, now = NOW): Promise<Row> {
  const r = await enrolManually({ ...o, now }, { automationId: autId, subjectIds: [contactId], now });
  expect(r.entered).toBe(1);
  await tickAutomations(o, { now });
  const runs = (await runsOf(autId)).filter((x) => x.subject_id === contactId);
  return runs[runs.length - 1]!;
}
const runOf = async (autId: string, contactId: string) => (await runsOf(autId)).filter((x) => x.subject_id === contactId).pop();
/** The exact signal sms-inbound emits for a reply (body capped at 160). */
const reply = (contactId: string, body: string, now = NOW) => emitSignal({ ...sys, now }, {
  kind: 'event.received', subjectType: 'Contact', subjectId: contactId, contactId,
  payload: { type: 'TextReply', body: body.slice(0, 160), inboundTextId: `itx_${tag()}` }, dedupeKey: `text:SM${tag().padEnd(32, '0')}`, at: now,
});
/** The exact signal sms-content emits for a text link click. */
const click = (contactId: string, linkId: string, now = NOW) => emitSignal({ ...sys, now }, {
  kind: 'event.received', subjectType: 'Contact', subjectId: contactId, contactId,
  payload: { type: 'TextClick', linkId, sendId: `snd_${tag()}`, templateId: ids.tpl, source: 'Text' }, dedupeKey: `txc:${tag()}:0`, at: now,
});
const accepted = (phone: string) => fake.accepted().filter((m) => m.tags.redirectedFrom === phone || m.to === phone);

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
  const s = await textSettingsRow(sys);
  await update(sys, 'TextSettings', s.Id as string, {
    Enabled: true, SenderNumber: FAKE_TEXT_NUMBER, BrandStatus: 'Verified', CampaignStatus: 'Verified', PerMinute: 1000, WebhookBaseUrl: 'https://ops.example.test',
  }, SYS);
  const t = await createTextTemplate(o, { name: 'Journey hello', body: 'Hi {{ contact.FirstName }}, thanks for signing up. Reply YES for event dates.' });
  ids.tpl = (await markTextReady(o, t.Id as string)).Id as string;
  const t2 = await createTextTemplate(o, { name: 'Journey follow-up', body: 'One more note from the team.' });
  ids.tpl2 = (await markTextReady(o, t2.Id as string)).Id as string;
  ids.draft = (await createTextTemplate(o, { name: 'Not approved', body: 'Draft words.' })).Id as string;
}, 60_000);

afterEach(async () => {
  setTickFault(null);
  // Each test owns its sends: anything left queued must not be delivered by a later test's dispatch.
  await db().execute(sql`update "send" set "status" = 'Cancelled' where "status" = 'Queued' and "origin" <> 'Confirmation'`);
  await db().execute(sql`update "automation_signal" set "status" = 'Ignored' where "status" = 'Pending'`);
});

afterAll(() => {
  setTextChannel(originalChannel);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// ── Validation ───────────────────────────────────────────────────────────────────────────────────────
describe('send_text config', () => {
  it('validateGraph refuses a step with no template', () => {
    for (const config of [{}, { templateId: '' }, { templateId: 42 }]) {
      let c = 'OK';
      try { validateGraph({ start: 'm', steps: { m: { id: 'm', type: 'send_text', config, next: 'end' }, end: exit('end') } }, 'Contact'); } catch (e) { c = (e as { code: string }).code; }
      expect(c).toBe('VALIDATION');
    }
    expect(() => validateGraph(textGraph(ids.tpl!), 'Contact')).not.toThrow();
    expect(() => validateGraph(textGraph(ids.tpl!), 'Deal')).toThrow(/only allowed when the subject is a Contact/);
  });

  it('a template that is missing or not Ready is refused on create, save and activation', async () => {
    const mk = (graph: AutomationGraph) => createAutomation(o, { name: `Bad ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: manual, graph });
    expect(await code(mk(textGraph(ids.draft!)))).toBe('VALIDATION');
    expect(await code(mk(textGraph('ttp_doesnotexist000000000')))).not.toBe('OK');
    const a = await mk(textGraph(ids.tpl!));
    expect(await code(saveGraph(o, a.Id as string, textGraph(ids.draft!)))).toBe('VALIDATION');
    // A template un-approved after the graph was saved is caught at activation.
    const t = await createTextTemplate(o, { name: `Later archived ${tag()}`, body: 'Words.' });
    await markTextReady(o, t.Id as string);
    const b = await mk(textGraph(t.Id as string));
    await db().execute(sql`update "text_template" set "status" = 'Archived' where "id" = ${t.Id}`);
    expect(await code(activateAutomation(o, b.Id as string))).toBe('VALIDATION');
    // On an Active journey a new version with a Draft template is refused too.
    const live1 = await live(manual, textGraph(ids.tpl!));
    expect(await code(saveGraph(o, live1, textGraph(ids.draft!)))).toBe('VALIDATION');
  });

  it('`contains` is for TextReply only', async () => {
    let c = 'OK';
    try { validateGraph(waitGraph({ type: 'TextClick', contains: 'yes' }), 'Contact'); } catch (e) { c = (e as { code: string }).code; }
    expect(c).toBe('VALIDATION');
    expect(() => validateGraph(waitGraph({ type: 'TextReply', contains: 'yes' }), 'Contact')).not.toThrow();
    expect(await code(createAutomation(o, { name: `Bad ${tag()}`, kind: 'Journey', subjectType: 'Contact',
      triggers: [{ id: 'clk', kind: 'event.received', match: { type: 'TextClick', contains: 'x' } }] }))).toBe('VALIDATION');
  });
});

// ── The step ─────────────────────────────────────────────────────────────────────────────────────────
describe('send_text step', () => {
  it('queues one Journey text Send through queueTexts and dispatchDue delivers it', async () => {
    const aut = await live(manual, textGraph(ids.tpl!));
    const p = await ready();
    const run = await enterAndTick(aut, p.id);
    expect(run.status).toBe('Completed');
    const [s, ...more] = await sendsOf(run.id as string);
    expect(more).toHaveLength(0);
    expect(s).toMatchObject({ medium: 'Text', channel: 'Twilio', class: 'Marketing', origin: 'Journey', status: 'Queued', automation_step_id: 'm',
      contact_id: p.id, to_phone: p.phone, text_template_id: ids.tpl });
    const logs = await logsOf(run.id as string);
    expect(logs.map((l) => [l.step_id, l.outcome])).toEqual([['m', 'Done'], ['end', 'Done']]);
    expect(logs[0]!.send_id).toBe(s!.id);

    await dispatchDue({ ...sys, now: at(MIN) }, { now: at(MIN) });
    const [after] = await sendsOf(run.id as string);
    expect(after!.status).toBe('Sent');
    expect(accepted(p.phone)).toHaveLength(1);
  });

  it('a replayed step creates no second Send (crash after the log, and a direct second call)', async () => {
    const aut = await live(manual, textGraph(ids.tpl!));
    const p = await ready();
    await enrolManually(o, { automationId: aut, subjectIds: [p.id], now: NOW });
    setTickFault((point, _run, stepId) => { if (point === 'afterLog' && stepId === 'm') throw new Error('crash'); });
    await expect(tickAutomations(o, { now: NOW })).rejects.toThrow('crash');
    setTickFault(null);
    await tickAutomations(o, { now: at(11 * MIN) });
    const run = (await runOf(aut, p.id))!;
    expect(run.status).toBe('Completed');
    const sends = await sendsOf(run.id as string);
    expect(sends).toHaveLength(1);
    expect((await logsOf(run.id as string)).filter((l) => l.step_id === 'm')).toHaveLength(1);

    const step: Step = { id: 'm', type: 'send_text', config: { templateId: ids.tpl } };
    const runRow = { Id: run.id, AutomationId: aut, SubjectType: 'Contact', SubjectId: p.id, ContactId: p.id, EntryNumber: 1 };
    const again = await sendTextStep(o, runRow, step, at(12 * MIN));
    expect(again.outcome).toBe('Done');
    expect(again.sendId).toBe(sends[0]!.id);
    const third = await sendTextStep(o, runRow, step, at(13 * MIN));
    expect(third.sendId).toBe(sends[0]!.id);
    expect(await sendsOf(run.id as string)).toHaveLength(1);
  });

  it('a blocked text logs Blocked with the reason and the run continues to next', async () => {
    const aut = await live(manual, textGraph(ids.tpl!));
    const p = await person(); // no consent
    const run = await enterAndTick(aut, p.id);
    expect(run.status).toBe('Completed');
    const logs = await logsOf(run.id as string);
    expect(logs.map((l) => [l.step_id, l.outcome])).toEqual([['m', 'Blocked'], ['end', 'Done']]);
    expect(String(logs[0]!.detail)).toContain('no_text_consent');
    const [s] = await sendsOf(run.id as string);
    expect(s).toMatchObject({ status: 'Blocked', block_reason: 'no_text_consent', medium: 'Text', origin: 'Journey' });
    expect(logs[0]!.send_id).toBe(s!.id);
  });

  it('a contact with no text number is Blocked invalid_number (no Send) and the run continues', async () => {
    const aut = await live(manual, textGraph(ids.tpl!));
    const c = await create(o, 'Contact', { FirstName: 'No', LastName: `Phone ${tag()}` }, SYS);
    const run = await enterAndTick(aut, c.Id as string);
    expect(run.status).toBe('Completed');
    const logs = await logsOf(run.id as string);
    expect(logs.map((l) => [l.step_id, l.outcome])).toEqual([['m', 'Blocked'], ['end', 'Done']]);
    expect(String(logs[0]!.detail)).toContain('invalid_number');
    expect(await sendsOf(run.id as string)).toHaveLength(0);
  });

  it('quiet hours defer: the Send stays Queued for later and the step is Done', async () => {
    const aut = await live(manual, textGraph(ids.tpl!));
    const p = await ready();
    const late = new Date('2026-11-13T04:00:00Z'); // 22:00 in Austin
    const run = await enterAndTick(aut, p.id, late);
    expect(run.status).toBe('Completed');
    const [s] = await sendsOf(run.id as string);
    expect(s).toMatchObject({ status: 'Queued', defer_reason: 'quiet_hours' });
    expect(new Date(s!.scheduled_for as string).getTime()).toBeGreaterThan(late.getTime());
    const [l] = await logsOf(run.id as string);
    expect(l).toMatchObject({ outcome: 'Done', send_id: s!.id });
    expect(String(l!.detail)).toContain('quiet_hours');
  });

  it('no-repeat is per entry: a second entry texts again, the same entry never does', async () => {
    const aut = await live(manual, textGraph(ids.tpl2!), { entryPolicy: 'ReEnter', reEntryTriggerIds: ['manual'] });
    const p = await ready();
    const r1 = await enterAndTick(aut, p.id);
    await dispatchDue({ ...sys, now: at(MIN) }, { now: at(MIN) });
    expect((await sendsOf(r1.id as string))[0]!.status).toBe('Sent');
    const r2 = await enterAndTick(aut, p.id, at(2 * MIN));
    expect(r2.entry_number).toBe(2);
    expect(r2.id).not.toBe(r1.id);
    const [s2, ...more] = await sendsOf(r2.id as string);
    expect(more).toHaveLength(0);
    expect(s2).toMatchObject({ status: 'Queued', medium: 'Text' });
    expect(await sendsOf(r1.id as string)).toHaveLength(1);
  });

  it('runs only for a Contact subject and needs a template', async () => {
    const step: Step = { id: 'm', type: 'send_text', config: { templateId: ids.tpl } };
    const out = await sendTextStep(o, { Id: 'aur_nope', SubjectType: 'Deal', SubjectId: 'dea_1', ContactId: null, EntryNumber: 1 }, step, NOW);
    expect(out.outcome).toBe('Failed');
    expect(out.sendId).toBeUndefined();
    const none = await sendTextStep(o, { Id: 'aur_nope', SubjectType: 'Contact', SubjectId: 'con_1', ContactId: 'con_1', EntryNumber: 1 },
      { id: 'm', type: 'send_text', config: {} }, NOW);
    expect(none.outcome).toBe('Failed');
  });
});

// ── Matching ─────────────────────────────────────────────────────────────────────────────────────────
describe('matchEvent: TextReply and TextClick', () => {
  it('TextReply matches by type, and `contains` is a case-insensitive substring of the body', () => {
    const p = { type: 'TextReply', body: 'Yes PLEASE, sign me up 🎉', inboundTextId: 'itx_1' };
    expect(matchEvent({ type: 'TextReply' }, p)).toBe(true);
    expect(matchEvent({ type: 'TextReply', contains: 'yes' }, p)).toBe(true);
    expect(matchEvent({ type: 'TextReply', contains: 'please, SIGN' }, p)).toBe(true);
    expect(matchEvent({ type: 'TextReply', contains: 'no' }, p)).toBe(false);
    expect(matchEvent({ type: 'TextReply', contains: 'yes' }, { type: 'TextReply' })).toBe(false);
    expect(matchEvent({ type: 'TextClick' }, p)).toBe(false);
    expect(matchEvent({ type: 'EmailReply' }, p)).toBe(false);
  });

  it('TextClick matches by type and optional linkId', () => {
    const p = { type: 'TextClick', linkId: 'lnk_a', sendId: 'snd_1', templateId: 'ttp_1', source: 'Text' };
    expect(matchEvent({ type: 'TextClick' }, p)).toBe(true);
    expect(matchEvent({ type: 'TextClick', linkId: 'lnk_a' }, p)).toBe(true);
    expect(matchEvent({ type: 'TextClick', linkId: 'lnk_b' }, p)).toBe(false);
    expect(matchEvent({ type: 'TextReply' }, p)).toBe(false);
    expect(matchEvent({ type: 'LinkClick' }, p)).toBe(false);
  });
});

describe('wait_for_event', () => {
  it('TextReply with `contains` resumes the run on a matching reply only', async () => {
    const aut = await live(manual, waitGraph({ type: 'TextReply', contains: 'YES' }));
    const p = await ready();
    const other = await ready();
    const run = await enterAndTick(aut, p.id);
    expect(run.status).toBe('Waiting');
    await reply(p.id, 'no thanks', at(MIN));
    await reply(other.id, 'yes!', at(MIN)); // another contact's reply never wakes this run
    expect((await matchSignals(o, { now: at(MIN) })).woken).toBe(0);
    expect((await runOf(aut, p.id))!.status).toBe('Waiting');
    await reply(p.id, 'Oh yes, count me in', at(2 * MIN));
    expect((await matchSignals(o, { now: at(2 * MIN) })).woken).toBe(1);
    await tickAutomations(o, { now: at(2 * MIN) });
    const after = (await runOf(aut, p.id))!;
    expect(after.status).toBe('Completed');
    expect((await logsOf(after.id as string)).map((l) => [l.step_id, l.outcome])).toEqual([['w', 'Waiting'], ['w', 'Yes'], ['y', 'Done']]);
  });

  it('the timeout still applies: no matching reply goes to `no`', async () => {
    const aut = await live(manual, waitGraph({ type: 'TextReply', contains: 'yes' }, 30));
    const p = await ready();
    await enterAndTick(aut, p.id);
    await reply(p.id, 'maybe later', at(MIN));
    await matchSignals(o, { now: at(MIN) });
    await tickAutomations(o, { now: at(31 * MIN) });
    const r = (await runOf(aut, p.id))!;
    expect(r.status).toBe('Completed');
    expect((await logsOf(r.id as string)).map((l) => [l.step_id, l.outcome])).toEqual([['w', 'Waiting'], ['w', 'TimedOut'], ['n', 'Done']]);
  });

  it('TextClick with linkId resumes the run on that link only', async () => {
    const aut = await live(manual, waitGraph({ type: 'TextClick', linkId: 'lnk_wanted0000000000000' }));
    const p = await ready();
    await enterAndTick(aut, p.id);
    await click(p.id, 'lnk_other00000000000000', at(MIN));
    expect((await matchSignals(o, { now: at(MIN) })).woken).toBe(0);
    await click(p.id, 'lnk_wanted0000000000000', at(2 * MIN));
    expect((await matchSignals(o, { now: at(2 * MIN) })).woken).toBe(1);
    await tickAutomations(o, { now: at(2 * MIN) });
    const r = (await runOf(aut, p.id))!;
    expect((await logsOf(r.id as string)).map((l) => [l.step_id, l.outcome])).toEqual([['w', 'Waiting'], ['w', 'Yes'], ['y', 'Done']]);
  });
});

describe('triggers', () => {
  it('event.received TextReply with `contains` starts a run for the replying contact', async () => {
    const aut = await live([{ id: 'yes', kind: 'event.received', match: { type: 'TextReply', contains: 'events' } }], { start: 'end', steps: { end: exit('end') } });
    const p = await ready();
    const q = await ready();
    await reply(p.id, 'What EVENTS are coming up?', at(MIN));
    await reply(q.id, 'stop sending me things please', at(MIN));
    const res = await matchSignals(o, { now: at(MIN) });
    expect(res.started).toBe(1);
    const runs = await runsOf(aut);
    expect(runs.map((r) => r.subject_id)).toEqual([p.id]);
  });

  it('event.received TextClick starts a run (any link, or the named link)', async () => {
    const any = await live([{ id: 'c', kind: 'event.received', match: { type: 'TextClick' } }], { start: 'end', steps: { end: exit('end') } });
    const one = await live([{ id: 'c', kind: 'event.received', match: { type: 'TextClick', linkId: 'lnk_named0000000000000' } }], { start: 'end', steps: { end: exit('end') } });
    const p = await ready();
    await click(p.id, 'lnk_someother000000000', at(MIN));
    await matchSignals(o, { now: at(MIN) });
    expect((await runsOf(any)).map((r) => r.subject_id)).toEqual([p.id]);
    expect(await runsOf(one)).toHaveLength(0);
    await click(p.id, 'lnk_named0000000000000', at(2 * MIN));
    await matchSignals(o, { now: at(2 * MIN) });
    expect((await runsOf(one)).map((r) => r.subject_id)).toEqual([p.id]);
  });

  it('a reply-triggered journey can text back through send_text (the gate still applies)', async () => {
    const aut = await live([{ id: 'r', kind: 'event.received', match: { type: 'TextReply', contains: 'info' } }], textGraph(ids.tpl2!));
    const p = await ready();
    await reply(p.id, 'INFO please', at(MIN));
    await matchSignals(o, { now: at(MIN) });
    await tickAutomations(o, { now: at(MIN) });
    const r = (await runOf(aut, p.id))!;
    expect(r.status).toBe('Completed');
    const [s] = await sendsOf(r.id as string);
    expect(s).toMatchObject({ medium: 'Text', origin: 'Journey', text_template_id: ids.tpl2 });
  });
});

// ── Static: no Twilio path under src/automation ─────────────────────────────────────────────────────
describe('static', () => {
  it('nothing under src/automation imports deliverText, src/integrations/twilio or src/integrations/outbound/text', () => {
    const root = join(__dirname, '..', 'src', 'automation');
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(f)) files.push(p);
      }
    };
    walk(root);
    expect(files.length).toBeGreaterThan(3);
    const bad = /\bdeliverText\b|from\s+['"][^'"]*integrations\/(twilio|outbound\/text)[^'"]*['"]|import\(\s*['"][^'"]*integrations\/(twilio|outbound)/;
    for (const f of files) expect(bad.test(readFileSync(f, 'utf8')), f).toBe(false);
  });
});
