/**
 * Acceptance check 3 (package 2.16): no path to a suppressed address. An unsubscribed address and a hard-bounced
 * address are blocked on every path: broadcast, marketing sequence, sales sequence, test send, operational send
 * (bounced), each MCP send tool after its confirm, and generic REST and create_record writes to Send, Broadcast and
 * Sequence. A control contact on each path proves the path itself delivers. A static test asserts deliver() is the only
 * caller of a provider.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleRest } from '../../src/api/rest';
import { rows, type Row } from '../../src/db/client';
import { setMailboxProvider } from '../../src/integrations/mailbox';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { createBroadcast, pauseBroadcast, scheduleBroadcast, snapshotBroadcast, updateBroadcast } from '../../src/marketing/broadcast';
import { recordConsent, suppress } from '../../src/marketing/consent';
import { dispatchDue } from '../../src/marketing/dispatch';
import { addToList } from '../../src/marketing/lists';
import { sendOperational, sendTest } from '../../src/marketing/preview';
import { activateSequence, createSequence, enroll, saveStep, tickSequences } from '../../src/marketing/sequences';
import { MARKETING_TOOLS } from '../../src/mcp/marketing-tools';
import { runTool, TOOLS } from '../../src/mcp/tools';
import { createApiKey } from '../../src/platform/api-keys';
import type { Ctx } from '../../src/platform/context';
import { create, update } from '../../src/platform/records';
import { at, code, contact, gm, gmailTo, MIN, NOW, readyEmail, restoreEnv, sesTo, setEnv, setup, SYS, tableHashes, type Kit } from './kit';
import { seedLegacyMarketingSequence } from '../helpers';

let k: Kit;
let mcp: Ctx;
const fake = fakeProvider();
let unsub: { id: string; email: string };
let bounced: { id: string; email: string };
let n = 0;
const H1 = 2 * 60 * MIN;
const H2 = 6 * 60 * MIN;

const tool = (name: string) => [...MARKETING_TOOLS, ...TOOLS].find((t) => t.name === name)!;
const run = (name: string, args: Record<string, unknown>): Promise<any> => runTool(mcp, tool(name), args);
/** Prepare, then confirm with the token, as a person would after reading the summary. */
async function confirmed(name: string, args: Record<string, unknown>): Promise<any> {
  const p = await run(name, args);
  expect(p.status, name).toBe('confirmation_required');
  const done = await run(name, { ...args, confirmation_token: p.confirmation_token });
  expect(done.status, name).toBe('done');
  return done;
}
const tickAt = (t: Date) => { gm.clock = t; return tickSequences({ ...k.ctx, now: t }, { now: t }); };
async function listOf(contactIds: string[]): Promise<string> {
  const l = await create(k.ctx, 'List', { Name: `No-path list ${++n}`, Kind: 'Static' }, SYS);
  await addToList(k.ctx, l.Id as string, contactIds);
  return l.Id as string;
}
async function sendsTo(contactId: string, where = sql`true`): Promise<Row[]> {
  return rows<Row>(k.w.handle.db, sql`select * from "send" where "contact_id" = ${contactId} and ${where}`);
}
/** Neither provider accepted anything for the two addresses, and no Send to them ever left Queued or Blocked for the provider. */
async function nothingReachedThem(): Promise<void> {
  for (const bad of [unsub, bounced]) {
    expect(sesTo(fake.accepted(), bad.email), bad.email).toEqual([]);
    expect(gmailTo(bad.email), bad.email).toEqual([]);
    const leaked = await sendsTo(bad.id, sql`("status" in ('Sending', 'Sent', 'Unknown') or "provider_message_id" is not null)`);
    expect(leaked, bad.email).toEqual([]);
  }
}
/** #42 (Q1): a marketing sequence from before Phase 7 (new ones are refused), seeded with these contacts already in it. */
async function marketingSequence(emailId: string, activate: boolean, contactIds: string[] = []): Promise<string> {
  return (await seedLegacyMarketingSequence(k.ctx, { name: `No-path nurture ${++n}`, subscriptionTypeId: k.ids.news, status: activate ? 'Active' : 'Draft',
    steps: [{ stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, emailId }], enrolments: contactIds.map((contactId) => ({ contactId, enrolledAt: NOW })) })).sequenceId;
}
/** A Draft sales sequence: a target for the generic-write attempts (#42: any kind; new ones are sales). */
async function draftSalesSequence(): Promise<string> {
  const s = await createSequence(k.ctx, { name: `No-path draft ${++n}`, kind: 'Sales' });
  await saveStep(k.ctx, s.Id as string, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, subject: 'Quick question', body: 'Hi {{ contact.FirstName }}' });
  return s.Id as string;
}
const retiredCode = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string; details?: { code?: string } }) => e.details?.code ?? e.code ?? String(e));
async function salesSequence(): Promise<string> {
  const s = await createSequence(k.ctx, { name: `No-path outbound ${++n}`, kind: 'Sales' });
  await saveStep(k.ctx, s.Id as string, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, subject: 'Quick question', body: 'Hi {{ contact.FirstName }}' });
  await activateSequence(k.ctx, s.Id as string);
  return s.Id as string;
}

beforeAll(async () => {
  setEnv();
  k = await setup({ mailbox: true });
  setEmailChannel(fake);
  mcp = await k.w.as('owner@example.test', 'MCP');
  unsub = await contact(k.ctx, { FirstName: 'Una' }, 'prospect.example');
  bounced = await contact(k.ctx, { FirstName: 'Bo' }, 'prospect.example');
  await recordConsent(k.ctx, { address: unsub.email, action: 'OptOut', source: 'Manual', wording: 'Asked us to stop all marketing email.' });
  await suppress(k.ctx, { address: bounced.email, reason: 'HardBounce', note: 'smtp 550 user unknown' });
});
afterAll(() => { setEmailChannel(null); setMailboxProvider(null); restoreEnv(); });

describe('every send path blocks the unsubscribed and the bounced address', () => {
  it('broadcast', async () => {
    const good = await contact(k.ctx);
    const { emailId } = await readyEmail(k.ctx, k.ids.news);
    const b = await createBroadcast(k.ctx, { name: `No-path broadcast ${++n}`, emailId, listId: await listOf([good.id, unsub.id, bounced.id]) });
    await updateBroadcast(k.ctx, b.Id as string, { scheduledAt: NOW.toISOString() });
    await scheduleBroadcast(k.ctx, b.Id as string);
    await snapshotBroadcast(k.ctx, b.Id as string, NOW);
    await dispatchDue(k.ctx, { now: NOW });
    expect((await sendsTo(good.id))[0]!.status).toBe('Sent');
    expect((await sendsTo(unsub.id, sql`"broadcast_id" = ${b.Id}`))[0]!.block_reason).toBe('unsubscribed_all');
    expect((await sendsTo(bounced.id, sql`"broadcast_id" = ${b.Id}`))[0]!.block_reason).toBe('suppressed_hard_bounce');
    await nothingReachedThem();
  });

  it('marketing sequence (retired, P8.6): a stray live enrolment sends nothing to anyone', async () => {
    const good = await contact(k.ctx);
    const { emailId } = await readyEmail(k.ctx, k.ids.news);
    // P8.6: the engine has no marketing branch; live marketing enrolments (none in production) are ended, never sent.
    await marketingSequence(emailId, true, [good.id, unsub.id, bounced.id]);
    for (const m of [0, 10, 20]) await tickAt(at(m * MIN));
    expect(sesTo(fake.accepted(), good.email)).toHaveLength(0);
    expect(await sendsTo(good.id)).toEqual([]);
    await nothingReachedThem();
  });

  it('sales sequence (Gmail)', async () => {
    const good = await contact(k.ctx, {}, 'prospect.example');
    const id = await salesSequence();
    await enroll(k.ctx, { sequenceId: id, contactIds: [good.id, unsub.id, bounced.id], mailboxConnectionId: k.ids.mailbox, now: at(H1) });
    for (const m of [0, 10, 20]) await tickAt(at(H1 + m * MIN));
    expect(gmailTo(good.email)).toHaveLength(1);
    await nothingReachedThem();
  });

  it('test send: the bounced address on the seed list is blocked; the unsubscribed one is not a seed', async () => {
    // Contract gate table: a test send skips consent but not suppression, and goes only to seed addresses.
    const seed = `seed.${++n}@ops-seeds.test`;
    await update(k.ctx, 'MarketingSettings', k.ids.settings!, { SeedList: [seed, bounced.email] }, SYS);
    const { emailId } = await readyEmail(k.ctx, k.ids.news);
    const r = await sendTest(k.ctx, { emailId, to: [seed, bounced.email, unsub.email] });
    expect(r.sent).toBe(1);
    expect(r.blocked).toEqual(expect.arrayContaining([{ to: bounced.email, reason: 'suppressed_hard_bounce' }, { to: unsub.email, reason: 'not_seed_address' }]));
    expect(sesTo(fake.accepted(), seed)).toHaveLength(1);
    await nothingReachedThem();
  });

  it('operational send to the bounced address', async () => {
    const good = await contact(k.ctx);
    const { emailId } = await readyEmail(k.ctx, k.ids.news, 'Operational');
    const ok = await sendOperational(k.ctx, { emailId, contactId: good.id, recordType: 'Deal', recordId: `deal_ok_${++n}` });
    expect(ok.Status).toBe('Sent');
    const no = await sendOperational(k.ctx, { emailId, contactId: bounced.id, recordType: 'Deal', recordId: `deal_bounced_${++n}` });
    expect([no.Status, no.BlockReason]).toEqual(['Blocked', 'suppressed_hard_bounce']);
    await nothingReachedThem();
  });
});


describe('each MCP send tool, after the person confirms, still cannot reach them', () => {
  it('schedule_broadcast', async () => {
    const good = await contact(k.ctx);
    const { emailId } = await readyEmail(k.ctx, k.ids.news);
    const b = (await run('create_broadcast', { name: `MCP broadcast ${++n}`, emailId, listId: await listOf([good.id, unsub.id, bounced.id]) })).result;
    await run('update_broadcast', { broadcastId: b.Id, scheduledAt: at(H2).toISOString() });
    await confirmed('schedule_broadcast', { broadcastId: b.Id });
    await snapshotBroadcast(k.ctx, b.Id as string, at(H2));
    await dispatchDue(k.ctx, { now: at(H2) });
    expect((await sendsTo(good.id))[0]!.status).toBe('Sent');
    await nothingReachedThem();
  });

  it('resume_broadcast', async () => {
    const good = await contact(k.ctx);
    const { emailId } = await readyEmail(k.ctx, k.ids.news);
    const b = await createBroadcast(k.ctx, { name: `MCP resume ${++n}`, emailId, listId: await listOf([good.id, unsub.id, bounced.id]) });
    const id = b.Id as string;
    await updateBroadcast(k.ctx, id, { scheduledAt: at(H2).toISOString() });
    await scheduleBroadcast(k.ctx, id);
    await pauseBroadcast(k.ctx, id, 'Hold for a check');
    // While paused, the people opt out or bounce has already happened; resuming must not override it.
    await confirmed('resume_broadcast', { broadcastId: id });
    await snapshotBroadcast(k.ctx, id, at(H2));
    await dispatchDue(k.ctx, { now: at(H2 + MIN) });
    expect((await sendsTo(good.id))[0]!.status).toBe('Sent');
    await nothingReachedThem();
  });

  it('activate_sequence then enroll_in_sequence (Marketing: always confirmed)', async () => {
    const good = await contact(k.ctx);
    const { emailId } = await readyEmail(k.ctx, k.ids.news);
    // #42 (Q1): an agent can no longer switch on or fill a marketing sequence; both are refused and nothing is sent to anyone.
    // The confirmed agent path that remains (sales, above AgentSendThreshold) is the next test.
    const id = await marketingSequence(emailId, false);
    expect(await retiredCode(run('activate_sequence', { sequenceId: id }))).toBe('MARKETING_SEQUENCES_RETIRED');
    await update(k.ctx, 'Sequence', id, { Status: 'Active' }, SYS); // even if it were Active
    expect(await retiredCode(run('enroll_in_sequence', { sequenceId: id, contactIds: [good.id, unsub.id, bounced.id] }))).toBe('MARKETING_SEQUENCES_RETIRED');
    for (const m of [0, 10, 20]) await tickAt(at(H2 + 2 * H1 + m * MIN));
    expect(sesTo(fake.accepted(), good.email)).toHaveLength(0);
    await nothingReachedThem();
  });

  it('enroll_in_sequence (Sales, above AgentSendThreshold)', async () => {
    await update(k.ctx, 'MarketingSettings', k.ids.settings!, { AgentSendThreshold: 1 }, SYS);
    const good = await contact(k.ctx, {}, 'prospect.example');
    const id = await salesSequence();
    await confirmed('enroll_in_sequence', { sequenceId: id, contactIds: [good.id, unsub.id, bounced.id], mailboxConnectionId: k.ids.mailbox });
    for (const m of [0, 10, 20]) await tickAt(at(4 * H2 + m * MIN));
    expect(gmailTo(good.email)).toHaveLength(1);
    await nothingReachedThem();
  });

  it('send_test_email', async () => {
    const { emailId } = await readyEmail(k.ctx, k.ids.news);
    const r = (await run('send_test_email', { emailId, to: [bounced.email, unsub.email] })).result;
    expect(r.sent).toBe(0);
    expect(r.blocked.map((x: { reason: string }) => x.reason).sort()).toEqual(['not_seed_address', 'suppressed_hard_bounce']);
    await nothingReachedThem();
  });
});

describe('generic writes cannot create or change a send, a broadcast or a sequence', () => {
  const GUARDED = ['send', 'broadcast', 'sequence', 'sequence_step', 'enrollment'];

  it('REST with an API key: POST, PUT and PATCH are refused and change nothing', async () => {
    const { secret } = await createApiKey(k.ctx, { name: 'Acceptance key' });
    const { emailId, versionId } = await readyEmail(k.ctx, k.ids.news);
    const draft = await createBroadcast(k.ctx, { name: `REST target ${++n}`, emailId, listId: await listOf([bounced.id]) });
    const seq = await draftSalesSequence();
    let ip = 0;
    const rest = async (method: string, object: string, body: unknown, id?: string) => {
      const res = await handleRest(new Request(`http://localhost/api/v1/${object}${id ? `/${id}` : ''}`, {
        method, body: JSON.stringify(body), headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', 'x-forwarded-for': `10.9.0.${++ip}` },
      }), { object, ...(id ? { id } : {}) }, { db: k.w.handle.db, now: NOW });
      return { status: res.status, body: (await res.json()) as { ok: boolean; error?: { code: string } } };
    };
    const before = await tableHashes(k.w.handle.db, GUARDED);
    const sendValues = { ContactId: bounced.id, ToAddress: bounced.email, Origin: 'Broadcast', EmailId: emailId, EmailVersionId: versionId, Class: 'Marketing',
      Channel: 'Ses', Status: 'Queued', ScheduledFor: NOW.toISOString(), DedupeKey: `rest:${bounced.id}` };
    const attempts: [string, string, unknown, string?][] = [
      ['POST', 'Send', sendValues], ['PUT', 'Send', { keyFields: ['DedupeKey'], values: sendValues }],
      ['POST', 'Broadcast', { Name: 'REST broadcast', EmailId: emailId, ListId: draft.ListId, Status: 'Scheduled' }],
      ['PATCH', 'Broadcast', { Status: 'Scheduled', CapExempt: true }, draft.Id as string],
      ['POST', 'Sequence', { Name: 'REST sequence', Kind: 'Marketing', Status: 'Active' }],
      ['PATCH', 'Sequence', { Status: 'Active' }, seq],
      ['POST', 'Enrollment', { SequenceId: seq, ContactId: bounced.id, Kind: 'Marketing', Status: 'Active', StepNumber: 1, EnrolledAt: NOW.toISOString() }],
    ];
    for (const [method, object, body, id] of attempts) {
      const r = await rest(method, object, body, id);
      expect(r.body.ok, `${method} ${object}`).toBe(false);
      expect(r.body.error!.code, `${method} ${object}`).toBe('UNSUPPORTED');
    }
    expect(await tableHashes(k.w.handle.db, GUARDED)).toEqual(before);
  });

  it('MCP create_record and update_record are refused and change nothing', async () => {
    const { emailId, versionId } = await readyEmail(k.ctx, k.ids.news);
    const draft = await createBroadcast(k.ctx, { name: `MCP target ${++n}`, emailId, listId: await listOf([bounced.id]) });
    const seq = await draftSalesSequence();
    const before = await tableHashes(k.w.handle.db, GUARDED);
    const attempts: [string, Record<string, unknown>][] = [
      ['create_record', { object: 'Send', values: { ContactId: unsub.id, ToAddress: unsub.email, Origin: 'Broadcast', EmailId: emailId, EmailVersionId: versionId,
        Class: 'Marketing', Channel: 'Ses', Status: 'Queued', DedupeKey: `mcp:${unsub.id}` } }],
      ['create_record', { object: 'Broadcast', values: { Name: 'MCP broadcast', EmailId: emailId, ListId: draft.ListId } }],
      ['create_record', { object: 'Sequence', values: { Name: 'MCP sequence', Kind: 'Sales' } }],
      ['update_record', { object: 'Broadcast', record: draft.Id, values: { Status: 'Scheduled' } }],
      ['update_record', { object: 'Sequence', record: seq, values: { Status: 'Active' } }],
    ];
    for (const [name, args] of attempts) expect(await code(run(name, args)), `${name} ${String(args.object)}`).toBe('UNSUPPORTED');
    expect(await tableHashes(k.w.handle.db, GUARDED)).toEqual(before);
    await nothingReachedThem();
  });
});

describe('deliver() is the only path to a provider', () => {
  const root = join(__dirname, '..', '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name)) files.push(relative(root, p).replace(/\\/g, '/'));
    }
  };
  walk(join(root, 'src'));
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const callers = (re: RegExp) => files.filter((f) => re.test(strip(readFileSync(join(root, f), 'utf8')))).sort();

  /** The callers of a channel's send: EmailChannel.send in channel.ts (deliver), TextChannel.send in text.ts (deliverText). */
  const SEND_CALLERS = ['src/integrations/outbound/channel.ts', 'src/integrations/outbound/text.ts'];
  /**
   * Channel implementations, each with the exported factory that builds it: they define send(msg) and talk to their provider;
   * none calls another channel's send. The mailbox channel (P8.1: Gmail and Microsoft) is mailboxChannel in mailbox/send.ts.
   */
  const IMPLEMENTATION_EXPORTS: Record<string, string> = {
    'src/integrations/ses/fake.ts': 'fakeProvider', 'src/integrations/ses/index.ts': 'sesChannel',
    'src/integrations/mailbox/send.ts': 'mailboxChannel',
    'src/integrations/twilio/fake.ts': 'fakeTextProvider', 'src/integrations/twilio/index.ts': 'twilioChannel',
  };
  const IMPLEMENTATIONS = Object.keys(IMPLEMENTATION_EXPORTS);
  /** The mailbox channel is the only caller of a mailbox provider's sendRaw (Gmail) and sendMessage (Microsoft Graph). */
  const PROVIDER_SEND_CALLERS = ['src/integrations/mailbox/send.ts'];

  it('only src/integrations/outbound/channel.ts and text.ts call .send( on a channel', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(callers(/\.send\s*\(|\[\s*['"]send['"]\s*\]\s*\(/)).toEqual(SEND_CALLERS);
  });

  it('the listed implementations are the only files that define an EmailChannel send', () => {
    const defines = callers(/\b(async\s+)?send\s*\(\s*msg\b|\bsend:\s*async\b/);
    // channel.ts and text.ts declare the interfaces (send(msg: OutboundMessage), send(msg: OutboundText)); the rest implement them.
    expect(defines).toEqual([...IMPLEMENTATIONS, ...SEND_CALLERS].sort());
    for (const [file, factory] of Object.entries(IMPLEMENTATION_EXPORTS)) {
      expect(strip(readFileSync(join(root, file), 'utf8')), `${file} exports ${factory}`).toMatch(new RegExp(`\\bexport\\s+function\\s+${factory}\\s*\\(`));
    }
    // gmailChannel is only the Phase 2 name of the same function.
    expect(strip(readFileSync(join(root, 'src/integrations/mailbox/send.ts'), 'utf8'))).toMatch(/\bexport\s+const\s+gmailChannel\s*=\s*mailboxChannel\s*;/);
  });

  it("only the mailbox channel calls a mailbox provider's sendRaw or sendMessage (non-null assertion included)", () => {
    expect(callers(/\.sendRaw\s*!?\s*\(/)).toEqual(PROVIDER_SEND_CALLERS);
    expect(callers(/\.sendMessage\s*!?\s*\(/)).toEqual(PROVIDER_SEND_CALLERS);
  });

  it('deliver is called only by the gated senders: dispatch, preview (test and operational) and sequences', () => {
    const importers = files.filter((f) => /from ['"][./]*(integrations\/)?outbound(\/channel)?['"]/.test(readFileSync(join(root, f), 'utf8')) && /\bdeliver\s*\(/.test(strip(readFileSync(join(root, f), 'utf8'))));
    expect(importers.sort()).toEqual(['src/marketing/dispatch.ts', 'src/marketing/preview.ts', 'src/marketing/sequences.ts']);
  });

  it('deliverText is called only by dispatch (today: by nothing else)', () => {
    const textCallers = callers(/\bdeliverText\s*\(/).filter((f) => f !== 'src/integrations/outbound/text.ts');
    for (const f of textCallers) expect(['src/marketing/dispatch.ts'], f).toContain(f);
  });
});
