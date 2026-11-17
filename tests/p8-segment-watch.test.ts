/** Phase 8 (P8.4): bounded segment refresh on record change, only for watched segments. */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { rows, type Db, type Row } from '../src/db/client';
import { matchSignals } from '../src/automation/signals';
import type { TriggerSpec } from '../src/automation/types';
import { activateAutomation, createAutomation, pauseAutomation, updateAutomationSettings } from '../src/automation/versions';
import {
  noteRecordChange, onRecordWrite, resetSegmentWatchCache, runSegmentRefreshJob, SEGMENT_REFRESH_JOB, setSegmentWatchSeams, watchedSegmentIds,
} from '../src/marketing/segment-watch';
import { refreshSegment } from '../src/marketing/segments';
import type { SegmentRule } from '../src/marketing/types';
import { withTx, type Ctx } from '../src/platform/context';
import { addDealContact } from '../src/crm/quotes';
import { create, get, remove, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z');
const MIN = 60_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const bucketOf = (d: Date) => Math.floor(d.getTime() / (5 * MIN));

let w: World;
let o: Ctx;
let mkt: Ctx;
let n = 0;
const tag = () => `t${++n}x${Math.random().toString(36).slice(2, 7)}`;
/** Each test works in its own hour, so buckets never collide between tests. */
let hour = 0;
const slot = () => at(++hour * 60 * MIN);

beforeAll(async () => {
  w = await world();
  o = w.owner;
  mkt = (await addUser(w, 'Marta', 'Marketing')).ctx;
}, 60_000);

const segment = async (rules: SegmentRule) => (await create(mkt, 'Segment', { Name: `Seg ${tag()}`, Rules: rules })).Id as string;
const titleRule = (t: string): SegmentRule => ({ field: 'Title', op: 'eq', value: t });
const exitGraph = { start: 'end', steps: { end: { id: 'end', type: 'exit' as const, config: {} } } };
async function journey(triggers: TriggerSpec[], settings?: Parameters<typeof updateAutomationSettings>[2]): Promise<Row> {
  const a = await createAutomation(o, { name: `Journey ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers, graph: exitGraph });
  if (settings) await updateAutomationSettings(o, a.Id as string, settings);
  return activateAutomation(o, a.Id as string);
}
const refreshJobs = (segmentId: string) => rows<{ dedupe_key: string; payload: { segmentId: string }; status: string }>(o.db, sql`
  select "dedupe_key", "payload", "status" from "job" where "kind" = ${SEGMENT_REFRESH_JOB} and "dedupe_key" like ${`segrefresh:${segmentId}:%`} order by "dedupe_key"`);
const ctxAt = (c: Ctx, d: Date): Ctx => ({ ...c, now: d });

async function broadcast(input: { status: 'Draft' | 'Scheduled'; segmentId?: string; excludeSegmentIds?: string[]; contentSegmentId?: string }): Promise<string> {
  const [st] = await rows<{ id: string }>(o.db, sql`select "id" from "subscription_type" where not "is_deleted" order by "id" limit 1`);
  const email = await create(o, 'Email', { Name: `Email ${tag()}`, Kind: 'Designed', Class: 'Marketing', SubscriptionTypeId: st!.id, Subject: 'Hello' }, { system: true });
  let versionId: string | null = null;
  if (input.contentSegmentId) {
    const doc = { version: 1, root: ['b1'], blocks: { b1: { id: 'b1', type: 'text', props: { text: 'Hi' }, visibility: { show: { segmentIds: [input.contentSegmentId] } } } } };
    versionId = (await create(o, 'EmailVersion', { Name: `V ${tag()}`, EmailId: email.Id, VersionNumber: 1, Document: doc }, { system: true })).Id as string;
  }
  const b = await create(o, 'Broadcast', { Name: `B ${tag()}`, EmailId: email.Id, SegmentId: input.segmentId ?? null, ExcludeSegmentIds: input.excludeSegmentIds ?? null }, { system: true });
  await o.db.execute(sql`update "broadcast" set "status" = ${input.status}, "email_version_id" = ${versionId} where "id" = ${b.Id}`);
  return b.Id as string;
}

/** Counts every statement sent through this handle (transactions opened on it are counted through their own proxy). */
function counting(db: Db): { db: Db; count: () => number } {
  let k = 0;
  const wrap = (d: Db): Db => new Proxy(d as object, {
    get(t, p) {
      const v = Reflect.get(t, p) as unknown;
      if (p === 'execute') return (...a: unknown[]) => { k++; return (v as (...x: unknown[]) => unknown).apply(t, a); };
      if (p === 'transaction') return (fn: (tx: Db) => unknown) => (v as (f: (tx: Db) => unknown) => unknown).call(t, (tx: Db) => fn(wrap(tx)));
      return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
    },
  }) as Db;
  return { db: wrap(db), count: () => k };
}

describe('watchedSegmentIds', () => {
  it('names Active journey trigger and suppression segments and Scheduled broadcast audience, exclusion and content-rule segments', async () => {
    const t = tag();
    const [entered, exited, suppress, suppressExtra, goalOnly, paused, unwatched, audience, exclude, content, draftAudience, deleted] =
      await Promise.all(Array.from({ length: 12 }, () => segment(titleRule(`none-${t}`))));
    await journey([{ id: 'a', kind: 'segment.entered', segmentId: entered! }, { id: 'b', kind: 'segment.exited', segmentId: exited! }],
      { suppressionSegmentId: suppress!, goal: { inSegment: goalOnly! } } as Parameters<typeof updateAutomationSettings>[2]);
    const extra = await journey([{ id: 'a', kind: 'segment.entered', segmentId: deleted! }]);
    await o.db.execute(sql`update "automation" set "suppression_segment_ids" = ${JSON.stringify([suppressExtra])}::jsonb where "id" = ${extra.Id}`);
    const p = await journey([{ id: 'a', kind: 'segment.entered', segmentId: paused! }]);
    await pauseAutomation(o, p.Id as string);
    await broadcast({ status: 'Scheduled', segmentId: audience!, excludeSegmentIds: [exclude!], contentSegmentId: content! });
    await broadcast({ status: 'Draft', segmentId: draftAudience! });
    await remove(mkt, 'Segment', deleted!);

    const watched = await watchedSegmentIds(o);
    for (const s of [entered, exited, suppress, suppressExtra, audience, exclude, content]) expect(watched.has(s!)).toBe(true);
    for (const s of [goalOnly, paused, unwatched, draftAudience, deleted]) expect(watched.has(s!)).toBe(false);
  });
});

describe('noteRecordChange', () => {
  it('a bulk edit of 10,000 contacts queues exactly one refresh per watched segment per bucket; unwatched never; a new bucket queues again', async () => {
    const t = tag();
    const [w1, w2, unwatched] = await Promise.all([segment(titleRule(`a-${t}`)), segment(titleRule(`b-${t}`)), segment(titleRule(`c-${t}`))]);
    await journey([{ id: 'a', kind: 'segment.entered', segmentId: w1 }], { suppressionSegmentId: w2 } as Parameters<typeof updateAutomationSettings>[2]);
    resetSegmentWatchCache();
    const ids = Array.from({ length: 10_000 }, (_, i) => `con_bulk${String(i).padStart(6, '0')}`);
    const t0 = slot();
    const watchedCount = (await watchedSegmentIds(o)).size;

    // One change batch naming 10,000 contacts.
    const first = await withTx(ctxAt(o, t0), (tx) => noteRecordChange(tx, { object: 'Contact', ids }));
    expect(first.queued).toBe(watchedCount);
    expect(await refreshJobs(w1)).toMatchObject([{ dedupe_key: `segrefresh:${w1}:${bucketOf(t0)}`, payload: { segmentId: w1 }, status: 'Queued' }]);
    expect(await refreshJobs(w2)).toHaveLength(1);
    expect(await refreshJobs(unwatched)).toEqual([]);

    // 10,000 per-record write events (what a bulk update fires), later in the same bucket: nothing new, and cheap.
    const counter = counting(o.db);
    await counter.db.transaction(async (tx) => {
      const c = { ...ctxAt(o, at(t0.getTime() - NOW.getTime() + 4 * MIN)), db: tx, inTx: true };
      for (const id of ids) {
        await onRecordWrite(c, { action: 'Update', object: 'Contact', id, before: { Id: id, Title: 'x' }, after: { Id: id, Title: 'y' } });
      }
    });
    expect(counter.count()).toBe(0);
    expect(await refreshJobs(w1)).toHaveLength(1);
    expect(await refreshJobs(w2)).toHaveLength(1);

    // A new bucket queues again: one more per watched segment, from a cold cache, with one watched-set lookup for the batch.
    resetSegmentWatchCache();
    const t1 = at(t0.getTime() - NOW.getTime() + 5 * MIN);
    const counter2 = counting(o.db);
    await counter2.db.transaction(async (tx) => {
      const c = { ...ctxAt(o, t1), db: tx, inTx: true };
      for (const id of ids) {
        await onRecordWrite(c, { action: 'Update', object: 'Contact', id, before: { Id: id, Title: 'y' }, after: { Id: id, Title: 'z' } });
      }
    });
    // The watched-set lookup (a handful of statements) plus at most one enqueue per watched segment; never per record.
    expect(counter2.count()).toBeLessThanOrEqual(8 + 2 * watchedCount);
    expect((await refreshJobs(w1)).map((j) => j.dedupe_key)).toEqual([`segrefresh:${w1}:${bucketOf(t0)}`, `segrefresh:${w1}:${bucketOf(t1)}`]);
    expect(await refreshJobs(w2)).toHaveLength(2);
    expect(await refreshJobs(unwatched)).toEqual([]);

    // Same bucket again through noteRecordChange: deduped.
    expect((await withTx(ctxAt(o, t1), (tx) => noteRecordChange(tx, { object: 'Contact', ids }))).queued).toBe(0);
  }, 120_000);

  it('a Deal or Account change queues only segments whose rules can depend on that object', async () => {
    const t = tag();
    const contactOnly = await segment(titleRule(`d-${t}`));
    const dealSeg = await segment({ all: [titleRule(`e-${t}`), { field: 'Deal.Name', op: 'contains', value: `deal-${t}` }] });
    const accountSeg = await segment({ field: 'Account.Industry', op: 'eq', value: `Ind ${t}` });
    const nested = await segment({ inSegment: contactOnly });
    await journey([{ id: 'a', kind: 'segment.entered', segmentId: contactOnly }, { id: 'b', kind: 'segment.entered', segmentId: dealSeg },
      { id: 'c', kind: 'segment.entered', segmentId: accountSeg }, { id: 'd', kind: 'segment.entered', segmentId: nested }]);
    resetSegmentWatchCache();
    const t0 = slot();
    await withTx(ctxAt(o, t0), (tx) => noteRecordChange(tx, { object: 'Deal', ids: ['dea_x1'] }));
    expect(await refreshJobs(contactOnly)).toEqual([]);
    expect(await refreshJobs(accountSeg)).toEqual([]);
    expect(await refreshJobs(dealSeg)).toHaveLength(1);
    expect(await refreshJobs(nested)).toHaveLength(1); // a nested segment is treated conservatively

    const t1 = slot();
    await withTx(ctxAt(o, t1), (tx) => noteRecordChange(tx, { object: 'Account', ids: ['acc_x1'] }));
    expect(await refreshJobs(contactOnly)).toEqual([]);
    expect(await refreshJobs(accountSeg)).toHaveLength(1);
    expect(await refreshJobs(dealSeg)).toHaveLength(1);

    const t2 = slot();
    await withTx(ctxAt(o, t2), (tx) => noteRecordChange(tx, { object: 'Contact', ids: ['con_x1'] }));
    for (const s of [contactOnly, dealSeg, accountSeg, nested]) expect((await refreshJobs(s)).some((j) => j.dedupe_key.endsWith(`:${bucketOf(t2)}`))).toBe(true);

    // A deal contact link counts as a change to its deal.
    const t3 = slot();
    await withTx(ctxAt(o, t3), (tx) => onRecordWrite(tx, { action: 'Create', object: 'DealContact', id: 'dcn_x1', before: null, after: { Id: 'dcn_x1', DealId: 'dea_x1', ContactId: 'con_x1' } }));
    expect((await refreshJobs(dealSeg)).some((j) => j.dedupe_key.endsWith(`:${bucketOf(t3)}`))).toBe(true);
    expect((await refreshJobs(contactOnly)).some((j) => j.dedupe_key.endsWith(`:${bucketOf(t3)}`))).toBe(false);

    // No ids, no work.
    expect((await withTx(ctxAt(o, slot()), (tx) => noteRecordChange(tx, { object: 'Contact', ids: [] }))).queued).toBe(0);
  });
});

describe('record listener and refresh job', () => {
  it('a contact edited through the record verbs enters the watched segment after the job, and the journey trigger fires once', async () => {
    const t = tag();
    const title = `VP ${t}`;
    const seg = await segment(titleRule(title));
    const twin = await segment(titleRule(title)); // same rules, unwatched
    const t0 = slot();
    const c = await create(ctxAt(o, t0), 'Contact', { LastName: `C ${t}`, Email: `${t}@example.test` }); // before the journey: not yet watched
    const j = await journey([{ id: 'a', kind: 'segment.entered', segmentId: seg }]);
    await refreshSegment(ctxAt(mkt, t0), seg, t0);
    await refreshSegment(ctxAt(mkt, t0), twin, t0);

    const t1 = at(t0.getTime() - NOW.getTime() + 5 * MIN);
    await update(ctxAt(o, t1), 'Contact', c.Id as string, { Title: title });
    const jobs = await refreshJobs(seg);
    expect(jobs).toEqual([{ dedupe_key: `segrefresh:${seg}:${bucketOf(t1)}`, payload: { segmentId: seg }, status: 'Queued' }]);
    expect(await refreshJobs(twin)).toEqual([]);

    // A second edit in the same bucket queues nothing more.
    await update(ctxAt(o, at(t1.getTime() - NOW.getTime() + MIN)), 'Contact', c.Id as string, { FirstName: 'Ann' });
    expect(await refreshJobs(seg)).toHaveLength(1);

    // Run the job (as the job runner does, in its transaction).
    const t2 = at(t1.getTime() - NOW.getTime() + 2 * MIN);
    await withTx(ctxAt(o, t2), (tx) => runSegmentRefreshJob(tx, { segmentId: seg }));
    const members = await rows<{ contact_id: string }>(o.db, sql`select "contact_id" from "segment_member" where "segment_id" = ${seg} and "exited_at" is null`);
    expect(members.map((m) => m.contact_id)).toEqual([c.Id]);
    const twinMembers = await rows(o.db, sql`select 1 from "segment_member" where "segment_id" = ${twin} and "exited_at" is null`);
    expect(twinMembers).toEqual([]);

    await matchSignals(o, { now: t2 });
    const runs = () => rows<Row>(o.db, sql`select "subject_id" from "automation_run" where "automation_id" = ${j.Id}`);
    expect((await runs()).map((r) => r.subject_id)).toEqual([c.Id]);

    // Another change in a later bucket refreshes again; the contact is still in, so no second entry and no second run.
    const t3 = at(t1.getTime() - NOW.getTime() + 10 * MIN);
    await update(ctxAt(o, t3), 'Contact', c.Id as string, { FirstName: 'Bea' });
    expect(await refreshJobs(seg)).toHaveLength(2);
    await withTx(ctxAt(o, t3), (tx) => runSegmentRefreshJob(tx, { segmentId: seg }));
    await matchSignals(o, { now: t3 });
    expect(await runs()).toHaveLength(1);
    const signals = await rows(o.db, sql`select 1 from "automation_signal" where "kind" = 'segment.entered' and "dedupe_key" like ${`seg:${seg}:%`}`);
    expect(signals).toHaveLength(1);
  });

  it('activating a journey is seen by the listener at once (the cached watched set is dropped on the write)', async () => {
    const t = tag();
    const seg = await segment(titleRule(`f-${t}`));
    const t0 = slot();
    const c = await create(ctxAt(o, t0), 'Contact', { LastName: `C ${t}` });
    await update(ctxAt(o, t0), 'Contact', c.Id as string, { FirstName: 'A' });
    expect(await refreshJobs(seg)).toEqual([]);
    await journey([{ id: 'a', kind: 'segment.entered', segmentId: seg }]);
    await update(ctxAt(o, t0), 'Contact', c.Id as string, { FirstName: 'B' });
    expect(await refreshJobs(seg)).toHaveLength(1);
  });

  it('the job skips a segment deleted since it was queued', async () => {
    const seg = await segment(titleRule(`g-${tag()}`));
    await remove(mkt, 'Segment', seg);
    await expect(withTx(ctxAt(o, slot()), (tx) => runSegmentRefreshJob(tx, { segmentId: seg }))).resolves.toBeUndefined();
  });
});

describe('the listener never breaks the write', () => {
  afterEach(() => { setSegmentWatchSeams(null); resetSegmentWatchCache(); vi.restoreAllMocks(); });

  async function failingCase(seams: Parameters<typeof setSegmentWatchSeams>[0]) {
    const t = tag();
    const seg = await segment(titleRule(`h-${t}`));
    await journey([{ id: 'a', kind: 'segment.entered', segmentId: seg }]);
    const t0 = slot();
    const c = await create(ctxAt(o, t0), 'Contact', { LastName: `C ${t}` });
    resetSegmentWatchCache();
    setSegmentWatchSeams(seams);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const t1 = at(t0.getTime() - NOW.getTime() + 5 * MIN);
    const after = await withTx(ctxAt(o, t1), async (tx) => {
      await update(tx, 'Contact', c.Id as string, { Title: `secret title ${t}` });
      // The transaction is still usable for a following statement.
      return rows<{ one: number }>(tx.db, sql`select 1 as "one"`);
    });
    expect(after).toEqual([{ one: 1 }]);
    expect((await get(o, 'Contact', c.Id as string)).Title).toBe(`secret title ${t}`);
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0]![0]);
    expect(line).toContain(c.Id as string);
    expect(line).not.toContain('secret');
    expect(line).not.toContain('boom');
    expect((await refreshJobs(seg)).filter((j) => j.dedupe_key.endsWith(`:${bucketOf(t1)}`))).toEqual([]);
  }

  it('a failure loading the watched set (after a failed statement) still lets the contact update commit', async () => {
    await failingCase({ loadWatched: async (ctx) => { await ctx.db.execute(sql`select * from "no_such_table_p84"`); throw new Error('boom secret'); } });
  });

  it('a failure in enqueue (after a failed statement) still lets the contact update commit', async () => {
    await failingCase({ enqueue: async (ctx) => { await ctx.db.execute(sql`select * from "no_such_table_p84"`); throw new Error('boom secret'); } });
  });

  it('malformed Triggers, suppression ids, AbTest and documents are skipped, not thrown', async () => {
    const t = tag();
    const good = await segment(titleRule(`i-${t}`));
    const a = await journey([{ id: 'a', kind: 'segment.entered', segmentId: good }]);
    const b = await journey([{ id: 'a', kind: 'segment.entered', segmentId: good }]);
    await o.db.execute(sql`update "automation" set "triggers" = '"oops"'::jsonb, "suppression_segment_ids" = '{"x":1}'::jsonb where "id" = ${a.Id}`);
    await o.db.execute(sql`update "automation" set "triggers" = ${JSON.stringify([1, 'x', null, { kind: 'segment.entered', segmentId: 123 }, { kind: 'segment.exited' }])}::jsonb,
      "suppression_segment_ids" = '[1, null, true]'::jsonb where "id" = ${b.Id}`);
    const bc = await broadcast({ status: 'Scheduled', segmentId: good });
    await o.db.execute(sql`update "broadcast" set "ab_test" = '"nope"'::jsonb, "exclude_segment_ids" = '{"a":"b"}'::jsonb where "id" = ${bc}`);
    const ok = await journey([{ id: 'a', kind: 'segment.entered', segmentId: good }]);
    expect(ok.Status).toBe('Active');
    const watched = await watchedSegmentIds(o);
    expect(watched.has(good)).toBe(true);
    // Leave no malformed Active rows behind for later tests (the Phase 3 record.changed listener reads Triggers too).
    await o.db.execute(sql`update "automation" set "status" = 'Archived' where "id" in (${a.Id}, ${b.Id})`);
  });

  it('adding a contact to a deal counts as a change to that deal', async () => {
    const t = tag();
    const dealSeg = await segment({ field: 'Deal.Name', op: 'contains', value: `deal-${t}` });
    const [r] = await rows<{ pid: string; sid: string }>(o.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p
      join "pipeline_stage" s on s."pipeline_id" = p."id" where not s."is_deleted" order by p."id", s."id" limit 1`);
    const acc = await create(o, 'Account', { Name: `Acc ${t}` });
    const deal = await create(o, 'Deal', { Name: `deal-${t}`, AccountId: acc.Id, PipelineId: r!.pid, StageId: r!.sid, CloseDate: '2026-12-15' });
    const c = await create(o, 'Contact', { LastName: `C ${t}`, AccountId: acc.Id });
    await journey([{ id: 'a', kind: 'segment.entered', segmentId: dealSeg }]);
    const t0 = slot();
    await addDealContact(ctxAt(o, t0), { deal: deal.Id as string, contact: c.Id as string });
    expect((await refreshJobs(dealSeg)).some((j) => j.dedupe_key === `segrefresh:${dealSeg}:${bucketOf(t0)}`)).toBe(true);
  });

  it('a Broadcast write through the record verbs drops the cached watched set', async () => {
    const t = tag();
    const seg = await segment(titleRule(`j-${t}`));
    const bc = await broadcast({ status: 'Draft', segmentId: seg });
    const c = await create(o, 'Contact', { LastName: `C ${t}` });
    const t0 = slot();
    await update(ctxAt(o, t0), 'Contact', c.Id as string, { FirstName: 'A' }); // warms the cache without seg
    expect(await refreshJobs(seg)).toEqual([]);
    await update(o, 'Broadcast', bc, { Status: 'Scheduled' }, { system: true });
    await update(ctxAt(o, t0), 'Contact', c.Id as string, { FirstName: 'B' });
    expect(await refreshJobs(seg)).toHaveLength(1);
  });
});
