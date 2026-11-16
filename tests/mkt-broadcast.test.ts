/** Package 2.7: broadcast pipeline. Approve, snapshot, dispatch, throttle, warm-up, time zone, A/B, auto-pause, at-most-once. */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import {
  cancelBroadcast, checkAutoPause, createBroadcast, exemptFromCap, pauseBroadcast, pickWinner, prepareSchedule, resumeBroadcast,
  scheduleBroadcast, snapshotBroadcast, updateBroadcast,
} from '../src/marketing/broadcast';
import { recordConsent, suppress } from '../src/marketing/consent';
import { dispatchDue } from '../src/marketing/dispatch';
import { addToList } from '../src/marketing/lists';
import { settingsRow } from '../src/marketing/setup';
import type { AbTest, OutboundMessage } from '../src/marketing/types';
import type { Ctx } from '../src/platform/context';
import { tick } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z'); // Thursday 09:00 in Chicago
const MIN = 60_000;
const H = 60 * MIN;
const SYS = { system: true } as const;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
const INBOX = 'sandbox-inbox@example.test';

let w: World;
let ctx: Ctx;
let viewer: Ctx; // Contributor: no marketing.send, no marketing.exemptCap
let n = 0;
const ids = {} as Record<string, string>;
let fake: ReturnType<typeof fakeProvider>;
let savedInbox: string | undefined;
let savedBase: string | undefined;

const withNow = (c: Ctx, d: Date): Ctx => ({ ...c, now: d });

async function contacts(k: number, extra: Record<string, unknown> = {}): Promise<{ id: string; email: string }[]> {
  const out: { id: string; email: string }[] = [];
  for (let i = 0; i < k; i++) {
    n += 1;
    const email = `bc${n}@example.test`;
    const c = await create(ctx, 'Contact', { FirstName: `First${n}`, LastName: `Bc${n}`, Email: email, ...extra }, SYS);
    out.push({ id: c.Id as string, email });
  }
  return out;
}
async function list(contactIds: string[]): Promise<string> {
  n += 1;
  const l = await create(ctx, 'List', { Name: `Bc list ${n}`, Kind: 'Static' }, SYS);
  if (contactIds.length) await addToList(ctx, l.Id as string, contactIds);
  return l.Id as string;
}
/** A Marketing email with a stored current version (Ready unless the version carries a check error). */
async function readyEmail(opts: { errors?: boolean; ready?: boolean } = {}): Promise<{ emailId: string; versionId: string }> {
  n += 1;
  const e = await create(ctx, 'Email', { Name: `Bc email ${n}`, Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: ids.news, Subject: `Hello ${n}` }, SYS);
  const v = await create(ctx, 'EmailVersion', {
    Name: `Bc email ${n} v1`, EmailId: e.Id, VersionNumber: 1, Document: { version: 1, root: [], blocks: {} }, Subject: 'Hello {{ contact.FirstName }}',
    Html: '<html><body><p>Hi {{ contact.FirstName }}</p><a href="https://example.com/x">Read</a></body></html>', Text: 'Hi {{ contact.FirstName }}',
    Links: ['https://example.com/x'],
    CheckResults: opts.errors ? [{ code: 'unsubscribe.missing', level: 'error', message: 'No unsubscribe link.' }] : [{ code: 'subject.long', level: 'warning', message: 'Long subject.' }],
  }, SYS);
  await update(ctx, 'Email', e.Id as string, { CurrentVersionId: v.Id, Status: opts.errors || opts.ready === false ? 'Draft' : 'Ready' }, SYS);
  return { emailId: e.Id as string, versionId: v.Id as string };
}
async function broadcastTo(contactIds: string[], patch: Parameters<typeof updateBroadcast>[2] = {}, extra: { campaignId?: string } = {}) {
  const { emailId, versionId } = await readyEmail();
  const listId = await list(contactIds);
  n += 1;
  const b = await createBroadcast(ctx, { name: `Bc broadcast ${n}`, emailId, listId, ...extra });
  const id = b.Id as string;
  await updateBroadcast(ctx, id, { scheduledAt: NOW.toISOString(), ...patch });
  return { id, emailId, versionId, listId };
}
async function sendsOf(broadcastId: string) {
  return rows(w.handle.db, sql`select * from "send" where "broadcast_id" = ${broadcastId} order by "contact_id"`);
}
async function bcRow(id: string) {
  const [r] = await rows(w.handle.db, sql`select * from "broadcast" where "id" = ${id}`);
  return r!;
}
const sentIds = (msgs: OutboundMessage[]) => msgs.map((m) => m.tags.send_id);
/** The subject without the sandbox's `[sandbox: <address>] ` prefix. */
const subj = (m: OutboundMessage) => m.subject.replace(/^\[sandbox: [^\]]+\] /, '');
const msgsOf = (f: ReturnType<typeof fakeProvider>): OutboundMessage[] => f.accepted().map((a) => a.msg);
/** Schedule, snapshot and dispatch at `when`. */
async function runAt(id: string, when: Date, limit?: number) {
  await scheduleBroadcast(ctx, id);
  await snapshotBroadcast(ctx, id, when);
  return dispatchDue(ctx, { now: when, limit });
}

beforeAll(async () => {
  w = await world(NOW.toISOString());
  ctx = w.owner;
  viewer = (await addUser(w, 'Viewer', 'Contributor')).ctx;
  const s = await settingsRow(ctx);
  // Quiet hours off for these tests (start = end means always allowed); the gate tests cover quiet hours.
  await update(ctx, 'MarketingSettings', s.Id as string, { QuietStartMinute: 0, QuietEndMinute: 0, PauseMinSample: 10 }, SYS);
  ids.domain = (await create(ctx, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS)).Id as string;
  ids.news = (await create(ctx, 'SubscriptionType', { Name: 'Bc news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
});

beforeEach(() => {
  savedInbox = process.env.MKT_SANDBOX_INBOX;
  process.env.MKT_SANDBOX_INBOX = INBOX;
  savedBase = process.env.OPS_BASE_URL;
  process.env.OPS_BASE_URL = 'https://ops.example.test';
  fake = fakeProvider();
  setEmailChannel(fake);
});
afterEach(async () => {
  if (savedInbox === undefined) delete process.env.MKT_SANDBOX_INBOX;
  else process.env.MKT_SANDBOX_INBOX = savedInbox;
  if (savedBase === undefined) delete process.env.OPS_BASE_URL;
  else process.env.OPS_BASE_URL = savedBase;
  setEmailChannel(null);
  // Each test owns its sends: anything a test left queued must not be delivered by a later test's dispatch.
  await w.handle.db.execute(sql`update "send" set "status" = 'Cancelled' where "status" = 'Queued'`);
});

describe('drafts and permissions', () => {
  it('create and update need marketing.edit; edits only while Draft or Paused', async () => {
    const { emailId } = await readyEmail();
    const listId = await list([]);
    expect(await code(createBroadcast(viewer, { name: 'Nope', emailId, listId }))).toBe('PERMISSION_DENIED');
    expect(await code(createBroadcast(ctx, { name: 'No audience', emailId }))).toBe('VALIDATION');
    const b = await createBroadcast(ctx, { name: 'Draft one', emailId, listId });
    expect(b.Status).toBe('Draft');
    expect(await code(updateBroadcast(viewer, b.Id as string, { throttlePerHour: 10 }))).toBe('PERMISSION_DENIED');
    const u = await updateBroadcast(ctx, b.Id as string, { throttlePerHour: 10, recipientTimeZone: true });
    expect(u.ThrottlePerHour).toBe(10);
    expect(await code(updateBroadcast(ctx, b.Id as string, { abTest: { variants: [{ key: 'a' }], samplePercent: 20, waitMinutes: 60 } }))).toBe('VALIDATION');
    await scheduleBroadcast(ctx, b.Id as string);
    expect(await code(updateBroadcast(ctx, b.Id as string, { throttlePerHour: 5 }))).toBe('CONFLICT');
  });

  it('a Draft accepts a new email, audience, exclude lists and A/B off; Scheduled and later refuse them', async () => {
    const { emailId } = await readyEmail();
    const other = await readyEmail();
    const listId = await list([]);
    const list2 = await list([]);
    const ab: AbTest = { variants: [{ key: 'a' }, { key: 'b' }], samplePercent: 20, waitMinutes: 60 };
    const b = await createBroadcast(ctx, { name: 'Draft swap', emailId, listId });
    const id = b.Id as string;
    await updateBroadcast(ctx, id, { abTest: ab });
    expect((await bcRow(id)).ab_test).toBeTruthy();
    const u = await updateBroadcast(ctx, id, { emailId: other.emailId, listId: list2, excludeListIds: [listId], abTest: null });
    expect([u.EmailId, u.ListId, u.AbTest]).toEqual([other.emailId, list2, null]);
    expect(u.ExcludeListIds).toEqual([listId]);
    const seg = (await create(ctx, 'Segment', { Name: `Draft seg ${n}`, Rules: { field: 'Email', op: 'notNull' } }, SYS)).Id as string;
    expect(await code(updateBroadcast(ctx, id, { segmentId: seg }))).toBe('VALIDATION'); // list still set
    const s = await updateBroadcast(ctx, id, { segmentId: seg, listId: null, excludeListIds: null });
    expect([s.SegmentId, s.ListId, s.ExcludeListIds]).toEqual([seg, null, null]);
    await updateBroadcast(ctx, id, { scheduledAt: NOW.toISOString() });
    await scheduleBroadcast(ctx, id);
    expect(await code(updateBroadcast(ctx, id, { emailId }))).toBe('CONFLICT');
    expect(await code(updateBroadcast(ctx, id, { listId: list2, segmentId: null }))).toBe('CONFLICT');
    expect(await code(updateBroadcast(ctx, id, { excludeListIds: [] }))).toBe('CONFLICT');
    await pauseBroadcast(ctx, id, 'Hold');
    expect(await code(updateBroadcast(ctx, id, { emailId }))).toBe('CONFLICT');
    expect((await updateBroadcast(ctx, id, { abTest: null })).AbTest).toBeNull();
  });

  it('Broadcast is service-only: the record verbs cannot set CapExempt or Status', async () => {
    const { id } = await broadcastTo([]);
    expect(await code(update(ctx, 'Broadcast', id, { CapExempt: true }))).toBe('UNSUPPORTED');
    expect((await bcRow(id)).cap_exempt).toBe(false);
  });
});

describe('prepareSchedule', () => {
  it('reports audience, expected skips, default-consent-only recipients, schedule and variants, deterministically', async () => {
    const [plain, typeIn, allIn, optedOut, suppressed] = await contacts(5);
    await recordConsent(ctx, { address: typeIn!.email, subscriptionTypeId: ids.news, action: 'OptIn', source: 'Manual', wording: 'Signed up at the event.' });
    await recordConsent(ctx, { address: allIn!.email, action: 'OptIn', source: 'Manual', wording: 'Asked for all our email.' });
    await recordConsent(ctx, { address: optedOut!.email, action: 'OptOut', source: 'Manual', wording: 'Asked us to stop.' });
    await suppress(ctx, { address: suppressed!.email, reason: 'Manual', note: 'test' });
    const ab: AbTest = { variants: [{ key: 'a', subject: 'Subject A' }, { key: 'b', subject: 'Subject B' }], samplePercent: 40, waitMinutes: 90 };
    const { id } = await broadcastTo([plain!.id, typeIn!.id, allIn!.id, optedOut!.id, suppressed!.id], { abTest: ab, throttlePerHour: 500 });
    const p = await prepareSchedule(ctx, id);
    expect(p.audience).toBe(5);
    expect(p.skips).toEqual({ suppressed_manual: 1, unsubscribed_all: 1 });
    expect(p.defaultConsentOnly).toBe(1);
    expect(p.summary).toContain('5');
    expect(p.summary).toMatch(/default consent/i);
    expect(p.summary).toContain(NOW.toISOString());
    expect(p.summary).toMatch(/\ba\b.*\bb\b/);
    expect(p.summary).toContain('40%');
    expect(await prepareSchedule(ctx, id)).toEqual(p);
    // Nothing was written.
    expect(await sendsOf(id)).toHaveLength(0);
    expect((await bcRow(id)).status).toBe('Draft');
  });

  it('names the recipient time zone mode', async () => {
    const [c] = await contacts(1);
    const { id } = await broadcastTo([c!.id], { recipientTimeZone: true });
    expect((await prepareSchedule(ctx, id)).summary).toMatch(/local time/i);
  });
});

describe('scheduleBroadcast', () => {
  it('is denied without marketing.send', async () => {
    const [c] = await contacts(1);
    const { id } = await broadcastTo([c!.id]);
    expect(await code(scheduleBroadcast(viewer, id))).toBe('PERMISSION_DENIED');
    expect((await bcRow(id)).status).toBe('Draft');
  });

  it('refuses an email whose current version has check errors, or that is not Ready', async () => {
    const listId = await list([]);
    const bad = await readyEmail({ errors: true });
    const b1 = await createBroadcast(ctx, { name: 'Bad email', emailId: bad.emailId, listId });
    expect(await code(scheduleBroadcast(ctx, b1.Id as string))).toBe('VALIDATION');
    const draft = await readyEmail({ ready: false });
    const b2 = await createBroadcast(ctx, { name: 'Draft email', emailId: draft.emailId, listId });
    expect(await code(scheduleBroadcast(ctx, b2.Id as string))).toBe('VALIDATION');
  });

  it('freezes the version, records the approver and enqueues the snapshot at ScheduledAt', async () => {
    const [c] = await contacts(1);
    const { id, versionId } = await broadcastTo([c!.id], { scheduledAt: at(2 * H).toISOString() });
    const r = await scheduleBroadcast(ctx, id);
    expect(r.Status).toBe('Scheduled');
    expect(r.EmailVersionId).toBe(versionId);
    expect(r.ApprovedById).toBe(ctx.actor.userId);
    expect(r.ApprovedAt).toBeTruthy();
    const jobs = await rows(w.handle.db, sql`select "kind", "run_at" from "job" where "dedupe_key" = ${`b:${id}`}`);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.kind).toBe('mkt.broadcast.snapshot');
    expect(new Date(jobs[0]!.run_at).toISOString()).toBe(at(2 * H).toISOString());
  });

  it('double schedule and retried snapshot create no second Send', async () => {
    const cs = await contacts(3);
    const { id } = await broadcastTo(cs.map((c) => c.id));
    await scheduleBroadcast(ctx, id);
    await scheduleBroadcast(ctx, id).catch(() => null);
    expect(await rows(w.handle.db, sql`select 1 from "job" where "dedupe_key" = ${`b:${id}`}`)).toHaveLength(1);
    await snapshotBroadcast(ctx, id, NOW);
    await snapshotBroadcast(ctx, id, NOW);
    const s = await sendsOf(id);
    expect(s).toHaveLength(3);
    expect(s.map((x) => x.dedupe_key).sort()).toEqual(cs.map((c) => `b:${id}:${c.id}`).sort());
  });
});

describe('snapshot', () => {
  it('writes one Send per audience contact: blocked with reasons, sendable Queued; counters and status', async () => {
    const [ok1, ok2, out] = await contacts(3);
    await recordConsent(ctx, { address: out!.email, subscriptionTypeId: ids.news, action: 'OptOut', source: 'Manual', wording: 'Not this topic.' });
    const { id, versionId } = await broadcastTo([ok1!.id, ok2!.id, out!.id]);
    await scheduleBroadcast(ctx, id);
    const r = await snapshotBroadcast(ctx, id, NOW);
    expect(r).toEqual({ queued: 2, blocked: 1 });
    const s = await sendsOf(id);
    const byContact = new Map(s.map((x) => [x.contact_id, x]));
    expect(byContact.get(out!.id)!.status).toBe('Blocked');
    expect(byContact.get(out!.id)!.block_reason).toBe('unsubscribed_topic');
    expect(byContact.get(out!.id)!.block_detail).toBeTruthy();
    for (const c of [ok1!, ok2!]) {
      const x = byContact.get(c.id)!;
      expect(x.status).toBe('Queued');
      expect(new Date(x.scheduled_for).toISOString()).toBe(NOW.toISOString());
      expect(x.email_version_id).toBe(versionId);
      expect(x.sending_domain_id).toBe(ids.domain);
      expect(x.origin).toBe('Broadcast');
      expect(x.class).toBe('Marketing');
    }
    const b = await bcRow(id);
    expect(b.status).toBe('Sending');
    expect([b.recipients, b.queued, b.blocked]).toEqual([3, 2, 1]);
  });

  it('recipient time zone: the same local wall-clock time in each contact\'s zone, else the default zone', async () => {
    const [ny] = await contacts(1, { TimeZone: 'America/New_York' });
    const [la] = await contacts(1, { TimeZone: 'America/Los_Angeles' });
    const [none] = await contacts(1);
    const sched = new Date('2026-11-13T15:00:00Z'); // 09:00 in Chicago
    const { id } = await broadcastTo([ny!.id, la!.id, none!.id], { scheduledAt: sched.toISOString(), recipientTimeZone: true });
    await scheduleBroadcast(ctx, id);
    await snapshotBroadcast(ctx, id, new Date('2026-11-13T01:00:00Z'));
    const s = new Map((await sendsOf(id)).map((x) => [x.contact_id, new Date(x.scheduled_for).toISOString()]));
    expect(s.get(ny!.id)).toBe('2026-11-13T14:00:00.000Z');
    expect(s.get(la!.id)).toBe('2026-11-13T17:00:00.000Z');
    expect(s.get(none!.id)).toBe('2026-11-13T15:00:00.000Z');
    const r = await dispatchDue(ctx, { now: new Date('2026-11-13T14:30:00Z') });
    expect(r.sent).toBe(1);
    expect(msgsOf(fake)).toHaveLength(1);
  });
});

describe('dispatch', () => {
  it('delivers through the sandbox, marks Sent with the provider id, counts, finishes, and notes the campaign', async () => {
    const camp = await create(ctx, 'Campaign', { Name: `Bc campaign ${++n}`, UtmCampaign: `bc-campaign-${n}` }, SYS);
    const cs = await contacts(2);
    const { id } = await broadcastTo(cs.map((c) => c.id), {}, { campaignId: camp.Id as string });
    const r = await runAt(id, NOW);
    expect(r).toEqual({ sent: 2, blocked: 0, deferred: 0, failed: 0 });
    const msgs = msgsOf(fake);
    expect(msgs).toHaveLength(2);
    for (const m of msgs) {
      expect(m.to).toBe(INBOX);
      expect(m.headers['List-Unsubscribe']).toBeTruthy();
    }
    const s = await sendsOf(id);
    for (const x of s) {
      expect(x.status).toBe('Sent');
      expect(x.provider_message_id).toMatch(/^0100[0-9a-f]{12}-/);
      expect(new Date(x.sent_at).toISOString()).toBe(NOW.toISOString());
      expect(new Date(x.sending_at).toISOString()).toBe(NOW.toISOString());
      expect(x.redirected).toBe(true);
    }
    expect(new Set(sentIds(msgs))).toEqual(new Set(s.map((x) => x.id)));
    const b = await bcRow(id);
    expect(b.status).toBe('Sent');
    expect([b.sent, b.queued]).toEqual([2, 0]);
    const members = await rows(w.handle.db, sql`select "status" from "campaign_member" where "campaign_id" = ${camp.Id}`);
    expect(members.map((m) => m.status)).toEqual(['Sent', 'Sent']);
  });

  it('an unsubscribe after the snapshot drops the queued send at dispatch', async () => {
    const [stay, leave] = await contacts(2);
    const { id } = await broadcastTo([stay!.id, leave!.id]);
    await scheduleBroadcast(ctx, id);
    expect(await snapshotBroadcast(ctx, id, NOW)).toEqual({ queued: 2, blocked: 0 });
    await recordConsent(ctx, { address: leave!.email, action: 'OptOut', source: 'Manual', wording: 'Stop everything.' });
    const r = await dispatchDue(ctx, { now: NOW });
    expect(r.sent).toBe(1);
    expect(r.blocked).toBe(1);
    const s = new Map((await sendsOf(id)).map((x) => [x.contact_id, x]));
    expect(s.get(leave!.id)!.status).toBe('Blocked');
    expect(s.get(leave!.id)!.block_reason).toBe('unsubscribed_all');
    expect(sentIds(msgsOf(fake))).toEqual([s.get(stay!.id)!.id]);
  });

  it('a crash after the provider accepted never resends: Sending, then Unknown after 15 minutes', async () => {
    fake = fakeProvider({ crashAfterAccept: (k) => k === 2 });
    setEmailChannel(fake);
    const cs = await contacts(3);
    const { id } = await broadcastTo(cs.map((c) => c.id));
    await runAt(id, NOW);
    const s1 = await sendsOf(id);
    const crashed = s1.filter((x) => x.status === 'Sending');
    expect(crashed).toHaveLength(1);
    expect(s1.filter((x) => x.status === 'Sent')).toHaveLength(2);
    await dispatchDue(ctx, { now: at(5 * MIN) });
    expect((await sendsOf(id)).find((x) => x.id === crashed[0]!.id)!.status).toBe('Sending');
    await dispatchDue(ctx, { now: at(16 * MIN) });
    await dispatchDue(ctx, { now: at(30 * MIN) });
    expect((await sendsOf(id)).find((x) => x.id === crashed[0]!.id)!.status).toBe('Unknown');
    const ids3 = sentIds(msgsOf(fake));
    expect(ids3).toHaveLength(3);
    expect(new Set(ids3).size).toBe(3);
    expect((await bcRow(id)).status).toBe('Sent');
  });

  it('a provider error re-queues up to 3 times with the count in BlockDetail, then Failed', async () => {
    fake = fakeProvider({ failEvery: 1 });
    setEmailChannel(fake);
    const [c] = await contacts(1);
    const { id } = await broadcastTo([c!.id]);
    const r = await runAt(id, NOW);
    expect(r.failed).toBe(1);
    let [s] = await sendsOf(id);
    expect(s!.status).toBe('Queued');
    expect(s!.block_detail).toMatch(/1/);
    for (let k = 1; k <= 5; k++) await dispatchDue(ctx, { now: at(k * H) });
    [s] = await sendsOf(id);
    expect(s!.status).toBe('Failed');
    expect(s!.block_detail).toMatch(/3/);
    expect(msgsOf(fake)).toHaveLength(0);
  });

  it('throttle defers beyond ThrottlePerHour', async () => {
    const cs = await contacts(5);
    const { id } = await broadcastTo(cs.map((c) => c.id), { throttlePerHour: 2 });
    const r = await runAt(id, NOW);
    expect(r.sent).toBe(2);
    expect(r.deferred).toBe(3);
    const q = (await sendsOf(id)).filter((x) => x.status === 'Queued');
    expect(q).toHaveLength(3);
    for (const x of q) {
      expect(x.defer_reason).toBe('throttle');
      expect(new Date(x.scheduled_for).getTime()).toBeGreaterThan(NOW.getTime());
    }
    const r2 = await dispatchDue(ctx, { now: at(H + MIN) });
    expect(r2.sent).toBe(2);
  });

  it('the domain warm-up limit defers', async () => {
    const [{ n: sentToday }] = await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as "n" from "send" where "sending_domain_id" = ${ids.domain}
      and "status" = 'Sent' and "sent_at" >= '2026-11-12T00:00:00Z'`) as [{ n: number }];
    await update(ctx, 'SendingDomain', ids.domain!, { WarmupStartedOn: '2026-11-12', WarmupPlan: [sentToday + 2] }, SYS);
    try {
      const cs = await contacts(4);
      const { id } = await broadcastTo(cs.map((c) => c.id));
      const r = await runAt(id, NOW);
      expect(r.sent).toBe(2);
      expect(r.deferred).toBe(2);
      const q = (await sendsOf(id)).filter((x) => x.status === 'Queued');
      expect(q.map((x) => x.defer_reason)).toEqual(['domain_daily_limit', 'domain_daily_limit']);
    } finally {
      await update(ctx, 'SendingDomain', ids.domain!, { WarmupStartedOn: null, WarmupPlan: null }, SYS);
    }
  });

  it('sequence sends are left untouched, with or without ScheduledFor (2.8 delivers its own)', async () => {
    const [c1, c2] = await contacts(2);
    const { emailId, versionId } = await readyEmail();
    const seq = await create(ctx, 'Sequence', { Name: `Bc nurture ${++n}`, Kind: 'Marketing', Status: 'Active', SubscriptionTypeId: ids.news }, SYS);
    await create(ctx, 'SequenceStep', { Name: 'st1', SequenceId: seq.Id, StepNumber: 1, Type: 'AutoEmail', DelayMinutes: 0, EmailId: emailId }, SYS);
    const enr = await ledger.append(ctx, 'Enrollment', [c1!, c2!].map((c) => ({
      SequenceId: seq.Id, ContactId: c.id, Kind: 'Marketing', Status: 'Active', StepNumber: 1, EnrolledAt: NOW.toISOString(),
    })));
    const [own, ours] = await ledger.append(ctx, 'Send', [c1!, c2!].map((c, i) => ({
      ContactId: c.id, ToAddress: c.email, Origin: 'Sequence', EnrollmentId: enr[i], StepNumber: 1, EmailId: emailId, EmailVersionId: versionId,
      Class: 'Marketing', Channel: 'Ses', SubscriptionTypeId: ids.news, SendingDomainId: ids.domain, Status: 'Queued',
      ScheduledFor: i === 0 ? null : at(-MIN).toISOString(), DedupeKey: `seqtest:${enr[i]}`,
    })));
    await dispatchDue(ctx, { now: NOW });
    const got = new Map((await rows(w.handle.db, sql`select "id", "status" from "send" where "id" in (${own}, ${ours})`)).map((r) => [r.id, r.status]));
    expect(got.get(own!)).toBe('Queued');
    expect(got.get(ours!)).toBe('Queued');
    const after = await rows(w.handle.db, sql`select "status", "sending_at", "scheduled_for", "defer_reason", "block_reason" from "send" where "id" = ${ours}`);
    expect(after[0]).toMatchObject({ status: 'Queued', sending_at: null, defer_reason: null, block_reason: null });
    expect(new Date(after[0]!.scheduled_for).toISOString()).toBe(at(-MIN).toISOString());
    expect(msgsOf(fake)).toHaveLength(0);
  });
});

describe('A/B by human clicks', () => {
  const ab: AbTest = { variants: [{ key: 'a', subject: 'Subject A' }, { key: 'b', subject: 'Subject B' }], samplePercent: 40, waitMinutes: 60 };

  it('samples evenly, holds the rest until the winner, picks the winner by unique human clicks', async () => {
    const cs = await contacts(10);
    const { id } = await broadcastTo(cs.map((c) => c.id), { abTest: ab });
    await scheduleBroadcast(ctx, id);
    await snapshotBroadcast(ctx, id, NOW);
    const s = await sendsOf(id);
    const a = s.filter((x) => x.variant === 'a');
    const b = s.filter((x) => x.variant === 'b');
    const held = s.filter((x) => x.variant == null);
    expect([a.length, b.length, held.length]).toEqual([2, 2, 6]);
    for (const x of held) {
      expect(x.status).toBe('Queued');
      expect(new Date(x.scheduled_for).toISOString()).toBe(at(60 * MIN).toISOString());
    }
    const winnerJob = await rows(w.handle.db, sql`select "kind", "run_at" from "job" where "dedupe_key" = ${`w:${id}`}`);
    expect(winnerJob).toHaveLength(1);
    expect(winnerJob[0]!.kind).toBe('mkt.broadcast.winner');
    expect(new Date(winnerJob[0]!.run_at).toISOString()).toBe(at(60 * MIN).toISOString());

    const r = await dispatchDue(ctx, { now: NOW });
    expect(r.sent).toBe(4);
    expect(msgsOf(fake).map(subj).sort()).toEqual(['Subject A', 'Subject A', 'Subject B', 'Subject B']);
    // Held sends stay held even when their time has come, until a winner exists.
    expect((await dispatchDue(ctx, { now: at(61 * MIN) })).sent).toBe(0);

    // Variant a: three bot clicks; variant b: one human click (twice on the same send counts once).
    const ev = (sendId: string, isBot: boolean, k: number) => ({
      SendId: sendId, Type: 'Clicked', LinkIndex: 0, IsBot: isBot, IsMachineOpen: false, Source: 'Own', ProviderEventId: `own:click:${sendId}:${k}`,
      OccurredAt: at(10 * MIN).toISOString(),
    });
    await ledger.append(ctx, 'MessageEvent', [ev(a[0]!.id, true, 1), ev(a[1]!.id, true, 2), ev(a[0]!.id, true, 3), ev(b[0]!.id, false, 4), ev(b[0]!.id, false, 5)]);
    const pick = await pickWinner(ctx, id, at(60 * MIN));
    expect(pick.winner).toBe('b');
    expect(pick.byVariant).toEqual({ a: { sent: 2, humanClicks: 0 }, b: { sent: 2, humanClicks: 1 } });
    expect((await bcRow(id)).winner_variant).toBe('b');
    expect((await pickWinner(ctx, id, at(70 * MIN))).winner).toBe('b');

    const r2 = await dispatchDue(ctx, { now: at(61 * MIN) });
    expect(r2.sent).toBe(6);
    expect(msgsOf(fake).slice(4).map(subj)).toEqual(Array(6).fill('Subject B'));
    expect((await sendsOf(id)).every((x) => x.status === 'Sent' && x.variant != null)).toBe(true);
    expect((await bcRow(id)).status).toBe('Sent');
  });

  it('a tie goes to the first variant', async () => {
    const cs = await contacts(5);
    const { id } = await broadcastTo(cs.map((c) => c.id), { abTest: { ...ab, variants: [{ key: 'x', subject: 'X' }, { key: 'y', subject: 'Y' }] } });
    await runAt(id, NOW);
    expect((await pickWinner(ctx, id, at(60 * MIN))).winner).toBe('x');
  });
});

describe('auto-pause', () => {
  async function sentBroadcast(k: number) {
    const cs = await contacts(k);
    const { id } = await broadcastTo(cs.map((c) => c.id));
    await runAt(id, NOW, 10);
    return id;
  }

  it('stays running below the minimum sample', async () => {
    const id = await sentBroadcast(5);
    const s = await sendsOf(id);
    await ledger.update(ctx, 'Send', [s[0]!.id], { ComplainedAt: NOW.toISOString() });
    expect(await checkAutoPause(ctx, id)).toEqual({ paused: false });
  });

  it('pauses on complaints above PauseComplaintPermille and stops dispatch', async () => {
    const id = await sentBroadcast(15);
    const s = (await sendsOf(id)).filter((x) => x.status === 'Sent');
    expect(s).toHaveLength(10);
    await ledger.update(ctx, 'Send', [s[0]!.id], { ComplainedAt: NOW.toISOString() });
    const r = await checkAutoPause(ctx, id);
    expect(r.paused).toBe(true);
    expect(r.reason).toMatch(/complain/i);
    const b = await bcRow(id);
    expect(b.status).toBe('Paused');
    expect(b.paused_reason).toMatch(/complain/i);
    const before = msgsOf(fake).length;
    await dispatchDue(ctx, { now: at(MIN) });
    expect(msgsOf(fake).length).toBe(before);
    expect((await sendsOf(id)).filter((x) => x.status === 'Queued')).toHaveLength(5);
    expect(await code(resumeBroadcast(viewer, id))).toBe('PERMISSION_DENIED');
    expect((await resumeBroadcast(ctx, id)).Status).toBe('Sending');
    expect((await dispatchDue(ctx, { now: at(2 * MIN) })).sent).toBe(5);
  });

  it('pauses on hard bounces above PauseHardBouncePercent (dispatch checks after counters change)', async () => {
    const cs = await contacts(12);
    const { id } = await broadcastTo(cs.map((c) => c.id), { throttlePerHour: 10 });
    await runAt(id, NOW);
    const s = (await sendsOf(id)).filter((x) => x.status === 'Sent');
    await ledger.update(ctx, 'Send', [s[0]!.id], { BouncedAt: NOW.toISOString(), BounceType: 'Hard' });
    await dispatchDue(ctx, { now: at(2 * H) });
    const b = await bcRow(id);
    expect(b.status).toBe('Paused');
    expect(b.paused_reason).toMatch(/bounce/i);
    expect((await sendsOf(id)).filter((x) => x.status === 'Queued')).toHaveLength(2);
  });
});

describe('cap exemption, pause and cancel', () => {
  it('cap exemption only through exemptFromCap (marketing.exemptCap), audited with the reason', async () => {
    const [c] = await contacts(1);
    const { emailId } = await readyEmail();
    await ledger.append(ctx, 'Send', [0, 1, 2, 3].map((k) => ({
      ContactId: c!.id, ToAddress: c!.email, Origin: 'Broadcast', EmailId: emailId, Class: 'Marketing', Channel: 'Ses', Status: 'Sent',
      SentAt: at(-(k + 1) * H).toISOString(), DedupeKey: `capfill:${c!.id}:${k}`,
    })));
    const capped = await broadcastTo([c!.id]);
    await scheduleBroadcast(ctx, capped.id);
    await snapshotBroadcast(ctx, capped.id, NOW);
    expect((await sendsOf(capped.id))[0]!.block_reason).toBe('frequency_capped');

    const exempt = await broadcastTo([c!.id]);
    expect(await code(exemptFromCap(viewer, exempt.id, 'Board asked for it'))).toBe('PERMISSION_DENIED');
    expect(await code(exemptFromCap(ctx, exempt.id, ''))).toBe('VALIDATION');
    const r = await exemptFromCap(ctx, exempt.id, 'Event cancellation notice');
    expect(r.CapExempt).toBe(true);
    const audits = await rows(w.handle.db, sql`select "action", "after" from "audit_event" where "record_id" = ${exempt.id} and "action" like 'ExemptFromCap%'`);
    expect(audits.length).toBeGreaterThan(0);
    expect(JSON.stringify(audits.map((a) => a.after))).toContain('Event cancellation notice');
    await scheduleBroadcast(ctx, exempt.id);
    await snapshotBroadcast(ctx, exempt.id, NOW);
    expect((await sendsOf(exempt.id))[0]!.status).toBe('Queued');
  });

  it('pause works any time before Sent; cancel drops queued sends and is refused after Sent', async () => {
    const cs = await contacts(2);
    const p = await broadcastTo(cs.map((c) => c.id));
    await scheduleBroadcast(ctx, p.id);
    expect((await pauseBroadcast(ctx, p.id, 'Wrong date')).Status).toBe('Paused');
    expect(await snapshotBroadcast(ctx, p.id, NOW)).toEqual({ queued: 0, blocked: 0 });
    expect((await updateBroadcast(ctx, p.id, { throttlePerHour: 50 })).ThrottlePerHour).toBe(50);
    expect((await resumeBroadcast(ctx, p.id)).Status).toBe('Scheduled');

    const c2 = await contacts(2);
    const k = await broadcastTo(c2.map((c) => c.id));
    await scheduleBroadcast(ctx, k.id);
    await snapshotBroadcast(ctx, k.id, NOW);
    expect((await cancelBroadcast(ctx, k.id)).Status).toBe('Cancelled');
    expect((await sendsOf(k.id)).map((x) => x.status)).toEqual(['Cancelled', 'Cancelled']);
    await dispatchDue(ctx, { now: NOW });
    expect(msgsOf(fake)).toHaveLength(0);

    const [c3] = await contacts(1);
    const done = await broadcastTo([c3!.id]);
    await runAt(done.id, NOW);
    expect(await code(cancelBroadcast(ctx, done.id))).toBe('CONFLICT');
    expect(await code(pauseBroadcast(ctx, done.id, 'late'))).toBe('CONFLICT');
  });
});

describe('jobs', () => {
  it('the snapshot, dispatch and deliver jobs run the pipeline through the queue', async () => {
    const cs = await contacts(3);
    const when = new Date('2026-11-14T15:00:00Z');
    const { id } = await broadcastTo(cs.map((c) => c.id), { scheduledAt: when.toISOString() });
    await scheduleBroadcast(ctx, id);
    for (let k = 0; k < 4; k++) await tick(w.handle.db, { now: new Date(when.getTime() + k * MIN), limit: 500, budgetMs: 120_000 });
    const s = await sendsOf(id);
    expect(s.map((x) => x.status)).toEqual(['Sent', 'Sent', 'Sent']);
    const mine = new Set(s.map((x) => x.id));
    expect(sentIds(msgsOf(fake)).filter((x) => mine.has(x)).sort()).toEqual([...mine].sort());
    expect((await bcRow(id)).status).toBe('Sent');
  });

  it('a crash after accept inside the deliver job is never re-run against the provider', async () => {
    let crashed = false;
    const real = fakeProvider();
    const cs = await contacts(2);
    // The provider accepts, then the process dies (the sandbox puts the original address in the subject).
    setEmailChannel({ name: 'Ses', async send(m: OutboundMessage) {
      const r = await real.send(m);
      if (!crashed && m.subject.includes(cs[0]!.email)) { crashed = true; throw new Error('process died after the provider accepted'); }
      return r;
    } });
    const when = new Date('2026-11-15T15:00:00Z');
    const { id } = await broadcastTo(cs.map((c) => c.id), { scheduledAt: when.toISOString() });
    await scheduleBroadcast(ctx, id);
    for (let k = 0; k < 40; k++) await tick(w.handle.db, { now: new Date(when.getTime() + k * MIN), limit: 500, budgetMs: 120_000 });
    const s = await sendsOf(id);
    const mine = new Set(s.map((x) => x.id));
    const accepted = sentIds(msgsOf(real)).filter((x) => mine.has(x));
    expect(new Set(accepted).size).toBe(accepted.length);
    expect(s.every((x) => ['Sent', 'Unknown'].includes(x.status as string))).toBe(true);
    expect(s.some((x) => x.status === 'Unknown')).toBe(true);
  });
});

describe('scale', () => {
  it('5,000 sends with crashes after accept: no duplicate accept per Send, no duplicate Send per (broadcast, contact)', async () => {
    const [seed] = await contacts(1);
    const cols = (await rows<{ column_name: string }>(w.handle.db, sql`select column_name from information_schema.columns where table_name = 'contact' order by ordinal_position`)).map((c) => c.column_name);
    const pick = cols.map((c) => (c === 'id' ? `'con_bulk' || g::text` : c === 'email' ? `'bulk' || g::text || '@example.test'` : `"${c}"`)).join(', ');
    await w.handle.db.execute(sql.raw(`insert into "contact" (${cols.map((c) => `"${c}"`).join(', ')}) select ${pick} from "contact", generate_series(1, 4999) g where "id" = '${seed!.id}'`));
    const all = [seed!.id, ...Array.from({ length: 4999 }, (_, i) => `con_bulk${i + 1}`)];
    const crashes = new Set([7, 1500, 3333, 4999]);
    fake = fakeProvider({ crashAfterAccept: (k) => crashes.has(k) });
    setEmailChannel(fake);
    const { emailId } = await readyEmail();
    const l = await create(ctx, 'List', { Name: `Bulk ${++n}`, Kind: 'Static' }, SYS);
    await ledger.append(ctx, 'ListMember', all.map((c) => ({ ListId: l.Id, ContactId: c, AddedAt: NOW.toISOString(), Source: 'Manual' })));
    const b = await createBroadcast(ctx, { name: `Bulk broadcast ${n}`, emailId, listId: l.Id as string });
    const id = b.Id as string;
    await updateBroadcast(ctx, id, { scheduledAt: NOW.toISOString() });
    await scheduleBroadcast(ctx, id);
    expect(await snapshotBroadcast(ctx, id, NOW)).toEqual({ queued: 5000, blocked: 0 });
    await snapshotBroadcast(ctx, id, NOW); // a retried snapshot
    let t = NOW.getTime();
    for (let k = 0; k < 12; k++) {
      await dispatchDue(ctx, { now: new Date(t), limit: 1000 });
      t += MIN;
    }
    await dispatchDue(ctx, { now: new Date(t + 16 * MIN), limit: 1000 });
    await dispatchDue(ctx, { now: new Date(t + 17 * MIN), limit: 1000 });
    const mine = new Set((await sendsOf(id)).map((x) => x.id));
    const accepted = sentIds(msgsOf(fake)).filter((x) => mine.has(x));
    expect(accepted).toHaveLength(5000);
    expect(new Set(accepted).size).toBe(5000);
    const [dup] = await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as "n" from (select "contact_id" from "send" where "broadcast_id" = ${id}
      group by "contact_id" having count(*) > 1) d`);
    expect(dup!.n).toBe(0);
    const st = await rows<{ status: string; n: number }>(w.handle.db, sql`select "status", count(*)::int as "n" from "send" where "broadcast_id" = ${id} group by "status" order by 1`);
    expect(st).toEqual([{ status: 'Sent', n: 4996 }, { status: 'Unknown', n: 4 }]);
    expect((await bcRow(id)).status).toBe('Sent');
  }, 600_000);
});
