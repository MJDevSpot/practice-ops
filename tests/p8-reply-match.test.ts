/**
 * Phase 8 package P8.5 (risk): journey reply matching. With ReplyMatch 'Thread' a reply exits the run only when the inbound
 * message's thread (Gmail threadId, Graph conversationId) or its In-Reply-To / References names a Send of that run; for texts,
 * only a text from the number that run texted counts. 'AnyInbound', and null (every journey from before Phase 8), keep
 * today's behaviour. New journeys default to Thread. The Phase 7 completed-run cancel follows the same rule. The setting is
 * on update_automation_settings and on the journey settings screen. Step batching: outcomes identical to unbatched, or recorded.
 */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { enrolManually, tickAutomations } from '../src/automation/engine';
import { journeyExitSignal } from '../src/automation/exits';
import type { AutomationGraph, TriggerSpec } from '../src/automation/types';
import { activateAutomation, createAutomation, updateAutomationSettings } from '../src/automation/versions';
import { journeySettingsPatch, type JourneySettingsState } from '../src/components/automation/settings-model';
import { createGoogleProvider, finishConnect, setMailboxProvider, startConnect, syncConnection, type GoogleFetch, type MailboxProvider } from '../src/integrations/mailbox';
import { createMicrosoftProvider, type GraphFetch } from '../src/integrations/mailbox/microsoft';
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
const SYS = { system: true } as const;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
const INBOX = 'sandbox-inbox@example.test';
// Realistic provider ids: a Gmail thread id (16 hex), a Graph conversationId (base64, ~150 characters).
const GMAIL_THREAD = '18c4f2a9b7d3e1f0';
const GRAPH_CONVERSATION = `AAQkADAwATM0MDAAMS1iNTcwLWI2NTEtMDACLTAwCgAQA${'Bx7kQ9mZ3pL'.repeat(9)}Hq0=`;

let w: World;
let o: Ctx;
let n = 0;
const tag = () => `r${++n}y${Math.random().toString(36).slice(2, 7)}`;
const ids = {} as Record<string, string>;
let fake: ReturnType<typeof fakeProvider>;
const saved: Record<string, string | undefined> = {};
type Settings = Record<string, unknown>;

async function contact(extra: Row = {}): Promise<string> {
  const c = await create(o, 'Contact', { FirstName: 'Jo', LastName: `Reply ${tag()}`, Email: `${tag()}@example.test`, ...extra }, SYS);
  return c.Id as string;
}
async function readyEmail(): Promise<string> {
  const name = `Reply email ${tag()}`;
  const e = await create(o, 'Email', { Name: name, Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: ids.news, Subject: name }, SYS);
  const v = await create(o, 'EmailVersion', {
    Name: `${name} v1`, EmailId: e.Id, VersionNumber: 1, Document: { version: 1, root: [], blocks: {} }, Subject: 'Hello {{ contact.FirstName }}',
    Html: '<html><body><p>Hi {{ contact.FirstName }}</p></body></html>', Text: 'Hi {{ contact.FirstName }}', Links: [], CheckResults: [],
  }, SYS);
  await update(o, 'Email', e.Id as string, { CurrentVersionId: v.Id, Status: 'Ready' }, SYS);
  return e.Id as string;
}
const exitStep = { id: 'end', type: 'exit', config: {} } as const;
/** send m, wait 10 hours, then exit. */
const sendThenWait = (emailId: string): AutomationGraph => ({
  start: 'm', steps: { m: { id: 'm', type: 'send_email', config: { emailId }, next: 'w' }, w: { id: 'w', type: 'wait', config: { minutes: 600 }, next: 'end' }, end: exitStep },
});
/** send m1, wait 10 minutes, send m2, exit: after the second tick the run is Completed with m2 Queued. */
const twoSends = (a: string, b: string): AutomationGraph => ({
  start: 'm1', steps: {
    m1: { id: 'm1', type: 'send_email', config: { emailId: a }, next: 'w' }, w: { id: 'w', type: 'wait', config: { minutes: 10 }, next: 'm2' },
    m2: { id: 'm2', type: 'send_email', config: { emailId: b }, next: 'end' }, end: exitStep,
  },
});
const waitOnly = (): AutomationGraph => ({ start: 'w', steps: { w: { id: 'w', type: 'wait', config: { minutes: 600 }, next: 'end' }, end: exitStep } });
const manual: TriggerSpec[] = [{ id: 'manual', kind: 'manual' }];
const replyOn = { reply: true, meeting: false, dealCreated: false, companyWide: false };

async function live(graph: AutomationGraph, settings?: Settings): Promise<string> {
  const a = await createAutomation(o, { name: `Journey ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: manual, graph });
  if (settings) await updateAutomationSettings(o, a.Id as string, settings as never);
  return (await activateAutomation(o, a.Id as string)).Id as string;
}
const runOf = async (autId: string, contactId: string): Promise<Row> =>
  (await rows<Row>(o.db, sql`select * from "automation_run" where "automation_id" = ${autId} and "contact_id" = ${contactId} order by "entry_number" desc limit 1`))[0]!;
const sendsOf = (runId: string) => rows<Row>(o.db, sql`select * from "send" where "automation_run_id" = ${runId} order by "created_date", "id"`);
async function enter(autId: string, contactIds: string[], now = NOW): Promise<void> {
  const r = await enrolManually({ ...o, now }, { automationId: autId, subjectIds: contactIds, now });
  expect(r.entered).toBe(contactIds.length);
}
const tick = (now: Date) => tickAutomations(o, { now });
/** A live journey run for a new contact whose first email was sent (through the gate and SES): returns the SES message id. */
async function sentRun(settings: Settings, who?: string): Promise<{ aut: string; c: string; run: Row; messageId: string }> {
  const aut = await live(sendThenWait(await readyEmail()), settings);
  const c = who ?? await contact();
  await enter(aut, [c]);
  await tick(NOW);
  expect((await dispatchDue(o, { now: at(MIN) })).sent).toBeGreaterThanOrEqual(1);
  const run = await runOf(aut, c);
  expect(run.status).toBe('Waiting');
  const [s] = await sendsOf(run.id as string);
  expect(s!.status).toBe('Sent');
  return { aut, c, run, messageId: s!.provider_message_id as string };
}
/** The RFC 5322 Message-ID SES gives a message (the SES message id at the region's amazonses.com host). */
const sesHeaderId = (messageId: string) => `<${messageId}@email.amazonses.com>`;
const tool = (name: string) => P3_TOOLS.find((t) => t.name === name)!;

beforeAll(async () => {
  w = await world(NOW.toISOString());
  o = w.owner;
  const s = await settingsRow(o);
  await update(o, 'MarketingSettings', s.Id as string, { QuietStartMinute: 1200, QuietEndMinute: 480, FrequencyCapCount: 50, FrequencyCapDays: 7, AgentSendThreshold: 2 }, SYS);
  ids.domain = (await create(o, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS)).Id as string;
  ids.news = (await create(o, 'SubscriptionType', { Name: 'Reply news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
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
  await w.handle.db.execute(sql`update "send" set "status" = 'Cancelled' where "status" = 'Queued'`);
  await w.handle.db.execute(sql`update "automation_run" set "status" = 'Exited', "exit_reason" = 'Manual', "wake_at" = null where "status" in ('Active', 'Waiting')`);
});

describe('the setting', () => {
  it('a new journey defaults to Thread; a rule does not get one', async () => {
    const j = await createAutomation(o, { name: `J ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: manual, graph: waitOnly() });
    expect(j.ReplyMatch).toBe('Thread');
    expect((await get(o, 'Automation', j.Id as string)).ReplyMatch).toBe('Thread');
    const r = await createAutomation(o, { name: `R ${tag()}`, kind: 'Rule', subjectType: 'Contact', triggers: manual });
    expect(r.ReplyMatch ?? null).toBeNull();
  });

  it('update_automation_settings stores replyMatch, keeps it when omitted, refuses anything else', async () => {
    const j = await createAutomation(o, { name: `J ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: manual, graph: waitOnly() });
    const id = j.Id as string;
    expect((await updateAutomationSettings(o, id, { replyMatch: 'AnyInbound' } as never)).ReplyMatch).toBe('AnyInbound');
    expect((await updateAutomationSettings(o, id, { exits: replyOn } as never)).ReplyMatch).toBe('AnyInbound');
    expect(await code(updateAutomationSettings(o, id, { replyMatch: 'Subject' } as never))).toBe('VALIDATION');
    expect(await code(runTool({ ...o, channel: 'MCP' }, tool('update_automation_settings'), { automationId: id, replyMatch: 'Thread' }))).toBe('OK');
    expect((await get(o, 'Automation', id)).ReplyMatch).toBe('Thread');
    expect(await code(runTool({ ...o, channel: 'MCP' }, tool('update_automation_settings'), { automationId: id, replyMatch: 'Anything' }))).not.toBe('OK');
    expect((await get(o, 'Automation', id)).ReplyMatch).toBe('Thread');
  });

  it('the journey settings screen sends the switch in its patch', () => {
    const state: JourneySettingsState = {
      exits: { ...replyOn }, onReply: 'any', replyMatch: 'Thread', window: null, pauses: [], leaveWhenNoLongerMatching: false, suppressionListIds: [], suppressionSegmentIds: [],
    };
    expect(journeySettingsPatch(state).replyMatch).toBe('Thread');
    expect(journeySettingsPatch({ ...state, replyMatch: 'AnyInbound' }).replyMatch).toBe('AnyInbound');
  });
});

describe('Thread: email', () => {
  const thread = { exits: replyOn, replyMatch: 'Thread' };

  it('a reply whose In-Reply-To names the SES Message-ID of a send of the run exits it', async () => {
    const x = await sentRun(thread);
    const r = await journeyExitSignal(o, { kind: 'reply', channel: 'email', contactIds: [x.c], at: at(2 * MIN), messageRefs: [sesHeaderId(x.messageId)] });
    expect(r.exited).toBe(1);
    expect(await runOf(x.aut, x.c)).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });
  });

  it('a References chain that names it anywhere also counts', async () => {
    const x = await sentRun(thread);
    const refs = ['<CAF=x1y2z3@mail.gmail.com>', sesHeaderId(x.messageId), '<AM0PR01MB1234ABCD@eurprd01.prod.outlook.com>'];
    expect((await journeyExitSignal(o, { kind: 'reply', channel: 'email', contactIds: [x.c], at: at(2 * MIN), messageRefs: refs })).exited).toBe(1);
  });

  it('a reply on the Gmail thread or Graph conversation a send of the run was sent on exits it', async () => {
    for (const threadId of [GMAIL_THREAD, GRAPH_CONVERSATION]) {
      const x = await sentRun(thread);
      const [s] = await sendsOf(x.run.id as string);
      await ledger.update(o, 'Send', [s!.id as string], { ThreadId: threadId });
      const r = await onCrmSignal(o, { kind: 'reply', channel: 'email', contactIds: [x.c], threadId, at: at(2 * MIN) });
      expect(r.exited, threadId).toBe(1);
      expect((await runOf(x.aut, x.c)).status).toBe('Exited');
    }
  });

  it('the inbound email listener passes the thread through: an Activity on that thread exits the run', async () => {
    const x = await sentRun(thread);
    const [s] = await sendsOf(x.run.id as string);
    await ledger.update(o, 'Send', [s!.id as string], { ThreadId: GMAIL_THREAD });
    const email = (await get(o, 'Contact', x.c)).Email as string;
    await create({ ...o, now: at(2 * MIN) }, 'Activity', {
      Name: 'Re: Hello', Type: 'Email', Source: 'Mailbox', Direction: 'Inbound', FromAddress: email, StartAt: at(2 * MIN).toISOString(),
      ExternalId: `gm-${tag()}`, ExternalThreadId: GMAIL_THREAD,
    }, SYS);
    await runJobs(w.handle.db, { now: at(3 * MIN), limit: 100 });
    expect(await runOf(x.aut, x.c)).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });
  });

  it('an unrelated inbound email does not count: no thread, another thread, references to other messages', async () => {
    const x = await sentRun(thread);
    await onCrmSignal(o, { kind: 'reply', channel: 'email', contactIds: [x.c], at: at(2 * MIN) });
    await onCrmSignal(o, { kind: 'reply', channel: 'email', contactIds: [x.c], threadId: '18c4f2a9b7d3e1ff', at: at(2 * MIN) });
    await journeyExitSignal(o, { kind: 'reply', channel: 'email', contactIds: [x.c], at: at(2 * MIN), messageRefs: ['<CAF=x1y2z3@mail.gmail.com>', '<0100018c-other@email.amazonses.com>'] });
    const email = (await get(o, 'Contact', x.c)).Email as string;
    await create({ ...o, now: at(2 * MIN) }, 'Activity', {
      Name: 'Something else', Type: 'Email', Source: 'Mailbox', Direction: 'Inbound', FromAddress: email, StartAt: at(2 * MIN).toISOString(), ExternalId: `gm-${tag()}`,
    }, SYS);
    await runJobs(w.handle.db, { now: at(3 * MIN), limit: 100 });
    expect((await runOf(x.aut, x.c)).status).toBe('Waiting');
  });

  it("a reply to another run's message (another journey, or the same person's earlier entry) does not exit this run", async () => {
    const a = await sentRun(thread);
    const b = await sentRun(thread, a.c);
    await journeyExitSignal(o, { kind: 'reply', channel: 'email', contactIds: [a.c], at: at(2 * MIN), messageRefs: [sesHeaderId(a.messageId)] });
    expect((await runOf(a.aut, a.c)).status).toBe('Exited');
    expect((await runOf(b.aut, b.c)).status).toBe('Waiting');
  });

  it('company-wide: a reply on the thread exits colleagues; an unrelated email from a colleague exits nobody', async () => {
    const acct = (await create(o, 'Account', { Name: `Acme ${tag()}` }, SYS)).Id as string;
    const [c1, c2] = [await contact({ AccountId: acct }), await contact({ AccountId: acct })];
    const settings = { exits: { ...replyOn, companyWide: true }, replyMatch: 'Thread' };
    const x = await sentRun(settings, c1);
    await enter(x.aut, [c2], at(MIN));
    await journeyExitSignal(o, { kind: 'reply', channel: 'email', contactIds: [c2], at: at(2 * MIN) });
    expect((await runOf(x.aut, c1)).status).toBe('Waiting');
    expect((await runOf(x.aut, c2)).status).not.toBe('Exited');
    const r = await journeyExitSignal(o, { kind: 'reply', channel: 'email', contactIds: [c1], at: at(3 * MIN), messageRefs: [sesHeaderId(x.messageId)] });
    expect(r.exited).toBe(2);
    expect(await runOf(x.aut, c2)).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });
  });
});

describe('Thread: texts', () => {
  const PHONE = '+15125550147';
  async function textedRun(settings: Settings): Promise<{ aut: string; c: string; run: Row }> {
    const aut = await live(waitOnly(), settings);
    const c = await contact({ TextNumber: PHONE });
    await enter(aut, [c]);
    await tick(NOW);
    const run = await runOf(aut, c);
    // The text the run sent (as dispatch records it): Medium Text, ToPhone E.164, a 34-character Twilio SID.
    await ledger.append(o, 'Send', [{
      ContactId: c, Origin: 'Journey', AutomationRunId: run.id, AutomationStepId: 't', Class: 'Marketing', Channel: 'Twilio', Medium: 'Text', ToPhone: PHONE,
      FromPhone: '+15125550100', Status: 'Sent', SentAt: at(MIN).toISOString(), ProviderMessageId: `SM${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}${'a1b2c3d4'.repeat(3)}`, DedupeKey: `text:j:${String(run.id)}:t:${c}`,
      TextBody: 'Hi Jo, a quick note. Reply STOP to opt out.',
    }]);
    return { aut, c, run };
  }
  async function inbound(c: string, from: string, when: Date): Promise<void> {
    await ledger.append(o, 'InboundText', [{
      FromPhone: from, ToPhone: '+15125550100', ContactId: c, Body: 'Thanks, call me 🙂', NumMedia: 0, Keyword: 'None', Status: 'New',
      ProviderMessageId: `SM${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}${'0f'.repeat(12)}`, ReceivedAt: when.toISOString(),
    }]);
  }

  it('a text from the number the run texted exits it', async () => {
    const x = await textedRun({ exits: replyOn, replyMatch: 'Thread' });
    await inbound(x.c, PHONE, at(2 * MIN));
    expect((await onCrmSignal(o, { kind: 'reply', channel: 'text', contactIds: [x.c], at: at(2 * MIN) })).exited).toBe(1);
    expect(await runOf(x.aut, x.c)).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });
  });

  it('a text from another number of the same contact, or to a run that never texted, does not', async () => {
    const x = await textedRun({ exits: replyOn, replyMatch: 'Thread' });
    await inbound(x.c, '+15125550999', at(2 * MIN));
    await onCrmSignal(o, { kind: 'reply', channel: 'text', contactIds: [x.c], at: at(2 * MIN) });
    expect((await runOf(x.aut, x.c)).status).toBe('Waiting');
    const quiet = await live(waitOnly(), { exits: replyOn, replyMatch: 'Thread' });
    const c = await contact({ TextNumber: PHONE });
    await enter(quiet, [c]);
    await tick(NOW);
    await inbound(c, PHONE, at(3 * MIN));
    await onCrmSignal(o, { kind: 'reply', channel: 'text', contactIds: [c], at: at(3 * MIN) });
    expect((await runOf(quiet, c)).status).toBe('Waiting');
  });
});

describe('AnyInbound and journeys from before Phase 8', () => {
  it('AnyInbound: any email or text from the person exits, as in Phase 7', async () => {
    const aut = await live(waitOnly(), { exits: replyOn, replyMatch: 'AnyInbound' });
    const c = await contact();
    await enter(aut, [c]);
    await tick(NOW);
    expect((await onCrmSignal(o, { kind: 'reply', channel: 'email', contactIds: [c], at: at(MIN) })).exited).toBe(1);
  });

  it('an existing journey (ReplyMatch blank) keeps Phase 7 behaviour, emails and texts', async () => {
    for (const channel of ['email', 'text'] as const) {
      const aut = await live(waitOnly(), { exits: replyOn });
      await w.handle.db.execute(sql`update "automation" set "reply_match" = null where "id" = ${aut}`);
      const c = await contact();
      await enter(aut, [c]);
      await tick(NOW);
      expect((await onCrmSignal(o, { kind: 'reply', channel, contactIds: [c], at: at(MIN) })).exited, channel).toBe(1);
    }
  });

  it('existing rows are untouched by the change: blank stays blank', async () => {
    const aut = await live(waitOnly(), { exits: replyOn });
    await w.handle.db.execute(sql`update "automation" set "reply_match" = null where "id" = ${aut}`);
    await updateAutomationSettings(o, aut, { exits: { ...replyOn, meeting: true } } as never);
    expect((await get(o, 'Automation', aut)).ReplyMatch ?? null).toBeNull();
  });
});

describe('completed-run cancel (Phase 7 X) follows the same rule', () => {
  async function completed(settings: Settings): Promise<{ aut: string; c: string; run: Row; messageId: string }> {
    const aut = await live(twoSends(await readyEmail(), await readyEmail()), settings);
    const c = await contact();
    await enter(aut, [c]);
    await tick(NOW);
    await dispatchDue(o, { now: at(MIN) });
    await tick(at(11 * MIN));
    const run = await runOf(aut, c);
    expect(run.status).toBe('Completed');
    const sends = await sendsOf(run.id as string);
    expect(sends.map((s) => s.status)).toEqual(['Sent', 'Queued']);
    return { aut, c, run, messageId: sends[0]!.provider_message_id as string };
  }

  it('Thread: an unrelated email leaves the last send Queued; a reply to the first email cancels it', async () => {
    const x = await completed({ exits: replyOn, replyMatch: 'Thread' });
    await onCrmSignal(o, { kind: 'reply', channel: 'email', contactIds: [x.c], at: at(12 * MIN) });
    expect((await sendsOf(x.run.id as string)).map((s) => s.status)).toEqual(['Sent', 'Queued']);
    const r = await journeyExitSignal(o, { kind: 'reply', channel: 'email', contactIds: [x.c], at: at(13 * MIN), messageRefs: [sesHeaderId(x.messageId)] });
    expect(r.exited).toBe(0);
    expect((await sendsOf(x.run.id as string)).map((s) => s.status)).toEqual(['Sent', 'Cancelled']);
    expect((await runOf(x.aut, x.c)).status).toBe('Completed');
  });

  it('AnyInbound: an unrelated email cancels it, as in Phase 7', async () => {
    const x = await completed({ exits: replyOn, replyMatch: 'AnyInbound' });
    await onCrmSignal(o, { kind: 'reply', channel: 'email', contactIds: [x.c], at: at(12 * MIN) });
    expect((await sendsOf(x.run.id as string)).map((s) => s.status)).toEqual(['Sent', 'Cancelled']);
  });
});

describe('meetings and deals are not replies', () => {
  it('Thread does not change the meeting or deal exits', async () => {
    const aut = await live(waitOnly(), { exits: { reply: false, meeting: true, dealCreated: true, companyWide: false }, replyMatch: 'Thread' });
    const c = await contact();
    await enter(aut, [c]);
    await tick(NOW);
    expect((await journeyExitSignal(o, { kind: 'meeting', contactIds: [c], at: at(MIN) })).exited).toBe(1);
  });
});

// ── P8.5 follow-up: In-Reply-To and References captured by mailbox sync ────────────────────────────────────────────
describe('synced replies (Gmail and Microsoft): In-Reply-To and References reach the Thread match', () => {
  const ENV = {
    GOOGLE_OAUTH_CLIENT_ID: 'fixture-client.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-client-secret',
    MICROSOFT_OAUTH_CLIENT_ID: '4a1aa1d5-c567-49d0-ad0b-cd957a47f842', MICROSOFT_OAUTH_CLIENT_SECRET: 'Qx8Q~fixture.secret.value_with-40-chars0',
  } as Record<string, string>;
  const envSaved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const [k, v] of Object.entries(ENV)) { envSaved[k] = process.env[k]; process.env[k] = v; } });
  afterEach(() => {
    for (const k of Object.keys(ENV)) { if (envSaved[k] === undefined) delete process.env[k]; else process.env[k] = envSaved[k]; }
    setMailboxProvider(null);
  });

  interface Inbound { from: string; to: string; subject: string; date: Date; inReplyTo?: string; references?: string }
  const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const b64u = (n: number) => Array.from({ length: n }, () => ALPHA[Math.floor(Math.random() * 64)]).join('');
  const hex = (n: number) => Array.from({ length: n }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
  const tokens = (email: string) => ({ accessToken: `ya29.${b64u(180)}`, refreshToken: `1//${b64u(100)}`, expiresAt: '2099-01-01T00:00:00.000Z', email });
  const noEvents = async () => ({ items: [], cursor: null, done: true });

  /** The real Gmail adapter over a fake transport holding one inbound message (format=metadata, as Gmail answers). */
  function gmail(owner: string, m: Inbound): MailboxProvider {
    const id = hex(16);
    const headers = [
      { name: 'From', value: `Jo Reply <${m.from}>` }, { name: 'To', value: m.to }, { name: 'Subject', value: m.subject },
      { name: 'Date', value: m.date.toUTCString() }, { name: 'Message-ID', value: `<CAF${b64u(40)}@mail.gmail.com>` },
      ...(m.inReplyTo ? [{ name: 'In-Reply-To', value: m.inReplyTo }] : []), ...(m.references ? [{ name: 'References', value: m.references }] : []),
    ];
    const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    const fetchFn: GoogleFetch = async (input, init) => {
      const url = new URL(input);
      if (init.method !== 'GET' || url.host !== 'gmail.googleapis.com') throw new Error(`unexpected ${init.method} ${input}`);
      if (url.pathname === '/gmail/v1/users/me/profile') return json(200, { emailAddress: owner, messagesTotal: 1, threadsTotal: 1, historyId: '1000' });
      if (url.pathname === '/gmail/v1/users/me/messages') return json(200, { messages: [{ id, threadId: id }], resultSizeEstimate: 1 });
      if (url.pathname === `/gmail/v1/users/me/messages/${id}`) {
        // format=metadata returns only the headers asked for in metadataHeaders.
        const asked = url.searchParams.getAll('metadataHeaders').map((h) => h.toLowerCase());
        return json(200, { id, threadId: id, labelIds: ['INBOX', 'UNREAD'], snippet: 'Thanks, call me', historyId: '1001', internalDate: String(m.date.getTime()), sizeEstimate: 4096,
          payload: { mimeType: 'multipart/alternative', headers: headers.filter((h) => asked.includes(h.name.toLowerCase())) } });
      }
      throw new Error(`unexpected request ${input}`);
    };
    return { ...createGoogleProvider({ fetch: fetchFn, now: () => m.date }), exchangeCode: async () => tokens(owner), listEvents: noEvents };
  }

  /** The real Graph adapter over a fake transport: one inbox delta page; internetMessageHeaders only when $select asks. */
  function graph(owner: string, m: Inbound): MailboxProvider {
    const GRAPH = 'https://graph.microsoft.com/v1.0';
    const hs = [
      { name: 'Received', value: 'from AM0PR01MB1234.eurprd01.prod.outlook.com' }, { name: 'Message-ID', value: `<${b64u(30)}@eurprd01.prod.outlook.com>` },
      ...(m.inReplyTo ? [{ name: 'In-Reply-To', value: m.inReplyTo }] : []), ...(m.references ? [{ name: 'References', value: m.references }] : []),
    ];
    const fetchFn: GraphFetch = async (input, init) => {
      const url = new URL(input);
      if (init.method !== 'GET' || !/\/messages\/delta$/i.test(decodeURIComponent(url.pathname))) throw new Error(`unexpected ${init.method} ${input}`);
      const selected = (url.searchParams.get('$select') ?? '').split(',');
      const msg: Record<string, unknown> = {
        '@odata.etag': 'W/"CQAAABYAAAA"', id: `AAMkAGI2TG93AAA${b64u(105)}AAA=`, conversationId: `AAQkAGI2${b64u(60)}=`, internetMessageId: `<${b64u(30)}@eurprd01.prod.outlook.com>`,
        from: { emailAddress: { name: 'Jo Reply', address: m.from } }, toRecipients: [{ emailAddress: { name: 'Owner', address: m.to } }], ccRecipients: [],
        subject: m.subject, bodyPreview: 'Thanks, call me', receivedDateTime: m.date.toISOString(), isDraft: false,
      };
      if (selected.includes('internetMessageHeaders')) msg.internetMessageHeaders = hs;
      const body = { '@odata.context': `${GRAPH}/$metadata#Collection(message)`, value: [msg], '@odata.deltaLink': `${GRAPH}/me/mailFolders('inbox')/messages/delta?$deltatoken=${b64u(60)}` };
      return { status: 200, json: async () => body, headers: { get: () => null } };
    };
    return { ...createMicrosoftProvider({ fetch: fetchFn, now: () => m.date }), exchangeCode: async () => tokens(owner), listEvents: noEvents };
  }

  /** Connects a mailbox through the real connect flow with this provider, syncs it and runs the signal job. */
  async function syncReply(kind: 'Google' | 'Microsoft', provider: MailboxProvider, when: Date): Promise<Row> {
    setMailboxProvider(provider);
    const url = new URL(await startConnect(o, kind));
    const conn = await finishConnect(o, { code: `code-${tag()}`, state: url.searchParams.get('state')! });
    await syncConnection(o, conn.Id as string, { now: new Date(when.getTime() + MIN) });
    await runJobs(w.handle.db, { now: new Date(when.getTime() + 2 * MIN), limit: 100 });
    const [a] = await rows<Row>(o.db, sql`select * from "activity" where "mailbox_connection_id" = ${conn.Id} and not "is_deleted"`);
    expect(a, 'the reply was stored').toBeTruthy();
    return a!;
  }
  const thread = { exits: replyOn, replyMatch: 'Thread' };
  const providerFor = (kind: 'Google' | 'Microsoft', owner: string, m: Inbound) => (kind === 'Google' ? gmail(owner, m) : graph(owner, m));

  for (const kind of ['Google', 'Microsoft'] as const) {
    it(`${kind}: a synced reply to the SES journey email (In-Reply-To names its Message-ID) exits a Thread journey`, async () => {
      const x = await sentRun(thread);
      const owner = `owner-${tag()}@client.example`;
      const m: Inbound = { from: (await get(o, 'Contact', x.c)).Email as string, to: owner, subject: 'Re: Hello Jo', date: at(3 * MIN),
        inReplyTo: sesHeaderId(x.messageId), references: `<CAF${b64u(30)}@mail.gmail.com> ${sesHeaderId(x.messageId)}` };
      const act = await syncReply(kind, providerFor(kind, owner, m), m.date);
      expect(String(act.in_reply_to)).toContain(sesHeaderId(x.messageId));
      expect(await runOf(x.aut, x.c)).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });
    });

    it(`${kind}: an unrelated synced email from the person does not exit it`, async () => {
      const x = await sentRun(thread);
      const owner = `owner-${tag()}@client.example`;
      const m: Inbound = { from: (await get(o, 'Contact', x.c)).Email as string, to: owner, subject: 'Lunch?', date: at(3 * MIN), inReplyTo: `<CAF${b64u(30)}@mail.gmail.com>` };
      await syncReply(kind, providerFor(kind, owner, m), m.date);
      expect((await runOf(x.aut, x.c)).status).toBe('Waiting');
    });
  }

  it('references over the cap are truncated (In-Reply-To kept first), not rejected, and still match', async () => {
    const x = await sentRun(thread);
    const owner = `owner-${tag()}@client.example`;
    const long = Array.from({ length: 60 }, () => `<CAF${b64u(40)}@mail.gmail.com>`).join(' ');
    const m: Inbound = { from: (await get(o, 'Contact', x.c)).Email as string, to: owner, subject: 'Re: Re: Hello', date: at(3 * MIN),
      inReplyTo: sesHeaderId(x.messageId), references: `${long} <${'z'.repeat(1200)}@huge.example>` };
    const act = await syncReply('Google', gmail(owner, m), m.date);
    const stored = String(act.in_reply_to);
    expect(stored.length).toBeLessThanOrEqual(1000);
    expect(stored.startsWith(sesHeaderId(x.messageId))).toBe(true);
    expect(stored).toMatch(/^(<[^<>\s]+>)( <[^<>\s]+>)*$/);
    expect((await runOf(x.aut, x.c)).status).toBe('Exited');
  });
});
