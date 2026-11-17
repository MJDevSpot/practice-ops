/** Package 3.10: journey email sends. The gate's journey column, doi_pending, the send_email step, dispatch of Origin Journey. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { setTickFault, tickAutomations } from '../src/automation/engine';
import { sendEmailStep } from '../src/automation/send-step';
import { emitSignal, matchSignals } from '../src/automation/signals';
import type { AutomationGraph, Step, TriggerSpec } from '../src/automation/types';
import { activateAutomation, createAutomation, updateAutomationSettings } from '../src/automation/versions';
import { enrolManually } from '../src/automation/engine';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import { dispatchDue } from '../src/marketing/dispatch';
import { evaluate } from '../src/marketing/gate';
import { settingsRow } from '../src/marketing/setup';
import type { GateDecision } from '../src/marketing/types';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z'); // Thursday 09:00 in Chicago
const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const SYS = { system: true } as const;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const INBOX = 'sandbox-inbox@example.test';

let w: World;
let o: Ctx;
let n = 0;
const tag = () => `j${++n}x${Math.random().toString(36).slice(2, 7)}`;
const ids = {} as Record<string, string>;
let fake: ReturnType<typeof fakeProvider>;
const saved: Record<string, string | undefined> = {};

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────────
async function contact(extra: Row = {}): Promise<{ id: string; email: string }> {
  const email = `${tag()}@example.test`;
  const c = await create(o, 'Contact', { FirstName: 'Jo', LastName: `Journey ${tag()}`, Email: email, ...extra }, SYS);
  return { id: c.Id as string, email };
}
async function readyEmail(cls: 'Marketing' | 'Operational'): Promise<string> {
  const name = `Journey email ${tag()}`;
  const e = await create(o, 'Email', { Name: name, Kind: 'Plain', Class: cls, SubscriptionTypeId: cls === 'Marketing' ? ids.news : null, Subject: name }, SYS);
  const v = await create(o, 'EmailVersion', {
    Name: `${name} v1`, EmailId: e.Id, VersionNumber: 1, Document: { version: 1, root: [], blocks: {} }, Subject: 'Hello {{ contact.FirstName }}',
    Html: '<html><body><p>Hi {{ contact.FirstName }}</p></body></html>', Text: 'Hi {{ contact.FirstName }}', Links: [],
    CheckResults: [],
  }, SYS);
  await update(o, 'Email', e.Id as string, { CurrentVersionId: v.Id, Status: 'Ready' }, SYS);
  return e.Id as string;
}
/** send_email step `m`, then exit `end`. */
const sendGraph = (emailId: string): AutomationGraph => ({
  start: 'm', steps: { m: { id: 'm', type: 'send_email', config: { emailId }, next: 'end' }, end: { id: 'end', type: 'exit', config: {} } },
});
async function live(triggers: TriggerSpec[], graph: AutomationGraph, settings?: Parameters<typeof updateAutomationSettings>[2]): Promise<string> {
  const a = await createAutomation(o, { name: `Journey ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers, graph });
  if (settings) await updateAutomationSettings(o, a.Id as string, settings);
  return (await activateAutomation(o, a.Id as string)).Id as string;
}
const manual: TriggerSpec[] = [{ id: 'manual', kind: 'manual' }];
const runsOf = (autId: string) => rows<Row>(o.db, sql`select * from "automation_run" where "automation_id" = ${autId} order by "entry_number", "id"`);
const logsOf = (runId: string) => rows<Row>(o.db, sql`select "step_id", "outcome", "detail", "send_id" from "automation_step_log"
  where "run_id" = ${runId} order by "occurred_at", "id"`);
const sendsOf = (runId: string) => rows<Row>(o.db, sql`select * from "send" where "automation_run_id" = ${runId} order by "created_date", "id"`);
/** Enrols the contact manually and ticks once at `now`; returns the newest run. */
async function enterAndTick(autId: string, contactId: string, now = NOW): Promise<Row> {
  const r = await enrolManually({ ...o, now }, { automationId: autId, subjectIds: [contactId], now });
  expect(r.entered).toBe(1);
  await tickAutomations(o, { now });
  const runs = (await runsOf(autId)).filter((x) => x.subject_id === contactId);
  return runs[runs.length - 1]!;
}
const journey = (run: Row, address: string, stepId = 'm', now = NOW) =>
  ({ source: { automationRunId: run.id as string, stepId }, contactId: run.contact_id as string, address, channel: 'Ses' as const, now });
const outcome = (d: GateDecision) => (d.outcome === 'send' ? 'send' : d.reason);
async function marketingSent(contactId: string, count: number, emailId = ids.other!) {
  await ledger.append(o, 'Send', Array.from({ length: count }, () => ({
    ContactId: contactId, ToAddress: 'x@example.test', Origin: 'Broadcast', EmailId: emailId, Class: 'Marketing', Channel: 'Ses', Status: 'Sent',
    SentAt: at(-H).toISOString(), DedupeKey: `seed:${tag()}`,
  })));
}

beforeAll(async () => {
  w = await world(NOW.toISOString());
  o = w.owner;
  const s = await settingsRow(o);
  // Default quiet hours (20:00 to 08:00 local), cap 4 per 7 days, unengaged at 11.
  await update(o, 'MarketingSettings', s.Id as string, { QuietStartMinute: 1200, QuietEndMinute: 480, FrequencyCapCount: 4, FrequencyCapDays: 7, UnengagedSends: 11 }, SYS);
  ids.domain = (await create(o, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS)).Id as string;
  ids.news = (await create(o, 'SubscriptionType', { Name: 'Journey news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
  ids.mkt = await readyEmail('Marketing');
  ids.other = await readyEmail('Marketing');
  ids.ops = await readyEmail('Operational');
  ids.form = (await create(o, 'Form', {
    Name: `DOI form ${tag()}`, Fields: [{ id: 'email', type: 'email', label: 'Email', maps: 'Email', required: true }], DoubleOptIn: true,
  }, SYS)).Id as string;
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
  setTickFault(null);
  // Each test owns its sends: anything left queued must not be delivered by a later test's dispatch.
  await w.handle.db.execute(sql`update "send" set "status" = 'Cancelled' where "status" = 'Queued'`);
});

// ── The send step ────────────────────────────────────────────────────────────────────────────────────
describe('send_email step', () => {
  it('creates a Journey Send through the gate and dispatchDue delivers it', async () => {
    const aut = await live(manual, sendGraph(ids.mkt!));
    const c = await contact();
    const run = await enterAndTick(aut, c.id);
    expect(run.status).toBe('Completed');
    const [s, ...more] = await sendsOf(run.id as string);
    expect(more).toHaveLength(0);
    expect(s).toMatchObject({ origin: 'Journey', automation_run_id: run.id, automation_step_id: 'm', email_id: ids.mkt, class: 'Marketing', channel: 'Ses',
      status: 'Queued', contact_id: c.id, to_address: c.email, dedupe_key: `j:${run.id}:1:m` });
    expect(s!.email_version_id).toBeTruthy();
    const logs = await logsOf(run.id as string);
    expect(logs.map((l) => [l.step_id, l.outcome])).toEqual([['m', 'Done'], ['end', 'Done']]);
    expect(logs[0]!.send_id).toBe(s!.id);

    const res = await dispatchDue(o, { now: at(MIN) });
    expect(res.sent).toBe(1);
    expect(fake.accepted()).toHaveLength(1);
    const [after] = await sendsOf(run.id as string);
    expect(after!.status).toBe('Sent');
  });

  it('a journey on a campaign notes the contact Targeted when queued and Sent when delivered, as broadcasts do (6.F)', async () => {
    const camp = await create(o, 'Campaign', { Name: `Journey campaign ${tag()}`, UtmCampaign: `journey-campaign-${tag()}` }, SYS);
    const aut = await live(manual, sendGraph(ids.mkt!));
    await o.db.execute(sql`update "automation" set "campaign_id" = ${camp.Id} where "id" = ${aut}`);
    const c = await contact();
    const plain = await contact();
    await enterAndTick(await live(manual, sendGraph(ids.mkt!)), plain.id);
    await enterAndTick(aut, c.id);
    const members = () => rows<Row>(o.db, sql`select "contact_id", "status" from "campaign_member" where "campaign_id" = ${camp.Id}`);
    expect(await members()).toEqual([{ contact_id: c.id, status: 'Targeted' }]);
    const res = await dispatchDue(o, { now: at(MIN) });
    expect(res.sent).toBe(2);
    expect(await members()).toEqual([{ contact_id: c.id, status: 'Sent' }]);
    expect(await rows(o.db, sql`select 1 from "campaign_member" where "contact_id" = ${plain.id}`)).toHaveLength(0);
  });

  it('a replayed send step creates no second Send', async () => {
    const aut = await live(manual, sendGraph(ids.mkt!));
    const c = await contact();
    await enrolManually(o, { automationId: aut, subjectIds: [c.id], now: NOW });
    // Crash after the step's log row and Send committed, before the run row moved on.
    setTickFault((point, _run, stepId) => { if (point === 'afterLog' && stepId === 'm') throw new Error('crash'); });
    await expect(tickAutomations(o, { now: NOW })).rejects.toThrow('crash');
    setTickFault(null);
    await tickAutomations(o, { now: at(11 * MIN) });
    const [run] = await runsOf(aut);
    expect(run!.status).toBe('Completed');
    expect(await sendsOf(run!.id as string)).toHaveLength(1);

    // The handler itself is idempotent on DedupeKey j:<run>:<entry>:<step>.
    const step: Step = { id: 'm', type: 'send_email', config: { emailId: ids.mkt } };
    const runRow = { Id: run!.id, AutomationId: aut, SubjectType: 'Contact', SubjectId: c.id, ContactId: c.id, EntryNumber: 1, AutomationName: 'x' };
    const again = await sendEmailStep(o, runRow, step, at(12 * MIN));
    expect(again.sendId).toBe((await sendsOf(run!.id as string))[0]!.id);
    expect(await sendsOf(run!.id as string)).toHaveLength(1);
  });

  it('an unsubscribed contact\'s step is Blocked with the reason and the run continues', async () => {
    const aut = await live(manual, sendGraph(ids.mkt!));
    const c = await contact();
    await ledger.append(o, 'ConsentEvent', [{ ContactId: c.id, EmailAddress: c.email, Action: 'OptOut', Source: 'OneClick', Wording: 'Unsubscribed', OccurredAt: at(-D).toISOString() }]);
    const run = await enterAndTick(aut, c.id);
    expect(run.status).toBe('Completed');
    const logs = await logsOf(run.id as string);
    expect(logs.map((l) => [l.step_id, l.outcome])).toEqual([['m', 'Blocked'], ['end', 'Done']]);
    expect(String(logs[0]!.detail)).toContain('unsubscribed_all');
    const [s] = await sendsOf(run.id as string);
    expect(s).toMatchObject({ status: 'Blocked', block_reason: 'unsubscribed_all', origin: 'Journey' });
  });

  it('runs only for a Contact subject', async () => {
    const step: Step = { id: 'm', type: 'send_email', config: { emailId: ids.mkt } };
    const out = await sendEmailStep(o, { Id: 'aur_nope', SubjectType: 'Deal', SubjectId: 'dea_1', ContactId: null, EntryNumber: 1 }, step, NOW);
    expect(out.outcome).toBe('Failed');
    expect(out.sendId).toBeUndefined();
  });
});

// ── The journey column ──────────────────────────────────────────────────────────────────────────────
describe('gate: journey column', () => {
  it('no-repeat is per (automation, step, contact, entry number), not per email', async () => {
    const aut = await live(manual, sendGraph(ids.mkt!), { entryPolicy: 'ReEnter', reEntryTriggerIds: ['manual'] });
    const c = await contact();
    // A broadcast of the same email already reached the contact: that does not block the journey.
    await marketingSent(c.id, 1, ids.mkt);
    const r1 = await enterAndTick(aut, c.id);
    expect((await sendsOf(r1.id as string))[0]!.status).toBe('Queued');
    await dispatchDue(o, { now: at(MIN) });
    expect((await sendsOf(r1.id as string))[0]!.status).toBe('Sent');
    // Same run and step again: already_sent.
    expect(outcome((await evaluate(o, [journey(r1, c.email)]))[0]!)).toBe('already_sent');
    // A second entry may receive the step again.
    const r2 = await enterAndTick(aut, c.id, at(2 * MIN));
    expect(r2.entry_number).toBe(2);
    const [s2] = await sendsOf(r2.id as string);
    expect(s2).toMatchObject({ status: 'Queued', dedupe_key: `j:${r2.id}:2:m` });
  });

  it('quiet hours defer the send (and there is no send window)', async () => {
    const aut = await live(manual, sendGraph(ids.mkt!));
    const c = await contact();
    const late = new Date('2026-11-13T04:00:00Z'); // 22:00 Chicago
    const run = await enterAndTick(aut, c.id, late);
    const [s] = await sendsOf(run.id as string);
    expect(s).toMatchObject({ status: 'Queued', defer_reason: 'quiet_hours' });
    expect(new Date(s!.scheduled_for as string).toISOString()).toBe('2026-11-13T14:00:00.000Z'); // 08:00 Chicago
    expect((await logsOf(run.id as string))[0]!.outcome).toBe('Done');
    // Saturday afternoon is fine: journeys have no send window.
    const sat = new Date('2026-11-14T20:00:00Z');
    const d = (await evaluate(o, [journey(run, c.email, 'm', sat)]))[0]!;
    expect(d.outcome).toBe('send');
  });

  it('unengaged contacts are blocked', async () => {
    const aut = await live(manual, sendGraph(ids.mkt!));
    const c = await contact();
    await o.db.execute(sql`update "contact" set "sends_since_engagement" = 12 where "id" = ${c.id}`);
    const run = await enterAndTick(aut, c.id);
    const [s] = await sendsOf(run.id as string);
    expect(s).toMatchObject({ status: 'Blocked', block_reason: 'unengaged' });
    expect(run.status).toBe('Completed');
  });

  it('the frequency cap applies, and journey sends count toward it', async () => {
    const aut = await live(manual, sendGraph(ids.mkt!));
    const capped = await contact();
    await marketingSent(capped.id, 4);
    const r1 = await enterAndTick(aut, capped.id);
    expect((await sendsOf(r1.id as string))[0]).toMatchObject({ status: 'Blocked', block_reason: 'frequency_capped' });

    const c = await contact();
    await marketingSent(c.id, 3);
    const r2 = await enterAndTick(aut, c.id);
    expect((await sendsOf(r2.id as string))[0]!.status).toBe('Queued');
    const bct = (await create(o, 'Broadcast', { Name: `Cap ${tag()}`, EmailId: await readyEmail('Marketing'), Status: 'Sending' }, SYS)).Id as string;
    const d = (await evaluate(o, [{ source: { broadcastId: bct }, contactId: c.id, address: c.email, channel: 'Ses', now: at(MIN) }]))[0]!;
    expect(outcome(d)).toBe('frequency_capped');
  });

  it('exemptions and the email come from the stored run, never the caller', async () => {
    const aut = await live(manual, sendGraph(ids.mkt!));
    const c = await contact();
    const other = await contact();
    const run = await enterAndTick(aut, c.id);
    // A step that is not a send_email step, an unknown run, or another contact: refused.
    expect(outcome((await evaluate(o, [journey(run, c.email, 'end')]))[0]!)).toBe('cancelled');
    expect(outcome((await evaluate(o, [{ ...journey(run, c.email), source: { automationRunId: 'aur_missing', stepId: 'm' } }]))[0]!)).toBe('cancelled');
    expect(outcome((await evaluate(o, [{ ...journey(run, other.email), contactId: other.id }]))[0]!)).toBe('cancelled');
  });
});

// ── doi_pending ─────────────────────────────────────────────────────────────────────────────────────
describe('doi_pending', () => {
  async function submission(contactId: string, status: string, ms: number) {
    await ledger.append(o, 'FormSubmission', [{ FormId: ids.form, ContactId: contactId, Values: {}, Channel: 'Hosted', Status: status,
      SubmittedAt: at(ms).toISOString(), DedupeKey: `fs:${tag()}` }]);
  }
  it('blocks Marketing journey sends while the latest double opt-in submission is PendingConfirm, until confirmed', async () => {
    const aut = await live(manual, sendGraph(ids.mkt!));
    const c = await contact();
    await submission(c.id, 'PendingConfirm', -H);
    const run = await enterAndTick(aut, c.id);
    const [s] = await sendsOf(run.id as string);
    expect(s).toMatchObject({ status: 'Blocked', block_reason: 'doi_pending' });
    expect((await logsOf(run.id as string))[0]!.outcome).toBe('Blocked');
    expect(run.status).toBe('Completed');

    await submission(c.id, 'Confirmed', -MIN);
    expect(outcome((await evaluate(o, [journey(run, c.email)]))[0]!)).toBe('send');
  });

  it('does not affect a broadcast or a contact without a pending submission', async () => {
    const c = await contact();
    await submission(c.id, 'PendingConfirm', -H);
    const bct = (await create(o, 'Broadcast', { Name: `Doi ${tag()}`, EmailId: ids.other, Status: 'Sending' }, SYS)).Id as string;
    const d = (await evaluate(o, [{ source: { broadcastId: bct }, contactId: c.id, address: c.email, channel: 'Ses', now: NOW }]))[0]!;
    expect(outcome(d)).toBe('send');
  });
});

// ── Operational in a journey ────────────────────────────────────────────────────────────────────────
describe('operational email in a journey', () => {
  async function bySignal(triggers: TriggerSpec[], kind: TriggerSpec['kind'], payload: Row, optedOut = true) {
    const aut = await live(triggers, sendGraph(ids.ops!));
    const c = await contact();
    // The person opted out of marketing: an operational confirmation still goes (operational column).
    if (optedOut) {
      await ledger.append(o, 'ConsentEvent', [{ ContactId: c.id, EmailAddress: c.email, Action: 'OptOut', Source: 'OneClick', Wording: 'Unsubscribed', OccurredAt: at(-D).toISOString() }]);
    }
    await emitSignal(o, { kind, subjectType: 'Contact', subjectId: c.id, contactId: c.id, payload, dedupeKey: `sig:${tag()}`, at: NOW });
    await matchSignals(o, { now: NOW });
    await tickAutomations(o, { now: NOW });
    const [run] = await runsOf(aut);
    expect(run).toBeTruthy();
    return { run: run!, send: (await sendsOf(run!.id as string))[0]! };
  }

  it('is allowed with a form.submitted trigger and uses the Operational column', async () => {
    const { send } = await bySignal([{ id: 'f', kind: 'form.submitted', formId: ids.form }], 'form.submitted', { formId: ids.form });
    expect(send).toMatchObject({ status: 'Queued', class: 'Operational', origin: 'Journey' });
  });

  it('is allowed with a booking event trigger', async () => {
    const { send } = await bySignal([{ id: 'b', kind: 'event.received', match: { type: 'Booking' } }], 'event.received', { type: 'Booking' });
    expect(send).toMatchObject({ status: 'Queued', class: 'Operational' });
  });

  it('is blocked operational_to_audience with any other trigger', async () => {
    const { run, send } = await bySignal([{ id: 'p', kind: 'event.received', match: { type: 'PageView' } }], 'event.received', { type: 'PageView', path: '/' }, false);
    expect(send).toMatchObject({ status: 'Blocked', block_reason: 'operational_to_audience' });
    expect(run.status).toBe('Completed');
    const aut = await live(manual, sendGraph(ids.ops!));
    const c = await contact();
    const r = await enterAndTick(aut, c.id);
    expect((await sendsOf(r.id as string))[0]).toMatchObject({ status: 'Blocked', block_reason: 'operational_to_audience' });
  });
});

// ── Static: no delivery path under src/automation ──────────────────────────────────────────────────
describe('static', () => {
  it('nothing under src/automation imports a channel, ses, mailbox send or deliver', () => {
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
    const bad = /from\s+['"][^'"]*(integrations\/(outbound|ses|mailbox)|\/channel)[^'"]*['"]|\bdeliver\s*\(|import\s*\{[^}]*\bdeliver\b[^}]*\}|marketing\/dispatch/;
    for (const f of files) expect(bad.test(readFileSync(f, 'utf8')), f).toBe(false);
  });
});
