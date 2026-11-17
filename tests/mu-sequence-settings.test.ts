/** Package A.4 (#33, Q2): sales sequence settings (window, caps, pace, campaign) and the per-mailbox daily cap. */
import { sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { finishConnect, setMailboxProvider, startConnect, type MailboxProvider, type MailMessage, type Tokens } from '../src/integrations/mailbox';
import { evaluate, localDay } from '../src/marketing/gate';
import { enroll, saveStep, sequenceSettingsView, setMailboxDailyCap, tickSequences, updateSequenceSettings } from '../src/marketing/sequences';
import type { GateDecision, GateInput } from '../src/marketing/types';
import { MU_TOOLS } from '../src/mcp/mu-tools';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, loadRaw, obj, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z'); // Thursday 09:00 in Chicago (the owner's time zone)
const MIN = 60_000;
const H = 60 * MIN;
const SYS = { system: true } as const;
const iso = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const SEND_SCOPE = 'openid https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send';

let w: World;
let ctx: Ctx;
let seller: Ctx;
let outsider: Ctx;
let n = 0;
const ids = {} as Record<string, string>;

async function contact(extra: Record<string, unknown> = {}) {
  n += 1;
  const email = `settings${n}@example.test`;
  const c = await create(ctx, 'Contact', { FirstName: 'S', LastName: `Settings${n}`, Email: email, TimeZone: 'America/Chicago', ...extra }, SYS);
  return { id: c.Id as string, email };
}
async function salesSequence(name: string, values: Record<string, unknown> = {}) {
  const id = (await create(ctx, 'Sequence', { Name: name, Kind: 'Sales', Status: 'Active', OwnerId: ctx.actor.userId, ...values }, SYS)).Id as string;
  // A Draft sequence gets its steps from the test; an Active one starts with one automatic email.
  if (values.Status !== 'Draft') await create(ctx, 'SequenceStep', { Name: `${name} 1`, SequenceId: id, StepNumber: 1, Type: 'AutoEmail', DelayMinutes: 0, Body: 'Hi' }, SYS);
  return id;
}
async function enrolment(sequenceId: string, contactId: string, mailboxId: string) {
  const [id] = await ledger.append(ctx, 'Enrollment', [{
    SequenceId: sequenceId, ContactId: contactId, Kind: 'Sales', Status: 'Active', StepNumber: 1, EnrolledAt: NOW.toISOString(), MailboxConnectionId: mailboxId,
  }]);
  return id!;
}
async function sent(mailboxId: string, contactId: string, address: string, at: string, values: Record<string, unknown> = {}) {
  n += 1;
  await ledger.append(ctx, 'Send', [{
    ContactId: contactId, ToAddress: address, Origin: 'Sequence', Class: 'Marketing', Channel: 'Gmail', MailboxConnectionId: mailboxId,
    Status: 'Sent', SentAt: at, DedupeKey: `settings-${n}`, ...values,
  }]);
}
const input = (c: { id: string; email: string }, enrollmentId: string, now = NOW): GateInput =>
  ({ source: { enrollmentId, stepNumber: 1 }, contactId: c.id, address: c.email, channel: 'Gmail', now });
const outcome = (d: GateDecision | undefined) => (d?.outcome === 'send' ? 'send' : d?.reason);

beforeAll(async () => {
  w = await world(NOW.toISOString());
  ctx = w.owner;
  seller = (await addUser(w, 'Sally', 'Sales')).ctx;
  outsider = (await addUser(w, 'Otto', 'Contributor')).ctx;
  const mailbox = async (c: Ctx, address: string, values: Record<string, unknown> = {}) => (await create(ctx, 'MailboxConnection', {
    Name: address, UserId: c.actor.userId, Provider: 'Google', EmailAddress: address, Status: 'Connected', GrantedScopes: SEND_SCOPE, ...values,
  }, SYS)).Id as string;
  ids.small = await mailbox(ctx, 'owner-small@example.test', { DailySendCap: 3 });
  ids.roomy = await mailbox(ctx, 'owner-roomy@example.test');
  ids.sellerBox = await mailbox(seller, 'sally-box@example.test');
  ids.campaign = (await create(ctx, 'Campaign', { Name: 'Settings campaign' }, SYS)).Id as string;
});

describe('updateSequenceSettings', () => {
  it('persists each setting and returns the sequence', async () => {
    const id = await salesSequence('Persisted');
    const window = { days: [1, 2, 3, 4, 5], startMinute: 600, endMinute: 1020 };
    const r = await updateSequenceSettings(ctx, { sequenceId: id, sendWindow: window, mailboxDailyCap: 20, paceMinutes: 9, campaignId: ids.campaign });
    expect(r.Id).toBe(id);
    const s = (await loadRaw(ctx, obj('Sequence'), id, { unscoped: true }))!;
    expect(s.SendWindow).toEqual(window);
    expect(s.MailboxDailyCap).toBe(20);
    expect(s.PaceMinutes).toBe(9);
    expect(s.CampaignId).toBe(ids.campaign);
    const [a] = await rows<{ n: number }>(ctx.db, sql`select count(*)::int as "n" from "audit_event" where "record_id" = ${id}`);
    expect(a!.n).toBeGreaterThan(0);
    // null clears the window and the campaign; omitted settings are left alone.
    await updateSequenceSettings(ctx, { sequenceId: id, sendWindow: null, campaignId: null });
    const t = (await loadRaw(ctx, obj('Sequence'), id, { unscoped: true }))!;
    expect(t.SendWindow ?? null).toBeNull();
    expect(t.CampaignId ?? null).toBeNull();
    expect(t.PaceMinutes).toBe(9);
  });

  it('refuses values out of range', async () => {
    const id = await salesSequence('Bad values');
    expect(await code(updateSequenceSettings(ctx, { sequenceId: id, sendWindow: { days: [], startMinute: 600, endMinute: 1020 } }))).toBe('VALIDATION');
    expect(await code(updateSequenceSettings(ctx, { sequenceId: id, sendWindow: { days: [9], startMinute: 600, endMinute: 1020 } }))).toBe('VALIDATION');
    expect(await code(updateSequenceSettings(ctx, { sequenceId: id, sendWindow: { days: [1], startMinute: 600, endMinute: 1500 } }))).toBe('VALIDATION');
    expect(await code(updateSequenceSettings(ctx, { sequenceId: id, sendWindow: { days: [1], startMinute: 600, endMinute: 600 } }))).toBe('VALIDATION');
    expect(await code(updateSequenceSettings(ctx, { sequenceId: id, mailboxDailyCap: 0 }))).toBe('VALIDATION');
    expect(await code(updateSequenceSettings(ctx, { sequenceId: id, mailboxDailyCap: 2.5 }))).toBe('VALIDATION');
    expect(await code(updateSequenceSettings(ctx, { sequenceId: id, paceMinutes: -1 }))).toBe('VALIDATION');
    expect(await code(updateSequenceSettings(ctx, { sequenceId: id, campaignId: 'cmp_missing' }))).toBe('NOT_FOUND');
  });

  it('refuses a Marketing sequence', async () => {
    const id = (await create(ctx, 'Sequence', { Name: 'Old marketing', Kind: 'Marketing', Status: 'Draft' }, SYS)).Id as string;
    expect(await code(updateSequenceSettings(ctx, { sequenceId: id, paceMinutes: 10 }))).toBe('VALIDATION');
    const s = (await loadRaw(ctx, obj('Sequence'), id, { unscoped: true }))!;
    expect(s.PaceMinutes).toBe(5);
  });

  it('refuses a user without marketing.salesSequences', async () => {
    const id = await salesSequence('Not yours');
    expect(await code(updateSequenceSettings(outsider, { sequenceId: id, paceMinutes: 10 }))).toBe('PERMISSION_DENIED');
    expect(await code(updateSequenceSettings(seller, { sequenceId: id, paceMinutes: 10 }))).toBe('OK');
  });

  it('persists the re-enrolment rule and defaults to After it ends', async () => {
    const id = await salesSequence('Re-enrol rule');
    expect((await sequenceSettingsView(ctx, id)).reEnrol).toBe('AfterEnd');
    const r = await updateSequenceSettings(ctx, { sequenceId: id, reEnrol: 'Never' });
    expect(r.ReEnrol).toBe('Never');
    expect((await sequenceSettingsView(ctx, id)).reEnrol).toBe('Never');
    expect(await code(updateSequenceSettings(ctx, { sequenceId: id, reEnrol: 'Sometimes' as never }))).toBe('VALIDATION');
    const m = (await create(ctx, 'Sequence', { Name: 'Old marketing 2', Kind: 'Marketing', Status: 'Draft' }, SYS)).Id as string;
    expect(await code(updateSequenceSettings(ctx, { sequenceId: m, reEnrol: 'Never' }))).toBe('VALIDATION');
  });
});

describe('the re-enrolment rule (B.9)', () => {
  async function ended(sequenceId: string, status: 'Completed' | 'Exited') {
    const c = await contact();
    await ledger.append(ctx, 'Enrollment', [{
      SequenceId: sequenceId, ContactId: c.id, Kind: 'Sales', Status: status, StepNumber: 1, EnrolledAt: NOW.toISOString(), MailboxConnectionId: ids.roomy!,
      ...(status === 'Exited' ? { ExitReason: 'Replied' } : {}),
    }]);
    return c;
  }
  const again = (sequenceId: string, contactId: string) => enroll(ctx, { sequenceId, contactIds: [contactId], mailboxConnectionId: ids.roomy!, now: NOW });

  it('Never refuses a contact who finished and one who exited, with a reason the screen can show', async () => {
    const id = await salesSequence('Never again', { ReEnrol: 'Never' });
    for (const status of ['Completed', 'Exited'] as const) {
      const c = await ended(id, status);
      const r = await again(id, c.id);
      expect(r.enrolled).toBe(0);
      expect(r.skipped).toHaveLength(1);
      expect(r.skipped[0]!.contactId).toBe(c.id);
      expect((r.skipped[0] as { detail?: string }).detail).toMatch(/finished|ended|again/i);
    }
    const fresh = await contact();
    expect((await again(id, fresh.id)).enrolled).toBe(1);
  });

  it('AfterEnd allows a contact who finished or exited, and so does a blank rule', async () => {
    const after = await salesSequence('After end', { ReEnrol: 'AfterEnd' });
    const blank = await salesSequence('Blank rule', { ReEnrol: null });
    for (const id of [after, blank]) {
      for (const status of ['Completed', 'Exited'] as const) {
        const c = await ended(id, status);
        expect((await again(id, c.id)).enrolled).toBe(1);
      }
    }
  });

  it('Never looks only at this sequence', async () => {
    const a = await salesSequence('Never A', { ReEnrol: 'Never' });
    const b = await salesSequence('Other B');
    const c = await ended(b, 'Completed');
    expect((await again(a, c.id)).enrolled).toBe(1);
  });
});

describe('the engine obeys the settings', () => {
  it('a step outside the window defers to its next opening in the contact time zone', async () => {
    const id = await salesSequence('Windowed');
    await updateSequenceSettings(ctx, { sequenceId: id, sendWindow: { days: [1, 2, 3, 4, 5], startMinute: 600, endMinute: 1020 } });
    const chicago = await contact();
    const [d] = await evaluate(ctx, [input(chicago, await enrolment(id, chicago.id, ids.roomy!))]);
    expect(outcome(d)).toBe('send_window');
    expect(d!.outcome === 'defer' && d!.retryAt.toISOString()).toBe('2026-11-12T16:00:00.000Z'); // 10:00 Chicago
    const york = await contact({ TimeZone: 'America/New_York' }); // already 10:00 there
    const [e] = await evaluate(ctx, [input(york, await enrolment(id, york.id, ids.roomy!))]);
    expect(outcome(e)).toBe('send');
  });

  it('pace spaces enrolments', async () => {
    const id = await salesSequence('Paced', { Status: 'Draft' });
    await saveStep(ctx, id, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, subject: 'Hello', body: 'Hi {{contact.first_name}}' });
    await updateSequenceSettings(ctx, { sequenceId: id, paceMinutes: 11 });
    const cs = [await contact(), await contact(), await contact()];
    const r = await enroll(ctx, { sequenceId: id, contactIds: cs.map((c) => c.id), mailboxConnectionId: ids.roomy, now: NOW });
    expect(r.enrolled).toBe(3);
    const got = await rows<{ at: string }>(ctx.db, sql`select "next_step_at" as "at" from "enrollment" where "sequence_id" = ${id} order by "next_step_at"`);
    expect(got.map((g) => (new Date(g.at).getTime() - NOW.getTime()) / MIN)).toEqual([0, 11, 22]);
  });

  it('a lower sequence cap binds (rolling 24 hours)', async () => {
    const id = await salesSequence('Tight sequence');
    await updateSequenceSettings(ctx, { sequenceId: id, mailboxDailyCap: 1 });
    const x = await contact();
    await sent(ids.roomy!, x.id, x.email, iso(-H));
    const c = await contact();
    const [d] = await evaluate(ctx, [input(c, await enrolment(id, c.id, ids.roomy!))]);
    expect(outcome(d)).toBe('mailbox_cap');
  });

  it('two sequences on one mailbox never together exceed the mailbox cap, counted for the owner\'s day', async () => {
    const a = await salesSequence('Mailbox A', { MailboxDailyCap: 50 });
    const b = await salesSequence('Mailbox B', { MailboxDailyCap: 50 });
    const x = await contact();
    await sent(ids.small!, x.id, x.email, iso(-2 * H)); // 07:00 Chicago today
    await sent(ids.small!, x.id, x.email, iso(-H)); // 08:00 Chicago today
    await sent(ids.small!, x.id, x.email, iso(-10 * H)); // 23:00 Chicago yesterday: not today's
    const c1 = await contact(), c2 = await contact();
    const e1 = await enrolment(a, c1.id, ids.small!), e2 = await enrolment(b, c2.id, ids.small!);
    const [d1, d2] = await evaluate(ctx, [input(c1, e1), input(c2, e2)]);
    expect(outcome(d1)).toBe('send');
    expect(outcome(d2)).toBe('mailbox_cap');
    expect(d2!.outcome === 'defer' && d2!.retryAt.toISOString()).toBe('2026-11-13T06:00:00.000Z'); // midnight in Chicago

    // Raising a sequence's cap above the mailbox cap changes nothing.
    await updateSequenceSettings(ctx, { sequenceId: b, mailboxDailyCap: 500 });
    await sent(ids.small!, x.id, x.email, iso(-30 * MIN)); // the first of the pair went out
    const [again] = await evaluate(ctx, [input(c2, e2)]);
    expect(outcome(again)).toBe('mailbox_cap');
    expect(again!.outcome === 'defer' && again!.retryAt.toISOString()).toBe('2026-11-13T06:00:00.000Z');
    // The next morning in Chicago the mailbox has room again.
    const [tomorrow] = await evaluate(ctx, [input(c2, e2, new Date('2026-11-13T14:00:00Z'))]);
    expect(outcome(tomorrow)).toBe('send');
  });

  it('a mailbox with no cap set allows 200 a day', async () => {
    const id = await salesSequence('Default cap', { MailboxDailyCap: 1000 });
    const box = (await create(ctx, 'MailboxConnection', {
      Name: 'null cap', UserId: ctx.actor.userId, Provider: 'Google', EmailAddress: 'owner-null@example.test', Status: 'Connected', GrantedScopes: SEND_SCOPE,
    }, SYS)).Id as string;
    await rows(ctx.db, sql`update "mailbox_connection" set "daily_send_cap" = null where "id" = ${box} returning "id"`);
    const x = await contact();
    n += 1;
    await ledger.append(ctx, 'Send', Array.from({ length: 200 }, (_v, i) => ({
      ContactId: x.id, ToAddress: x.email, Origin: 'Sequence', Class: 'Marketing', Channel: 'Gmail', MailboxConnectionId: box,
      Status: 'Sent', SentAt: iso(-H), DedupeKey: `bulk-${n}-${i}`,
    })));
    const c = await contact();
    const [d] = await evaluate(ctx, [input(c, await enrolment(id, c.id, box))]);
    expect(outcome(d)).toBe('mailbox_cap');
  });
});

describe('the mailbox cap and the settings view', () => {
  it('the mailbox owner or marketing.configure may change the mailbox cap; nobody else sees it', async () => {
    expect(await code(setMailboxDailyCap(seller, { mailboxConnectionId: ids.small!, dailySendCap: 100 }))).toBe('NOT_FOUND');
    expect(await code(setMailboxDailyCap(outsider, { mailboxConnectionId: ids.sellerBox!, dailySendCap: 100 }))).toBe('PERMISSION_DENIED');
    expect(await code(setMailboxDailyCap(seller, { mailboxConnectionId: ids.sellerBox!, dailySendCap: 0 }))).toBe('VALIDATION');
    expect(await code(setMailboxDailyCap(seller, { mailboxConnectionId: ids.sellerBox!, dailySendCap: 5000 }))).toBe('VALIDATION');
    const r = await setMailboxDailyCap(seller, { mailboxConnectionId: ids.sellerBox!, dailySendCap: 120 });
    expect(r.DailySendCap).toBe(120);
    const o = await setMailboxDailyCap(ctx, { mailboxConnectionId: ids.sellerBox!, dailySendCap: 80 }); // owner holds marketing.configure
    expect(o.DailySendCap).toBe(80);
  });

  it('shows both caps and which one binds', async () => {
    const id = await salesSequence('Viewed', { MailboxDailyCap: 50 });
    const v = await sequenceSettingsView(ctx, id);
    expect(v.sequenceCap).toBe(50);
    const small = v.mailboxes.find((m) => m.id === ids.small)!;
    expect(small.dailySendCap).toBe(3);
    expect(small.binding).toBe('mailbox');
    expect(small.limit).toBe(3);
    expect(small.canChange).toBe(true);
    const roomy = v.mailboxes.find((m) => m.id === ids.roomy)!;
    expect(roomy.dailySendCap).toBe(200);
    expect(roomy.binding).toBe('sequence');
    expect(roomy.limit).toBe(50);
    expect(await code(sequenceSettingsView(outsider, id))).toBe('PERMISSION_DENIED');
  });
});

describe('update_sequence_settings tool', () => {
  it('is registered and calls the service', async () => {
    const t = MU_TOOLS.find((x) => x.name === 'update_sequence_settings');
    expect(t).toBeDefined();
    expect(t!.kind).toBe('write');
    const id = await salesSequence('By tool');
    await t!.run(ctx, { sequenceId: id, paceMinutes: 15, mailboxDailyCap: 30 } as never);
    const s = (await loadRaw(ctx, obj('Sequence'), id, { unscoped: true }))!;
    expect(s.PaceMinutes).toBe(15);
    expect(s.MailboxDailyCap).toBe(30);
    const m = (await create(ctx, 'Sequence', { Name: 'Tool marketing', Kind: 'Marketing', Status: 'Draft' }, SYS)).Id as string;
    expect(await code(t!.run(ctx, { sequenceId: m, paceMinutes: 15 } as never))).toBe('VALIDATION');
    await t!.run(ctx, { sequenceId: id, reEnrol: 'Never' } as never);
    expect((await loadRaw(ctx, obj('Sequence'), id, { unscoped: true }))!.ReEnrol).toBe('Never');
    expect(Object.keys(t!.input as object)).toContain('reEnrol');
  });
});

// ── Checker gaps (risk-marked): window defer through the tick, queued rows, DST days, audit, time zone fallback ───

const hex = (k: number) => randomBytes(k).toString('hex').slice(0, k);
const GSCOPE = `${SEND_SCOPE} https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/calendar.readonly`;
const ENV: Record<string, string> = {
  GOOGLE_OAUTH_CLIENT_ID: 'fixture-client.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-client-secret',
  OPS_BASE_URL: 'https://ops.example.test', VERCEL_ENV: 'preview', MKT_SANDBOX_INBOX: 'sandbox@example.test',
};
const gm = { email: 'ticker@acme-sales.test', sent: [] as { id: string; threadId: string }[], mail: [] as MailMessage[] };
const tokens = (): Tokens => ({
  accessToken: `ya29.a0AfB_byC${hex(8)}${'x7Kq2Lm9'.repeat(30)}`, refreshToken: `1//0g${hex(4)}${'Zr8Tn3Wq'.repeat(14)}`,
  expiresAt: '2030-01-01T00:00:00.000Z', scope: GSCOPE,
});
const gmail: MailboxProvider = {
  name: 'Google',
  authUrl: (state) => `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}`,
  async exchangeCode() { return { ...tokens(), email: gm.email }; },
  async refresh() { return tokens(); },
  async revoke() { /* nothing */ },
  async listMessages(_t, cursor) { const from = Number(cursor ?? 0); return { items: gm.mail.slice(from), cursor: String(gm.mail.length), done: true }; },
  async sendRaw(_t, _raw, threadId) { const s = { id: `19${hex(14)}`, threadId: threadId ?? `19${hex(14)}` }; gm.sent.push(s); return s; },
  async getBody() { return null; },
  async listEvents() { return { items: [], cursor: null, done: true }; },
};

describe('the settings view counts like the gate', () => {
  it('sent today includes Queued and Sending rows due today, not Queued tomorrow', async () => {
    n += 1;
    const box = (await create(ctx, 'MailboxConnection', {
      Name: `view ${n}`, UserId: ctx.actor.userId, Provider: 'Google', EmailAddress: `owner-view${n}@example.test`, Status: 'Connected', GrantedScopes: SEND_SCOPE, DailySendCap: 3,
    }, SYS)).Id as string;
    const id = await salesSequence('View count');
    const x = await contact();
    await sent(box, x.id, x.email, iso(-H));
    await sent(box, x.id, x.email, iso(-H), { Status: 'Queued', SentAt: null, ScheduledFor: iso(3 * H) });
    await sent(box, x.id, x.email, iso(-H), { Status: 'Sending', SentAt: null, SendingAt: iso(-MIN), ScheduledFor: iso(-MIN) });
    await sent(box, x.id, x.email, iso(-H), { Status: 'Queued', SentAt: null, ScheduledFor: '2026-11-13T07:00:00.000Z' });
    const row = (await sequenceSettingsView(ctx, id)).mailboxes.find((m) => m.id === box)!;
    expect(row.sentToday).toBe(3);
    const c = await contact();
    const [d] = await evaluate(ctx, [input(c, await enrolment(id, c.id, box))]);
    expect(outcome(d)).toBe('mailbox_cap'); // the gate stops at the same count the screen shows
  });
});

describe('a step the window defers sends once, later', () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; } setMailboxProvider(gmail); });
  afterEach(() => { for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  afterAll(() => setMailboxProvider(null));

  it('tick before, inside and after the window: one send, not skipped, then the enrolment completes', async () => {
    const state = new URL(await startConnect(ctx)).searchParams.get('state')!;
    const box = (await finishConnect(ctx, { code: 'fixture-code', state })).Id as string;
    const id = await salesSequence('Window tick', { Status: 'Draft' });
    await create(ctx, 'SequenceStep', { Name: 'wt1', SequenceId: id, StepNumber: 1, Type: 'AutoEmail', DelayMinutes: 0, Subject: 'Hello', Body: 'Hi there' }, SYS);
    await update(ctx, 'Sequence', id, { Status: 'Active' }, SYS);
    await updateSequenceSettings(ctx, { sequenceId: id, sendWindow: { days: [1, 2, 3, 4, 5], startMinute: 600, endMinute: 1020 } });
    const c = await contact();
    expect((await enroll(ctx, { sequenceId: id, contactIds: [c.id], mailboxConnectionId: box, now: NOW })).enrolled).toBe(1);
    const tick = (t: string) => tickSequences({ ...ctx, now: new Date(t) }, { now: new Date(t) });
    const live = async () => (await rows(ctx.db, sql`select "status", "step_number", "next_step_at" from "enrollment" where "sequence_id" = ${id}`))[0]!;
    const sendsOf = () => rows(ctx.db, sql`select s."status", s."defer_reason" from "send" s join "enrollment" e on e."id" = s."enrollment_id" where e."sequence_id" = ${id}`);

    await tick('2026-11-12T15:00:00Z'); // 09:00 Chicago: before the window
    expect(gm.sent).toHaveLength(0);
    let e = await live();
    expect(e.status).toBe('Active');
    expect(e.step_number).toBe(1);
    expect(new Date(e.next_step_at as string).toISOString()).toBe('2026-11-12T16:00:00.000Z');
    expect((await sendsOf()).map((s) => [s.status, s.defer_reason])).toEqual([['Queued', 'send_window']]);

    await tick('2026-11-12T15:59:00Z'); // still before: not due
    expect(gm.sent).toHaveLength(0);
    await tick('2026-11-12T16:00:00Z'); // 10:00 Chicago: inside
    expect(gm.sent).toHaveLength(1);
    await tick('2026-11-12T16:05:00Z');
    await tick('2026-11-12T23:30:00Z'); // 17:30 Chicago: after the window
    expect(gm.sent).toHaveLength(1);
    e = await live();
    expect(e.status).toBe('Completed');
    expect((await sendsOf()).map((s) => s.status)).toEqual(['Sent']);
  });
});

describe('the mailbox day', () => {
  async function smallBox(cap: number) {
    n += 1;
    return (await create(ctx, 'MailboxConnection', {
      Name: `day ${n}`, UserId: ctx.actor.userId, Provider: 'Google', EmailAddress: `owner-day${n}@example.test`, Status: 'Connected', GrantedScopes: SEND_SCOPE, DailySendCap: cap,
    }, SYS)).Id as string;
  }

  it('Queued and Sending rows due today count toward the mailbox cap; Queued tomorrow does not', async () => {
    const id = await salesSequence('Queued count', { MailboxDailyCap: 50 });
    const box = await smallBox(3);
    const x = await contact();
    await sent(box, x.id, x.email, iso(-H));
    await sent(box, x.id, x.email, iso(-H), { Status: 'Queued', SentAt: null, ScheduledFor: iso(3 * H) }); // 12:00 Chicago today
    await sent(box, x.id, x.email, iso(-H), { Status: 'Sending', SentAt: null, SendingAt: iso(-MIN), ScheduledFor: iso(-MIN) });
    const c = await contact();
    const [d] = await evaluate(ctx, [input(c, await enrolment(id, c.id, box))]);
    expect(outcome(d)).toBe('mailbox_cap');

    const other = await smallBox(3);
    await sent(other, x.id, x.email, iso(-H));
    await sent(other, x.id, x.email, iso(-H), { Status: 'Sending', SentAt: null, SendingAt: iso(-MIN), ScheduledFor: iso(-MIN) });
    await sent(other, x.id, x.email, iso(-H), { Status: 'Queued', SentAt: null, ScheduledFor: '2026-11-13T07:00:00.000Z' }); // 01:00 Chicago tomorrow
    const c2 = await contact();
    const [d2] = await evaluate(ctx, [input(c2, await enrolment(id, c2.id, other))]);
    expect(outcome(d2)).toBe('send');
  });

  it('a daylight-saving day is the owner local day of 25 or 23 hours', async () => {
    expect(localDay('America/Chicago', new Date('2026-11-01T12:00:00Z'))).toEqual({
      start: new Date('2026-11-01T05:00:00Z'), end: new Date('2026-11-02T06:00:00Z'),
    });
    expect(localDay('America/Chicago', new Date('2026-03-08T18:00:00Z'))).toEqual({
      start: new Date('2026-03-08T06:00:00Z'), end: new Date('2026-03-09T05:00:00Z'),
    });
    // A send at 00:10 CDT on 1 November still counts at 23:00 CST that day, almost 24 hours later.
    const id = await salesSequence('DST day', { MailboxDailyCap: 50 });
    const box = await smallBox(1);
    const x = await contact();
    await sent(box, x.id, x.email, '2026-11-01T05:10:00.000Z');
    const c = await contact();
    const [d] = await evaluate(ctx, [input(c, await enrolment(id, c.id, box), new Date('2026-11-02T05:00:00Z'))]);
    expect(outcome(d)).toBe('mailbox_cap');
    expect(d!.outcome === 'defer' && d!.retryAt.toISOString()).toBe('2026-11-02T06:00:00.000Z');
    const c2 = await contact();
    const [next] = await evaluate(ctx, [input(c2, await enrolment(id, c2.id, box), new Date('2026-11-02T06:00:00Z'))]);
    expect(outcome(next)).toBe('send');
  });
});

describe('audit and references', () => {
  const actions = async (recordId: string) =>
    (await rows<{ action: string }>(ctx.db, sql`select "action" from "audit_event" where "record_id" = ${recordId}`)).map((r) => r.action);

  it('updateSequenceSettings and setMailboxDailyCap each write an audit event', async () => {
    const id = await salesSequence('Audited');
    await updateSequenceSettings(ctx, { sequenceId: id, paceMinutes: 12 });
    expect(await actions(id)).toContain('UpdateSettings');
    await setMailboxDailyCap(ctx, { mailboxConnectionId: ids.roomy!, dailySendCap: 190 });
    expect(await actions(ids.roomy!)).toContain('SetDailySendCap');
  });

  it('a campaign that does not exist is refused, through the service and the tool, and nothing changes', async () => {
    const id = await salesSequence('Bad campaign');
    const someContact = await contact();
    expect(await code(updateSequenceSettings(ctx, { sequenceId: id, campaignId: someContact.id }))).toBe('NOT_FOUND');
    const t = MU_TOOLS.find((x) => x.name === 'update_sequence_settings')!;
    expect(await code(t.run(ctx, { sequenceId: id, campaignId: 'cmp_doesnotexist', paceMinutes: 30 } as never))).toBe('NOT_FOUND');
    const s = (await loadRaw(ctx, obj('Sequence'), id, { unscoped: true }))!;
    expect(s.CampaignId ?? null).toBeNull();
    expect(s.PaceMinutes).toBe(5);
  });
});

describe('the screen and the gate use one time zone', () => {
  it('an owner with no valid zone falls back to the org default zone for both', async () => {
    const { ctx: owner } = await addUser(w, 'Zed', 'Sales');
    await rows(ctx.db, sql`update "app_user" set "time_zone" = 'Not/AZone' where "id" = ${owner.actor.userId} returning "id"`);
    const [before] = await rows<{ tz: string }>(ctx.db, sql`select "default_time_zone" as "tz" from "marketing_settings" where "name" = 'default'`);
    await rows(ctx.db, sql`update "marketing_settings" set "default_time_zone" = 'America/Los_Angeles' where "name" = 'default' returning "id"`);
    try {
      const box = (await create(ctx, 'MailboxConnection', {
        Name: 'zed', UserId: owner.actor.userId, Provider: 'Google', EmailAddress: 'zed-box@example.test', Status: 'Connected', GrantedScopes: SEND_SCOPE, DailySendCap: 2,
      }, SYS)).Id as string;
      const x = await contact();
      await sent(box, x.id, x.email, '2026-11-12T07:30:00.000Z'); // 23:30 on the 11th in Los Angeles, 01:30 on the 12th in Chicago
      await sent(box, x.id, x.email, '2026-11-12T09:00:00.000Z'); // 01:00 on the 12th in Los Angeles
      const id = await salesSequence('Zone parity', { MailboxDailyCap: 50 });
      const c = await contact();
      const e = await enrolment(id, c.id, box);
      const v = await sequenceSettingsView(ctx, id);
      const m = v.mailboxes.find((b) => b.id === box)!;
      expect(m.timeZone).toBe('America/Los_Angeles');
      expect(m.sentToday).toBe(1);
      const [d] = await evaluate(ctx, [input(c, e)]);
      expect(outcome(d)).toBe('send'); // one of two used today, as the screen says
    } finally {
      await rows(ctx.db, sql`update "marketing_settings" set "default_time_zone" = ${before?.tz ?? 'America/Chicago'} where "name" = 'default' returning "id"`);
    }
  });
});
