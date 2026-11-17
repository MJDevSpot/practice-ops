/**
 * Postgres-backed job queue (package 0.1). No external service. Rows live in the internal `Job` object.
 * Status: Queued → Running → Done; a failed attempt goes to Failed with RunAt pushed back; after MaxAttempts, Dead.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db } from '../../db/client';
import { loadActor } from '../../domain/access';
import { pruneRateLimits } from '../../public/ratelimit';
import { makeCtx, type Actor, type Ctx } from '../context';
import { invalid } from '../errors';
import { newId } from '../ids';
import { ALL_PERMISSIONS } from '../permissions';

export interface JobInfo {
  id: string;
  kind: string;
  /** 1 on the first run. */
  attempt: number;
  maxAttempts: number;
  runAt: string;
  dedupeKey: string | null;
}

/** Runs as the enqueuing user (channel 'Job'), or as the System actor for scheduled work. Throw to retry. */
export type JobHandler<P = unknown> = (ctx: Ctx, payload: P, job: JobInfo) => Promise<void>;

export interface EnqueueOpts {
  /** Default: now. */
  runAt?: Date | string;
  /**
   * While a job row of the same kind holds this key (any status, including Done and Dead, until pruned), a second
   * enqueue is a no-op that returns the existing Id with deduped: true. Matches the unique index on (Kind, DedupeKey)
   * (migration 0160_p6_3_jobs; the old global index was dropped by 0170_mu_1_job_dedupe_drop), so another kind may
   * use the same key.
   */
  dedupeKey?: string;
  /** Default 5. */
  maxAttempts?: number;
}

export interface TickResult { claimed: number; done: number; retried: number; dead: number; scheduled: number }

const SYSTEM_EMAIL = 'system@practice-ops.invalid';
const LOCK_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/**
 * Optional second argument to register(). onFailure runs after every handler failure (any thrown error or timeout), after
 * the handler's rollback, in its own transaction, so what it writes survives. `job.attempt` is the failed attempt;
 * `final` is true when the job is going Dead. If it throws, the error is logged and nothing else changes: the job is
 * still marked Failed (with the usual backoff) or Dead in a separate transaction.
 */
export interface RegisterOpts<P = unknown> {
  onFailure?: (ctx: Ctx, payload: P, job: JobInfo, error: unknown, final: boolean) => Promise<void>;
}

const handlers = new Map<string, JobHandler>();
const failureHooks = new Map<string, NonNullable<RegisterOpts['onFailure']>>();
const schedules = new Map<string, { everyMinutes: number; kind: string }>();

/**
 * Registers the handler for a job kind. Call at module load. A second registration for the same kind throws in
 * production; outside production (hot reload re-runs module load) it silently replaces the handler and its onFailure hook.
 */
export function register<P>(kind: string, handler: JobHandler<P>, opts?: RegisterOpts<P>): void {
  if (handlers.has(kind)) {
    if (process.env.NODE_ENV === 'production') throw new Error(`A job handler for "${kind}" is already registered.`);
    failureHooks.delete(kind);
  }
  handlers.set(kind, handler as JobHandler);
  if (opts?.onFailure) failureHooks.set(kind, opts.onFailure as NonNullable<RegisterOpts['onFailure']>);
}

/**
 * Inserts a Queued job on ctx.db, so it commits or rolls back with the caller's transaction (a transactional outbox).
 * ActorUserId is ctx.actor.userId. Throws VALIDATION for an unregistered kind.
 */
export async function enqueue(ctx: Ctx, kind: string, payload: unknown, opts?: EnqueueOpts): Promise<{ id: string; deduped: boolean }> {
  if (!handlers.has(kind)) throw invalid(`There is no job handler for "${kind}".`, 'Register the kind with register() before enqueuing it.');
  const now = ctx.now.toISOString();
  const runAt = opts?.runAt ? new Date(opts.runAt).toISOString() : now;
  const uid = ctx.actor.userId;
  const key = opts?.dedupeKey ?? null;
  const ins = await rows<{ id: string }>(ctx.db, sql`
    insert into "job" ("id", "name", "owner_id", "created_date", "created_by_id", "last_modified_date", "last_modified_by_id", "system_modstamp", "is_deleted",
      "kind", "payload", "run_at", "attempts", "max_attempts", "status", "dedupe_key", "actor_user_id")
    values (${newId('job')}, ${kind}, ${uid}, ${now}::timestamptz, ${uid}, ${now}::timestamptz, ${uid}, ${now}::timestamptz, false,
      ${kind}, ${JSON.stringify(payload ?? null)}::jsonb, ${runAt}::timestamptz, 0, ${opts?.maxAttempts ?? 5}, 'Queued', ${key}, ${uid})
    on conflict do nothing
    returning "id"`);
  if (ins[0]) return { id: ins[0].id, deduped: false };
  // The conflict is on the (kind, dedupe_key) unique index, so the holder is the same kind.
  const [existing] = await rows<{ id: string }>(ctx.db, sql`
    select "id" from "job" where "kind" = ${kind} and "dedupe_key" = ${key} and not "is_deleted" limit 1`);
  return { id: existing!.id, deduped: true };
}

/**
 * Declares recurring work. Each tick enqueues `kind` as the System actor with dedupeKey `schedule:<name>:<slot>`,
 * where slot = floor(epochMinutes / everyMinutes), so a slot runs at most once however often tick is called.
 */
export function schedule(name: string, everyMinutes: number, kind: string): void {
  if (!(everyMinutes > 0)) throw new Error('A schedule needs a positive interval.');
  schedules.set(name, { everyMinutes, kind });
}

/** Names of the declared schedules (tests use it to isolate platform job tests from module-level schedules). */
export function listSchedules(): string[] {
  return [...schedules.keys()];
}
/** Removes a declared schedule; returns whether it existed. */
export function unschedule(name: string): boolean {
  return schedules.delete(name);
}

interface ClaimedRow { id: string; kind: string; payload: unknown; attempts: number; max_attempts: number; run_at: string | Date; dedupe_key: string | null; actor_user_id: string | null }

const truncate = (e: unknown) => (e instanceof Error ? e.message || e.name : String(e)).slice(0, 2000) || 'Unknown error';

/**
 * One worker pass: enqueue due schedules, then claim up to `limit` (default 25) runnable jobs with
 * `FOR UPDATE SKIP LOCKED` (Queued or Failed with RunAt <= now, or Running with LockedUntil < now: a crashed run,
 * reclaimed and counted as an attempt; at MaxAttempts it goes to Dead instead), run each in its
 * own transaction, and stop claiming once `budgetMs` (default 20000) has elapsed.
 * Backoff after attempt n: backoffMs(n). A job whose kind has no handler goes straight to Dead.
 */
export async function tick(db: Db, opts?: { limit?: number; budgetMs?: number; now?: Date }): Promise<TickResult> {
  const now = opts?.now ?? new Date();
  const limit = opts?.limit ?? 25;
  const budgetMs = opts?.budgetMs ?? 20000;
  const started = Date.now();
  const res: TickResult = { claimed: 0, done: 0, retried: 0, dead: 0, scheduled: 0 };
  const nowIso = now.toISOString();
  const lockIso = new Date(now.getTime() + LOCK_MS).toISOString();

  const sys = await systemCtx(db, now);
  const minutes = Math.floor(now.getTime() / 60_000);
  for (const [name, s] of schedules) {
    const slot = Math.floor(minutes / s.everyMinutes);
    const r = await enqueue(sys, s.kind, {}, { dedupeKey: `schedule:${name}:${slot}` });
    if (!r.deduped) res.scheduled++;
  }

  while (res.claimed < limit && Date.now() - started < budgetMs) {
    const [job] = await rows<ClaimedRow>(db, sql`
      update "job" set "status" = 'Running', "attempts" = coalesce("attempts", 0) + 1, "started_at" = ${nowIso}::timestamptz,
        "locked_until" = ${lockIso}::timestamptz, "last_modified_date" = ${nowIso}::timestamptz, "system_modstamp" = ${nowIso}::timestamptz
      where "id" in (
        select "id" from "job" where not "is_deleted" and (
          ("status" in ('Queued', 'Failed') and "run_at" <= ${nowIso}::timestamptz)
          or ("status" = 'Running' and "locked_until" < ${nowIso}::timestamptz))
        order by "run_at" limit 1 for update skip locked)
      returning "id", "kind", "payload", "attempts", "max_attempts", "run_at", "dedupe_key", "actor_user_id"`);
    if (!job) break;
    res.claimed++;
    res[await runOne(db, job, now, sys.actor)]++;
  }
  return res;
}

async function runOne(db: Db, job: ClaimedRow, now: Date, system: Actor): Promise<'done' | 'retried' | 'dead'> {
  const nowIso = now.toISOString();
  const max = job.max_attempts ?? 5;
  const finish = async (status: 'Failed' | 'Dead', err: string, runAt?: Date): Promise<'retried' | 'dead'> => {
    await db.execute(sql`
      update "job" set "status" = ${status}, "last_error" = ${err}, "locked_until" = null,
        "run_at" = ${(runAt ?? new Date(job.run_at)).toISOString()}::timestamptz,
        "finished_at" = ${status === 'Dead' ? nowIso : null}::timestamptz,
        "last_modified_date" = ${nowIso}::timestamptz, "system_modstamp" = ${nowIso}::timestamptz
      where "id" = ${job.id}`);
    return status === 'Dead' ? 'dead' : 'retried';
  };
  const handler = handlers.get(job.kind);
  if (!handler) return finish('Dead', `No handler is registered for job kind "${job.kind}".`);
  if (job.attempts > max) return finish('Dead', 'The job was interrupted on its last attempt and was not run again.');
  const actor = !job.actor_user_id || job.actor_user_id === system.userId ? system : await loadActor(db, { userId: job.actor_user_id });
  if (!actor) return finish('Dead', 'The user who enqueued this job is inactive or no longer exists.');
  const info: JobInfo = { id: job.id, kind: job.kind, attempt: job.attempts, maxAttempts: max, runAt: new Date(job.run_at).toISOString(), dedupeKey: job.dedupe_key };
  try {
    await db.transaction(async (tx) => {
      const ctx: Ctx = { ...makeCtx(db, actor, 'Job'), db: tx as unknown as Db, inTx: true, now };
      await handler(ctx, job.payload, info);
      await tx.execute(sql`
        update "job" set "status" = 'Done', "finished_at" = ${nowIso}::timestamptz, "locked_until" = null, "last_error" = null,
          "last_modified_date" = ${nowIso}::timestamptz, "system_modstamp" = ${nowIso}::timestamptz
        where "id" = ${job.id}`);
    });
    return 'done';
  } catch (e) {
    const err = truncate(e);
    const final = job.attempts >= max;
    const onFailure = failureHooks.get(job.kind);
    if (onFailure) {
      // The handler's transaction has rolled back. The hook gets its own transaction; its failure changes nothing.
      try {
        await db.transaction(async (tx) => {
          const ctx: Ctx = { ...makeCtx(db, actor, 'Job'), db: tx as unknown as Db, inTx: true, now };
          await onFailure(ctx, job.payload, info, e, final);
        });
      } catch (hookError) {
        console.error(`[jobs ${job.id}] onFailure`, hookError);
      }
    }
    if (final) return finish('Dead', err);
    return finish('Failed', err, new Date(now.getTime() + backoffMs(job.attempts)));
  }
}

/**
 * Registered at module load: job kind 'platform.prune' on schedule 'platform-prune' every 1440 minutes. It hard-deletes
 * Done jobs whose FinishedAt is older than 30 days and calls pruneRateLimits (src/public/ratelimit.ts).
 */
export const PRUNE_KIND = 'platform.prune';

/**
 * Authorization for GET /api/cron/tick, kept here so it is testable without the route: returns null when the request
 * may run a tick, else the Response to send. `Authorization: Bearer <CRON_SECRET>` compared in constant time (401 on
 * mismatch); CRON_SECRET unset → 503 when NODE_ENV is production, allowed otherwise. env defaults to process.env.
 */
export function cronAuthError(req: Request, env?: { CRON_SECRET?: string; NODE_ENV?: string }): Response | null {
  const e = env ?? process.env;
  if (!e.CRON_SECRET) {
    return e.NODE_ENV === 'production'
      ? Response.json({ ok: false, error: { code: 'INTERNAL', message: 'CRON_SECRET is not configured.', hint: 'Set CRON_SECRET in the environment.' } }, { status: 503 })
      : null;
  }
  const header = req.headers.get('authorization') ?? '';
  const given = header.startsWith('Bearer ') ? header.slice(7) : '';
  const digest = (v: string) => createHash('sha256').update(v).digest();
  const ok = given.length > 0 && timingSafeEqual(digest(given), digest(e.CRON_SECRET));
  return ok ? null : Response.json({ ok: false, error: { code: 'UNAUTHENTICATED', message: 'Missing or wrong cron credential.' } }, { status: 401 });
}

/** min(30 s × 2^(attempt-1), 1 h), plus up to 10 % jitter. */
export function backoffMs(attempt: number): number {
  const base = Math.min(30_000 * 2 ** (Math.max(1, attempt) - 1), 3_600_000);
  return Math.floor(base * (1 + Math.random() * 0.1));
}

/**
 * Context for the synthetic System actor on channel 'Job': an inactive User row (UserType 'System',
 * email system@practice-ops.invalid) created on first use, holding every permission in memory only. It cannot sign in.
 */
export async function systemCtx(db: Db, now?: Date): Promise<Ctx> {
  const find = () => rows<{ id: string }>(db, sql`select "id" from "app_user" where "email" = ${SYSTEM_EMAIL}`);
  let [u] = await find();
  if (!u) {
    const t = (now ?? new Date()).toISOString();
    const id = newId('usr');
    await db.execute(sql`
      insert into "app_user" ("id", "name", "owner_id", "created_date", "created_by_id", "last_modified_date", "last_modified_by_id", "system_modstamp", "is_deleted",
        "first_name", "last_name", "email", "user_type", "is_active", "time_zone")
      values (${id}, 'System', ${id}, ${t}::timestamptz, ${id}, ${t}::timestamptz, ${id}, ${t}::timestamptz, false,
        'System', 'Job', ${SYSTEM_EMAIL}, 'System', false, 'UTC')
      on conflict do nothing`);
    [u] = await find();
  }
  const actor: Actor = { userId: u!.id, name: 'System', email: SYSTEM_EMAIL, timeZone: 'UTC', grants: new Map(ALL_PERMISSIONS.map((p) => [p, 'All' as const])) };
  const ctx = makeCtx(db, actor, 'Job');
  if (now) ctx.now = now;
  return ctx;
}

register(PRUNE_KIND, async (ctx) => {
  await ctx.db.execute(sql`delete from "job" where "status" = 'Done' and "finished_at" < ${new Date(ctx.now.getTime() - 30 * DAY_MS).toISOString()}::timestamptz`);
  // pruneRateLimits belongs to another package; a savepoint keeps a failure there from aborting this transaction.
  try { await ctx.db.transaction((tx) => pruneRateLimits(tx as unknown as Db, ctx.now)); } catch { /* ignored */ }
});
schedule('platform-prune', 1440, PRUNE_KIND);
