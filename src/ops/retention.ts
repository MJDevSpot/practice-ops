/**
 * Retention (package 6.RT): daily job `p6.retention` trims each enabled RetentionPolicy target in batches of 5,000 on
 * `created_date`, each batch its own transaction with `ops.erasure` set locally. Never touches suppression, consent
 * records or the audit log. Every run also prunes unused, expired parked OAuth token rows (the ads connect flow), always on.
 *
 * Phase 5 ledgers (6.P5): Touchpoint, AttributionResult, ConversionUpload and AdSpendDaily are targets with a 365-day
 * floor (reports and platform dedupe depend on them); a Pending upload is never removed.
 *
 * Floors (ruling R9): Send and FormSubmission keep at least 365 days (they back the no-repeat and frequency-cap checks,
 * are the proof of what was sent, and hold consent evidence); every other target keeps at least 30. Saving a policy
 * below its floor is refused; a row written below it some other way runs at the floor.
 *
 * Referenced Sends (ruling R9): MessageEvent.SendId points at a Send (a plain id, no foreign key; tracked links do not
 * reference Sends). A Send is removed only together with its MessageEvents, in the same statement, and only when every
 * one of those events is itself past the MessageEvent policy's cutoff, or no MessageEvent policy is enabled. A Send
 * with a newer event is skipped (left out of the batch query, so it never fails a batch or stalls the job) and goes on
 * a later run once its events age out. Other plain-id links to a Send (AutomationStepLog.SendId, a consent record's
 * ConfirmationSendId) are history and are left as they are.
 */
import { sql, type SQL } from 'drizzle-orm';
import { rows } from '../db/client';
import { need, withTx, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { enqueue, register, schedule } from '../platform/jobs';
import { OBJECTS } from '../platform/objects';
import { registerHooks, update } from '../platform/records';
import { RETENTION_TARGETS } from './p6-objects';

/** Rows removed per transaction. */
export const RETENTION_BATCH = 5000;
/** Shortest period a policy can have; a smaller Days is treated as this. */
export const MIN_DAYS = 30;
/** Phase 5 ledgers retention trims (6.P5). A policy row for each can be saved once RETENTION_TARGETS lists it. */
export const P5_RETENTION_TARGETS = ['Touchpoint', 'AttributionResult', 'ConversionUpload', 'AdSpendDaily'] as const;
/** Every target retention runs. */
const TARGETS: readonly string[] = [...new Set<string>([...RETENTION_TARGETS, ...P5_RETENTION_TARGETS])];
/** Targets with a longer floor than MIN_DAYS (ruling R9; 6.P5 for the Phase 5 ledgers). */
const FLOORS: Record<string, number> = { Send: 365, FormSubmission: 365, Touchpoint: 365, AttributionResult: 365, ConversionUpload: 365, AdSpendDaily: 365 };
/** The shortest period a policy for this target may have. */
export function floorFor(target: string): number {
  return FLOORS[target] ?? MIN_DAYS;
}
const DAY_MS = 86_400_000;
const JOB = 'p6.retention';

/** Tables that are never retention targets, whatever a policy row says (suppression, consent records, audit log). */
const FORBIDDEN_TABLES = new Set(['suppression', 'number_suppression', 'consent_event', 'text_consent_event', 'audit_event']);

/**
 * Extra row conditions per target, so retention never removes a row something still depends on. Fixed SQL, never caller text.
 * Send: only finished rows (never Queued, Sending, or Blocked while waiting for a confirmation). AutomationSignal: only
 * processed signals. WebSession: sessions only; Visitor rows are not a target and are never touched.
 */
const PREDICATES: Record<string, SQL> = {
  Send: sql`("status" in ('Sent', 'Unknown', 'Failed', 'Cancelled')
    or ("status" = 'Blocked' and coalesce("block_reason", '') not in ('awaiting_confirmation_text', 'doi_pending')))`,
  AutomationSignal: sql`"status" <> 'Pending' and "processed_at" is not null`,
  ConversionUpload: sql`"status" <> 'Pending'`,
};

/** The table a target trims. Throws UNSUPPORTED for a protected table and VALIDATION for anything not a retention target. */
export function retentionTable(target: string): string {
  const o = OBJECTS[target];
  if (o && FORBIDDEN_TABLES.has(o.table)) {
    throw new OpsError('UNSUPPORTED', `${o.plural} are never removed by retention.`, 'Suppression, consent records and the audit log are kept for good.');
  }
  if (!o || !TARGETS.includes(target)) {
    throw invalid(`"${target}" is not a retention target.`, `Choose one of: ${TARGETS.join(', ')}.`);
  }
  return o.table;
}

/**
 * The batch condition. For Send, `eventCutoff` is the enabled MessageEvent policy's cutoff (null when none is enabled):
 * a Send with an event at or after it is skipped.
 */
const where = (target: string, cutoff: string, eventCutoff: string | null = null): SQL => {
  const extra = PREDICATES[target];
  const base = extra ? sql`"created_date" < ${cutoff}::timestamptz and ${extra}` : sql`"created_date" < ${cutoff}::timestamptz`;
  if (target !== 'Send' || !eventCutoff) return base;
  return sql`${base} and not exists (select 1 from "message_event" e where e."send_id" = "send"."id" and e."created_date" >= ${eventCutoff}::timestamptz)`;
};
const cutoffFor = (target: string, days: unknown, now: Date) =>
  new Date(now.getTime() - Math.max(floorFor(target), Math.trunc(Number(days) || 0)) * DAY_MS).toISOString();

interface PolicyRow { id: string; target: string; days: number; last_removed: number | null }

const enabledPolicies = (ctx: Ctx) => rows<PolicyRow>(ctx.db, sql`
  select "id", "target", "days", "last_removed" from "retention_policy" where "enabled" and not "is_deleted" order by "target"`);

/** The enabled MessageEvent policy's cutoff at `now`, or null when none is enabled. */
async function eventCutoffAt(ctx: Ctx, now: Date, policies?: PolicyRow[]): Promise<string | null> {
  const me = policies
    ? policies.find((p) => p.target === 'MessageEvent')
    : (await rows<{ days: number }>(ctx.db, sql`select "days" from "retention_policy" where "target" = 'MessageEvent' and "enabled" and not "is_deleted"`))[0];
  return me ? cutoffFor('MessageEvent', me.days, now) : null;
}

/** Refuses a Days below the target's floor whenever Days is set or changed (ruling R9). */
registerHooks('RetentionPolicy', {
  async beforeSave(_ctx, next, prev) {
    if (prev && next.Days === prev.Days && next.Target === prev.Target) return;
    const floor = floorFor(String(next.Target));
    if (typeof next.Days === 'number' && next.Days < floor) {
      throw invalid(`A ${String(next.Target)} retention policy must keep at least ${floor} days.`, `Set Days to ${floor} or more.`);
    }
  },
});

/** Deletes one batch in its own transaction (or the caller's), with the erasure setting on for that batch only. */
async function deleteBatch(ctx: Ctx, table: string, cond: SQL): Promise<number> {
  return withTx(ctx, async (tx) => {
    await tx.db.execute(sql`set local ops.erasure = 'on'`);
    const t = sql.raw(`"${table}"`);
    // A Send goes with its MessageEvents in one statement (the condition already skipped Sends with newer events).
    const gone = table === 'send'
      ? await rows<{ id: string }>(tx.db, sql`with gone as (delete from "send" where "id" in (
          select "id" from "send" where ${cond} order by "created_date" limit ${RETENTION_BATCH}) returning "id"),
        ev as (delete from "message_event" where "send_id" in (select "id" from gone))
        select "id" from gone`)
      : await rows<{ id: string }>(tx.db, sql`delete from ${t} where "id" in (
          select "id" from ${t} where ${cond} order by "created_date" limit ${RETENTION_BATCH}) returning "id"`);
    await tx.db.execute(sql`set local ops.erasure = 'off'`);
    return gone.length;
  });
}

export interface RetentionOpts {
  /** Called after each batch commits. A throw stops the run; committed batches stay removed. */
  onBatch?: (target: string, removed: number) => void;
  /** Stop after this many non-empty batches in total (the job uses 1, so each batch is one job transaction). */
  maxBatches?: number;
  /** Continue a run stopped by maxBatches: skip targets before this one and add to its LastRemoved. */
  resumeAt?: string;
  /** The resumeAt target had not started when the run stopped, so its LastRemoved starts from zero. */
  resumeFresh?: boolean;
}

type BatchResult = { target: string; removed: number; batches: number }[] & { next?: string; nextFresh?: boolean };

/**
 * Runs every enabled policy, as runRetention does, also reporting batches per target and, when `maxBatches` stopped it,
 * `next`: the target to resume at (`nextFresh` when it had not started). Every policy is checked first: a protected or unknown target throws before anything goes.
 */
export async function runRetentionBatches(ctx: Ctx, now?: Date, opts: RetentionOpts = {}): Promise<BatchResult> {
  need(ctx, 'ops.configure', 'run retention');
  const at = now ?? ctx.now;
  const policies = await enabledPolicies(ctx);
  const eventCutoff = await eventCutoffAt(ctx, at, policies);
  const plan = policies.map((p) => ({ p, table: retentionTable(p.target), cond: where(p.target, cutoffFor(p.target, p.days, at), eventCutoff) }))
    .filter(({ p }) => !opts.resumeAt || p.target >= opts.resumeAt);
  const out: BatchResult = [];
  let budget = opts.maxBatches ?? Infinity;
  for (const { p, table, cond } of plan) {
    if (budget <= 0) { out.next = p.target; out.nextFresh = true; break; }
    const r = { target: p.target, removed: 0, batches: 0 };
    let done = false;
    while (budget > 0) {
      const n = await deleteBatch(ctx, table, cond);
      if (n > 0) { budget--; r.batches++; r.removed += n; opts.onBatch?.(p.target, n); }
      if (n < RETENTION_BATCH) { done = true; break; }
    }
    const removed = opts.resumeAt === p.target && !opts.resumeFresh ? (p.last_removed ?? 0) + r.removed : r.removed;
    await update(ctx, 'RetentionPolicy', p.id, { LastRunAt: at.toISOString(), LastRemoved: removed }, { system: true });
    out.push(r);
    if (!done) { out.next = p.target; break; }
  }
  return out;
}

/** Runs every enabled policy once. Idempotent: a second run the same day removes nothing new. */
export async function runRetention(ctx: Ctx, now?: Date): Promise<{ target: string; removed: number }[]> {
  return (await runRetentionBatches(ctx, now)).map(({ target, removed }) => ({ target, removed }));
}

/** How many rows the policy would remove now, and the oldest row's date. Reads only. */
export async function previewRetention(ctx: Ctx, target: string): Promise<{ wouldRemove: number; oldest: string | null }> {
  need(ctx, 'ops.configure', 'preview retention');
  const table = retentionTable(target);
  const [p] = await rows<{ days: number }>(ctx.db, sql`select "days" from "retention_policy" where "target" = ${target} and not "is_deleted"`);
  if (!p) throw invalid(`There is no retention policy for ${target}.`, 'Run setup to create the default policies.');
  const [r] = await rows<{ n: number; oldest: string | Date | null }>(ctx.db, sql`
    select count(*)::int as "n", min("created_date") as "oldest" from ${sql.raw(`"${table}"`)}
    where ${where(target, cutoffFor(target, p.days, ctx.now), await eventCutoffAt(ctx, ctx.now))}`);
  return { wouldRemove: Number(r?.n ?? 0), oldest: r?.oldest ? new Date(r.oldest).toISOString() : null };
}

/** Parked ad-connect tokens (`ads.pending` ConfirmationToken chunks, see src/marketing/ads.ts) are pruned this long after creation. */
export const PARKED_TOKEN_MAX_AGE_MS = 3_600_000;
const PARK_TOOL = 'ads.pending';

/**
 * Deletes parked ad-connect token rows that were never used, have expired, and are over an hour old. Never a live or
 * used row, never another tool's confirmation. Returns how many went.
 */
export async function pruneParkedTokens(ctx: Ctx, now?: Date): Promise<number> {
  need(ctx, 'ops.configure', 'prune parked tokens');
  const at = now ?? ctx.now;
  const cutoff = new Date(at.getTime() - PARKED_TOKEN_MAX_AGE_MS).toISOString();
  let total = 0;
  for (;;) {
    const gone = await withTx(ctx, (tx) => rows<{ id: string }>(tx.db, sql`delete from "confirmation_token" where "id" in (
      select "id" from "confirmation_token" where "tool" = ${PARK_TOOL} and "used_at" is null
        and "expires_at" < ${at.toISOString()}::timestamptz and "created_date" < ${cutoff}::timestamptz
      limit ${RETENTION_BATCH}) returning "id"`));
    total += gone.length;
    if (gone.length < RETENTION_BATCH) return total;
  }
}

interface JobPayload { at?: string; resumeAt?: string; fresh?: boolean; step?: number }

/**
 * Job `p6.retention`: at most one batch per job transaction. When rows remain it enqueues a continuation with the same
 * cutoff time, which the next claim of the same tick picks up; LastRemoved adds up across the continuations of one run.
 */
register<JobPayload>(JOB, async (ctx, payload) => {
  const at = payload?.at ? new Date(payload.at) : ctx.now;
  const step = (payload?.step ?? 0) + 1;
  if (!payload?.resumeAt) await pruneParkedTokens(ctx, at); // always on, once per run
  const res = await runRetentionBatches(ctx, at, { maxBatches: 1, resumeAt: payload?.resumeAt, resumeFresh: payload?.fresh });
  if (res.next) await enqueue(ctx, JOB, { at: at.toISOString(), resumeAt: res.next, fresh: res.nextFresh, step }, { dedupeKey: `${JOB}:${at.toISOString()}:${step}` });
});
schedule(JOB, 1440, JOB);
