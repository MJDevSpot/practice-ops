/**
 * Phase 8 (P8.4): bounded segment refresh on record change, for segments a journey or broadcast watches.
 * Contract: docs/build/contract/crm-phase-8.md.
 *
 * A write listener on Contact, Account and Deal calls noteRecordChange, which enqueues at most one refresh job per watched
 * segment per five-minute bucket (dedupe key `segrefresh:<segmentId>:<bucket>`). The job runs the existing
 * refreshSegment, which emits segment.entered and segment.exited as the 15-minute timer does (that timer is unchanged).
 *
 * Cost per write: the watched set (ids and which objects each segment's rules can depend on) is cached for a short time
 * and dropped whenever an Automation, Broadcast, Segment or EmailVersion is written through the record verbs; keys this
 * process already enqueued in the current bucket are remembered, so a bulk edit makes no query per record. If the
 * enqueuing transaction rolls back, that bucket's refresh for the segment is skipped; the 15-minute timer still runs.
 *
 * The listener never breaks the write: its statements run in a savepoint, every error is caught and logged as one
 * ids-only line, and after a failure it stands down for a short while (the timer still runs).
 */
import { sql, type SQL } from 'drizzle-orm';
import { rows, type Db } from '../db/client';
import type { Ctx } from '../platform/context';
import { col } from '../platform/fields';
import { enqueue, register, systemCtx } from '../platform/jobs';
import { OBJECTS } from '../platform/objects';
import { registerWriteListener, type WriteEvent } from '../platform/records';
import { namedAudiences } from './audience-rules';
import type { BlockDocument, SegmentRule } from './types';

type RecordObject = 'Contact' | 'Account' | 'Deal';
export const SEGMENT_REFRESH_JOB = 'mkt.segment.watch-refresh';
export const BUCKET_MINUTES = 5;
/** How long a cached watched set may be used without a write that invalidates it (other server instances' writes). */
const CACHE_MS = 60_000;
/** After a listener failure, how long it stands down so a bulk edit does not repeat a failing savepoint per record. */
const BACKOFF_MS = 30_000;
const RECORD_OBJECTS = new Set<string>(['Contact', 'Account', 'Deal']);
/** Writes to these objects can change which segments are watched or what their rules read. */
const INVALIDATING = new Set<string>(['Automation', 'Broadcast', 'Segment', 'EmailVersion']);
const ALL: ReadonlySet<RecordObject> = new Set<RecordObject>(['Contact', 'Account', 'Deal']);

const tbl = (name: string) => sql.raw(`"${OBJECTS[name]!.table}"`);
const c = (field: string) => sql.raw(`"${col(field)}"`);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : []);
const idsParam = (ids: string[]): SQL => sql`any(array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)))`;
const jsonArray = (expr: SQL): SQL => sql`case when jsonb_typeof(${expr}) = 'array' then ${expr} else '[]'::jsonb end`;

// ── Which record objects a rule tree can depend on ──────────────────────────────────────────────────────

/**
 * Contact always (membership is of live contacts); Account or Deal when a field rule names `Account.` or `Deal.`. A
 * nested segment, a score rule or anything unrecognised counts as every object (conservative).
 */
function dependsOn(rules: unknown): ReadonlySet<RecordObject> {
  const out = new Set<RecordObject>(['Contact']);
  let all = false;
  const walk = (r: unknown): void => {
    if (all) return;
    if (!r || typeof r !== 'object' || Array.isArray(r)) { all = true; return; }
    const node = r as SegmentRule & Record<string, unknown>;
    if (Array.isArray(node.all) || Array.isArray(node.any)) { for (const x of [...(node.all ?? []), ...(node.any ?? [])]) walk(x); return; }
    if (node.not !== undefined) { walk(node.not); return; }
    if (typeof node.field === 'string') {
      if (node.field.startsWith('Account.')) out.add('Account');
      else if (node.field.startsWith('Deal.')) out.add('Deal');
      return;
    }
    if (node.inList !== undefined || node.subscription !== undefined || node.engagement !== undefined || node.web !== undefined
      || node.inJourney !== undefined || node.inSequence !== undefined) return;
    all = true; // inSegment, score, or a shape this file does not know
  };
  walk(rules);
  return all ? ALL : out;
}

// ── Watched set ──────────────────────────────────────────────────────────────────────────────────────

/** Live watched segments and the record objects each can depend on. */
async function loadWatched(ctx: Ctx): Promise<Map<string, ReadonlySet<RecordObject>>> {
  const a = tbl('Automation');
  const active = sql`a."status" = 'Active' and not a."is_deleted"`;
  const fromAutomations = await rows<{ id: string | null }>(ctx.db, sql`
    select t->>'segmentId' as "id" from ${a} a, jsonb_array_elements(${jsonArray(sql`a."triggers"`)}) t
      where ${active} and t->>'kind' in ('segment.entered', 'segment.exited')
    union select a.${c('SuppressionSegmentId')} from ${a} a where ${active}
    union select s from ${a} a, jsonb_array_elements_text(${jsonArray(sql`a.${c('SuppressionSegmentIds')}`)}) s where ${active}`);
  const ids = new Set<string>(fromAutomations.map((r) => r.id).filter((x): x is string => typeof x === 'string' && !!x));

  const scheduled = await rows<{ segment_id: string | null; exclude: unknown; version_id: string | null; ab: unknown }>(ctx.db, sql`
    select ${c('SegmentId')} as "segment_id", ${c('ExcludeSegmentIds')} as "exclude", ${c('EmailVersionId')} as "version_id", ${c('AbTest')} as "ab"
    from ${tbl('Broadcast')} where "status" = 'Scheduled' and not "is_deleted"`);
  const versionIds = new Set<string>();
  for (const b of scheduled) {
    if (b.segment_id) ids.add(b.segment_id);
    for (const x of strings(b.exclude)) ids.add(x);
    if (b.version_id) versionIds.add(b.version_id);
    const ab = b.ab && typeof b.ab === 'object' && !Array.isArray(b.ab) ? (b.ab as { variants?: unknown }) : null;
    const variants = ab?.variants as { emailVersionId?: unknown }[] | undefined;
    for (const v of Array.isArray(variants) ? variants : []) if (v && typeof v === 'object' && typeof v.emailVersionId === 'string' && v.emailVersionId) versionIds.add(v.emailVersionId);
  }
  if (versionIds.size) {
    const docs = await rows<{ d: BlockDocument | null }>(ctx.db, sql`select ${c('Document')} as "d" from ${tbl('EmailVersion')} where "id" = ${idsParam([...versionIds])}`);
    for (const { d } of docs) {
      if (!d || typeof d !== 'object' || !d.blocks || typeof d.blocks !== 'object') continue;
      try { for (const s of namedAudiences(d).segmentIds) ids.add(s); } catch { /* a malformed document names nothing */ }
    }
  }
  const out = new Map<string, ReadonlySet<RecordObject>>();
  if (!ids.size) return out;
  const live = await rows<{ id: string; rules: unknown }>(ctx.db, sql`select "id", ${c('Rules')} as "rules" from ${tbl('Segment')}
    where not "is_deleted" and "id" = ${idsParam([...ids])} order by "id"`);
  for (const s of live) out.set(s.id, dependsOn(s.rules));
  return out;
}

/** Segments named by an Active journey trigger or suppression, or a Scheduled broadcast (audience, exclusion or content rule). */
export async function watchedSegmentIds(ctx: Ctx): Promise<Set<string>> {
  return new Set((await loadWatched(ctx)).keys());
}

/** Test seams: replace the watched-set load or the enqueue (to force failures). */
export interface SegmentWatchSeams {
  loadWatched?: (ctx: Ctx) => Promise<Map<string, ReadonlySet<RecordObject>>>;
  enqueue?: typeof enqueue;
}
let seams: SegmentWatchSeams | null = null;
export function setSegmentWatchSeams(s: SegmentWatchSeams | null): void { seams = s; }

let cache: { until: number; watched: Map<string, ReadonlySet<RecordObject>> } | null = null;
/** Dedupe keys this process has enqueued for `memoBucket`; cleared when the bucket moves. */
let memo = new Set<string>();
let memoBucket = -1;
let standDownUntil = 0;

async function cachedWatched(ctx: Ctx): Promise<Map<string, ReadonlySet<RecordObject>>> {
  const now = Date.now();
  if (cache && cache.until > now) return cache.watched;
  const watched = await (seams?.loadWatched ?? loadWatched)(ctx);
  cache = { until: now + CACHE_MS, watched };
  return watched;
}

/** Drops the cached watched set and remembered keys (tests; also called on invalidating writes, for the set). */
export function resetSegmentWatchCache(): void {
  cache = null;
  memo = new Set();
  memoBucket = -1;
  standDownUntil = 0;
}

const bucketOf = (now: Date) => Math.floor(now.getTime() / (BUCKET_MINUTES * 60_000));
function enterBucket(bucket: number): void {
  if (bucket !== memoBucket) { memo = new Set(); memoBucket = bucket; }
}

/** Enqueues what is due; returns the keys it enqueued (or found queued) without remembering them. */
async function queueChange(ctx: Ctx, object: RecordObject, ids: string[]): Promise<{ queued: number; keys: string[] }> {
  if (!ids.length || !RECORD_OBJECTS.has(object)) return { queued: 0, keys: [] };
  const watched = await cachedWatched(ctx);
  const bucket = bucketOf(ctx.now);
  enterBucket(bucket);
  let queued = 0;
  const keys: string[] = [];
  for (const [segmentId, deps] of watched) {
    if (!deps.has(object)) continue;
    const key = `segrefresh:${segmentId}:${bucket}`;
    if (memo.has(key)) continue;
    const r = await (seams?.enqueue ?? enqueue)(ctx, SEGMENT_REFRESH_JOB, { segmentId }, { dedupeKey: key });
    keys.push(key);
    if (!r.deduped) queued++;
  }
  return { queued, keys };
}

/** True when a change to `object` at `now` may need a statement (cold cache, or a key not yet enqueued this bucket). */
function needsWork(object: RecordObject, now: Date): boolean {
  if (!cache || cache.until <= Date.now()) return true;
  const bucket = bucketOf(now);
  for (const [segmentId, deps] of cache.watched) {
    if (deps.has(object) && (bucket !== memoBucket || !memo.has(`segrefresh:${segmentId}:${bucket}`))) return true;
  }
  return false;
}

/** Queues at most one refresh per watched segment per five-minute bucket. */
export async function noteRecordChange(ctx: Ctx, change: { object: 'Contact' | 'Account' | 'Deal'; ids: string[] }): Promise<{ queued: number }> {
  const r = await queueChange(ctx, change.object, change.ids);
  for (const k of r.keys) memo.add(k);
  return { queued: r.queued };
}

/** The record write listener: Contact, Account and Deal (and deal contact link) changes note a change; watch-defining writes drop the cache. */
export async function onRecordWrite(ctx: Ctx, e: WriteEvent): Promise<void> {
  if (INVALIDATING.has(e.object)) { cache = null; return; }
  let object: RecordObject;
  let id: string;
  if (e.object === 'DealContact') {
    // Deal rules also reach contacts through deal contact links, so a link change counts as a change to its deal.
    const dealId = (e.after ?? e.before)?.DealId;
    if (typeof dealId !== 'string' || !dealId) return;
    object = 'Deal';
    id = dealId;
  } else if (RECORD_OBJECTS.has(e.object)) {
    object = e.object as RecordObject;
    id = e.id;
  } else return;
  if (Date.now() < standDownUntil || !needsWork(object, ctx.now)) return;
  try {
    // A savepoint: a failed statement in here rolls back to it and leaves the writer's transaction usable.
    const r = await ctx.db.transaction((sp) => queueChange({ ...ctx, db: sp as unknown as Db, inTx: true }, object, [id]));
    for (const k of r.keys) memo.add(k);
  } catch (err) {
    standDownUntil = Date.now() + BACKOFF_MS;
    // Ids only: an error message may carry record values.
    const kind = err instanceof Error ? err.name : typeof err;
    console.error(`[mkt.segment-watch ${ctx.requestId}] ${e.object} ${e.id}: refresh not queued (${kind}); the 15-minute refresh still runs`);
  }
}

/**
 * The refresh job: runs refreshSegment as the System actor in the job's transaction (the editor who caused the change
 * may not hold marketing.edit). A segment deleted since it was queued is skipped.
 */
export async function runSegmentRefreshJob(ctx: Ctx, payload: { segmentId: string }): Promise<void> {
  const id = typeof payload?.segmentId === 'string' ? payload.segmentId : '';
  if (!id) return;
  const [live] = await rows(ctx.db, sql`select 1 from ${tbl('Segment')} where "id" = ${id} and not "is_deleted"`);
  if (!live) return;
  const sys = await systemCtx(ctx.db, ctx.now);
  const { refreshSegment } = await import('./segments');
  await refreshSegment({ ...sys, db: ctx.db, inTx: ctx.inTx, now: ctx.now }, id, ctx.now);
}

register<{ segmentId: string }>(SEGMENT_REFRESH_JOB, (ctx, payload) => runSegmentRefreshJob(ctx, payload));
registerWriteListener(onRecordWrite);
