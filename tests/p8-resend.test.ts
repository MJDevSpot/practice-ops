/** P8.3 (risk: broadcast audience): resend to people who did not open (or click) a Sent broadcast. */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import { cancelBroadcast, createBroadcast, prepareResend, prepareSchedule, scheduleBroadcast, snapshotBroadcast, updateBroadcast } from '../src/marketing/broadcast';
import { recordConsent, suppress } from '../src/marketing/consent';
import { dispatchDue } from '../src/marketing/dispatch';
import { addToList } from '../src/marketing/lists';
import { settingsRow } from '../src/marketing/setup';
import { createTextTemplate } from '../src/marketing/sms-content';
import { P8_TOOLS } from '../src/mcp/p8-tools';
import { runTool } from '../src/mcp/tools';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z');
const H = 3_600_000;
const T0 = new Date(NOW.getTime() - 72 * H); // the original goes out three days before NOW
const SYS = { system: true } as const;
const INBOX = 'sandbox-inbox@example.test';
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
const withNow = (c: Ctx, d: Date): Ctx => ({ ...c, now: d });

let w: World;
let ctx: Ctx;
let viewer: Ctx;
let n = 0;
const ids = {} as Record<string, string>;
const env = { ...process.env };

async function contact(extra: Record<string, unknown> = {}): Promise<{ id: string; email: string }> {
  n += 1;
  const email = `rs${n}@example.test`;
  const c = await create(ctx, 'Contact', { FirstName: `Rs${n}`, LastName: `Person${n}`, Email: email, ...extra }, SYS);
  return { id: c.Id as string, email };
}
async function list(contactIds: string[]): Promise<string> {
  n += 1;
  const l = await create(ctx, 'List', { Name: `Rs list ${n}`, Kind: 'Static' }, SYS);
  if (contactIds.length) await addToList(ctx, l.Id as string, contactIds);
  return l.Id as string;
}
/** A Ready marketing email with a stored, check-clean version. */
async function readyEmail(subject = `Hello ${n + 1}`): Promise<{ emailId: string; versionId: string }> {
  n += 1;
  const e = await create(ctx, 'Email', { Name: `Rs email ${n}`, Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: ids.news, Subject: subject }, SYS);
  const v = await create(ctx, 'EmailVersion', {
    Name: `Rs email ${n} v1`, EmailId: e.Id, VersionNumber: 1, Subject: subject, PreviewText: 'A short preview',
    Document: { version: 1, root: ['body'], blocks: { body: { type: 'text', props: { html: 'Hi there' } } } },
    Html: '<html><body><p>Hi {{ contact.FirstName }}</p></body></html>', Text: 'Hi {{ contact.FirstName }}', Links: [], CheckResults: [],
  }, SYS);
  await update(ctx, 'Email', e.Id as string, { CurrentVersionId: v.Id, Status: 'Ready' }, SYS);
  return { emailId: e.Id as string, versionId: v.Id as string };
}
async function bcRow(id: string): Promise<Row> {
  const [r] = await rows(w.handle.db, sql`select * from "broadcast" where "id" = ${id}`);
  return r!;
}
async function sendsOf(broadcastId: string): Promise<Row[]> {
  return rows(w.handle.db, sql`select * from "send" where "broadcast_id" = ${broadcastId} order by "contact_id"`);
}
async function sendOf(broadcastId: string, contactId: string): Promise<Row> {
  const [r] = await rows(w.handle.db, sql`select * from "send" where "broadcast_id" = ${broadcastId} and "contact_id" = ${contactId}`);
  return r!;
}
/** Sends an email broadcast to `contactIds` at T0 through the real pipeline (gate, snapshot, dispatch); it ends Sent. */
async function sentOriginal(contactIds: string[], at = T0): Promise<{ id: string; emailId: string; versionId: string; listId: string }> {
  const c0 = withNow(ctx, at);
  const { emailId, versionId } = await readyEmail();
  const listId = await list(contactIds);
  n += 1;
  const b = await createBroadcast(c0, { name: `Rs original ${n}`, emailId, listId });
  const id = b.Id as string;
  await updateBroadcast(c0, id, { scheduledAt: at.toISOString() });
  await scheduleBroadcast(c0, id);
  await snapshotBroadcast(c0, id, at);
  await dispatchDue(c0, { now: at });
  expect((await bcRow(id)).status).toBe('Sent');
  return { id, emailId, versionId, listId };
}
let ev = 0;
/** One open or click on the contact's Send of the broadcast, with bot and machine-open flags as given. */
async function event(broadcastId: string, contactId: string, type: 'Opened' | 'Clicked', flags: { IsBot?: boolean; IsMachineOpen?: boolean } = {}) {
  const s = await sendOf(broadcastId, contactId);
  ev += 1;
  await ledger.append(ctx, 'MessageEvent', [{
    SendId: s.id, ContactId: contactId, Type: type, Source: 'Own', ProviderEventId: `own-${type}-${ev}-${s.id}`,
    OccurredAt: new Date(T0.getTime() + H).toISOString(), IsBot: flags.IsBot ?? false, IsMachineOpen: flags.IsMachineOpen ?? false,
  }]);
}
/** Prepares, schedules and snapshots a resend at NOW with a second email; returns the resend id and its Sends. */
async function resendRun(originalId: string, rule: 'NotOpened' | 'NotClicked', patch: Parameters<typeof updateBroadcast>[2] = {}) {
  const other = await readyEmail();
  const r = await prepareResend(ctx, { broadcastId: originalId, rule, emailId: other.emailId });
  const id = r.Id as string;
  await updateBroadcast(ctx, id, { scheduledAt: NOW.toISOString(), ...patch });
  await scheduleBroadcast(ctx, id);
  await snapshotBroadcast(ctx, id, NOW);
  return { id, emailId: other.emailId, sends: await sendsOf(id) };
}

beforeAll(async () => {
  w = await world(NOW.toISOString());
  ctx = w.owner;
  viewer = (await addUser(w, 'Viewer', 'Contributor')).ctx;
  const s = await settingsRow(ctx);
  await update(ctx, 'MarketingSettings', s.Id as string, { QuietStartMinute: 0, QuietEndMinute: 0 }, SYS);
  ids.domain = (await create(ctx, 'SendingDomain', { Name: 'mail.example.test', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS)).Id as string;
  ids.news = (await create(ctx, 'SubscriptionType', { Name: 'Rs news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
});
beforeEach(() => {
  process.env.MKT_SANDBOX_INBOX = INBOX;
  process.env.OPS_BASE_URL = 'https://ops.example.test';
  setEmailChannel(fakeProvider());
});
afterEach(async () => {
  for (const k of ['MKT_SANDBOX_INBOX', 'OPS_BASE_URL']) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  setEmailChannel(null);
  await w.handle.db.execute(sql`update "send" set "status" = 'Cancelled' where "status" = 'Queued'`);
});

describe('the resend audience', () => {
  it('NotOpened: excludes human openers and clickers but not machine or bot opens; only Sent recipients; suppressed and unsubscribed since are out', async () => {
    const quiet = await contact();
    const human = await contact();
    const machine = await contact();
    const bot = await contact();
    const clicker = await contact();
    const blockedBefore = await contact();
    const failed = await contact();
    const suppressedSince = await contact();
    const unsubSince = await contact();
    const unsubTopicSince = await contact();
    await suppress(withNow(ctx, new Date(T0.getTime() - H)), { address: blockedBefore.email, reason: 'Manual', note: 'before the original' });
    const all = [quiet, human, machine, bot, clicker, blockedBefore, failed, suppressedSince, unsubSince, unsubTopicSince];
    const o = await sentOriginal(all.map((c) => c.id));
    expect((await sendOf(o.id, blockedBefore.id)).status).toBe('Blocked');
    await ledger.update(ctx, 'Send', [(await sendOf(o.id, failed.id)).id as string], { Status: 'Failed' });
    await event(o.id, human.id, 'Opened');
    await event(o.id, machine.id, 'Opened', { IsMachineOpen: true });
    await event(o.id, bot.id, 'Opened', { IsBot: true });
    await event(o.id, bot.id, 'Clicked', { IsBot: true });
    await event(o.id, clicker.id, 'Clicked');
    const since = withNow(ctx, new Date(T0.getTime() + 2 * H));
    await suppress(since, { address: suppressedSince.email, reason: 'Manual', note: 'after the original' });
    await recordConsent(since, { address: unsubSince.email, action: 'OptOut', source: 'Manual', wording: 'Asked us to stop.' });
    await recordConsent(since, { address: unsubTopicSince.email, subscriptionTypeId: ids.news, action: 'OptOut', source: 'Manual', wording: 'Not this topic.' });

    const r = await resendRun(o.id, 'NotOpened');
    expect(r.sends.map((s) => s.contact_id).sort()).toEqual([quiet.id, machine.id, bot.id].sort());
    expect(r.sends.every((s) => s.status === 'Queued' && s.email_id === r.emailId)).toBe(true);
  });

  it('NotClicked: openers stay in, human clickers are out, bot and machine clicks do not count', async () => {
    const opener = await contact();
    const clicker = await contact();
    const botClick = await contact();
    const machineClick = await contact();
    const o = await sentOriginal([opener.id, clicker.id, botClick.id, machineClick.id]);
    await event(o.id, opener.id, 'Opened');
    await event(o.id, clicker.id, 'Opened');
    await event(o.id, clicker.id, 'Clicked');
    await event(o.id, botClick.id, 'Clicked', { IsBot: true });
    await event(o.id, machineClick.id, 'Clicked', { IsMachineOpen: true });
    const r = await resendRun(o.id, 'NotClicked');
    expect(r.sends.map((s) => s.contact_id).sort()).toEqual([opener.id, botClick.id, machineClick.id].sort());
    expect((await bcRow(r.id)).resend_rule).toBe('NotClicked');
  });

  it("the resend's own exclude lists and segments apply on top", async () => {
    const keep = await contact();
    const listed = await contact();
    const o = await sentOriginal([keep.id, listed.id]);
    const exclude = await list([listed.id]);
    const r = await resendRun(o.id, 'NotOpened', { excludeListIds: [exclude] });
    expect(r.sends.map((s) => s.contact_id)).toEqual([keep.id]);
  });

  it('the gate runs for every recipient: an unengaged contact gets a Blocked Send with the reason', async () => {
    const fine = await contact();
    const tired = await contact();
    const o = await sentOriginal([fine.id, tired.id]);
    await update(ctx, 'Contact', tired.id, { SendsSinceEngagement: 40 }, SYS);
    const r = await resendRun(o.id, 'NotOpened');
    expect(r.sends.length).toBe(2);
    const byContact = Object.fromEntries(r.sends.map((s) => [s.contact_id, s]));
    expect(byContact[fine.id]!.status).toBe('Queued');
    expect([byContact[tired.id]!.status, byContact[tired.id]!.block_reason]).toEqual(['Blocked', 'unengaged']);
  });

  it('the confirm summary counts the resend audience, not the segment or list', async () => {
    const a = await contact();
    const b = await contact();
    const o = await sentOriginal([a.id, b.id]);
    await event(o.id, a.id, 'Opened');
    const other = await readyEmail();
    const r = await prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', emailId: other.emailId });
    const s = await prepareSchedule(ctx, r.Id as string);
    expect(s.audience).toBe(1);
    expect(s.summary).toMatch(/did not open/);
  });
});

describe('prepareResend rules', () => {
  it('makes a new Draft with ResendOfId and ResendRule; the original is unchanged by prepare, schedule and snapshot', async () => {
    const a = await contact();
    const b = await contact();
    const o = await sentOriginal([a.id, b.id]);
    await event(o.id, a.id, 'Opened');
    const before = { b: await bcRow(o.id), s: await sendsOf(o.id) };
    const other = await readyEmail();
    const r = await prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', emailId: other.emailId });
    expect([r.Status, r.ResendOfId, r.ResendRule, r.EmailId, r.Medium]).toEqual(['Draft', o.id, 'NotOpened', other.emailId, 'Email']);
    expect(r.ApprovedAt ?? null).toBeNull();
    expect((await sendsOf(r.Id as string)).length).toBe(0);
    await updateBroadcast(ctx, r.Id as string, { scheduledAt: NOW.toISOString() });
    await scheduleBroadcast(ctx, r.Id as string);
    await snapshotBroadcast(ctx, r.Id as string, NOW);
    expect(await bcRow(o.id)).toEqual(before.b);
    expect(await sendsOf(o.id)).toEqual(before.s);
  });

  it('refuses the same email and version, and needs a different email or a new subject', async () => {
    const a = await contact();
    const o = await sentOriginal([a.id]);
    expect(await code(prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened' }))).toBe('VALIDATION');
    expect(await code(prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', emailId: o.emailId }))).toBe('VALIDATION');
    const [v] = await rows<{ subject: string }>(w.handle.db, sql`select "subject" from "email_version" where "id" = ${o.versionId}`);
    expect(await code(prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', subject: v!.subject }))).toBe('VALIDATION');
    expect(await code(prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', emailId: o.emailId, subject: `  ${v!.subject} ` }))).toBe('VALIDATION');
    // Nothing was created by the refusals.
    expect(await rows(w.handle.db, sql`select 1 from "broadcast" where "resend_of_id" = ${o.id}`)).toEqual([]);
  });

  it('a new subject on the same email makes a new email version (a new email), so the no-repeat rule is met by design', async () => {
    const a = await contact();
    const o = await sentOriginal([a.id]);
    const r = await prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', subject: 'Did you see this?' });
    expect(r.EmailId).not.toBe(o.emailId);
    const [e] = await rows<{ subject: string; class: string; current_version_id: string | null }>(w.handle.db,
      sql`select "subject", "class", "current_version_id" from "email" where "id" = ${r.EmailId as string}`);
    expect([e!.subject, e!.class]).toEqual(['Did you see this?', 'Marketing']);
    const [v] = await rows<{ subject: string }>(w.handle.db, sql`select "subject" from "email_version" where "id" = ${e!.current_version_id}`);
    expect(v!.subject).toBe('Did you see this?');
    // The original email is untouched.
    const [orig] = await rows<{ current_version_id: string }>(w.handle.db, sql`select "current_version_id" from "email" where "id" = ${o.emailId}`);
    expect(orig!.current_version_id).toBe(o.versionId);
  });

  it('a resend switched back to the original email is refused at schedule (the gate would block it as a repeat anyway)', async () => {
    const a = await contact();
    const o = await sentOriginal([a.id]);
    const other = await readyEmail();
    const r = await prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', emailId: other.emailId });
    await updateBroadcast(ctx, r.Id as string, { emailId: o.emailId, scheduledAt: NOW.toISOString() });
    expect(await code(scheduleBroadcast(ctx, r.Id as string))).toBe('VALIDATION');
  });

  it('one resend per original', async () => {
    const a = await contact();
    const o = await sentOriginal([a.id]);
    await prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', emailId: (await readyEmail()).emailId });
    expect(await code(prepareResend(ctx, { broadcastId: o.id, rule: 'NotClicked', emailId: (await readyEmail()).emailId }))).toBe('CONFLICT');
    expect((await rows(w.handle.db, sql`select 1 from "broadcast" where "resend_of_id" = ${o.id}`)).length).toBe(1);
  });

  it('only once the original is Sent and at least 24 hours past its send', async () => {
    const a = await contact();
    const sentAt = new Date(NOW.getTime() - 30 * H);
    const o = await sentOriginal([a.id], sentAt);
    const other = await readyEmail();
    expect(await code(prepareResend(withNow(ctx, new Date(sentAt.getTime() + 23 * H)), { broadcastId: o.id, rule: 'NotOpened', emailId: other.emailId }))).toBe('CONFLICT');
    expect((await prepareResend(withNow(ctx, new Date(sentAt.getTime() + 25 * H)), { broadcastId: o.id, rule: 'NotOpened', emailId: other.emailId })).Status).toBe('Draft');
    // A draft (not Sent) cannot be resent.
    const draft = await createBroadcast(ctx, { name: `Rs draft ${n}`, emailId: other.emailId, listId: await list([]) });
    expect(await code(prepareResend(ctx, { broadcastId: draft.Id as string, rule: 'NotOpened', emailId: (await readyEmail()).emailId }))).toBe('CONFLICT');
  });

  it('needs marketing.edit; scheduling stays a separate human step', async () => {
    const a = await contact();
    const o = await sentOriginal([a.id]);
    expect(await code(prepareResend(viewer, { broadcastId: o.id, rule: 'NotOpened', emailId: (await readyEmail()).emailId }))).toBe('PERMISSION_DENIED');
  });
});

describe('the prepare_resend tool', () => {
  it('is in P8_TOOLS and only prepares a Draft: no schedule, no snapshot job, no Sends', async () => {
    const t = P8_TOOLS.find((x) => x.name === 'prepare_resend');
    expect(t).toBeTruthy();
    expect(t!.kind).toBe('write');
    const a = await contact();
    const o = await sentOriginal([a.id]);
    const other = await readyEmail();
    const out = (await runTool(ctx, t!, { broadcastId: o.id, rule: 'NotOpened', emailId: other.emailId })) as { result: Row };
    const id = out.result.Id as string;
    const b = await bcRow(id);
    expect([b.status, b.resend_of_id, b.approved_at, b.approved_by_id]).toEqual(['Draft', o.id, null, null]);
    expect((await sendsOf(id)).length).toBe(0);
    expect(await rows(w.handle.db, sql`select 1 from "job" where "payload"->>'broadcastId' = ${id}`)).toEqual([]);
    expect(await code(runTool(viewer, t!, { broadcastId: o.id, rule: 'NotOpened', emailId: other.emailId }))).toBe('PERMISSION_DENIED');
  });
});

describe('declared rules without a test (P8.3 checker, added in P8.X)', () => {
  it('a resend cannot itself be resent', async () => {
    const a = await contact();
    const o = await sentOriginal([a.id]);
    const r = await prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', emailId: (await readyEmail()).emailId });
    // Marked Sent a day and more ago, so only the resend-of-a-resend rule can refuse it.
    await w.handle.db.execute(sql`update "broadcast" set "status" = 'Sent' where "id" = ${r.Id as string}`);
    expect(await code(prepareResend(ctx, { broadcastId: r.Id as string, rule: 'NotOpened', emailId: (await readyEmail()).emailId }))).toBe('CONFLICT');
    expect(await rows(w.handle.db, sql`select 1 from "broadcast" where "resend_of_id" = ${r.Id as string}`)).toEqual([]);
  });

  it('a cancelled resend that sent nothing does not use up the one resend; one that sent does', async () => {
    const a = await contact();
    const o = await sentOriginal([a.id]);
    const first = await prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', emailId: (await readyEmail()).emailId });
    await cancelBroadcast(ctx, first.Id as string);
    const second = await prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', emailId: (await readyEmail()).emailId });
    expect([second.Status, second.ResendOfId]).toEqual(['Draft', o.id]);
    // The second resend sends to the non-opener, then is cancelled: it has used up the one resend.
    await updateBroadcast(ctx, second.Id as string, { scheduledAt: NOW.toISOString() });
    await scheduleBroadcast(ctx, second.Id as string);
    await snapshotBroadcast(ctx, second.Id as string, NOW);
    await dispatchDue(ctx, { now: NOW });
    expect((await sendsOf(second.Id as string)).map((s) => s.status)).toEqual(['Sent']);
    await w.handle.db.execute(sql`update "broadcast" set "status" = 'Cancelled' where "id" = ${second.Id as string}`);
    expect(await code(prepareResend(ctx, { broadcastId: o.id, rule: 'NotClicked', emailId: (await readyEmail()).emailId }))).toBe('CONFLICT');
  });

  it('the copied email (new subject) keeps the sending domain, the sender, from name, reply-to and send-as-owner', async () => {
    const second = (await create(ctx, 'SendingDomain', {
      Name: 'news.example.test', Purpose: 'Sending', Status: 'Verified', FromLocalPart: 'hello', AllowedSenders: [{ localPart: 'news', name: 'News desk' }],
    }, SYS)).Id as string;
    const a = await contact();
    const o = await sentOriginal([a.id]);
    await update(ctx, 'Email', o.emailId, { SendingDomainId: second, FromLocalPart: 'news', FromName: 'News desk', ReplyTo: 'replies@example.test', SendAsOwner: true }, SYS);
    const r = await prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', subject: 'In case you missed it' });
    const [e] = await rows<Record<string, unknown>>(w.handle.db, sql`select "sending_domain_id", "from_local_part", "from_name", "reply_to", "send_as_owner", "class"
      from "email" where "id" = ${r.EmailId as string}`);
    expect(e).toEqual({
      sending_domain_id: second, from_local_part: 'news', from_name: 'News desk', reply_to: 'replies@example.test', send_as_owner: true, class: 'Marketing',
    });
  });

  it('a text broadcast and an operational email are refused', async () => {
    const tpl = await createTextTemplate(ctx, { name: `Rs text ${(n += 1)}`, body: 'A quick note from the team this week.' });
    const text = (await create(ctx, 'Broadcast', { Name: `Rs text ${n}`, Medium: 'Text', TextTemplateId: tpl.Id, Status: 'Sent' }, SYS)).Id as string;
    expect(await code(prepareResend(ctx, { broadcastId: text, rule: 'NotOpened', subject: 'Texts have no opens' }))).toBe('VALIDATION');
    const a = await contact();
    const o = await sentOriginal([a.id]);
    const op = await create(ctx, 'Email', { Name: `Rs operational ${(n += 1)}`, Kind: 'Plain', Class: 'Operational', Subject: 'Your receipt' }, SYS);
    expect(await code(prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', emailId: op.Id as string }))).toBe('VALIDATION');
    expect(await code(prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', emailId: op.Id as string, subject: 'A new subject' }))).toBe('VALIDATION');
    expect(await rows(w.handle.db, sql`select 1 from "broadcast" where "resend_of_id" in (${text}, ${o.id})`)).toEqual([]);
  });

  it("a subject equal to the original's (any letter case or spacing, or an A/B variant's) is refused", async () => {
    const a = await contact();
    const o = await sentOriginal([a.id]);
    await w.handle.db.execute(sql`update "broadcast" set "ab_test" = ${JSON.stringify({
      variants: [{ key: 'a', subject: 'Variant one' }, { key: 'b', subject: 'Variant two' }], samplePercent: 20, waitMinutes: 60,
    })}::jsonb where "id" = ${o.id}`);
    const [v] = await rows<{ subject: string }>(w.handle.db, sql`select "subject" from "email_version" where "id" = ${o.versionId}`);
    for (const subject of [v!.subject.toUpperCase(), v!.subject.replace(' ', '   '), 'variant TWO', ' Variant one ']) {
      expect(await code(prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', subject })), subject).toBe('VALIDATION');
    }
    expect(await rows(w.handle.db, sql`select 1 from "broadcast" where "resend_of_id" = ${o.id}`)).toEqual([]);
    expect((await prepareResend(ctx, { broadcastId: o.id, rule: 'NotOpened', subject: 'Variant three' })).Status).toBe('Draft');
  });
});
