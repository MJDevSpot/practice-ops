/**
 * Phase 7 package B.2 (#42): journey exits (reply, meeting, deal; contact or company; reply channel from ExitRules), send window
 * and pause dates (a send step waits, never skipped, never twice), leave when no longer matching, several suppression lists and
 * segments, enrolment from a list or segment (entry policy and suppression still apply, 2,000 per call), and R5: exits are
 * evaluated before the gate, the gate still runs, and a run that exits between gate and dispatch does not send.
 */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { logActivity } from '../src/crm/activity';
import { enrolManually, tickAutomations } from '../src/automation/engine';
import { inWindow, journeyExitSignal } from '../src/automation/exits';
import { sendEmailStep } from '../src/automation/send-step';
import type { AutomationGraph, TriggerSpec } from '../src/automation/types';
import { activateAutomation, createAutomation, updateAutomationSettings } from '../src/automation/versions';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import { P3_TOOLS } from '../src/mcp/p3-tools';
import { runTool } from '../src/mcp/tools';
import { dispatchDue } from '../src/marketing/dispatch';
import { onCrmSignal } from '../src/marketing/sequences';
import { settingsRow } from '../src/marketing/setup';
import type { Ctx } from '../src/platform/context';
import { tick as runJobs } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create, get, update } from '../src/platform/records';
import { world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z'); // Thursday 09:00 in Chicago
const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const SYS = { system: true } as const;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
const INBOX = 'sandbox-inbox@example.test';

let w: World;
let o: Ctx;
let n = 0;
const tag = () => `x${++n}y${Math.random().toString(36).slice(2, 7)}`;
const ids = {} as Record<string, string>;
let fake: ReturnType<typeof fakeProvider>;
const saved: Record<string, string | undefined> = {};
type Settings = Record<string, unknown>;

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────────
async function contact(extra: Row = {}): Promise<string> {
  const c = await create(o, 'Contact', { FirstName: 'Jo', LastName: `Exit ${tag()}`, Email: `${tag()}@example.test`, ...extra }, SYS);
  return c.Id as string;
}
async function readyEmail(): Promise<string> {
  const name = `Exit email ${tag()}`;
  const e = await create(o, 'Email', { Name: name, Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: ids.news, Subject: name }, SYS);
  const v = await create(o, 'EmailVersion', {
    Name: `${name} v1`, EmailId: e.Id, VersionNumber: 1, Document: { version: 1, root: [], blocks: {} }, Subject: 'Hello {{ contact.FirstName }}',
    Html: '<html><body><p>Hi {{ contact.FirstName }}</p></body></html>', Text: 'Hi {{ contact.FirstName }}', Links: [], CheckResults: [],
  }, SYS);
  await update(o, 'Email', e.Id as string, { CurrentVersionId: v.Id, Status: 'Ready' }, SYS);
  return e.Id as string;
}
const exitStep = { id: 'end', type: 'exit', config: {} } as const;
/** send m, then wait 10 hours, then exit. */
const sendThenWait = (emailId: string): AutomationGraph => ({
  start: 'm', steps: { m: { id: 'm', type: 'send_email', config: { emailId }, next: 'w' }, w: { id: 'w', type: 'wait', config: { minutes: 600 }, next: 'end' }, end: exitStep },
});
/** wait 60 minutes, send m, then exit. */
const waitThenSend = (emailId: string): AutomationGraph => ({
  start: 'w', steps: { w: { id: 'w', type: 'wait', config: { minutes: 60 }, next: 'm' }, m: { id: 'm', type: 'send_email', config: { emailId }, next: 'end' }, end: exitStep },
});
/** send m, then exit. */
const sendOnly = (emailId: string): AutomationGraph => ({ start: 'm', steps: { m: { id: 'm', type: 'send_email', config: { emailId }, next: 'end' }, end: exitStep } });
/** wait 10 hours, then exit (no send). */
const waitOnly = (): AutomationGraph => ({ start: 'w', steps: { w: { id: 'w', type: 'wait', config: { minutes: 600 }, next: 'end' }, end: exitStep } });
const manual: TriggerSpec[] = [{ id: 'manual', kind: 'manual' }];

async function live(graph: AutomationGraph, settings?: Settings, triggers: TriggerSpec[] = manual): Promise<string> {
  const a = await createAutomation(o, { name: `Journey ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers, graph });
  // These are Phase 7 journeys: any email or text counts as a reply (P8.5 gives new journeys Thread; Q3 keeps these AnyInbound).
  await updateAutomationSettings(o, a.Id as string, { replyMatch: 'AnyInbound', ...settings } as never);
  return (await activateAutomation(o, a.Id as string)).Id as string;
}
const runOf = async (autId: string, contactId: string): Promise<Row> =>
  (await rows<Row>(o.db, sql`select * from "automation_run" where "automation_id" = ${autId} and "contact_id" = ${contactId} order by "entry_number" desc limit 1`))[0]!;
const runsOf = (autId: string) => rows<Row>(o.db, sql`select * from "automation_run" where "automation_id" = ${autId} order by "id"`);
const sendsOf = (runId: string) => rows<Row>(o.db, sql`select * from "send" where "automation_run_id" = ${runId} order by "created_date", "id"`);
const logsOf = (runId: string) => rows<Row>(o.db, sql`select "step_id", "outcome" from "automation_step_log" where "run_id" = ${runId} order by "occurred_at", "id"`);
async function enter(autId: string, contactIds: string[], now = NOW): Promise<void> {
  const r = await enrolManually({ ...o, now }, { automationId: autId, subjectIds: contactIds, now });
  expect(r.entered).toBe(contactIds.length);
}
const tick = (now: Date) => tickAutomations(o, { now });
async function newList(members: string[]): Promise<string> {
  const l = await create(o, 'List', { Name: `L ${tag()}`, Kind: 'Static' }, SYS);
  if (members.length) await ledger.append(o, 'ListMember', members.map((c) => ({ ListId: l.Id, ContactId: c, AddedAt: NOW.toISOString(), Source: 'Manual' })));
  return l.Id as string;
}
async function newSegment(members: string[]): Promise<string> {
  const t = tag();
  const s = await create(o, 'Segment', { Name: `S ${t}`, Rules: { field: 'Title', op: 'eq', value: `never-${t}` } }, SYS);
  if (members.length) await ledger.append(o, 'SegmentMember', members.map((c) => ({ SegmentId: s.Id, ContactId: c, EnteredAt: NOW.toISOString() })));
  return s.Id as string;
}
const tool = (name: string) => P3_TOOLS.find((t) => t.name === name)!;
const runAs = (name: string, args: Record<string, unknown>): Promise<any> => runTool({ ...o, channel: 'MCP' }, tool(name), args);

beforeAll(async () => {
  w = await world(NOW.toISOString());
  o = w.owner;
  const s = await settingsRow(o);
  await update(o, 'MarketingSettings', s.Id as string, { QuietStartMinute: 1200, QuietEndMinute: 480, FrequencyCapCount: 50, FrequencyCapDays: 7, AgentSendThreshold: 2 }, SYS);
  ids.domain = (await create(o, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS)).Id as string;
  ids.news = (await create(o, 'SubscriptionType', { Name: 'Exit news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
}, 60_000);

beforeEach(() => {
  saved.inbox = process.env.MKT_SANDBOX_INBOX;
  saved.base = process.env.OPS_BASE_URL;
  process.env.MKT_SANDBOX_INBOX = INBOX;
  process.env.OPS_BASE_URL = 'https://ops.example.test';
  fake = fakeProvider();
  setEmailChannel(fake);
});
afterEach(async () => {
  for (const [k, env] of [['inbox', 'MKT_SANDBOX_INBOX'], ['base', 'OPS_BASE_URL']] as const) {
    if (saved[k] === undefined) delete process.env[env];
    else process.env[env] = saved[k];
  }
  setEmailChannel(null);
  // Each test owns its runs and sends: nothing left live may move in a later test's tick or dispatch.
  await w.handle.db.execute(sql`update "send" set "status" = 'Cancelled' where "status" = 'Queued'`);
  await w.handle.db.execute(sql`update "automation_run" set "status" = 'Exited', "exit_reason" = 'Manual', "wake_at" = null where "status" in ('Active', 'Waiting')`);
});

// ── Settings ─────────────────────────────────────────────────────────────────────────────────────────
describe('journey settings (update_automation_settings)', () => {
  it('stores exits, reply channel, window, pause dates, leave-when-no-longer-matching and several suppression lists and segments', async () => {
    const [l1, l2] = [await newList([]), await newList([])];
    const [s1, s2] = [await newSegment([]), await newSegment([])];
    const a = await createAutomation(o, { name: `Settings ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: manual, graph: waitOnly() });
    await updateAutomationSettings(o, a.Id as string, {
      exits: { reply: true, meeting: false, dealCreated: true, companyWide: true }, exitRules: { onReply: 'text' },
      window: { days: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1020 }, pauseDates: [{ from: '2026-12-24', to: '2026-12-26' }],
      leaveWhenNoLongerMatching: true, suppressionListIds: [l1, l2], suppressionSegmentIds: [s1, s2],
    } as never);
    const row = await get(o, 'Automation', a.Id as string);
    expect(row.Exits).toEqual({ reply: true, meeting: false, dealCreated: true, companyWide: true });
    expect(row.ExitRules).toEqual({ onReply: 'text' });
    expect(row.Window).toEqual({ days: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1020 });
    expect(row.PauseDates).toEqual([{ from: '2026-12-24', to: '2026-12-26' }]);
    expect(row.LeaveWhenNoLongerMatching).toBe(true);
    expect(row.SuppressionListIds).toEqual([l1, l2]);
    expect(row.SuppressionSegmentIds).toEqual([s1, s2]);
    // null clears.
    await updateAutomationSettings(o, a.Id as string, { window: null, pauseDates: null, exits: null } as never);
    const cleared = await get(o, 'Automation', a.Id as string);
    expect(cleared.Window ?? null).toBeNull();
    expect(cleared.PauseDates ?? null).toBeNull();
    expect(cleared.Exits ?? null).toBeNull();
  });

  it('refuses a bad window, bad pause dates, a bad reply channel and a list nobody can find', async () => {
    const a = await createAutomation(o, { name: `Bad ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: manual, graph: waitOnly() });
    const set = (p: Settings) => code(updateAutomationSettings(o, a.Id as string, p as never));
    expect(await set({ window: { days: [8], startMinute: 540, endMinute: 1020 } })).toBe('VALIDATION');
    expect(await set({ window: { days: [1], startMinute: 1500, endMinute: 1020 } })).toBe('VALIDATION');
    expect(await set({ window: { days: [], startMinute: 540, endMinute: 1020 } })).toBe('VALIDATION');
    expect(await set({ pauseDates: [{ from: '2026-12-26', to: '2026-12-24' }] })).toBe('VALIDATION');
    expect(await set({ pauseDates: [{ from: 'Christmas', to: '2026-12-24' }] })).toBe('VALIDATION');
    expect(await set({ exitRules: { onReply: 'fax' } })).toBe('VALIDATION');
    expect(await set({ exits: { reply: 'yes' } })).toBe('VALIDATION');
    expect(await set({ suppressionListIds: ['lst_nope'] })).toBe('NOT_FOUND');
    expect(await set({ suppressionSegmentIds: ['seg_nope'] })).toBe('NOT_FOUND');
  });

  it('the update_automation_settings tool takes the new fields', async () => {
    const a = await createAutomation(o, { name: `Tool ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: manual, graph: waitOnly() });
    const l = await newList([]);
    await runAs('update_automation_settings', {
      automationId: a.Id, exits: { reply: true, meeting: true, dealCreated: false, companyWide: false }, exitRules: { onReply: 'email' },
      window: { days: [1, 2], startMinute: 600, endMinute: 900 }, pauseDates: [{ from: '2026-12-31', to: '2026-12-31' }], leaveWhenNoLongerMatching: true,
      suppressionListIds: [l], suppressionSegmentIds: [],
    });
    const row = await get(o, 'Automation', a.Id as string);
    expect(row.Exits).toEqual({ reply: true, meeting: true, dealCreated: false, companyWide: false });
    expect(row.ExitRules).toEqual({ onReply: 'email' });
    expect(row.Window).toEqual({ days: [1, 2], startMinute: 600, endMinute: 900 });
    expect(row.LeaveWhenNoLongerMatching).toBe(true);
    expect(row.SuppressionListIds).toEqual([l]);
  });
});

// ── Exits ────────────────────────────────────────────────────────────────────────────────────────────
describe('journey exits', () => {
  it('a journey with no Exits setting keeps today\'s behaviour: a reply, meeting or deal leaves it running', async () => {
    const aut = await live(waitOnly());
    const c = await contact();
    await enter(aut, [c]);
    await tick(NOW);
    for (const kind of ['reply', 'meeting', 'deal'] as const) await onCrmSignal(o, { kind, contactIds: [c], at: at(MIN), ...(kind === 'reply' ? { channel: 'email' as const } : {}) });
    expect((await runOf(aut, c)).status).toBe('Waiting');
  });

  it('each exit fires only when switched on, with its own reason', async () => {
    const cases = [
      { kind: 'reply' as const, on: { reply: true, meeting: false, dealCreated: false, companyWide: false }, reason: 'Replied' },
      { kind: 'meeting' as const, on: { reply: false, meeting: true, dealCreated: false, companyWide: false }, reason: 'Booked' },
      { kind: 'deal' as const, on: { reply: false, meeting: false, dealCreated: true, companyWide: false }, reason: 'DealCreated' },
    ];
    for (const k of cases) {
      const on = await live(waitOnly(), { exits: k.on });
      const off = await live(waitOnly(), { exits: { reply: !k.on.reply, meeting: !k.on.meeting, dealCreated: !k.on.dealCreated, companyWide: false } });
      const c = await contact();
      await enter(on, [c]);
      await enter(off, [c]);
      await tick(NOW);
      const res = await journeyExitSignal(o, { kind: k.kind, contactIds: [c], at: at(MIN) });
      expect(res.exited, k.kind).toBe(1);
      expect(await runOf(on, c), k.kind).toMatchObject({ status: 'Exited', exit_reason: k.reason });
      expect((await runOf(off, c)).status, k.kind).toBe('Waiting');
      // Idempotent: a second signal finds nothing live.
      expect((await journeyExitSignal(o, { kind: k.kind, contactIds: [c], at: at(2 * MIN) })).exited).toBe(0);
    }
  });

  it('the reply channel comes from ExitRules.onReply (Phase 6 shape); missing means any', async () => {
    const textOnly = await live(waitOnly(), { exits: { reply: true, meeting: false, dealCreated: false, companyWide: false }, exitRules: { onReply: 'text' } });
    const emailOnly = await live(waitOnly(), { exits: { reply: true, meeting: false, dealCreated: false, companyWide: false }, exitRules: { onReply: 'email' } });
    const any = await live(waitOnly(), { exits: { reply: true, meeting: false, dealCreated: false, companyWide: false } });
    const c = await contact();
    for (const a of [textOnly, emailOnly, any]) await enter(a, [c]);
    await tick(NOW);
    await journeyExitSignal(o, { kind: 'reply', channel: 'email', contactIds: [c], at: at(MIN) });
    expect((await runOf(textOnly, c)).status).toBe('Waiting');
    expect(await runOf(emailOnly, c)).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });
    expect(await runOf(any, c)).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });
    await journeyExitSignal(o, { kind: 'reply', channel: 'text', contactIds: [c], at: at(2 * MIN) });
    expect(await runOf(textOnly, c)).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });
  });

  it('a reply from before the person entered does not take them out', async () => {
    const aut = await live(waitOnly(), { exits: { reply: true, meeting: false, dealCreated: false, companyWide: false } });
    const c = await contact();
    await enter(aut, [c]);
    await journeyExitSignal(o, { kind: 'reply', channel: 'email', contactIds: [c], at: at(-H) });
    expect((await runOf(aut, c)).status).toBe('Active');
  });

  it('companyWide takes out everyone at the same company; without it only the person', async () => {
    const acct = (await create(o, 'Account', { Name: `Acme ${tag()}` }, SYS)).Id as string;
    const [c1, c2, other] = [await contact({ AccountId: acct }), await contact({ AccountId: acct }), await contact()];
    const wide = await live(waitOnly(), { exits: { reply: true, meeting: true, dealCreated: true, companyWide: true } });
    const narrow = await live(waitOnly(), { exits: { reply: true, meeting: true, dealCreated: true, companyWide: false } });
    for (const a of [wide, narrow]) await enter(a, [c1, c2, other]);
    await tick(NOW);
    const res = await journeyExitSignal(o, { kind: 'meeting', contactIds: [c1], at: at(MIN) });
    expect(res.exited).toBe(3); // c1 and c2 in wide, c1 in narrow
    expect(await runOf(wide, c1)).toMatchObject({ status: 'Exited', exit_reason: 'Booked' });
    expect(await runOf(wide, c2)).toMatchObject({ status: 'Exited', exit_reason: 'Booked' });
    expect((await runOf(wide, other)).status).toBe('Waiting');
    expect(await runOf(narrow, c1)).toMatchObject({ status: 'Exited', exit_reason: 'Booked' });
    expect((await runOf(narrow, c2)).status).toBe('Waiting');
  });

  it('the signals that reach sequences also reach journeys: onCrmSignal fans out, and a logged meeting exits through the job with no sequence live', async () => {
    const aut = await live(waitOnly(), { exits: { reply: true, meeting: true, dealCreated: true, companyWide: false } });
    const [c1, c2] = [await contact(), await contact()];
    await enter(aut, [c1, c2]);
    await tick(NOW);
    const r = await onCrmSignal(o, { kind: 'deal', contactIds: [c1], at: at(MIN) });
    expect(r.exited).toBe(1);
    expect(await runOf(aut, c1)).toMatchObject({ status: 'Exited', exit_reason: 'DealCreated' });
    const [live1] = await rows(o.db, sql`select 1 from "enrollment" where "status" in ('Active', 'Paused') limit 1`);
    expect(live1).toBeUndefined();
    await logActivity({ ...o, now: at(2 * MIN) }, { type: 'Meeting', subject: 'Intro call', links: [{ type: 'Contact', ref: c2 }] });
    await runJobs(w.handle.db, { now: at(3 * MIN), limit: 100 });
    expect(await runOf(aut, c2)).toMatchObject({ status: 'Exited', exit_reason: 'Booked' });
  });
});

// ── R5: before the gate, the gate still runs, nothing sends after an exit ───────────────────────────
describe('exits and the gate (R5)', () => {
  it('a run that exits between gate and dispatch does not send: its Queued send is cancelled', async () => {
    const email = await readyEmail();
    const aut = await live(sendThenWait(email), { exits: { reply: true, meeting: false, dealCreated: false, companyWide: false } });
    const c = await contact();
    await enter(aut, [c]);
    await tick(NOW);
    const run = await runOf(aut, c);
    expect(run.status).toBe('Waiting');
    const [s] = await sendsOf(run.id as string);
    expect(s!.status).toBe('Queued');
    await onCrmSignal(o, { kind: 'reply', channel: 'email', contactIds: [c], at: at(MIN) });
    expect(await runOf(aut, c)).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });
    expect((await sendsOf(run.id as string))[0]!.status).toBe('Cancelled');
    const res = await dispatchDue(o, { now: at(2 * MIN) });
    expect(res.sent).toBe(0);
    expect(fake.accepted()).toHaveLength(0);
  });

  it('the send step checks the run is still live before the gate: an exited run creates no Send', async () => {
    const email = await readyEmail();
    const aut = await live(waitThenSend(email), { exits: { reply: true, meeting: false, dealCreated: false, companyWide: false } });
    const c = await contact();
    await enter(aut, [c]);
    await tick(NOW);
    const run = await runOf(aut, c);
    await journeyExitSignal(o, { kind: 'reply', contactIds: [c], at: at(MIN) });
    const out = await sendEmailStep(o, { Id: run.id, AutomationId: aut, SubjectType: 'Contact', SubjectId: c, ContactId: c, EntryNumber: run.entry_number },
      { id: 'm', type: 'send_email', config: { emailId: email } }, at(H));
    expect(out.outcome).not.toBe('Done');
    expect(await sendsOf(run.id as string)).toHaveLength(0);
    // And the tick at the wake time does not revive it.
    await tick(at(H));
    expect(await runOf(aut, c)).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });
    expect(await sendsOf(run.id as string)).toHaveLength(0);
  });

  it('inside the window the gate still runs on the send (quiet hours defer it)', async () => {
    const email = await readyEmail();
    const aut = await live(sendOnly(email), { window: { days: [1, 2, 3, 4, 5, 6, 7], startMinute: 0, endMinute: 0 } });
    const c = await contact();
    const night = new Date('2026-11-13T09:00:00Z'); // Friday 03:00 in Chicago: inside the window, inside quiet hours
    await enter(aut, [c], night);
    await tick(night);
    const run = await runOf(aut, c);
    const [s] = await sendsOf(run.id as string);
    expect(s).toMatchObject({ status: 'Queued', defer_reason: 'quiet_hours' });
  });

  describe('a Completed run whose last send is still Queued (PM ruling, R5 spirit)', () => {
    const replyOn = { exits: { reply: true, meeting: false, dealCreated: false, companyWide: false } };
    async function completedWithQueued(settings: Settings, who?: string): Promise<{ aut: string; c: string; run: Row }> {
      const aut = await live(sendOnly(await readyEmail()), settings);
      const c = who ?? await contact();
      await enter(aut, [c]);
      await tick(NOW);
      const run = await runOf(aut, c);
      expect(run.status).toBe('Completed');
      expect((await sendsOf(run.id as string)).map((s) => s.status)).toEqual(['Queued']);
      return { aut, c, run };
    }

    it('a reply cancels the Queued send, it is never dispatched, and the run stays Completed', async () => {
      const { aut, c, run } = await completedWithQueued(replyOn);
      const r = await onCrmSignal(o, { kind: 'reply', channel: 'email', contactIds: [c], at: at(MIN) });
      expect(r.exited).toBe(0);
      expect((await sendsOf(run.id as string)).map((s) => s.status)).toEqual(['Cancelled']);
      expect(await runOf(aut, c)).toMatchObject({ status: 'Completed', exit_reason: run.exit_reason, exited_at: run.exited_at });
      expect((await dispatchDue(o, { now: at(2 * MIN) })).sent).toBe(0);
      expect(fake.accepted()).toHaveLength(0);
    });

    it('with the reply exit off (or the wrong reply channel) the send goes', async () => {
      const off = await completedWithQueued({ exits: { reply: false, meeting: true, dealCreated: true, companyWide: true } });
      const textOnly = await completedWithQueued({ ...replyOn, exitRules: { onReply: 'text' } });
      for (const x of [off, textOnly]) await onCrmSignal(o, { kind: 'reply', channel: 'email', contactIds: [x.c], at: at(MIN) });
      expect((await dispatchDue(o, { now: at(2 * MIN) })).sent).toBe(2);
      for (const x of [off, textOnly]) expect((await sendsOf(x.run.id as string)).map((s) => s.status)).toEqual(['Sent']);
    });

    it('a send already Sent is untouched, and a reply from before entry cancels nothing', async () => {
      const sent = await completedWithQueued(replyOn);
      expect((await dispatchDue(o, { now: at(MIN) })).sent).toBe(1);
      await onCrmSignal(o, { kind: 'reply', channel: 'email', contactIds: [sent.c], at: at(2 * MIN) });
      expect((await sendsOf(sent.run.id as string)).map((s) => s.status)).toEqual(['Sent']);
      const early = await completedWithQueued(replyOn);
      await journeyExitSignal(o, { kind: 'reply', contactIds: [early.c], at: at(-H) });
      expect((await sendsOf(early.run.id as string)).map((s) => s.status)).toEqual(['Queued']);
    });

    it('company scope: a meeting by a colleague cancels it only when companyWide is on', async () => {
      const acct = (await create(o, 'Account', { Name: `Acme ${tag()}` }, SYS)).Id as string;
      const [c1, c2, c3] = [await contact({ AccountId: acct }), await contact({ AccountId: acct }), await contact({ AccountId: acct })];
      const wide = await completedWithQueued({ exits: { reply: false, meeting: true, dealCreated: false, companyWide: true } }, c2);
      const narrow = await completedWithQueued({ exits: { reply: false, meeting: true, dealCreated: false, companyWide: false } }, c3);
      await journeyExitSignal(o, { kind: 'meeting', contactIds: [c1], at: at(MIN) });
      expect((await sendsOf(wide.run.id as string)).map((s) => s.status)).toEqual(['Cancelled']);
      expect((await sendsOf(narrow.run.id as string)).map((s) => s.status)).toEqual(['Queued']);
      expect((await runOf(wide.aut, c2)).status).toBe('Completed');
    });
  });
});

// ── Window and pause dates ───────────────────────────────────────────────────────────────────────────
describe('send window and pause dates', () => {
  it('inWindow: missing settings mean any time', () => {
    expect(inWindow({}, NOW, 'America/Chicago')).toEqual({ ok: true });
    expect(inWindow({ window: null, pause_dates: null }, NOW, 'America/Chicago')).toEqual({ ok: true });
  });

  it('inWindow: outside the hours or days waits for the next opening in the contact\'s zone', () => {
    const win = { days: [1, 2, 3, 4, 5], startMinute: 600, endMinute: 960 }; // weekdays 10:00 to 16:00
    expect(inWindow({ window: win }, NOW, 'America/Chicago')).toEqual({ ok: false, retryAt: new Date('2026-11-12T16:00:00Z') });
    expect(inWindow({ window: win }, NOW, 'Europe/London')).toEqual({ ok: true }); // 15:00 in London
    expect(inWindow({ Window: win }, new Date('2026-11-12T17:00:00Z'), 'America/Chicago')).toEqual({ ok: true });
    // Saturday afternoon waits for Monday 10:00.
    expect(inWindow({ window: win }, new Date('2026-11-14T18:00:00Z'), 'America/Chicago')).toEqual({ ok: false, retryAt: new Date('2026-11-16T16:00:00Z') });
  });

  it('inWindow: pause dates are inclusive and combine with the window', () => {
    const pause = [{ from: '2026-11-12', to: '2026-11-13' }];
    expect(inWindow({ pause_dates: pause }, NOW, 'America/Chicago')).toEqual({ ok: false, retryAt: new Date('2026-11-14T06:00:00Z') });
    const win = { days: [1, 2, 3, 4, 5], startMinute: 600, endMinute: 960 };
    // Paused Thursday and Friday, no weekend window: Monday 10:00.
    expect(inWindow({ window: win, pause_dates: pause }, NOW, 'America/Chicago')).toEqual({ ok: false, retryAt: new Date('2026-11-16T16:00:00Z') });
    expect(inWindow({ pause_dates: [{ from: '2026-11-01', to: '2026-11-11' }] }, NOW, 'America/Chicago')).toEqual({ ok: true });
  });

  it('a send step outside the window moves the run\'s WakeAt: ticks before, inside and after send exactly once', async () => {
    const email = await readyEmail();
    const aut = await live(sendOnly(email), { window: { days: [1, 2, 3, 4, 5], startMinute: 600, endMinute: 960 } });
    const c = await contact();
    await enter(aut, [c]);
    await tick(NOW);
    let run = await runOf(aut, c);
    expect(run).toMatchObject({ status: 'Waiting', current_step_id: 'm' });
    expect(new Date(run.wake_at as string).toISOString()).toBe('2026-11-12T16:00:00.000Z');
    expect(await sendsOf(run.id as string)).toHaveLength(0);
    expect(await logsOf(run.id as string)).toHaveLength(0); // nothing logged, so nothing is skipped
    await tick(new Date('2026-11-12T15:30:00Z')); // before
    expect(await sendsOf(run.id as string)).toHaveLength(0);
    await tick(new Date('2026-11-12T16:00:00Z')); // inside
    expect(await sendsOf(run.id as string)).toHaveLength(1);
    await tick(new Date('2026-11-12T17:00:00Z')); // after
    await tick(new Date('2026-11-13T17:00:00Z'));
    run = await runOf(aut, c);
    expect(run.status).toBe('Completed');
    expect(await sendsOf(run.id as string)).toHaveLength(1);
    expect((await logsOf(run.id as string)).map((l) => [l.step_id, l.outcome])).toEqual([['m', 'Done'], ['end', 'Done']]);
  });

  it('pause dates hold a send until the day after, then it goes once', async () => {
    const email = await readyEmail();
    const aut = await live(sendOnly(email), { pauseDates: [{ from: '2026-11-12', to: '2026-11-13' }] });
    const c = await contact();
    await enter(aut, [c]);
    await tick(NOW);
    const run = await runOf(aut, c);
    expect(new Date(run.wake_at as string).toISOString()).toBe('2026-11-14T06:00:00.000Z');
    await tick(new Date('2026-11-13T20:00:00Z'));
    expect(await sendsOf(run.id as string)).toHaveLength(0);
    await tick(new Date('2026-11-14T06:00:00Z'));
    await tick(new Date('2026-11-14T07:00:00Z'));
    const sends = await sendsOf(run.id as string);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.defer_reason).toBe('quiet_hours'); // the gate still ran: 00:00 is quiet
    expect((await runOf(aut, c)).status).toBe('Completed');
  });

  it('a journey with no window sends at any time the gate allows (today\'s behaviour)', async () => {
    const email = await readyEmail();
    const aut = await live(sendOnly(email));
    const c = await contact();
    const sat = new Date('2026-11-14T18:00:00Z');
    await enter(aut, [c], sat);
    await tick(sat);
    const run = await runOf(aut, c);
    expect(run.status).toBe('Completed');
    expect(await sendsOf(run.id as string)).toHaveLength(1);
  });
});

// ── Leave when no longer matching ───────────────────────────────────────────────────────────────────
describe('leave when no longer matching', () => {
  it('a segment-triggered journey with the switch on exits NoLongerMatching at the next step; off, or still a member, it carries on', async () => {
    const email = await readyEmail();
    const [gone, stays, goneOff] = [await contact(), await contact(), await contact()];
    const seg = await newSegment([gone, stays, goneOff]);
    const trig: TriggerSpec[] = [{ id: 's', kind: 'segment.entered', segmentId: seg }, { id: 'manual', kind: 'manual' }];
    const on = await live(waitThenSend(email), { leaveWhenNoLongerMatching: true }, trig);
    const off = await live(waitThenSend(email), {}, trig);
    await enter(on, [gone, stays]);
    await enter(off, [goneOff]);
    await tick(NOW);
    await w.handle.db.execute(sql`update "segment_member" set "exited_at" = ${at(10 * MIN).toISOString()}::timestamptz
      where "segment_id" = ${seg} and "contact_id" in (${gone}, ${goneOff})`);
    await tick(at(H));
    const g = await runOf(on, gone);
    expect(g).toMatchObject({ status: 'Exited', exit_reason: 'NoLongerMatching' });
    expect(await sendsOf(g.id as string)).toHaveLength(0);
    const s = await runOf(on, stays);
    expect(s.status).toBe('Completed');
    expect(await sendsOf(s.id as string)).toHaveLength(1);
    const f = await runOf(off, goneOff);
    expect(f.status).toBe('Completed');
    expect(await sendsOf(f.id as string)).toHaveLength(1);
  });
});

// ── Suppression and enrolment ───────────────────────────────────────────────────────────────────────
describe('suppression lists and segments, enrolment from a list or segment', () => {
  it('several suppression lists and segments are read together with the old single fields, at entry and before each step', async () => {
    const [a, b, c, d, e, ok, later] = await Promise.all(Array.from({ length: 7 }, () => contact()));
    const l0 = await newList([a!]);
    const l1 = await newList([b!]);
    const l2 = await newList([]);
    const s0 = await newSegment([c!]);
    const s1 = await newSegment([d!]);
    const s2 = await newSegment([e!]);
    const aut = await live(waitOnly(), { suppressionListId: l0, suppressionSegmentId: s0, suppressionListIds: [l1, l2], suppressionSegmentIds: [s1, s2] });
    const r = await enrolManually(o, { automationId: aut, subjectIds: [a!, b!, c!, d!, e!, ok!, later!], now: NOW });
    expect(r.entered).toBe(2);
    expect(r.skipped.map((s) => s.id).sort()).toEqual([a, b, c, d, e].sort());
    expect(new Set(r.skipped.map((s) => s.reason))).toEqual(new Set(['On the suppression list or segment.']));
    await tick(NOW);
    await ledger.append(o, 'ListMember', [{ ListId: l2, ContactId: later, AddedAt: at(MIN).toISOString(), Source: 'Manual' }]);
    await tick(at(10 * H));
    expect(await runOf(aut, later!)).toMatchObject({ status: 'Exited', exit_reason: 'Suppressed' });
    expect((await runOf(aut, ok!)).status).toBe('Completed');
  });

  it('enrols from a list or a segment; entry policy and suppression still apply; only current members', async () => {
    const [done, p1, p2, supp, s1, s2, left] = await Promise.all(Array.from({ length: 7 }, () => contact()));
    const suppList = await newList([supp!]);
    const aut = await live(waitOnly(), { suppressionListIds: [suppList] });
    await enter(aut, [done!]);
    await w.handle.db.execute(sql`update "automation_run" set "status" = 'Completed', "exit_reason" = 'Completed', "wake_at" = null where "automation_id" = ${aut}`);
    const list = await newList([done!, p1!, p2!, supp!]);
    const r = await enrolManually(o, { automationId: aut, listId: list, now: NOW } as never);
    expect(r.entered).toBe(2);
    const why = Object.fromEntries(r.skipped.map((s) => [s.id, s.reason]));
    expect(why[done!]).toBe('Already entered this automation once.');
    expect(why[supp!]).toBe('On the suppression list or segment.');
    const seg = await newSegment([s1!, s2!, left!]);
    await w.handle.db.execute(sql`update "segment_member" set "exited_at" = ${NOW.toISOString()}::timestamptz where "segment_id" = ${seg} and "contact_id" = ${left}`);
    const r2 = await enrolManually(o, { automationId: aut, segmentId: seg, now: NOW } as never);
    expect(r2.entered).toBe(2);
    expect((await runsOf(aut)).map((x) => x.contact_id)).not.toContain(left);
  });

  it('more than 2,000 people from a list is refused with a plain message and nobody is enrolled', async () => {
    const aut = await live(waitOnly());
    const t = tag().replace(/\W/g, '');
    const seed = await contact();
    const cols = (await rows<{ column_name: string }>(o.db, sql`select column_name from information_schema.columns where table_name = 'contact' order by ordinal_position`))
      .map((x) => x.column_name);
    const pick = cols.map((x) => (x === 'id' ? `'con_big${t}_' || lpad(g::text, 6, '0')` : x === 'email' ? `'big${t}-' || g::text || '@example.test'` : `"${x}"`)).join(', ');
    await w.handle.db.execute(sql.raw(`insert into "contact" (${cols.map((x) => `"${x}"`).join(', ')}) select ${pick} from "contact", generate_series(1, 2001) g where "id" = '${seed}'`));
    const big = Array.from({ length: 2001 }, (_, i) => `con_big${t}_${String(i + 1).padStart(6, '0')}`);
    const list = await newList(big);
    const err = await enrolManually(o, { automationId: aut, listId: list, now: NOW } as never).then(() => null, (e: { code?: string; message?: string }) => e);
    expect(err?.code).toBe('VALIDATION');
    expect(err?.message).toMatch(/2,000/);
    expect(await runsOf(aut)).toHaveLength(0);
  }, 60_000);

  it('enrol_in_automation takes a list or segment and waits for a person above AgentSendThreshold', async () => {
    const aut = await live(waitOnly());
    const [a, b, c] = await Promise.all(Array.from({ length: 3 }, () => contact()));
    const big = await newList([a!, b!, c!]);
    const small = await newSegment([await contact()]);
    const prepared = await runAs('enrol_in_automation', { automationId: aut, listId: big });
    expect(prepared.status).toBe('confirmation_required');
    expect(await runsOf(aut)).toHaveLength(0);
    const done = await runAs('enrol_in_automation', { automationId: aut, listId: big, confirmation_token: prepared.confirmation_token });
    expect(done.status).toBe('done');
    expect(await runsOf(aut)).toHaveLength(3);
    const direct = await runAs('enrol_in_automation', { automationId: aut, segmentId: small });
    expect(direct.status).toBeUndefined();
    expect(direct.result.entered).toBe(1);
  });
});
