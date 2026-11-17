/**
 * Package 2.14: marketing MCP tools. Every tool is listed with the contract's kind; human and humanWhen tools wait for a
 * person's confirm and change nothing until it comes; an agent drafts and builds without confirm; the send tools never
 * reach an unsubscribed or bounced address; read tools return no secrets. Fake provider, no network.
 */
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { finishConnect, setMailboxProvider, startConnect, type MailboxProvider, type Tokens } from '../src/integrations/mailbox';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import { createBroadcast, pauseBroadcast, snapshotBroadcast } from '../src/marketing/broadcast';
import { suppress } from '../src/marketing/consent';
import { dispatchDue } from '../src/marketing/dispatch';
import { addToList } from '../src/marketing/lists';
import { refreshSegment } from '../src/marketing/segments';
import { activateSequence, createSequence, saveStep } from '../src/marketing/sequences';
import { settingsRow } from '../src/marketing/setup';
import { MARKETING_TOOLS } from '../src/mcp/marketing-tools';
import { TOOLS, runTool } from '../src/mcp/tools';
import type { Ctx } from '../src/platform/context';
import { create, get, update } from '../src/platform/records';
import { seedLegacyMarketingSequence, world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z'); // Thursday 09:00 in Chicago
const SYS = { system: true } as const;
const INBOX = 'sandbox-inbox@example.test';
const KEY = 'sk-ant-api03-' + 'Zq8'.repeat(30) + 'AA';
const ENV: Record<string, string> = {
  GOOGLE_OAUTH_CLIENT_ID: 'fixture-client.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-client-secret',
  OPS_BASE_URL: 'https://ops.example.test', VERCEL_ENV: 'preview', MKT_SANDBOX_INBOX: INBOX,
};
const SEND_SCOPE = 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly '
  + 'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/gmail.send';

const EXPECTED: Record<string, string[]> = {
  read: ['describe_marketing', 'list_emails', 'get_email', 'preview_email', 'list_segments', 'preview_segment', 'broadcast_report', 'sequence_report',
    'recipient_outcome', 'sender_health', 'campaign_calendar'],
  write: ['check_email', 'create_email', 'update_email_blocks', 'draft_email_with_ai', 'save_email_version', 'create_segment', 'update_segment', 'snapshot_segment', 'create_list',
    'add_to_list', 'create_campaign', 'create_sequence', 'save_sequence_step', 'create_broadcast', 'update_broadcast', 'pause_broadcast', 'cancel_broadcast',
    'pause_sequence', 'set_sequence_exit_rules', 'record_opt_out', 'suppress_address', 'send_test_email', 'enroll_in_sequence'],
  human: ['schedule_broadcast', 'activate_sequence', 'resume_broadcast', 'exempt_from_frequency_cap', 'lift_suppression', 'record_opt_in', 'import_list_csv'],
};

let w: World;
let ctx: Ctx;
let n = 0;
let fake: ReturnType<typeof fakeProvider>;
const ids = {} as Record<string, string>;
const saved: Record<string, string | undefined> = {};

const mcp = (): Ctx => ({ ...ctx, channel: 'MCP' as const });
const tool = (name: string) => {
  const t = MARKETING_TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`no marketing tool ${name}`);
  return t;
};
const run = (name: string, args: Record<string, unknown> = {}): Promise<any> => runTool(mcp(), tool(name), args);
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
/** Prepares (nothing may change), then confirms with the token. */
async function confirmed(name: string, args: Record<string, unknown>, unchanged: () => Promise<unknown>) {
  const before = JSON.stringify(await unchanged());
  const prepared = await run(name, args);
  expect(prepared.status, name).toBe('confirmation_required');
  expect(typeof prepared.confirmation_token).toBe('string');
  expect(JSON.stringify(await unchanged()), `${name} changed something before the confirm`).toBe(before);
  const done = await run(name, { ...args, confirmation_token: prepared.confirmation_token });
  expect(done.status, name).toBe('done');
  return done;
}
const count = async (table: string, where = sql`true`) =>
  Number((await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as n from ${sql.raw(`"${table}"`)} where ${where}`))[0]!.n);

async function contact(extra: Row = {}): Promise<{ id: string; email: string }> {
  n += 1;
  const email = `tools${n}@example.test`;
  const c = await create(ctx, 'Contact', { FirstName: `Tess${n}`, LastName: `Tool${n}`, Email: email, ...extra }, SYS);
  return { id: c.Id as string, email };
}
async function list(contactIds: string[] = []): Promise<string> {
  n += 1;
  const l = await create(ctx, 'List', { Name: `Tool list ${n}`, Kind: 'Static' }, SYS);
  if (contactIds.length) await addToList(ctx, l.Id as string, contactIds);
  return l.Id as string;
}
/** A Marketing email with a stored current version, Ready. */
async function readyEmail(): Promise<{ emailId: string; versionId: string }> {
  n += 1;
  const e = await create(ctx, 'Email', { Name: `Tool email ${n}`, Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: ids.news, Subject: `Hello ${n}` }, SYS);
  const v = await create(ctx, 'EmailVersion', {
    Name: `Tool email ${n} v1`, EmailId: e.Id, VersionNumber: 1, Document: { version: 1, root: [], blocks: {} }, Subject: 'Hello {{ contact.FirstName }}',
    Html: '<html><body><p>Hi {{ contact.FirstName }}</p><a href="https://example.com/x">Read</a></body></html>', Text: 'Hi {{ contact.FirstName }}',
    Links: ['https://example.com/x'], CheckResults: [],
  }, SYS);
  await update(ctx, 'Email', e.Id as string, { CurrentVersionId: v.Id, Status: 'Ready' }, SYS);
  return { emailId: e.Id as string, versionId: v.Id as string };
}
async function draftBroadcast(): Promise<string> {
  const { emailId } = await readyEmail();
  n += 1;
  return (await createBroadcast(ctx, { name: `Tool broadcast ${n}`, emailId, listId: await list([(await contact()).id]) })).Id as string;
}
const status = async (table: string, id: string) => (await rows<{ status: string }>(w.handle.db, sql`select "status" from ${sql.raw(`"${table}"`)} where "id" = ${id}`))[0]!.status;
/** #42 (Q1): a Draft marketing sequence from before Phase 7 (new ones are refused), seeded as the database holds it. */
async function marketingSequence(status: 'Draft' | 'Active' = 'Draft'): Promise<string> {
  n += 1;
  const { emailId } = await readyEmail();
  return (await seedLegacyMarketingSequence(ctx, { name: `Tool nurture ${n}`, subscriptionTypeId: ids.news, status,
    steps: [{ stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, emailId }] })).sequenceId;
}
/** A Draft sales sequence with one complete step. */
async function draftSalesSequence(): Promise<string> {
  n += 1;
  const s = await createSequence(ctx, { name: `Tool draft outbound ${n}`, kind: 'Sales' });
  await saveStep(ctx, s.Id as string, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, body: 'Hi {{ contact.FirstName }}', subject: 'Quick question' });
  return s.Id as string;
}
const retiredCode = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string; details?: { code?: string } }) => e.details?.code ?? e.code ?? String(e));
async function salesSequence(): Promise<string> {
  n += 1;
  const s = await createSequence(ctx, { name: `Tool outbound ${n}`, kind: 'Sales' });
  await saveStep(ctx, s.Id as string, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, body: 'Hi {{ contact.FirstName }}', subject: 'Quick question' });
  await activateSequence(ctx, s.Id as string);
  return s.Id as string;
}
const hex = (k: number) => 'a1b2c3d4e5f60718'.repeat(Math.ceil(k / 16)).slice(0, k);
const tokens = (): Tokens => ({ accessToken: `ya29.a0AfB_byC${hex(8)}${'x7Kq2Lm9'.repeat(30)}`, refreshToken: `1//0g${hex(4)}${'Zr8Tn3Wq'.repeat(14)}`, expiresAt: '2030-01-01T00:00:00.000Z', scope: SEND_SCOPE });
const gmail: MailboxProvider = {
  name: 'Google',
  authUrl: (state) => `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}`,
  async exchangeCode() { return { ...tokens(), email: 'seller@acme-sales.test' }; },
  async refresh() { return tokens(); },
  async revoke() { /* nothing */ },
  async listMessages() { return { items: [], cursor: null, done: true }; },
  async sendRaw() { return { id: `19${hex(14)}`, threadId: `19${hex(14)}` }; },
  async getBody() { return null; },
  async listEvents() { return { items: [], cursor: null, done: true }; },
};

beforeAll(async () => {
  for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
  w = await world(NOW.toISOString());
  ctx = w.owner;
  const s = await settingsRow(ctx);
  await update(ctx, 'MarketingSettings', s.Id as string, { QuietStartMinute: 0, QuietEndMinute: 0 }, SYS);
  ids.settings = s.Id as string;
  ids.domain = (await create(ctx, 'SendingDomain', {
    Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true,
    DnsRecords: [{ host: 'abc._domainkey.mail.example.com', type: 'CNAME', value: 'abc.dkim.amazonses.com', purpose: 'DKIM', ok: true }],
  }, SYS)).Id as string;
  ids.news = (await create(ctx, 'SubscriptionType', { Name: 'Tools news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
  setMailboxProvider(gmail);
  const state = new URL(await startConnect(ctx)).searchParams.get('state')!;
  ids.mailbox = (await finishConnect(ctx, { code: 'fixture-code', state })).Id as string;
});
afterAll(() => {
  setMailboxProvider(null);
  for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});
beforeEach(() => { fake = fakeProvider(); setEmailChannel(fake); });
afterEach(async () => {
  setEmailChannel(null);
  vi.unstubAllGlobals();
  delete process.env.ANTHROPIC_API_KEY;
  await w.handle.db.execute(sql`update "send" set "status" = 'Cancelled' where "status" = 'Queued'`);
});

describe('the tool list', () => {
  it('lists every contract tool once, with the contract kind, and spreads them into TOOLS', () => {
    const names = MARKETING_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const [kind, list] of Object.entries(EXPECTED)) {
      for (const name of list) expect(MARKETING_TOOLS.find((t) => t.name === name)?.kind, name).toBe(kind);
    }
    expect(names.sort()).toEqual(Object.values(EXPECTED).flat().sort());
    for (const name of names) expect(TOOLS.find((t) => t.name === name), name).toBeDefined();
  });

  it('only enroll_in_sequence is a write tool with humanWhen; it also has prepare', () => {
    expect(MARKETING_TOOLS.filter((t) => t.humanWhen).map((t) => t.name)).toEqual(['enroll_in_sequence']);
    for (const t of MARKETING_TOOLS) if (t.kind === 'human' || t.humanWhen) expect(t.prepare, t.name).toBeTypeOf('function');
  });

  it('descriptions say what to call first for ids, and name that a person must confirm for sends', () => {
    for (const name of ['schedule_broadcast', 'activate_sequence', 'resume_broadcast', 'enroll_in_sequence']) {
      expect(tool(name).description.toLowerCase(), name).toContain('confirm');
    }
    for (const t of MARKETING_TOOLS) expect(t.description.length, t.name).toBeGreaterThan(40);
    expect(tool('send_test_email').description.toLowerCase()).toContain('seed');
    expect(tool('sender_health').description.toLowerCase()).toContain('days');
    expect(tool('add_to_list').description).toMatch(/list_|create_list|search/i);
  });
});

describe('human tools wait for a confirm, change nothing, then run with the token', () => {
  it('schedule_broadcast', async () => {
    const id = await draftBroadcast();
    await confirmed('schedule_broadcast', { broadcastId: id }, () => get(ctx, 'Broadcast', id));
    expect(await status('broadcast', id)).toBe('Scheduled');
  });

  it('schedule_broadcast prepare is the broadcast summary: audience size and skips', async () => {
    const id = await draftBroadcast();
    const prepared = await run('schedule_broadcast', { broadcastId: id });
    expect(JSON.stringify(prepared.summary)).toMatch(/Audience: 1 contacts/);
  });

  it('activate_sequence', async () => {
    // Still a human step, now shown on a sales sequence (#42).
    const id = await draftSalesSequence();
    await confirmed('activate_sequence', { sequenceId: id }, () => get(ctx, 'Sequence', id));
    expect(await status('sequence', id)).toBe('Active');
    // A legacy marketing sequence with nobody in it is refused before any summary (the prepare dry-runs the change) and stays Draft.
    const legacy = await marketingSequence();
    expect(await retiredCode(run('activate_sequence', { sequenceId: legacy }))).toBe('MARKETING_SEQUENCES_RETIRED');
    expect(await status('sequence', legacy)).toBe('Draft');
  });

  it('resume_broadcast', async () => {
    const id = await draftBroadcast();
    await pauseBroadcast(ctx, id, 'hold');
    await confirmed('resume_broadcast', { broadcastId: id }, () => get(ctx, 'Broadcast', id));
    expect(await status('broadcast', id)).not.toBe('Paused');
  });

  it('exempt_from_frequency_cap', async () => {
    const id = await draftBroadcast();
    await confirmed('exempt_from_frequency_cap', { broadcastId: id, reason: 'Event reminder, time bound' }, () => get(ctx, 'Broadcast', id));
    expect((await get(ctx, 'Broadcast', id)).CapExempt).toBe(true);
  });

  it('lift_suppression', async () => {
    const c = await contact();
    await suppress(ctx, { address: c.email, reason: 'Manual' });
    const live = () => count('suppression', sql`lower("email_address") = ${c.email} and "lifted_at" is null`);
    await confirmed('lift_suppression', { address: c.email, note: 'Asked us to start again' }, live);
    expect(await live()).toBe(0);
  });

  it('record_opt_in', async () => {
    const c = await contact();
    const events = () => count('consent_event', sql`"email_address" = ${c.email}`);
    await confirmed('record_opt_in', { address: c.email, subscriptionTypeId: ids.news, wording: 'Said yes on the phone, 12 Nov' }, events);
    expect(await events()).toBe(1);
  });

  it('import_list_csv: prepare is a dry run', async () => {
    const listId = await list();
    n += 1;
    const csv = `Email,FirstName,LastName\nimp${n}a@example.test,Ada,One\nimp${n}b@example.test,Bo,Two\n`;
    const members = () => count('list_member', sql`"list_id" = ${listId}`);
    const done = await confirmed('import_list_csv', { listId, csv, consentWording: 'Signed up at the spring conference' }, members);
    expect(await members()).toBe(2);
    expect(JSON.stringify(done.confirmed)).toMatch(/2/);
  });

  it('enroll_in_sequence on a Marketing sequence always waits, whatever the threshold', async () => {
    // #42 (Q1): a marketing sequence takes nobody new, so the agent's request is refused before any summary, and nothing changes.
    // The equivalent rule that still applies (a sales enrolment above AgentSendThreshold waits for a person) is pinned in the
    // "enroll_in_sequence on a sales sequence" test below.
    await update(ctx, 'MarketingSettings', ids.settings!, { AgentSendThreshold: 50 }, SYS);
    const seq = await marketingSequence('Active');
    const c = await contact();
    const enrolments = () => count('enrollment', sql`"sequence_id" = ${seq}`);
    expect(await retiredCode(run('enroll_in_sequence', { sequenceId: seq, contactIds: [c.id] }))).toBe('MARKETING_SEQUENCES_RETIRED');
    expect(await enrolments()).toBe(0);
    await update(ctx, 'MarketingSettings', ids.settings!, { AgentSendThreshold: 0 }, SYS);
  });

  it('a wrong or reused token runs nothing', async () => {
    const id = await draftBroadcast();
    expect(await code(run('schedule_broadcast', { broadcastId: id, confirmation_token: 'nope' }))).toBe('CONFIRMATION_INVALID');
    expect(await status('broadcast', id)).toBe('Draft');
  });
});

describe('an agent drafts and builds without a confirm', () => {
  it('create_email, draft_email_with_ai into that email, then a segment', async () => {
    process.env.ANTHROPIC_API_KEY = KEY;
    const sent: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({
        id: 'msg_01XFDUDYJgAACzvnptvVoYEL', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify({ subject: 'A quieter quarter', blocks: [
          { type: 'heading', props: { text: 'Plan the quarter calmly', level: 1 } },
          { type: 'text', props: { html: '<p>Here is what we learned.</p>' } },
        ] }) }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const email = (await run('create_email', { name: 'Agent made', kind: 'Designed' })).result;
    expect(email.Name).toBe('Agent made');
    const drafted = await run('draft_email_with_ai', { brief: 'Quarterly planning tips', mode: 'draft', emailId: email.Id });
    expect(drafted.status).toBeUndefined(); // no confirm
    expect(drafted.result.subject).toBe('A quieter quarter');
    expect(sent).toHaveLength(1);
    const stored = await get(ctx, 'Email', email.Id as string);
    expect(JSON.stringify(stored.Document)).toContain('Plan the quarter calmly');
    n += 1;
    const seg = await run('create_segment', { name: `Agent segment ${n}`, rules: { field: 'LastName', op: 'eq', value: 'Nobody' } });
    expect(seg.status).toBeUndefined();
    expect(seg.result.Name).toBe(`Agent segment ${n}`);
    const found = await run('preview_segment', { rules: { field: 'LastName', op: 'eq', value: 'Nobody' } });
    expect(found.count).toBe(0);
  });

  it('draft_email_with_ai without emailId returns the draft and saves nothing', async () => {
    process.env.ANTHROPIC_API_KEY = KEY;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      content: [{ type: 'text', text: JSON.stringify({ subject: 'S', blocks: [{ type: 'text', props: { html: '<p>Hello</p>' } }] }) }],
    }), { status: 200 })));
    const before = await count('email');
    const r = await run('draft_email_with_ai', { brief: 'Say hello', mode: 'draft' });
    expect(r.result.document.root.length).toBeGreaterThan(0);
    expect(await count('email')).toBe(before);
  });

  it('without a key the tool says UNAVAILABLE', async () => {
    expect(await code(run('draft_email_with_ai', { brief: 'Say hello', mode: 'draft' }))).toBe('UNAVAILABLE');
  });
});

describe('enroll_in_sequence on a Sales sequence', () => {
  it('runs without a confirm at or below AgentSendThreshold, and waits above it', async () => {
    await update(ctx, 'MarketingSettings', ids.settings!, { AgentSendThreshold: 2 }, SYS);
    const seq = await salesSequence();
    const enrolments = () => count('enrollment', sql`"sequence_id" = ${seq}`);
    const [a, b, c] = [await contact(), await contact(), await contact()];
    const small = await run('enroll_in_sequence', { sequenceId: seq, contactIds: [a!.id, b!.id], mailboxConnectionId: ids.mailbox });
    expect(small.status).toBeUndefined();
    expect(small.result.enrolled).toBe(2);
    expect(await enrolments()).toBe(2);
    const [d, e, f] = [await contact(), await contact(), await contact()];
    const big = { sequenceId: seq, contactIds: [c!.id, d!.id, e!.id, f!.id], mailboxConnectionId: ids.mailbox };
    const prepared = await run('enroll_in_sequence', big);
    expect(prepared.status).toBe('confirmation_required');
    expect(JSON.stringify(prepared.summary)).toContain('4');
    expect(await enrolments()).toBe(2);
    const done = await run('enroll_in_sequence', { ...big, confirmation_token: prepared.confirmation_token });
    expect(done.status).toBe('done');
    expect(await enrolments()).toBe(6);
    await update(ctx, 'MarketingSettings', ids.settings!, { AgentSendThreshold: 0 }, SYS);
  });

  it('prepare names skips already known: a contact already in the sequence', async () => {
    await update(ctx, 'MarketingSettings', ids.settings!, { AgentSendThreshold: 0 }, SYS);
    const seq = await salesSequence();
    const [a, b] = [await contact(), await contact()];
    await run('enroll_in_sequence', { sequenceId: seq, contactIds: [a!.id], mailboxConnectionId: ids.mailbox }).then((p) =>
      run('enroll_in_sequence', { sequenceId: seq, contactIds: [a!.id], mailboxConnectionId: ids.mailbox, confirmation_token: p.confirmation_token }));
    const prepared = await run('enroll_in_sequence', { sequenceId: seq, contactIds: [a!.id, b!.id], mailboxConnectionId: ids.mailbox });
    expect(JSON.stringify(prepared.summary)).toContain('already_in_sequence');
  });
});

describe('no path to an unsubscribed or bounced address through the send tools', () => {
  it('schedule_broadcast to a segment with an unsubscribed and a bounced contact sends to neither', async () => {
    n += 1;
    const lastName = `Segmented${n}`;
    const [good, unsub, bounced] = [await contact({ LastName: lastName }), await contact({ LastName: lastName }), await contact({ LastName: lastName })];
    expect((await run('record_opt_out', { address: unsub!.email, wording: 'Replied STOP to the last email' })).result.Action).toBe('OptOut');
    await suppress(ctx, { address: bounced!.email, reason: 'HardBounce' });
    const seg = (await run('create_segment', { name: `Segmented ${n}`, rules: { field: 'LastName', op: 'eq', value: lastName } })).result;
    await refreshSegment(ctx, seg.Id as string, NOW);
    const { emailId } = await readyEmail();
    const b = (await run('create_broadcast', { name: `Segment send ${n}`, emailId, segmentId: seg.Id })).result;
    await run('update_broadcast', { broadcastId: b.Id, scheduledAt: NOW.toISOString() });
    const prepared = await run('schedule_broadcast', { broadcastId: b.Id });
    expect(prepared.status).toBe('confirmation_required');
    expect(prepared.summary.skips).toMatchObject({ suppressed_hard_bounce: 1 });
    expect(await run('schedule_broadcast', { broadcastId: b.Id, confirmation_token: prepared.confirmation_token })).toMatchObject({ status: 'done' });
    await snapshotBroadcast(ctx, b.Id as string, NOW);
    await dispatchDue(ctx, { now: NOW });
    const sends = await rows<{ contact_id: string; status: string; provider_message_id: string | null }>(w.handle.db, sql`
      select "contact_id", "status", "provider_message_id" from "send" where "broadcast_id" = ${b.Id as string}`);
    const of = (id: string) => sends.find((s) => s.contact_id === id);
    expect(of(good!.id)?.status).toBe('Sent');
    for (const blocked of [unsub!, bounced!]) {
      const s = of(blocked.id);
      expect(s?.status, blocked.email).not.toBe('Sent');
      expect(s?.provider_message_id ?? null).toBeNull();
    }
    expect(fake.accepted()).toHaveLength(1);
  });

  it('send_test_email blocks a non-seed address; suppress_address and record_opt_out need no confirm', async () => {
    const { emailId } = await readyEmail();
    const c = await contact();
    const r = await run('send_test_email', { emailId, to: [c.email] });
    expect(r.result.sent).toBe(0);
    expect(r.result.blocked[0].reason).toBe('not_seed_address');
    expect(fake.accepted()).toHaveLength(0);
    expect((await run('suppress_address', { address: c.email, note: 'Bounced by phone' })).result.Reason).toBe('Manual');
  });
});

describe('read tools', () => {
  it('describe_marketing returns settings, subscription types and domain status, and no secrets', async () => {
    process.env.ANTHROPIC_API_KEY = KEY;
    const d = await run('describe_marketing');
    expect(d.settings.FrequencyCapCount).toBe(4);
    expect(d.subscriptionTypes.map((t: Row) => t.Name)).toContain('Tools news');
    expect(d.sendingDomains.find((x: Row) => x.Name === 'mail.example.com').Status).toBe('Verified');
    const text = JSON.stringify(d);
    expect(text).not.toContain(KEY);
    expect(text).not.toMatch(/secret|password|api[_-]?key|token|ciphertext|DnsRecords/i);
  });

  it('list_emails and get_email return the email without version html bodies or secrets', async () => {
    const { emailId } = await readyEmail();
    const l = await run('list_emails', {});
    expect(JSON.stringify(l)).toContain(emailId);
    const g = await run('get_email', { id: emailId });
    expect(g.Id).toBe(emailId);
    expect(JSON.stringify([l, g])).not.toMatch(/secret|password|ciphertext/i);
  });

  it('recipient_outcome explains why a contact did not get the message', async () => {
    const c = await contact();
    await run('record_opt_out', { address: c.email, wording: 'Asked by phone' });
    const { emailId } = await readyEmail();
    const l = await list([c.id]);
    const b = await createBroadcast(ctx, { name: `Outcome ${n}`, emailId, listId: l });
    await run('update_broadcast', { broadcastId: b.Id, scheduledAt: NOW.toISOString() });
    await run('schedule_broadcast', { broadcastId: b.Id }).then((p) => run('schedule_broadcast', { broadcastId: b.Id, confirmation_token: p.confirmation_token }));
    await snapshotBroadcast(ctx, b.Id as string, NOW);
    const out = await run('recipient_outcome', { broadcastId: b.Id, contactId: c.id });
    expect(out.outcomes).toHaveLength(1);
    expect(out.outcomes[0].Status).toBe('Blocked');
    expect(out.outcomes[0].Reason).toMatch(/unsubscrib|opted out/i);
  });

  it('sender_health, campaign_calendar and the reports answer for known ids', async () => {
    expect(await run('sender_health', { domainId: ids.domain, days: 7 })).toBeInstanceOf(Array);
    expect(await run('campaign_calendar', { from: '2026-11-01', to: '2026-11-30' })).toBeInstanceOf(Array);
    const id = await draftBroadcast();
    expect((await run('broadcast_report', { broadcastId: id })).totals).toBeDefined();
    const seq = await salesSequence(); // #42: any sequence kind; new ones are sales
    expect((await run('sequence_report', { sequenceId: seq })).steps).toBeInstanceOf(Array);
  });
});
