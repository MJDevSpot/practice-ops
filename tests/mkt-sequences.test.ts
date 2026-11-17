/** Package 2.8: the sequence engine. Enrolment, tick, exits, reply detection and poll, pause, restart, A/B, pacing, mailbox cap. */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { logActivity } from '../src/crm/activity';
import { finishConnect, setMailboxProvider, startConnect, type MailboxProvider, type MailMessage, type Tokens } from '../src/integrations/mailbox';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import {
  activateSequence, assignVariant, createSequence, enroll, exitEnrollment, onCrmSignal, pauseEnrollment, pauseSequence, restartFromStep, saveStep,
  tickSequences,
} from '../src/marketing/sequences';
import { noteReplies } from '../src/marketing/events';
import type { StepInput } from '../src/marketing/types';
import type { Ctx } from '../src/platform/context';
import { tick as runJobs } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { grantPermission } from '../src/domain/access';
import { addUser, seedLegacyMarketingSequence, world, type LegacyStep, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z'); // Thursday 09:00 in Chicago
const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const SYS = { system: true } as const;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const SANDBOX = 'sandbox@example.test';
const SEND_SCOPE = 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly '
  + 'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/gmail.send';

const ENV: Record<string, string> = {
  GOOGLE_OAUTH_CLIENT_ID: 'fixture-client.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-client-secret',
  OPS_BASE_URL: 'https://ops.example.test', VERCEL_ENV: 'preview', MKT_SANDBOX_INBOX: SANDBOX,
};
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; } });
afterEach(() => { for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

// ── Gmail fake through the mailbox seam: realistic token and id sizes, a mailbox that sync reads incrementally ───
const hex = (n: number) => randomBytes(n).toString('hex').slice(0, n);
const tokens = (): Tokens => ({
  accessToken: `ya29.a0AfB_byC${hex(8)}${'x7Kq2Lm9'.repeat(30)}`, refreshToken: `1//0g${hex(4)}${'Zr8Tn3Wq'.repeat(14)}`,
  expiresAt: '2030-01-01T00:00:00.000Z', scope: SEND_SCOPE,
});
interface SentMail { id: string; threadId: string; to: string; subject: string; inReplyTo: string | null; text: string; mailbox: string }
/** `crash` (P8.6, the at-most-once tests): when it returns true, Gmail accepts the message and the connection then fails. */
const gm = { email: 'seller@acme-sales.test', clock: NOW, mail: [] as MailMessage[], sent: [] as SentMail[], lists: 0, crash: null as null | (() => boolean) };
function headersOf(raw: string): { headers: Record<string, string>; body: string } {
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  const cut = text.indexOf('\r\n\r\n');
  const headers: Record<string, string> = {};
  for (const line of text.slice(0, cut).replace(/\r\n[ \t]+/g, ' ').split('\r\n')) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
  }
  return { headers, body: text.slice(cut + 4) };
}
/** The decoded text/plain part of a raw message (Gmail parts are base64). */
function plainOf(raw: string): string {
  const { headers, body } = headersOf(raw);
  const decode = (h: Record<string, string>, b: string) => (/base64/i.test(h['content-transfer-encoding'] ?? '') ? Buffer.from(b.replace(/\s+/g, ''), 'base64').toString('utf8') : b);
  const boundary = /boundary="([^"]+)"/.exec(headers['content-type'] ?? '')?.[1];
  if (!boundary) return decode(headers, body);
  for (const part of body.split(`--${boundary}`)) {
    const cut = part.indexOf('\r\n\r\n');
    if (cut < 0) continue;
    const h: Record<string, string> = {};
    for (const line of part.slice(0, cut).trim().split('\r\n')) { const i = line.indexOf(':'); if (i > 0) h[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim(); }
    if (/text\/plain/i.test(h['content-type'] ?? '')) return decode(h, part.slice(cut + 4));
  }
  return '';
}
const gmail: MailboxProvider = {
  name: 'Google',
  authUrl: (state) => `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}`,
  async exchangeCode() { return { ...tokens(), email: gm.email }; },
  async refresh() { return tokens(); },
  async revoke() { /* nothing */ },
  async listMessages(_t, cursor) {
    gm.lists++;
    const from = Number(cursor ?? 0);
    return { items: gm.mail.slice(from), cursor: String(gm.mail.length), done: true };
  },
  async sendRaw(_t, raw, threadId) {
    const { headers } = headersOf(raw);
    const id = `19${hex(14)}`;
    const thread = threadId ?? `19${hex(14)}`;
    const subject = headers.subject ?? '';
    const to = /^\[sandbox: ([^\]]+)\]/.exec(subject)?.[1] ?? headers.to ?? '';
    const from = /<([^>]+)>/.exec(headers.from ?? '')?.[1] ?? headers.from ?? '';
    gm.sent.push({ id, threadId: thread, to, subject, inReplyTo: headers['in-reply-to'] ?? null, text: plainOf(raw), mailbox: from });
    // Gmail lists the sent message in the mailbox, with the recipient as the original address (the sandbox only rewrote the copy we see).
    gm.mail.push({ id, threadId: thread, messageId: `<CAF${hex(24)}@mail.gmail.com>`, labels: ['SENT'], from, to: [to], cc: [], subject, snippet: '', date: gm.clock.toISOString() });
    if (gm.crash?.()) throw new Error('socket hang up (after the provider accepted)');
    return { id, threadId: thread };
  },
  async getBody() { return null; },
  async listEvents() { return { items: [], cursor: null, done: true }; },
};
/** An inbound reply from the contact on a thread, as Gmail would list it. */
function reply(from: string, threadId: string, when: Date) {
  gm.mail.push({
    id: `19${hex(14)}`, threadId, messageId: `<CAK${hex(24)}@mail.gmail.com>`, labels: ['INBOX', 'UNREAD'], from: `Prospect <${from}>`, to: [gm.email], cc: [],
    subject: 'Re: Quick question', snippet: 'Thanks, happy to talk next week.', date: when.toISOString(),
  });
}

const ses = fakeProvider();
let w: World;
let ctx: Ctx;
const ids = {} as Record<string, string>;
let n = 0;

async function connect(email: string): Promise<string> {
  gm.email = email;
  const state = new URL(await startConnect(ctx)).searchParams.get('state')!;
  return (await finishConnect(ctx, { code: 'fixture-code', state })).Id as string;
}
async function contact(extra: Row = {}): Promise<{ id: string; email: string }> {
  n += 1;
  const email = `prospect${n}@prospect.example`;
  const c = await create(ctx, 'Contact', { FirstName: `Dana${n}`, LastName: 'Prospect', Email: email, ...extra }, SYS);
  return { id: c.Id as string, email };
}
async function sequence(name: string, kind: 'Marketing' | 'Sales', steps: StepInput[], extra: Row = {}): Promise<string> {
  // #42 (Q1): Marketing sequences can no longer be created; one from before the phase is seeded as the database holds it.
  if (kind === 'Marketing') return (await legacy(name, steps, [], NOW, extra)).sequenceId;
  const s = await createSequence(ctx, { name, kind });
  for (const st of steps) await saveStep(ctx, s.Id as string, st);
  if (Object.keys(extra).length) await update(ctx, 'Sequence', s.Id as string, extra, SYS);
  await activateSequence(ctx, s.Id as string);
  return s.Id as string;
}
/** #42 (Q1, leave to finish): a Marketing sequence from before Phase 7 with these contacts already in it, enrolled at `now`. */
const legacy = (name: string, steps: StepInput[], contactIds: string[], now: Date, extra: Row = {}) => seedLegacyMarketingSequence(ctx, {
  name, steps: steps as LegacyStep[], subscriptionTypeId: ids.news, extra, enrolments: contactIds.map((contactId) => ({ contactId, enrolledAt: now })) });
const retiredCode = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e.details?.code as string | undefined) ?? e.code ?? String(e));
const auto = (stepNumber: number, delayMinutes: number, body: string, subject?: string): StepInput =>
  ({ stepNumber, type: 'AutoEmail', delayMinutes, body, ...(subject ? { subject } : {}) });
const tick = (t: Date) => tickSequences({ ...ctx, now: t }, { now: t });
const enrolment = async (contactId: string, sequenceId: string) =>
  (await rows<Row>(w.handle.db, sql`select * from "enrollment" where "contact_id" = ${contactId} and "sequence_id" = ${sequenceId} order by "enrolled_at" desc limit 1`))[0]!;
const sendsOf = (enrollmentId: string) =>
  rows<Row>(w.handle.db, sql`select * from "send" where "enrollment_id" = ${enrollmentId} order by "created_date", "step_number"`);
const tasksFor = (contactId: string) => rows<Row>(w.handle.db, sql`select a.* from "activity" a join "activity_link" l on l."activity_id" = a."id"
  where l."target_type" = 'Contact' and l."target_id" = ${contactId} and a."type" = 'Task' and not a."is_deleted" order by a."created_date", a."id"`);
const gmailTo = (email: string) => gm.sent.filter((s) => s.to === email);
const audits = (sequenceId: string, action: string) =>
  rows<Row>(w.handle.db, sql`select * from "audit_event" where "record_id" = ${sequenceId} and "action" = ${action}`);

beforeAll(async () => {
  for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
  w = await world(NOW.toISOString());
  ctx = w.owner;
  setEmailChannel(ses);
  setMailboxProvider(gmail);
  ids.mbx = await connect('seller@acme-sales.test');
  ids.mbx2 = await connect('seller2@acme-sales.test');
  gm.email = 'seller@acme-sales.test';
  ids.domain = (await create(ctx, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS)).Id as string;
  ids.news = (await create(ctx, 'SubscriptionType', { Name: 'Seq news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
  ids.email = (await create(ctx, 'Email', { Name: 'Nurture one', Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: ids.news, Subject: 'Welcome {{ contact.FirstName }}' }, SYS)).Id as string;
  const v = await create(ctx, 'EmailVersion', {
    Name: 'Nurture one v1', EmailId: ids.email, VersionNumber: 1, Document: { version: 1, root: [], blocks: {} }, Subject: 'Welcome {{ contact.FirstName }}',
    Html: '<p>Hello {{ contact.FirstName }}</p><p><a href="{{ links.unsubscribe }}">Unsubscribe</a></p>', Text: 'Hello {{ contact.FirstName }}',
  }, SYS);
  await update(ctx, 'Email', ids.email, { CurrentVersionId: v.Id, Status: 'Ready' }, SYS);
  for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});
afterAll(() => { setEmailChannel(null); setMailboxProvider(null); });

describe('permissions and editing', () => {
  it('marketing sequences need marketing.edit to create and marketing.send to activate; sales need marketing.salesSequences', async () => {
    const { ctx: contributor } = await addUser(w, 'Cora', 'Contributor');
    expect(await code(createSequence(contributor, { name: 'Nope', kind: 'Marketing' }))).toBe('PERMISSION_DENIED');
    expect(await code(createSequence(contributor, { name: 'Nope sales', kind: 'Sales' }))).toBe('PERMISSION_DENIED');
    const { ctx: marketer } = await addUser(w, 'Mara', 'Marketing');
    const s = await createSequence(marketer, { name: 'Mara sales', kind: 'Sales' });
    expect(s.Kind).toBe('Sales');
    expect(s.Status).toBe('Draft');
  });

  it('a sales sender may enrol only from their own connected mailbox', async () => {
    const { ctx: marketer } = await addUser(w, 'Sid', 'Marketing');
    const s = await createSequence(marketer, { name: 'Sid outbound', kind: 'Sales' });
    await saveStep(marketer, s.Id as string, auto(1, 0, 'Hi'));
    await activateSequence(marketer, s.Id as string);
    const c = await contact();
    expect(await code(enroll(marketer, { sequenceId: s.Id as string, contactIds: [c.id], mailboxConnectionId: ids.mbx }))).toBe('NOT_FOUND');
  });

  it('editing a step is refused while the sequence is Active and allowed when Paused', async () => {
    const id = await sequence('Edit guard', 'Sales', [auto(1, 0, 'Hi {{ contact.FirstName }}')]);
    const e = await code(saveStep(ctx, id, auto(1, 0, 'Changed')));
    expect(e).toBe('VALIDATION');
    await expect(saveStep(ctx, id, auto(1, 0, 'Changed'))).rejects.toThrow('Pause the sequence to edit it');
    await pauseSequence(ctx, id);
    expect((await saveStep(ctx, id, auto(1, 0, 'Changed'))).Body).toBe('Changed');
    expect((await audits(id, 'Pause')).length).toBe(1);
  });

  it('an edited step affects only people who reach it later', async () => {
    const id = await sequence('Edit later', 'Sales', [auto(1, 0, 'First touch', 'Quick question'), auto(2, 60, 'Old follow-up')]);
    const early = await contact();
    await enroll(ctx, { sequenceId: id, contactIds: [early.id], mailboxConnectionId: ids.mbx, now: NOW });
    await tick(NOW);
    await tick(at(61 * MIN)); // early passes step 2 with the old text
    const late = await contact();
    await enroll(ctx, { sequenceId: id, contactIds: [late.id], mailboxConnectionId: ids.mbx, now: at(2 * H) });
    await tick(at(2 * H));
    await pauseSequence(ctx, id);
    await saveStep(ctx, id, auto(2, 60, 'New follow-up'));
    await activateSequence(ctx, id);
    await tick(at(4 * H));
    await tick(at(6 * H));
    expect(gmailTo(early.email).map((m) => m.text).join('|')).toContain('Old follow-up');
    expect(gmailTo(early.email).some((m) => m.text.includes('New follow-up'))).toBe(false);
    expect(gmailTo(early.email)).toHaveLength(2);
    expect(gmailTo(late.email).some((m) => m.text.includes('New follow-up'))).toBe(true);
  });
});

describe('enrolment', () => {
  it('a second enrolment in the same kind is skipped already_in_sequence; Marketing then Sales is allowed', async () => {
    const c = await contact();
    // #42 (Q1): the Marketing enrolment is a legacy one; a new Marketing enrolment is refused outright (no longer already_in_sequence).
    const m1 = (await legacy('Nurture A', [{ stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, emailId: ids.email }], [c.id], NOW)).sequenceId;
    const m2 = await sequence('Nurture B', 'Marketing', [{ stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, emailId: ids.email }]);
    const s1 = await sequence('Outbound A', 'Sales', [auto(1, 0, 'Hi')]);
    expect(await retiredCode(enroll(ctx, { sequenceId: m2, contactIds: [c.id], now: NOW }))).toBe('MARKETING_SEQUENCES_RETIRED');
    expect(await rows(w.handle.db, sql`select 1 from "enrollment" where "sequence_id" = ${m2}`)).toHaveLength(0);
    expect((await enroll(ctx, { sequenceId: s1, contactIds: [c.id], mailboxConnectionId: ids.mbx, now: NOW })).enrolled).toBe(1);
    expect((await enrolment(c.id, m1)).kind).toBe('Marketing');
    expect((await enrolment(c.id, s1)).kind).toBe('Sales');
    // The same-kind rule, kept on the kind that still enrols: a second Sales enrolment is skipped already_in_sequence.
    const s2 = await sequence('Outbound A2', 'Sales', [auto(1, 0, 'Hi')]);
    const again = await enroll(ctx, { sequenceId: s2, contactIds: [c.id], mailboxConnectionId: ids.mbx, now: NOW });
    expect(again).toEqual({ enrolled: 0, skipped: [{ contactId: c.id, reason: 'already_in_sequence' }] });
  });

  it('the reverse: Sales then Marketing is allowed, a second Sales is skipped', async () => {
    const s1 = await sequence('Outbound B', 'Sales', [auto(1, 0, 'Hi')]);
    const s2 = await sequence('Outbound C', 'Sales', [auto(1, 0, 'Hi')]);
    const c = await contact();
    expect((await enroll(ctx, { sequenceId: s1, contactIds: [c.id], mailboxConnectionId: ids.mbx, now: NOW })).enrolled).toBe(1);
    // #42 (Q1): a legacy Marketing enrolment lives alongside the Sales one (one live per kind); new ones are refused.
    const m1 = (await legacy('Nurture C', [{ stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, emailId: ids.email }], [c.id], NOW)).sequenceId;
    expect((await enrolment(c.id, m1)).status).toBe('Active');
    expect(await retiredCode(enroll(ctx, { sequenceId: m1, contactIds: [c.id], now: NOW }))).toBe('MARKETING_SEQUENCES_RETIRED');
    const again = await enroll(ctx, { sequenceId: s2, contactIds: [c.id], mailboxConnectionId: ids.mbx, now: NOW });
    expect(again.skipped).toEqual([{ contactId: c.id, reason: 'already_in_sequence' }]);
  });

  it('bulk enrolment is paced by PaceMinutes', async () => {
    const id = await sequence('Paced', 'Sales', [auto(1, 0, 'Hi')], { PaceMinutes: 7 });
    const cs = [await contact(), await contact(), await contact(), await contact()];
    const r = await enroll(ctx, { sequenceId: id, contactIds: cs.map((c) => c.id), mailboxConnectionId: ids.mbx, now: NOW });
    expect(r.enrolled).toBe(4);
    const times = await Promise.all(cs.map(async (c) => new Date((await enrolment(c.id, id)).next_step_at as string).getTime()));
    expect(times.map((t) => (t - NOW.getTime()) / MIN)).toEqual([0, 7, 14, 21]);
  });

  it('the mailbox cap counts sends already scheduled on the mailbox', async () => {
    const id = await sequence('Small mailbox', 'Sales', [auto(1, 0, 'Hi')], { MailboxDailyCap: 3, PaceMinutes: 5 });
    const other = await contact();
    await ledger.append(ctx, 'Send', [
      { ContactId: other.id, ToAddress: other.email, Origin: 'Sequence', Class: 'Marketing', Channel: 'Gmail', MailboxConnectionId: ids.mbx2,
        Status: 'Sent', SentAt: at(-H).toISOString(), DedupeKey: `cap-sent-${hex(8)}` },
      { ContactId: other.id, ToAddress: other.email, Origin: 'Sequence', Class: 'Marketing', Channel: 'Gmail', MailboxConnectionId: ids.mbx2,
        Status: 'Queued', ScheduledFor: at(H).toISOString(), DedupeKey: `cap-queued-${hex(8)}` },
    ]);
    const cs = [await contact(), await contact(), await contact()];
    expect((await enroll(ctx, { sequenceId: id, contactIds: cs.map((c) => c.id), mailboxConnectionId: ids.mbx2, now: NOW })).enrolled).toBe(3);
    const times = await Promise.all(cs.map(async (c) => new Date((await enrolment(c.id, id)).next_step_at as string).getTime()));
    // One slot is free today: the Sent one and the Queued one already use two of three.
    expect(times.filter((t) => t < at(20 * H).getTime())).toHaveLength(1);
    expect(times[0]).toBe(NOW.getTime());
  });

  it('variants are assigned deterministically per enrolment and step, and the send uses the assigned subject', async () => {
    const variants = [{ key: 'A', subject: 'Alpha idea' }, { key: 'B', subject: 'Beta idea' }];
    const id = await sequence('Split', 'Sales', [{ stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, subject: 'Base', body: 'Hi', variants }], { PaceMinutes: 1 });
    const cs: { id: string; email: string }[] = [];
    for (let i = 0; i < 12; i++) cs.push(await contact());
    await enroll(ctx, { sequenceId: id, contactIds: cs.map((c) => c.id), mailboxConnectionId: ids.mbx, now: at(3 * D) });
    await tick(at(3 * D + H));
    const keys = new Set<string>();
    for (const c of cs) {
      const e = await enrolment(c.id, id);
      const key = (e.variants as Record<string, unknown>)['1'] as string;
      expect(key).toBe(assignVariant(e.id as string, 1, variants));
      expect(assignVariant(e.id as string, 1, variants)).toBe(assignVariant(e.id as string, 1, variants));
      keys.add(key);
      const [s] = await sendsOf(e.id as string);
      expect(s!.variant).toBe(key);
      expect(gmailTo(c.email)[0]!.subject).toContain(key === 'A' ? 'Alpha idea' : 'Beta idea');
    }
    expect([...keys].sort()).toEqual(['A', 'B']);
  });
});

describe('tick', () => {
  it('runs a five-step sequence mixing email and tasks, following up on the same thread', async () => {
    const id = await sequence('Five steps', 'Sales', [
      auto(1, 0, 'Hi {{ contact.FirstName }}, quick question about Q1.', 'Quick question'),
      { stepNumber: 2, type: 'Task', delayMinutes: 60, taskTitle: 'Call {{ contact.FirstName }}', body: 'Ask about Q1 planning' },
      auto(3, 24 * 60, 'Following up on my note.'),
      { stepNumber: 4, type: 'LinkedInTask', delayMinutes: 60, body: 'Hi {{ contact.FirstName }}, connecting after my email.' },
      { stepNumber: 5, type: 'ManualEmail', delayMinutes: 60, subject: 'Last note', body: 'Closing the loop, {{ contact.FirstName }}.' },
    ]);
    const c = await contact();
    await enroll(ctx, { sequenceId: id, contactIds: [c.id], mailboxConnectionId: ids.mbx, now: at(5 * D) });
    const t0 = at(5 * D);
    gm.clock = t0;
    expect((await tick(t0)).advanced).toBeGreaterThanOrEqual(1);
    expect((await tick(at(5 * D + 61 * MIN))).tasks).toBe(1);
    gm.clock = at(6 * D + 2 * H);
    await tick(at(6 * D + 2 * H));
    expect((await tick(at(6 * D + 4 * H))).tasks).toBe(1);
    expect((await tick(at(6 * D + 6 * H))).tasks).toBe(1);

    const e = await enrolment(c.id, id);
    expect(e.status).toBe('Completed');
    const mails = gmailTo(c.email);
    expect(mails).toHaveLength(2);
    expect(mails[1]!.threadId).toBe(mails[0]!.threadId);
    expect(e.thread_id).toBe(mails[0]!.threadId);
    expect(mails[1]!.inReplyTo).toMatch(/^<CAF[0-9a-f]+@mail\.gmail\.com>$/);
    expect(mails[0]!.text).toContain(`Hi Dana`);
    const sends = await sendsOf(e.id as string);
    expect(sends.map((s) => [s.step_number, s.status, s.origin, s.dedupe_key])).toEqual([
      [1, 'Sent', 'Sequence', `e:${e.id}:1`], [3, 'Sent', 'Sequence', `e:${e.id}:3`],
    ]);
    const tasks = await tasksFor(c.id);
    expect(tasks).toHaveLength(3);
    expect(tasks.every((t) => t.owner_id === ctx.actor.userId && t.status === 'Open')).toBe(true);
    expect(tasks[0]!.name).toContain('Call Dana');
    expect(tasks[1]!.body).toContain('connecting after my email');
    expect(tasks[2]!.body).toContain('Closing the loop, Dana');
  });

  it('the goal rule exits the contact at the next tick', async () => {
    const c = await contact();
    const { sequenceId: id } = await legacy('Goal seq', [{ stepNumber: 1, type: 'AutoEmail', delayMinutes: 60, emailId: ids.email }], [c.id], at(8 * D),
      { Goal: { field: 'LifecycleStage', op: 'eq', value: 'Customer' } });
    await update(ctx, 'Contact', c.id, { LifecycleStage: 'Customer' }, SYS);
    ses.reset();
    const r = await tick(at(8 * D + 2 * H));
    expect(r.exited).toBeGreaterThanOrEqual(1);
    const e = await enrolment(c.id, id);
    expect([e.status, e.exit_reason]).toEqual(['Exited', 'Goal']);
    expect(ses.accepted()).toHaveLength(0);
  });
});

describe('exits', () => {
  it('a reply arriving through the mailbox exits within one tick, creates a task for the owner, and nothing more is sent', async () => {
    const id = await sequence('Reply seq', 'Sales', [auto(1, 0, 'Hi there', 'Quick question'), auto(2, 3 * 24 * 60, 'Bump'), auto(3, 60, 'Last')]);
    const c = await contact();
    const t0 = at(10 * D);
    gm.clock = t0;
    await enroll(ctx, { sequenceId: id, contactIds: [c.id], mailboxConnectionId: ids.mbx, now: t0 });
    await tick(t0);
    expect(gmailTo(c.email)).toHaveLength(1);
    const thread = gmailTo(c.email)[0]!.threadId;
    reply(c.email, thread, at(10 * D + 30 * MIN));
    await runJobs(w.handle.db, { now: at(10 * D + 31 * MIN), limit: 100 }); // one minute of simulated time: reply poll, then the signal job
    const e = await enrolment(c.id, id);
    expect([e.status, e.exit_reason]).toEqual(['Exited', 'Replied']);
    const tasks = await tasksFor(c.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.owner_id).toBe(ctx.actor.userId);
    await tick(at(14 * D));
    await tick(at(15 * D));
    expect(gmailTo(c.email)).toHaveLength(1);
  });

  it('noteReplies: a mailbox reply to a broadcast send credits RepliedAt and one Replied event; a replay changes nothing', async () => {
    const c = await contact();
    const bc = (await create(ctx, 'Broadcast', { Name: `Reply credit ${hex(6)}`, EmailId: ids.email }, SYS)).Id as string;
    const sentAt = at(30 * D);
    const [sendId] = await ledger.append(ctx, 'Send', [{
      ContactId: c.id, ToAddress: c.email, Origin: 'Broadcast', BroadcastId: bc, EmailId: ids.email, Class: 'Marketing', Channel: 'Ses', Status: 'Sent',
      SendingDomainId: ids.domain, SentAt: sentAt.toISOString(), DedupeKey: `dk-${hex(10)}`,
    }]);
    const state = async () => ({
      send: (await rows<Row>(w.handle.db, sql`select "replied_at" from "send" where "id" = ${sendId!}`))[0]!,
      events: await rows<Row>(w.handle.db, sql`select * from "message_event" where "send_id" = ${sendId!} and "type" = 'Replied'`),
    });
    expect((await state()).send.replied_at).toBeNull();
    // The reply poll only syncs a mailbox that has an Active sales enrolment; a far-off first step keeps this one quiet until the reply.
    const seq = await sequence('Reply credit seq', 'Sales', [auto(1, 90 * 24 * 60, 'Later', 'Quick question')]);
    gm.clock = sentAt;
    await enroll(ctx, { sequenceId: seq, contactIds: [c.id], mailboxConnectionId: ids.mbx, now: sentAt });
    const replyAt = at(30 * D + 2 * H);
    reply(c.email, `19${hex(14)}`, replyAt);
    await runJobs(w.handle.db, { now: at(30 * D + 3 * H), limit: 100 });
    const first = await state();
    expect(first.send.replied_at).toBeTruthy();
    expect(first.events).toHaveLength(1);
    expect(first.events[0]!.provider_event_id).toBe(`reply:${sendId}`);
    // Replay: the same reply credited again (a re-run signal job) changes nothing.
    expect(await noteReplies({ ...ctx, now: at(30 * D + 4 * H) }, [c.id], replyAt)).toBe(0);
    const again = await state();
    expect(again.events).toHaveLength(1);
    expect(new Date(again.send.replied_at as string).getTime()).toBe(new Date(first.send.replied_at as string).getTime());
  });

  it('checks for replies before every sales send, even without the poll job', async () => {
    const id = await sequence('Reply check', 'Sales', [auto(1, 0, 'Hi', 'Quick question'), auto(2, 60, 'Bump')]);
    const c = await contact();
    const t0 = at(16 * D);
    gm.clock = t0;
    await enroll(ctx, { sequenceId: id, contactIds: [c.id], mailboxConnectionId: ids.mbx, now: t0 });
    await tick(t0);
    reply(c.email, gmailTo(c.email)[0]!.threadId, at(16 * D + 10 * MIN));
    const before = gm.lists;
    await tick(at(16 * D + 2 * H));
    expect(gm.lists).toBeGreaterThan(before);
    expect(gmailTo(c.email)).toHaveLength(1);
    const e = await enrolment(c.id, id);
    expect([e.status, e.exit_reason]).toEqual(['Exited', 'Replied']);
  });

  it('with EndForCompanyOnReply a reply exits colleagues at the same company in the same sequence', async () => {
    const acct = (await create(ctx, 'Account', { Name: `Prospect Co ${hex(6)}` }, SYS)).Id as string;
    const id = await sequence('Company seq', 'Sales', [auto(1, 60, 'Hi')], { EndForCompanyOnReply: true });
    const a = await contact({ AccountId: acct });
    const b = await contact({ AccountId: acct });
    const m = await contact({ AccountId: acct });
    const { sequenceId: other } = await legacy('Other seq', [{ stepNumber: 1, type: 'AutoEmail', delayMinutes: 60, emailId: ids.email }], [m.id], at(20 * D));
    await enroll(ctx, { sequenceId: id, contactIds: [a.id, b.id], mailboxConnectionId: ids.mbx, now: at(20 * D) });
    const r = await onCrmSignal(ctx, { kind: 'reply', contactIds: [a.id], at: at(20 * D + 5 * MIN) });
    expect(r.exited).toBe(2);
    expect((await enrolment(a.id, id)).exit_reason).toBe('Replied');
    expect((await enrolment(b.id, id)).exit_reason).toBe('CompanyReplied');
    expect((await enrolment(m.id, other)).status).toBe('Active');
  });

  it('a meeting with the contact exits Booked and a deal exits DealCreated, through the write listeners', async () => {
    const id = await sequence('Signal seq', 'Sales', [auto(1, 2 * 24 * 60, 'Hi')]);
    const met = await contact();
    const dealt = await contact();
    await enroll(ctx, { sequenceId: id, contactIds: [met.id, dealt.id], mailboxConnectionId: ids.mbx, now: at(22 * D) });
    await logActivity({ ...ctx, now: at(22 * D + H) }, { type: 'Meeting', subject: 'Intro call', links: [{ type: 'Contact', ref: met.id }] });
    const [stage] = await rows<{ id: string; pipeline_id: string }>(w.handle.db, sql`select "id", "pipeline_id" from "pipeline_stage" where not "is_deleted" order by "sort_order" limit 1`);
    await create({ ...ctx, now: at(22 * D + H) }, 'Deal', { Name: 'Prospect deal', PipelineId: stage!.pipeline_id, StageId: stage!.id, PrimaryContactId: dealt.id }, SYS);
    await runJobs(w.handle.db, { now: at(22 * D + H + MIN), limit: 100 });
    expect((await enrolment(met.id, id)).exit_reason).toBe('Booked');
    expect((await enrolment(dealt.id, id)).exit_reason).toBe('DealCreated');
  });
});

describe('pause, restart and manual exit', () => {
  it('pausing an enrolment stops it; restarting from a step repeats it; each writes one audit event on the sequence', async () => {
    const id = await sequence('Restart seq', 'Sales', [auto(1, 0, 'First', 'Quick question'), auto(2, 60, 'Second')]);
    const c = await contact();
    const t0 = at(25 * D);
    gm.clock = t0;
    await enroll(ctx, { sequenceId: id, contactIds: [c.id], mailboxConnectionId: ids.mbx, now: t0 });
    await tick(t0);
    const e = await enrolment(c.id, id);
    expect(await pauseEnrollment(ctx, [e.id as string])).toBe(1);
    expect((await enrolment(c.id, id)).status).toBe('Paused');
    expect(await audits(id, 'PauseEnrollment')).toHaveLength(1);
    await tick(at(25 * D + 3 * H));
    expect(gmailTo(c.email)).toHaveLength(1);

    expect(await restartFromStep(ctx, [e.id as string], 1)).toBe(1);
    const r = await enrolment(c.id, id);
    expect([r.status, r.step_number]).toEqual(['Active', 1]);
    expect((r.variants as Record<string, unknown>).allowRepeatFrom).toBe(1);
    expect(await audits(id, 'RestartEnrollment')).toHaveLength(1);
    await tick(at(25 * D + 4 * H));
    expect(gmailTo(c.email).map((m) => m.text.includes('First'))).toEqual([true, true]);
    const sends = await sendsOf(e.id as string);
    expect(sends.filter((s) => s.step_number === 1 && s.status === 'Sent')).toHaveLength(2);
  });

  it('pausing the sequence stops every enrolment until it is activated again', async () => {
    const id = await sequence('Paused seq', 'Sales', [auto(1, 60, 'Hello')]);
    const c = await contact();
    await enroll(ctx, { sequenceId: id, contactIds: [c.id], mailboxConnectionId: ids.mbx, now: at(28 * D) });
    await pauseSequence(ctx, id);
    await tick(at(28 * D + 2 * H));
    expect(gmailTo(c.email)).toHaveLength(0);
    await activateSequence(ctx, id);
    await tick(at(28 * D + 3 * H));
    expect(gmailTo(c.email)).toHaveLength(1);
  });

  it('exitEnrollment exits Manual and audits on the sequence', async () => {
    const id = await sequence('Manual exit', 'Sales', [auto(1, 60, 'Hello')]);
    const c = await contact();
    await enroll(ctx, { sequenceId: id, contactIds: [c.id], mailboxConnectionId: ids.mbx, now: at(29 * D) });
    const e = await enrolment(c.id, id);
    await exitEnrollment(ctx, e.id as string, 'Asked us to stop');
    const after = await enrolment(c.id, id);
    expect([after.status, after.exit_reason]).toEqual(['Exited', 'Manual']);
    expect(await audits(id, 'ExitEnrollment')).toHaveLength(1);
  });
});

describe('at most once', () => {
  // P8.6: these ran on a legacy marketing sequence through SES; the engine now sends from the owner's mailbox only, so they
  // run on a sales sequence with a Gmail fake that accepts the message and then fails the connection.
  const sendRow = async (contactId: string, sequenceId: string) => (await sendsOf((await enrolment(contactId, sequenceId)).id as string))[0]!;
  const crashSteps = (): StepInput[] => [auto(1, 0, 'Hello {{ contact.FirstName }}', 'Crash check'), { stepNumber: 2, type: 'Task', delayMinutes: 60, taskTitle: 'Check in' }];

  it('a provider crash after accept, then the tick re-run, sends exactly once (direct tick)', async () => {
    let k = 0;
    gm.crash = () => ++k === 1;
    try {
      const c = await contact();
      const t0 = at(30 * D);
      gm.clock = t0;
      const id = await sequence('Crash direct', 'Sales', crashSteps());
      await enroll(ctx, { sequenceId: id, contactIds: [c.id], mailboxConnectionId: ids.mbx, now: t0 });
      await tick(t0);
      expect(gmailTo(c.email)).toHaveLength(1);
      expect((await sendRow(c.id, id)).status).toBe('Sending');
      await tick(at(30 * D + 11 * MIN)); // lease over, still inside the 15-minute window: left alone
      expect(gmailTo(c.email)).toHaveLength(1);
      expect((await sendRow(c.id, id)).status).toBe('Sending');
      await tick(at(30 * D + 20 * MIN));
      expect(gmailTo(c.email)).toHaveLength(1);
      expect((await sendRow(c.id, id)).status).toBe('Unknown');
      expect((await enrolment(c.id, id)).step_number).toBe(2);
      expect(await sendsOf((await enrolment(c.id, id)).id as string)).toHaveLength(1);
    } finally {
      gm.crash = null;
    }
  });

  it('a crash after accept inside the job runner is never retried, and the send becomes Unknown', async () => {
    gm.crash = () => true;
    try {
      const c = await contact();
      const t0 = at(31 * D);
      gm.clock = t0;
      const id = await sequence('Crash job', 'Sales', crashSteps());
      await enroll(ctx, { sequenceId: id, contactIds: [c.id], mailboxConnectionId: ids.mbx, now: t0 });
      await runJobs(w.handle.db, { now: t0, limit: 200 });
      expect(gmailTo(c.email)).toHaveLength(1);
      const s = await sendRow(c.id, id);
      expect(s.status).toBe('Sending');
      const [job] = await rows<Row>(w.handle.db, sql`select "status" from "job" where "dedupe_key" = ${`mkt.deliver:${String(s.id)}`}`);
      expect(job!.status).toBe('Dead');
      await runJobs(w.handle.db, { now: at(31 * D + 11 * MIN), limit: 200 });
      await runJobs(w.handle.db, { now: at(31 * D + 20 * MIN), limit: 200 });
      expect(gmailTo(c.email)).toHaveLength(1);
      expect((await sendRow(c.id, id)).status).toBe('Unknown');
      expect((await enrolment(c.id, id)).step_number).toBe(2);
    } finally {
      gm.crash = null;
    }
  });
});

describe('marketing.send is needed to activate or enrol a marketing sequence', () => {
  it('a user with marketing.view and marketing.edit but not marketing.send is refused; their sales enrolment is allowed', async () => {
    const user = await create(ctx, 'User', { FirstName: 'Eddie', LastName: 'Editor', Email: 'eddie@example.test', UserType: 'Contractor' });
    for (const permission of ['marketing.view', 'marketing.edit', 'marketing.salesSequences', 'crm.connectMailbox']) {
      await grantPermission(ctx, { user: user.Id as string, permission });
    }
    const editor = { ...(await w.as('eddie@example.test')), now: NOW };
    expect(editor.actor.grants.has('marketing.edit')).toBe(true);
    expect(editor.actor.grants.has('marketing.send')).toBe(false);

    // #42 (Q1): nobody builds a new marketing sequence any more, the editor included.
    expect(await retiredCode(createSequence(editor, { name: 'Eddie nurture', kind: 'Marketing', subscriptionTypeId: ids.news }))).toBe('MARKETING_SEQUENCES_RETIRED');
    // Activate: a legacy draft marketing sequence still needs marketing.send, checked before anything else.
    const draft = { Id: (await seedLegacyMarketingSequence(ctx, { name: 'Eddie nurture', status: 'Draft', subscriptionTypeId: ids.news,
      steps: [{ stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, emailId: ids.email }] })).sequenceId };
    expect(await code(activateSequence(editor, draft.Id as string))).toBe('PERMISSION_DENIED');
    expect((await rows<Row>(w.handle.db, sql`select "status" from "sequence" where "id" = ${draft.Id}`))[0]!.status).toBe('Draft');

    // Enrol into an Active marketing sequence: refused, nothing written.
    const active = await sequence('Owner nurture for Eddie', 'Marketing', [{ stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, emailId: ids.email }]);
    const c = await contact();
    expect(await code(enroll(editor, { sequenceId: active, contactIds: [c.id], now: NOW }))).toBe('PERMISSION_DENIED');
    expect(await rows(w.handle.db, sql`select 1 from "enrollment" where "contact_id" = ${c.id}`)).toHaveLength(0);

    // Sales with marketing.salesSequences, from the editor's own mailbox: allowed.
    gm.email = 'eddie@acme-sales.test';
    const state = new URL(await startConnect(editor)).searchParams.get('state')!;
    const mbx = (await finishConnect(editor, { code: 'fixture-code', state })).Id as string;
    gm.email = 'seller@acme-sales.test';
    const sales = await createSequence(editor, { name: 'Eddie outbound', kind: 'Sales' });
    await saveStep(editor, sales.Id as string, auto(1, 60, 'Hi'));
    await activateSequence(editor, sales.Id as string);
    const r = await enroll(editor, { sequenceId: sales.Id as string, contactIds: [c.id], mailboxConnectionId: mbx, now: NOW });
    expect(r).toEqual({ enrolled: 1, skipped: [] });
    expect((await enrolment(c.id, sales.Id as string)).kind).toBe('Sales');
  });
});
