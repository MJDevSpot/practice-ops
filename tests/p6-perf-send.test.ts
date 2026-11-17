/**
 * Package 6.LF2: broadcast and dispatch performance fixes from the load test (P4, P5, P6). Nobody's recipients or gate
 * rules change: the confirm counts equal the gate's verdicts, a chunked snapshot equals one pass, and a dispatch run
 * renders byte-identical messages with the same Send outcomes as the one-at-a-time merge path.
 */
import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { sandboxRedirect } from '../src/integrations/outbound/sandbox';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import {
  createBroadcast, exemptFromCap, pauseBroadcast, prepareSchedule, resumeBroadcast, sameLocalTime, scheduleBroadcast, snapshotBroadcast, snapshotTuning, updateBroadcast,
} from '../src/marketing/broadcast';
import { consentState, recordConsent, suppress } from '../src/marketing/consent';
import { dispatchDue } from '../src/marketing/dispatch';
import * as gate from '../src/marketing/gate';
import { loadRawMany, mergeForRecipient } from '../src/marketing/merge';
import type { AbTest, GateInput } from '../src/marketing/types';
import type { Ctx } from '../src/platform/context';
import { tick } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { OBJECTS } from '../src/platform/objects';
import { create, loadRaw, update } from '../src/platform/records';
import { contact, D, MIN, NOW, readyEmail, restoreEnv, setEnv, setup, SYS, type Kit } from './acceptance/kit';
import { addUser } from './helpers';

// ── Statement counter: every PGlite query and every query inside a PGlite transaction. ─────────────────────────────────
type Q = (...a: unknown[]) => Promise<unknown>;
let counting = false;
let statements = 0;
/** Statement texts seen while `texts` is an array (the analyze check). */
let texts: string[] | null = null;
/** When true, `analyze "send"` runs as a statement that fails (division by zero). */
let failAnalyze = false;
function tap(target: { query: Q }): void {
  const orig = target.query.bind(target);
  target.query = async (...a: unknown[]) => {
    if (counting) statements += 1;
    if (texts && typeof a[0] === 'string') texts.push(a[0]);
    // A real Postgres error in place of the analyze, so a failure inside the job's transaction aborts it as in production.
    if (failAnalyze && typeof a[0] === 'string' && /^\s*analyze\s+"send"\s*$/i.test(a[0])) return orig('select 1/0', ...a.slice(1));
    return orig(...a);
  };
}
let proto: Record<string, unknown> = PGlite.prototype as unknown as Record<string, unknown>;
while (proto && !Object.hasOwn(proto, 'query')) proto = Object.getPrototypeOf(proto) as Record<string, unknown>;
const origQuery = proto.query as Q;
proto.query = async function (this: unknown, ...a: unknown[]) {
  const self = { query: (...b: unknown[]) => origQuery.apply(this, b) };
  tap(self);
  return self.query(...a);
};
let tproto: Record<string, unknown> = PGlite.prototype as unknown as Record<string, unknown>;
while (tproto && !Object.hasOwn(tproto, 'transaction')) tproto = Object.getPrototypeOf(tproto) as Record<string, unknown>;
const origTx = tproto.transaction as (cb: (t: { query: Q }) => Promise<unknown>) => Promise<unknown>;
tproto.transaction = function (this: unknown, cb: (t: { query: Q }) => Promise<unknown>) {
  return origTx.call(this, async (t) => { tap(t); return cb(t); });
};
async function count<T>(fn: () => Promise<T>): Promise<{ result: T; statements: number }> {
  statements = 0;
  counting = true;
  try {
    const result = await fn();
    return { result, statements };
  } finally {
    counting = false;
  }
}

let k: Kit;
let ctx: Ctx;
let n = 0;
const tag = () => `${++n}${Math.random().toString(36).slice(2, 6)}`;
const prov = fakeProvider();
beforeAll(async () => {
  setEnv();
  k = await setup();
  ctx = k.ctx;
  setEmailChannel(prov);
}, 120_000);
afterAll(() => { setEmailChannel(null); restoreEnv(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); snapshotTuning.chunk = 2000; snapshotTuning.perJob = 10_000; snapshotTuning.analyzeAfter = 10_000; texts = null; failAnalyze = false; });

const db = () => k.w.handle.db;
async function listOf(ids: string[]): Promise<string> {
  const list = await create(ctx, 'List', { Name: `Perf ${tag()}`, Kind: 'Static' }, SYS);
  await ledger.append(ctx, 'ListMember', ids.map((c) => ({ ListId: list.Id, ContactId: c, AddedAt: NOW.toISOString(), Source: 'Manual' })));
  return list.Id as string;
}
/** `size` contacts cloned in one statement (addresses perf<tag>-<i>@example.test), each with `zone` cycling through `zones`. */
async function bulkContacts(size: number, zones: (string | null)[] = [null]): Promise<string[]> {
  const t = tag();
  const seed = await contact(ctx, { FirstName: 'Bulk', LastName: 'Seed' });
  const cols = (await rows<{ column_name: string }>(db(), sql`select column_name from information_schema.columns where table_name = 'contact' order by ordinal_position`))
    .map((c) => c.column_name);
  const zoneSql = `(array[${zones.map((z) => (z ? `'${z}'` : 'null')).join(', ')}]::text[])[1 + (g % ${zones.length})]`;
  const pick = cols.map((c) => (c === 'id' ? `'con_perf${t}_' || lpad(g::text, 6, '0')` : c === 'email' ? `'perf${t}-' || g::text || '@example.test'`
    : c === 'time_zone' ? zoneSql : `"${c}"`)).join(', ');
  await db().execute(sql.raw(`insert into "contact" (${cols.map((c) => `"${c}"`).join(', ')}) select ${pick} from "contact", generate_series(1, ${size}) g where "id" = '${seed.id}'`));
  await db().execute(sql`delete from "contact" where "id" = ${seed.id}`);
  return Array.from({ length: size }, (_, i) => `con_perf${t}_${String(i + 1).padStart(6, '0')}`);
}
async function broadcastTo(contactIds: string[], opts: { typeId?: string; patch?: Record<string, unknown>; as?: Ctx } = {}): Promise<{ id: string; emailId: string; versionId: string }> {
  const who = opts.as ?? ctx;
  const { emailId, versionId } = await readyEmail(ctx, opts.typeId ?? k.ids.news);
  const b = await createBroadcast(who, { name: `Perf ${tag()}`, emailId, listId: await listOf(contactIds) });
  await updateBroadcast(who, b.Id as string, { scheduledAt: NOW.toISOString(), ...(opts.patch ?? {}) });
  return { id: b.Id as string, emailId, versionId };
}
const sendsOf = (id: string) => rows<Row>(db(), sql`select "contact_id", "status", "block_reason", "variant", "email_version_id", "scheduled_for", "to_address"
  from "send" where "broadcast_id" = ${id} order by "contact_id"`);

// ── P4: the confirm step counts skips with set-based queries that match the gate. ─────────────────────────────────────

/** What the confirm step reported before 6.LF2: the gate over the whole audience, then consent for the would-be recipients. */
async function gateVerdicts(id: string): Promise<{ audience: number; skips: Record<string, number>; defaultConsentOnly: number }> {
  const [b] = await rows<{ list_id: string; email_id: string; scheduled_at: string | null }>(db(), sql`select "list_id", "email_id", "scheduled_at" from "broadcast" where "id" = ${id}`);
  const contacts = await rows<{ id: string; email: string | null }>(db(), sql`select c."id", c."email" from "contact" c where not c."is_deleted"
    and c."id" in (select "contact_id" from "list_member" where "list_id" = ${b!.list_id} and "removed_at" is null) order by c."id"`);
  const when = b!.scheduled_at && new Date(b!.scheduled_at) > ctx.now ? new Date(b!.scheduled_at) : ctx.now;
  const ds = await gate.evaluate(ctx, contacts.map((c): GateInput => ({ source: { broadcastId: id }, contactId: c.id, address: c.email ?? '', channel: 'Ses', now: when })));
  const skips: Record<string, number> = {};
  const sendable: string[] = [];
  ds.forEach((d, i) => { if (d.outcome === 'block') skips[d.reason] = (skips[d.reason] ?? 0) + 1; else sendable.push(contacts[i]!.email ?? ''); });
  const [e] = await rows<{ t: string | null }>(db(), sql`select "subscription_type_id" as "t" from "email" where "id" = ${b!.email_id}`);
  const states = await consentState(ctx, sendable);
  let defaultConsentOnly = 0;
  for (const a of sendable) {
    const st = states[a.trim().toLowerCase()];
    if (!st || (e!.t ? (st.types[e!.t] ?? st.all) : st.all) === 'default') defaultConsentOnly += 1;
  }
  return { audience: contacts.length, skips: Object.fromEntries(Object.entries(skips).sort(([a], [c]) => (a < c ? -1 : 1))), defaultConsentOnly };
}

async function sentSend(contactId: string, address: string, emailId: string, at: Date, status = 'Sent'): Promise<void> {
  await ledger.append(ctx, 'Send', [{
    ContactId: contactId, ToAddress: address, Origin: 'Broadcast', EmailId: emailId, Class: 'Marketing', Channel: 'Ses', Status: status,
    ...(status === 'Sent' ? { SentAt: at.toISOString() } : { ScheduledFor: at.toISOString() }), DedupeKey: `perf:${tag()}`,
  }]);
}

/** A mixed audience that hits every audience block reason (see the P4 test), and a NotSubscribed-by-default type. */
async function mixedSeed(): Promise<{ ids: string[]; strict: string; optedIn: { id: string; email: string } }> {
  const strict = (await create(ctx, 'SubscriptionType', { Name: `Strict ${tag()}`, PublicLabel: 'Strict', DefaultState: 'NotSubscribed', SortOrder: 9 }, SYS)).Id as string;
  const other = await readyEmail(ctx, k.ids.news);
  const mk = async (extra: Row = {}) => contact(ctx, extra);
  const plain = await mk();
  const optedIn = await mk();
  await recordConsent(ctx, { address: optedIn.email, action: 'OptIn', source: 'Form', wording: 'Ticked the box.' });
  const hard = await mk();
  await suppress(ctx, { address: hard.email, reason: 'HardBounce' });
  const complaint = await mk();
  await suppress(ctx, { address: complaint.email, reason: 'Complaint' });
  const upper = await mk();
  await db().execute(sql`update "contact" set "email" = upper("email") where "id" = ${upper.id}`);
  await suppress(ctx, { address: upper.email, reason: 'Manual' });
  const allOut = await mk();
  await recordConsent(ctx, { address: allOut.email, action: 'OptOut', source: 'PreferenceCentre', wording: 'Unsubscribed from all.' });
  const backIn = await mk();
  await recordConsent(ctx, { address: backIn.email, action: 'OptOut', source: 'PreferenceCentre', wording: 'Unsubscribed from all.' });
  await ledger.append(ctx, 'ConsentEvent', [{ EmailAddress: backIn.email, Action: 'Resubscribe', Source: 'PreferenceCentre', Wording: 'Came back.', OccurredAt: new Date(NOW.getTime() + 1000).toISOString() }]);
  const topicOut = await mk();
  await recordConsent(ctx, { address: topicOut.email, subscriptionTypeId: k.ids.news, action: 'OptOut', source: 'PreferenceCentre', wording: 'No news.' });
  const topicImport = await mk();
  await recordConsent(ctx, { address: topicImport.email, subscriptionTypeId: k.ids.news, action: 'OptOut', source: 'PreferenceCentre', wording: 'No news.' });
  await ledger.append(ctx, 'ConsentEvent', [{ EmailAddress: topicImport.email, SubscriptionTypeId: k.ids.news, Action: 'OptIn', Source: 'Import', Wording: 'Imported.', OccurredAt: new Date(NOW.getTime() + 1000).toISOString() }]);
  const strictIn = await mk();
  await recordConsent(ctx, { address: strictIn.email, subscriptionTypeId: strict, action: 'OptIn', source: 'Manual', wording: 'Asked in person.' });
  const unengaged = await mk();
  await db().execute(sql`update "contact" set "sends_since_engagement" = 25 where "id" = ${unengaged.id}`);
  const capped = await mk();
  for (let i = 1; i <= 4; i++) await sentSend(capped.id, capped.email, other.emailId, new Date(NOW.getTime() - i * D));
  const cappedQueued = await mk();
  for (let i = 1; i <= 3; i++) await sentSend(cappedQueued.id, cappedQueued.email, other.emailId, new Date(NOW.getTime() - i * D));
  await sentSend(cappedQueued.id, cappedQueued.email, other.emailId, new Date(NOW.getTime() + 2 * D), 'Queued');
  const oldSends = await mk();
  for (let i = 1; i <= 4; i++) await sentSend(oldSends.id, oldSends.email, other.emailId, new Date(NOW.getTime() - (8 + i) * D));
  const merged = await mk();
  await db().execute(sql`update "contact" set "merged_into_id" = ${plain.id} where "id" = ${merged.id}`);
  const invalid = await mk();
  await db().execute(sql`update "contact" set "email" = 'not an address' where "id" = ${invalid.id}`);
  const noEmail = await mk();
  await db().execute(sql`update "contact" set "email" = null where "id" = ${noEmail.id}`);
  const twin = await mk();
  await db().execute(sql`update "contact" set "email" = ${plain.email} where "id" = ${twin.id}`);
  const people = [plain, optedIn, hard, complaint, upper, allOut, backIn, topicOut, topicImport, strictIn, unengaged, capped, cappedQueued, oldSends, merged, invalid, noEmail, twin];
  const ids = people.map((p) => p.id);
  return { ids, strict, optedIn };
}

describe('P4: prepareSchedule counts', () => {
  it('does not run the per-recipient gate, and its statement count grows only by one count per chunk of the audience', async () => {
    const small = await broadcastTo(await bulkContacts(20));
    const large = await broadcastTo(await bulkContacts(2600));
    const spy = vi.spyOn(gate, 'evaluate');
    const a = await count(() => prepareSchedule(ctx, small.id));
    const b = await count(() => prepareSchedule(ctx, large.id));
    expect(spy).not.toHaveBeenCalled();
    expect(a.result.audience).toBe(20);
    expect(b.result.audience).toBe(2600);
    // Full-scale run on Neon: one count over 100,000 ids took 64 s; it runs per snapshot-sized chunk (2,000).
    expect(b.statements).toBe(a.statements + Math.ceil(2600 / snapshotTuning.chunk) - 1);
  }, 120_000);

  it('counted in chunks smaller than the audience, the totals equal one count over the whole audience and the gate', async () => {
    const { ids, strict, optedIn } = await mixedSeed();
    const news = await broadcastTo(ids);
    await sentSend(optedIn.id, optedIn.email, news.emailId, new Date(NOW.getTime() - 30 * D));
    const strictB = await broadcastTo(ids, { typeId: strict });
    for (const b of [news, strictB]) {
      const whole = await count(() => prepareSchedule(ctx, b.id));
      snapshotTuning.chunk = 4;
      const chunked = await count(() => prepareSchedule(ctx, b.id));
      snapshotTuning.chunk = 2000;
      const pick = (r: Awaited<ReturnType<typeof prepareSchedule>>) => ({ audience: r.audience, skips: r.skips, defaultConsentOnly: r.defaultConsentOnly });
      expect(pick(chunked.result)).toEqual(pick(whole.result));
      expect(chunked.result.summary).toBe(whole.result.summary);
      expect(pick(chunked.result)).toEqual(await gateVerdicts(b.id));
      expect(chunked.statements - whole.statements).toBe(Math.ceil(ids.length / 4) - 1);
    }
  }, 120_000);

  it('gives the same skips and default-consent count as the gate on a mixed seed', async () => {
    const { ids, strict, optedIn } = await mixedSeed();

    const news = await broadcastTo(ids);
    // A repeat: one contact already received this broadcast's email.
    await sentSend(optedIn.id, optedIn.email, news.emailId, new Date(NOW.getTime() - 30 * D));
    const strictB = await broadcastTo(ids, { typeId: strict });
    const loose = await broadcastTo(ids, { patch: { includeUnengaged: true } });
    await exemptFromCap(ctx, loose.id, 'Service notice for everyone.');

    for (const b of [news, strictB, loose]) {
      const want = await gateVerdicts(b.id);
      const got = await prepareSchedule(ctx, b.id);
      expect({ audience: got.audience, skips: got.skips, defaultConsentOnly: got.defaultConsentOnly }).toEqual(want);
      expect(got.summary).toContain(`Audience: ${want.audience} contacts`);
    }
    // The seed exercises every audience reason a broadcast can hit.
    const all = { ...(await gateVerdicts(news.id)).skips, ...(await gateVerdicts(strictB.id)).skips };
    expect(Object.keys(all).sort()).toEqual(['already_sent', 'contact_deleted', 'frequency_capped', 'invalid_address', 'not_subscribed', 'suppressed_complaint',
      'suppressed_hard_bounce', 'suppressed_manual', 'unengaged', 'unsubscribed_all', 'unsubscribed_topic']);
  }, 120_000);

  it('matches the gate when the sending domain is not verified', async () => {
    const people = [await contact(ctx), await contact(ctx)];
    const b = await broadcastTo(people.map((p) => p.id));
    await update(ctx, 'SendingDomain', k.ids.domain, { Status: 'Pending' }, SYS);
    try {
      const want = await gateVerdicts(b.id);
      expect(want.skips).toEqual({ domain_unverified: 2 });
      const got = await prepareSchedule(ctx, b.id);
      expect({ audience: got.audience, skips: got.skips, defaultConsentOnly: got.defaultConsentOnly }).toEqual(want);
    } finally {
      await update(ctx, 'SendingDomain', k.ids.domain, { Status: 'Verified' }, SYS);
    }
  }, 60_000);
});

// ── P5: the snapshot commits in chunks and resumes after a crash. ──────────────────────────────────────────────────────

const rank = (id: string, contactId: string) => createHash('sha256').update(`${id}|${contactId}`).digest('hex');
/**
 * Per-contact outcome of a snapshot. A/B variants are checked against the deterministic split rule and every Queued
 * Send's ScheduledFor against the contact's local time (held sends: no earlier than the winner time).
 */
async function snapshotShape(id: string, ab: AbTest, base: Date): Promise<{ statuses: Record<string, number>; perContact: Row[] }> {
  const s = await rows<Row>(db(), sql`select s."contact_id", s."status", s."block_reason", s."variant", s."scheduled_for", c."time_zone"
    from "send" s join "contact" c on c."id" = s."contact_id" where s."broadcast_id" = ${id} order by s."contact_id"`);
  const statuses: Record<string, number> = {};
  for (const r of s) statuses[`${r.status}:${r.block_reason ?? ''}`] = (statuses[`${r.status}:${r.block_reason ?? ''}`] ?? 0) + 1;
  const queued = s.filter((r) => r.status === 'Queued').sort((p, q) => (rank(id, p.contact_id as string) < rank(id, q.contact_id as string) ? -1 : 1));
  const sample = Math.round((queued.length * ab.samplePercent) / 100);
  const winnerAt = base.getTime() + ab.waitMinutes * MIN;
  queued.forEach((r, i) => {
    expect(r.variant).toBe(i < sample ? ab.variants[i % ab.variants.length]!.key : null);
    const local = sameLocalTime(base, 'America/Chicago', (r.time_zone as string | null) ?? 'America/Chicago').getTime();
    expect(new Date(r.scheduled_for as string).getTime()).toBe(i < sample ? local : Math.max(local, winnerAt));
  });
  return { statuses, perContact: s.map((r) => ({ contact: r.contact_id, status: r.status, reason: r.block_reason })) };
}
async function counters(id: string): Promise<Row> {
  const [b] = await rows<Row>(db(), sql`select "status", "recipients", "queued", "blocked", "sent" from "broadcast" where "id" = ${id}`);
  return b!;
}

describe('P5: snapshotBroadcast in committed chunks', () => {
  it('a crash mid-snapshot then a resume gives one Send per audience member and the same totals as one pass', async () => {
    const zones = ['America/New_York', 'America/Los_Angeles', null, 'Europe/London'];
    const ids = await bulkContacts(40, zones);
    // Blocked members: two suppressed, one opted out.
    const addr = async (id: string) => (await rows<{ email: string }>(db(), sql`select "email" from "contact" where "id" = ${id}`))[0]!.email;
    await suppress(ctx, { address: await addr(ids[3]!), reason: 'HardBounce' });
    await suppress(ctx, { address: await addr(ids[17]!), reason: 'Complaint' });
    await recordConsent(ctx, { address: await addr(ids[29]!), action: 'OptOut', source: 'PreferenceCentre', wording: 'No more.' });
    const ab: AbTest = { variants: [{ key: 'a', subject: 'A' }, { key: 'b', subject: 'B' }], samplePercent: 40, waitMinutes: 90 };
    const patch = { abTest: ab, recipientTimeZone: true, scheduledAt: new Date(NOW.getTime() + 20 * 60 * MIN).toISOString() };
    const onePass = await broadcastTo(ids, { patch });
    const crashed = await broadcastTo(ids, { patch });
    for (const b of [onePass, crashed]) await scheduleBroadcast(ctx, b.id);
    snapshotTuning.chunk = 7;

    // Crash on the second chunk's gate call: the first chunk stays committed.
    const real = gate.evaluate;
    let calls = 0;
    vi.spyOn(gate, 'evaluate').mockImplementation(async (c, inputs) => {
      calls += 1;
      if (calls === 2) throw new Error('worker crashed');
      return real(c, inputs);
    });
    await expect(snapshotBroadcast(ctx, crashed.id, NOW)).rejects.toThrow('worker crashed');
    vi.restoreAllMocks();
    expect((await sendsOf(crashed.id)).length).toBe(7);
    expect((await counters(crashed.id)).status).toBe('Snapshotting');
    // Nothing of a half-snapshotted broadcast is dispatched.
    await dispatchDue(ctx, { now: new Date(NOW.getTime() + 3 * D) });
    expect((await sendsOf(crashed.id)).filter((r) => r.status !== 'Queued' && r.status !== 'Blocked')).toEqual([]);

    const whole = await snapshotBroadcast(ctx, onePass.id, NOW);
    expect(whole).toEqual({ queued: 37, blocked: 3 });

    const rest = await snapshotBroadcast(ctx, crashed.id, NOW);
    expect(rest.queued + rest.blocked).toBe(33);
    expect(await snapshotBroadcast(ctx, crashed.id, NOW)).toEqual({ queued: 0, blocked: 0 });

    const base = new Date(patch.scheduledAt);
    const a = await snapshotShape(onePass.id, ab, base);
    const b = await snapshotShape(crashed.id, ab, base);
    expect(b.statuses).toEqual(a.statuses);
    expect(b.perContact).toEqual(a.perContact);
    const [dup] = await rows<{ n: number }>(db(), sql`select count(*)::int as "n" from (select "contact_id" from "send" where "broadcast_id" = ${crashed.id} group by 1 having count(*) > 1) d`);
    expect(dup!.n).toBe(0);
    const ca = await counters(onePass.id);
    const cb = await counters(crashed.id);
    expect(cb).toEqual(ca);
    expect(cb).toMatchObject({ status: 'Sending', recipients: 40, queued: 37, blocked: 3 });
  }, 120_000);

  it('the snapshot job commits a bounded number of contacts per job and continues until done', async () => {
    const ids = await bulkContacts(25);
    const b = await broadcastTo(ids);
    await scheduleBroadcast(ctx, b.id);
    snapshotTuning.chunk = 4;
    snapshotTuning.perJob = 10;
    for (let i = 0; i < 10; i++) await tick(db(), { now: NOW, limit: 50, budgetMs: 60_000 });
    const jobs = await rows<{ n: number }>(db(), sql`select count(*)::int as "n" from "job" where "kind" = 'mkt.broadcast.snapshot'
      and "payload"->>'broadcastId' = ${b.id} and "status" = 'Done'`);
    expect(jobs[0]!.n).toBe(3);
    expect((await sendsOf(b.id)).length).toBe(25);
    expect(await counters(b.id)).toMatchObject({ status: 'Sending', recipients: 25, queued: 25, blocked: 0 });
  }, 120_000);

  it('a pause part-way through the snapshot stands: the snapshot completes, nothing is dispatched while Paused, resume sends it', async () => {
    const ids = await bulkContacts(12);
    const b = await broadcastTo(ids);
    await scheduleBroadcast(ctx, b.id);
    snapshotTuning.chunk = 5;
    snapshotTuning.perJob = 5;
    await tick(db(), { now: NOW, limit: 1, budgetMs: 60_000 });
    expect((await sendsOf(b.id)).length).toBe(5);
    await pauseBroadcast(ctx, b.id, 'Hold on.');
    for (let i = 0; i < 6; i++) await tick(db(), { now: NOW, limit: 50, budgetMs: 60_000 });
    expect((await sendsOf(b.id)).length).toBe(12);
    expect(await counters(b.id)).toMatchObject({ status: 'Paused', recipients: 12, queued: 12 });
    // Paused: nothing of it is dispatched, by a direct run or by the dispatch job.
    await dispatchDue(ctx, { now: new Date(NOW.getTime() + D) });
    await tick(db(), { now: new Date(NOW.getTime() + D), limit: 50, budgetMs: 60_000 });
    expect((await sendsOf(b.id)).filter((r) => r.status !== 'Queued')).toEqual([]);
    expect((await resumeBroadcast(ctx, b.id)).Status).toBe('Sending');
    await dispatchDue(ctx, { now: new Date(NOW.getTime() + D), limit: 5000 });
    expect((await sendsOf(b.id)).filter((r) => r.status === 'Sent').length).toBe(12);
  }, 120_000);
});

// ── P6: one dispatch run memoises the sender and links base and loads the batch's records in one query each. ───────────

// ── B2: a large snapshot refreshes the send statistics so the cap read keeps using its index. ──────────────────────────

/** How many times `fn` analyzes the send table. */
async function analyzes(fn: () => Promise<unknown>): Promise<number> {
  texts = [];
  try {
    await fn();
    return texts.filter((s) => /^\s*analyze\s+"send"\s*$/i.test(s)).length;
  } finally {
    texts = null;
  }
}

describe('B2: analyze send after a large snapshot pass', () => {
  it('defaults to 10,000 queued sends', () => {
    expect(snapshotTuning.analyzeAfter).toBe(10_000);
  });

  it('the snapshot job analyzes once per pass that queued at least the threshold, never for a small pass', async () => {
    const b = await broadcastTo(await bulkContacts(25));
    await scheduleBroadcast(ctx, b.id);
    snapshotTuning.chunk = 4;
    snapshotTuning.perJob = 10;
    snapshotTuning.analyzeAfter = 10;
    // Three passes: 10, 10 and 5 contacts queued.
    const n = await analyzes(async () => { for (let i = 0; i < 10; i++) await tick(db(), { now: NOW, limit: 50, budgetMs: 60_000 }); });
    expect((await counters(b.id)).queued).toBe(25);
    expect(n).toBe(2);
  }, 120_000);

  it('a direct snapshot analyzes after the committed chunks that reach the threshold; a small one never does', async () => {
    const big = await broadcastTo(await bulkContacts(25));
    await scheduleBroadcast(ctx, big.id);
    snapshotTuning.chunk = 4;
    snapshotTuning.analyzeAfter = 10;
    // Chunks of 4: the threshold is reached after 12 and again after 24 queued.
    expect(await analyzes(() => snapshotBroadcast(ctx, big.id, NOW))).toBe(2);
    expect((await counters(big.id)).queued).toBe(25);
    const small = await broadcastTo(await bulkContacts(9));
    await scheduleBroadcast(ctx, small.id);
    expect(await analyzes(() => snapshotBroadcast(ctx, small.id, NOW))).toBe(0);
    expect((await counters(small.id)).queued).toBe(9);
  }, 120_000);
it('a failing analyze in the snapshot job rolls back only itself: every send commits, one log line per pass', async () => {
    const b = await broadcastTo(await bulkContacts(25));
    await scheduleBroadcast(ctx, b.id);
    snapshotTuning.chunk = 4;
    snapshotTuning.perJob = 10;
    snapshotTuning.analyzeAfter = 10;
    failAnalyze = true;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (let i = 0; i < 10; i++) await tick(db(), { now: NOW, limit: 50, budgetMs: 60_000 });
    const lines = log.mock.calls.map((x) => String(x[0])).filter((s) => s.includes(b.id));
    expect(lines.length).toBe(2);
    for (const l of lines) { expect(l).toMatch(/22012/); expect(l).not.toMatch(/@/); }
    expect((await sendsOf(b.id)).length).toBe(25);
    expect(await counters(b.id)).toMatchObject({ status: 'Sending', recipients: 25, queued: 25, blocked: 0 });
    const jobs = await rows<{ n: number }>(db(), sql`select count(*)::int as "n" from "job" where "kind" = 'mkt.broadcast.snapshot'
      and "payload"->>'broadcastId' = ${b.id} and "status" = 'Done'`);
    expect(jobs[0]!.n).toBe(3);
  }, 120_000);

  it('a failing analyze in a direct snapshot is caught: same result, every send committed, one log line per attempt', async () => {
    const b = await broadcastTo(await bulkContacts(25));
    await scheduleBroadcast(ctx, b.id);
    snapshotTuning.chunk = 4;
    snapshotTuning.analyzeAfter = 10;
    failAnalyze = true;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await snapshotBroadcast(ctx, b.id, NOW)).toEqual({ queued: 25, blocked: 0 });
    expect(log.mock.calls.map((x) => String(x[0])).filter((s) => s.includes(b.id)).length).toBe(2);
    expect((await sendsOf(b.id)).length).toBe(25);
    expect(await counters(b.id)).toMatchObject({ status: 'Sending', recipients: 25, queued: 25, blocked: 0 });
  }, 120_000);
});

describe('P6: dispatch run', () => {
  it('loadRawMany returns exactly what loadRaw returns, row by row', async () => {
    const acct = await create(ctx, 'Account', { Name: `Acme ${tag()}`, Domain: 'acme.test' }, SYS);
    const cs = [await contact(ctx, { AccountId: acct.Id, Title: 'CTO', TimeZone: 'America/Denver' }), await contact(ctx)];
    const got = await loadRawMany(ctx, OBJECTS.Contact!, [...cs.map((c) => c.id), 'con_missing'], { unscoped: true });
    expect(got.size).toBe(2);
    for (const c of cs) expect(got.get(c.id)).toEqual(await loadRaw(ctx, OBJECTS.Contact!, c.id, { unscoped: true }));
    expect((await loadRawMany(ctx, OBJECTS.Account!, [acct.Id as string], {})).get(acct.Id as string)).toEqual(await loadRaw(ctx, OBJECTS.Account!, acct.Id as string));
  });

  it('renders byte-identical messages and the same Send outcomes as the one-at-a-time merge, in a bounded number of statements', async () => {
    // Only this test's broadcasts are dispatched.
    await db().execute(sql`update "broadcast" set "status" = 'Cancelled' where "status" in ('Sending', 'Snapshotting', 'Scheduled')`);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const [pl] = await rows<{ pid: string; sid: string }>(db(), sql`select p."id" as pid, s."id" as sid from "pipeline" p
      join "pipeline_stage" s on s."pipeline_id" = p."id" where p."is_default" order by s."sort_order" nulls last limit 1`);
    const people: { id: string; email: string }[] = [];
    for (let i = 0; i < 30; i++) {
      const acct = i % 3 === 0 ? null : await create(ctx, 'Account', { Name: `Account ${i} ${tag()}`, Domain: `a${i}.test` }, SYS);
      const p = await contact(ctx, { FirstName: `Pat${i}`, Title: i % 2 ? 'Lead' : null, ...(acct ? { AccountId: acct.Id } : {}) });
      people.push(p);
      if (i % 4 === 1) {
        await create(ctx, 'Deal', { Name: `Older deal ${i}`, PipelineId: pl!.pid, StageId: pl!.sid, PrimaryContactId: p.id, CloseDate: '2026-12-31' }, SYS);
        await create(ctx, 'Deal', { Name: `Newer deal ${i}`, PipelineId: pl!.pid, StageId: pl!.sid, PrimaryContactId: p.id, NextStep: 'Call', CloseDate: '2027-01-15' }, SYS);
      }
    }
    // A merged email that reads every root, with a subject variant per A/B arm.
    const { emailId, versionId } = await readyEmail(ctx, k.ids.news);
    await update(ctx, 'EmailVersion', versionId, {
      Subject: 'Hi {{ contact.FirstName }} at {{ account.Name | default: "your team" }}',
      Html: '<html><body><p>{{ contact.FirstName }} {{ contact.Title }} / {{ account.Name }} {{ account.Domain }} / {{ deal.Name }} {{ deal.NextStep }} {{ deal.CloseDate }}</p>'
        + '<p>From {{ sender.Name }} {{ sender.Email }}</p><a href="https://example.com/x">Read</a><a href="https://example.com/y?q=1">More</a>'
        + '<p><a href="{{ links.unsubscribe }}">Unsubscribe</a> <a href="{{ links.preferences }}">Preferences</a></p></body></html>',
      Text: 'Hi {{ contact.FirstName }} ({{ deal.Name }}) from {{ sender.Name }}', Links: ['https://example.com/x', 'https://example.com/y?q=1'],
      PreviewText: 'For {{ contact.FirstName }}',
    }, SYS);
    // Two broadcasts: one approved by the owner (sees deals), one by a marketer whose grants differ.
    const marketer = await addUser(k.w, `Mona${tag()}`, 'Marketing');
    const ab: AbTest = { variants: [{ key: 'a', subject: 'A for {{ contact.FirstName }}' }, { key: 'b', fromName: 'Example Co B' }], samplePercent: 100, waitMinutes: 60 };
    const made: string[] = [];
    for (const [who, list] of [[ctx, people.slice(0, 18)], [marketer.ctx, people.slice(18)]] as const) {
      const b = await createBroadcast(who, { name: `Perf merge ${tag()}`, emailId, listId: await listOf(list.map((p) => p.id)) });
      await updateBroadcast(who, b.Id as string, { scheduledAt: NOW.toISOString(), ...(who === ctx ? { abTest: ab } : {}) });
      await scheduleBroadcast(who, b.Id as string);
      await snapshotBroadcast(ctx, b.Id as string, NOW);
      made.push(b.Id as string);
    }
    prov.reset();
    const run = await count(() => dispatchDue(ctx, { now: NOW, limit: 500 }));
    expect(run.result).toEqual({ sent: 30, blocked: 0, deferred: 0, failed: 0 });
    // Before 6.LF2: about 8 statements per send. Now: claim and bookkeeping, a few loads per run, and each Send's outcome.
    expect(run.statements).toBeLessThan(30 * 2 + 60);

    const accepted = prov.accepted();
    expect(accepted.length).toBe(30);
    const sends = await rows<Row>(db(), sql`select * from "send" where "broadcast_id" in (${made[0]}, ${made[1]}) order by "id"`);
    expect(sends.every((s) => s.status === 'Sent' && s.provider_message_id && new Date(s.sent_at as string).getTime() === NOW.getTime())).toBe(true);
    const byId = new Map(accepted.map((a) => [a.msg.tags.send_id!, a]));
    for (const s of sends) {
      const a = byId.get(s.id as string)!;
      expect(a.providerMessageId).toBe(s.provider_message_id);
      const b = (await loadRaw(ctx, OBJECTS.Broadcast!, s.broadcast_id as string))!;
      const v = (b.AbTest as AbTest | null)?.variants.find((x) => x.key === s.variant);
      const msg = await mergeForRecipient(ctx, {
        version: (await loadRaw(ctx, OBJECTS.EmailVersion!, s.email_version_id as string))!,
        send: {
          Id: s.id, ContactId: s.contact_id, ToAddress: s.to_address, Origin: s.origin, BroadcastId: s.broadcast_id, EnrollmentId: s.enrollment_id, StepNumber: s.step_number,
          EmailId: s.email_id, EmailVersionId: s.email_version_id, Variant: s.variant, Class: s.class, Channel: s.channel, SendingDomainId: s.sending_domain_id,
          MailboxConnectionId: s.mailbox_connection_id, ThreadId: s.thread_id,
        },
        contact: (await loadRaw(ctx, OBJECTS.Contact!, s.contact_id as string, { unscoped: true }))!,
        sender: (await loadRaw(ctx, OBJECTS.User!, b.ApprovedById as string, { unscoped: true }))!,
        ...(v ? { variant: { ...(v.subject ? { subject: v.subject } : {}), ...(v.fromName ? { fromName: v.fromName } : {}) } } : {}),
      });
      const want = sandboxRedirect({ ...msg, tags: { ...msg.tags, send_id: s.id as string } }).msg;
      expect(JSON.stringify(a.msg)).toBe(JSON.stringify(want));
    }
    // The fixture really reaches the deal, account and sender roots.
    expect(accepted.some((a) => a.msg.html?.includes('Newer deal'))).toBe(true);
    expect(accepted.some((a) => a.msg.html?.includes('Account '))).toBe(true);
  }, 180_000);
});
