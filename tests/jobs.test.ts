import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rows } from '../src/db/client';
import { loadActor } from '../src/domain/access';
import { withTx, type Ctx } from '../src/platform/context';
import { backoffMs, cronAuthError, enqueue, listSchedules, PRUNE_KIND, register, schedule, systemCtx, tick, unschedule, type JobInfo } from '../src/platform/jobs';

// Module-level marketing schedules (Phase 2) would add due jobs to every tick here; these tests cover the runner only.
for (const name of listSchedules()) if (name !== 'platform-prune') unschedule(name); // module-level schedules (mkt.*, auto.*, score.*, web.*, booking.*) would be claimed by these ticks
import { addUser, world, type World } from './helpers';

const BASE = new Date('2026-11-12T15:00:00Z');
const at = (ms: number) => new Date(BASE.getTime() + ms);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

interface JobRow { id: string; kind: string; status: string; attempts: number; max_attempts: number; run_at: string | Date; finished_at: string | Date | null; last_error: string | null; dedupe_key: string | null; actor_user_id: string | null }
const ms = (v: string | Date | null) => new Date(v as string | Date).getTime();

let w: World;
let seq = 0;
const kindName = (label: string) => `test.${label}.${++seq}`;
const jobRow = async (id: string) => (await rows<JobRow>(w.handle.db, sql`select * from "job" where "id" = ${id}`))[0];
const jobsOfKind = (kind: string) => rows<JobRow>(w.handle.db, sql`select * from "job" where "kind" = ${kind} order by "created_date"`);
const setJob = (id: string, set: ReturnType<typeof sql>) => w.handle.db.execute(sql`update "job" set ${set} where "id" = ${id}`);
const iso = (d: Date) => d.toISOString();

beforeAll(async () => {
  w = await world();
  // Run the daily platform.prune schedule once, so later tick counts only reflect the jobs each test creates.
  await tick(w.handle.db, { now: BASE });
});
// Each test owns unique kinds; clear the leftovers (but keep platform.* and scheduled rows so schedule slots stay used).
beforeEach(async () => { await w.handle.db.execute(sql`delete from "job" where "kind" not like 'platform.%' and coalesce("dedupe_key", '') not like 'schedule:%'`); });

describe('enqueue', () => {
  it('inserts a Queued job with defaults, actor and payload', async () => {
    const kind = kindName('enq');
    register(kind, async () => {});
    const { id, deduped } = await enqueue(w.owner, kind, { a: 1 });
    expect(deduped).toBe(false);
    const r = (await jobRow(id))!;
    expect(r.kind).toBe(kind);
    expect(r.status).toBe('Queued');
    expect(r.attempts).toBe(0);
    expect(r.max_attempts).toBe(5);
    expect(r.actor_user_id).toBe(w.owner.actor.userId);
  });

  it('rejects an unregistered kind with VALIDATION', async () => {
    expect(await code(enqueue(w.owner, 'test.nobody.registered', {}))).toBe('VALIDATION');
  });

  it('refuses a second registration for the same kind in production', () => {
    const kind = kindName('dup');
    register(kind, async () => {});
    vi.stubEnv('NODE_ENV', 'production');
    try { expect(() => register(kind, async () => {})).toThrow(); } finally { vi.unstubAllEnvs(); }
  });

  it('replaces the handler on re-registration outside production (hot reload)', async () => {
    const kind = kindName('replace');
    const calls: string[] = [];
    register(kind, async () => { calls.push('old'); });
    expect(() => register(kind, async () => { calls.push('new'); })).not.toThrow();
    await enqueue(w.owner, kind, {});
    await tick(w.handle.db, { now: BASE });
    expect(calls).toEqual(['new']);
  });

  it('joins the caller transaction: a rollback leaves no job, a commit keeps it', async () => {
    const kind = kindName('tx');
    register(kind, async () => {});
    await withTx(w.owner, async (tx) => { await enqueue(tx, kind, {}); throw new Error('abort'); }).catch(() => undefined);
    expect(await jobsOfKind(kind)).toHaveLength(0);
    await withTx(w.owner, async (tx) => { await enqueue(tx, kind, {}); });
    expect(await jobsOfKind(kind)).toHaveLength(1);
  });

  it('dedupes on a live key and returns the existing id', async () => {
    const kind = kindName('dedupe');
    register(kind, async () => {});
    const first = await enqueue(w.owner, kind, {}, { dedupeKey: `${kind}:k` });
    const second = await enqueue(w.owner, kind, {}, { dedupeKey: `${kind}:k` });
    expect(first.deduped).toBe(false);
    expect(second).toEqual({ id: first.id, deduped: true });
    expect(await jobsOfKind(kind)).toHaveLength(1);
    const other = await enqueue(w.owner, kind, {}, { dedupeKey: `${kind}:other` });
    expect(other.deduped).toBe(false);
    expect(other.id).not.toBe(first.id);
  });

  it('honours maxAttempts and runAt (Date or ISO string)', async () => {
    const kind = kindName('opts');
    register(kind, async () => {});
    const a = await enqueue(w.owner, kind, {}, { maxAttempts: 2, runAt: at(60 * MIN) });
    const b = await enqueue(w.owner, kind, {}, { runAt: iso(at(90 * MIN)) });
    expect((await jobRow(a.id))!.max_attempts).toBe(2);
    expect(ms((await jobRow(a.id))!.run_at)).toBe(at(60 * MIN).getTime());
    expect(ms((await jobRow(b.id))!.run_at)).toBe(at(90 * MIN).getTime());
  });
});

describe('tick: claim and run', () => {
  it('runs the handler as the enqueuing user on channel Job, then marks Done', async () => {
    const kind = kindName('run');
    const { user, ctx } = await addUser(w, `Runner${seq}`, 'Contributor');
    const seen: { actor: string; channel: string; payload: unknown; info: JobInfo }[] = [];
    register<{ n: number }>(kind, async (c, payload, info) => { seen.push({ actor: c.actor.userId, channel: c.channel, payload, info }); });
    const { id } = await enqueue(ctx, kind, { n: 7 }, { dedupeKey: `${kind}:d` });
    const res = await tick(w.handle.db, { now: BASE });
    expect(res).toMatchObject({ claimed: 1, done: 1, retried: 0, dead: 0 });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.actor).toBe(user.Id);
    expect(seen[0]!.channel).toBe('Job');
    expect(seen[0]!.payload).toEqual({ n: 7 });
    expect(seen[0]!.info).toMatchObject({ id, kind, attempt: 1, maxAttempts: 5, dedupeKey: `${kind}:d` });
    const r = (await jobRow(id))!;
    expect(r.status).toBe('Done');
    expect(r.attempts).toBe(1);
    expect(r.finished_at).not.toBeNull();
  });

  it('does not run a job twice', async () => {
    const kind = kindName('once');
    let calls = 0;
    register(kind, async () => { calls++; });
    await enqueue(w.owner, kind, {});
    await tick(w.handle.db, { now: BASE });
    await tick(w.handle.db, { now: at(10 * MIN) });
    expect(calls).toBe(1);
  });

  it('skips jobs whose RunAt is in the future until they are due', async () => {
    const kind = kindName('future');
    let calls = 0;
    register(kind, async () => { calls++; });
    await enqueue(w.owner, kind, {}, { runAt: at(60 * MIN) });
    expect((await tick(w.handle.db, { now: BASE })).claimed).toBe(0);
    expect(calls).toBe(0);
    expect((await tick(w.handle.db, { now: at(61 * MIN) })).claimed).toBe(1);
    expect(calls).toBe(1);
  });

  it('claims earliest RunAt first and honours limit', async () => {
    const kind = kindName('limit');
    const order: number[] = [];
    register<{ n: number }>(kind, async (_c, p) => { order.push(p.n); });
    await enqueue(w.owner, kind, { n: 3 }, { runAt: at(-1 * MIN) });
    await enqueue(w.owner, kind, { n: 1 }, { runAt: at(-30 * MIN) });
    await enqueue(w.owner, kind, { n: 2 }, { runAt: at(-10 * MIN) });
    const res = await tick(w.handle.db, { now: BASE, limit: 2 });
    expect(res.claimed).toBe(2);
    expect(order).toEqual([1, 2]);
    const left = (await jobsOfKind(kind)).filter((j) => j.status === 'Queued');
    expect(left).toHaveLength(1);
  });

  it('stops claiming once the time budget is spent', async () => {
    const kind = kindName('budget');
    let calls = 0;
    register(kind, async () => { calls++; });
    for (let i = 0; i < 3; i++) await enqueue(w.owner, kind, { i });
    const res = await tick(w.handle.db, { now: BASE, budgetMs: 0 });
    expect(res.claimed).toBeLessThan(3);
    expect(calls).toBe(res.claimed);
    expect((await jobsOfKind(kind)).filter((j) => j.status === 'Queued').length).toBe(3 - res.claimed);
    // the remainder is picked up by a normal pass
    await tick(w.handle.db, { now: BASE });
    expect(calls).toBe(3);
  });
});

describe('tick: failure, retry and dead-letter', () => {
  it('retries with backoff, then goes Dead after MaxAttempts', async () => {
    const kind = kindName('retry');
    const attempts: number[] = [];
    register(kind, async (_c, _p, info) => { attempts.push(info.attempt); throw new Error('boom'); });
    const { id } = await enqueue(w.owner, kind, {}, { maxAttempts: 3 });

    let res = await tick(w.handle.db, { now: BASE });
    expect(res).toMatchObject({ claimed: 1, done: 0, retried: 1, dead: 0 });
    let r = (await jobRow(id))!;
    expect(r.status).toBe('Failed');
    expect(r.attempts).toBe(1);
    expect(r.last_error).toContain('boom');
    expect(ms(r.run_at)).toBeGreaterThanOrEqual(BASE.getTime() + 30_000);
    expect(ms(r.run_at)).toBeLessThanOrEqual(BASE.getTime() + 33_000);

    // not due yet
    expect((await tick(w.handle.db, { now: at(10_000) })).claimed).toBe(0);
    expect(attempts).toEqual([1]);

    res = await tick(w.handle.db, { now: at(MIN) });
    expect(res).toMatchObject({ claimed: 1, retried: 1, dead: 0 });
    r = (await jobRow(id))!;
    expect(r.status).toBe('Failed');
    expect(r.attempts).toBe(2);
    expect(ms(r.run_at)).toBeGreaterThanOrEqual(at(MIN).getTime() + 60_000);
    expect(ms(r.run_at)).toBeLessThanOrEqual(at(MIN).getTime() + 66_000);

    res = await tick(w.handle.db, { now: at(10 * MIN) });
    expect(res).toMatchObject({ claimed: 1, retried: 0, dead: 1 });
    r = (await jobRow(id))!;
    expect(r.status).toBe('Dead');
    expect(r.attempts).toBe(3);
    expect(r.finished_at).not.toBeNull();
    expect(attempts).toEqual([1, 2, 3]);

    // a Dead job is never picked up again
    // DAY / 4 stays inside the same UTC day, so the daily prune slot does not fire here.
    expect((await tick(w.handle.db, { now: at(DAY / 4) })).claimed).toBe(0);
    expect(attempts).toHaveLength(3);
  });

  it('truncates LastError to 2000 characters', async () => {
    const kind = kindName('longerr');
    register(kind, async () => { throw new Error('x'.repeat(5000)); });
    const { id } = await enqueue(w.owner, kind, {});
    await tick(w.handle.db, { now: BASE });
    const r = (await jobRow(id))!;
    expect(r.last_error!.length).toBeGreaterThan(0);
    expect(r.last_error!.length).toBeLessThanOrEqual(2000);
  });

  it('rolls back the handler\'s writes when it throws', async () => {
    const kind = kindName('rollback');
    register(kind, async (c) => {
      await c.db.execute(sql`update "job" set "last_error" = 'handler-wrote-this' where "kind" = ${kind}`);
      throw new Error('after write');
    });
    const { id } = await enqueue(w.owner, kind, {});
    await tick(w.handle.db, { now: BASE });
    const r = (await jobRow(id))!;
    expect(r.status).toBe('Failed');
    expect(r.last_error).toContain('after write');
    expect(r.last_error).not.toBe('handler-wrote-this');
  });

  it('sends a job with no registered handler straight to Dead', async () => {
    const kind = kindName('nohandler');
    register(kind, async () => {});
    const { id } = await enqueue(w.owner, kind, {});
    await setJob(id, sql`"kind" = 'test.unregistered.kind'`);
    const res = await tick(w.handle.db, { now: BASE });
    expect(res).toMatchObject({ claimed: 1, done: 0, dead: 1 });
    const r = (await jobRow(id))!;
    expect(r.status).toBe('Dead');
    expect(r.last_error).toBeTruthy();
  });

  it('sends a job to Dead when its enqueuing user is inactive', async () => {
    const kind = kindName('inactive');
    const { user, ctx } = await addUser(w, `Gone${seq}`, 'Contributor');
    let calls = 0;
    register(kind, async () => { calls++; });
    const { id } = await enqueue(ctx, kind, {});
    await w.handle.db.execute(sql`update "app_user" set "is_active" = false where "id" = ${user.Id}`);
    const res = await tick(w.handle.db, { now: BASE });
    expect(res.dead).toBe(1);
    expect(calls).toBe(0);
    const r = (await jobRow(id))!;
    expect(r.status).toBe('Dead');
    expect(r.last_error).toBeTruthy();
  });
});

describe('onFailure hook', () => {
  it('persists its own writes after the handler\'s rollback, in a separate transaction', async () => {
    const kind = kindName('onfail');
    const fromHandler = kindName('fromhandler');
    const fromHook = kindName('fromhook');
    register(fromHandler, async () => {});
    register(fromHook, async () => {});
    register(kind, async (c) => {
      await enqueue(c, fromHandler, {}); // a row inserted by the handler: rolled back
      throw new Error('nope');
    }, {
      onFailure: async (c, _p, info, error, final) => {
        expect(info.attempt).toBe(1);
        expect(final).toBe(false);
        expect((error as Error).message).toBe('nope');
        await enqueue(c, fromHook, {}); // a row inserted by the hook: kept
      },
    });
    const { id } = await enqueue(w.owner, kind, {});
    await tick(w.handle.db, { now: BASE });
    expect(await jobsOfKind(fromHandler)).toHaveLength(0);
    expect(await jobsOfKind(fromHook)).toHaveLength(1);
    expect((await jobRow(id))!.status).toBe('Failed');
  });

  it('reports final false until the last attempt, then true', async () => {
    const kind = kindName('final');
    const seen: Array<[number, boolean]> = [];
    register(kind, async () => { throw new Error('x'); }, { onFailure: async (_c, _p, info, _e, final) => { seen.push([info.attempt, final]); } });
    const { id } = await enqueue(w.owner, kind, {}, { maxAttempts: 3 });
    await tick(w.handle.db, { now: BASE });
    await tick(w.handle.db, { now: at(MIN) });
    await tick(w.handle.db, { now: at(10 * MIN) });
    expect(seen).toEqual([[1, false], [2, false], [3, true]]);
    expect((await jobRow(id))!.status).toBe('Dead');
  });

  it('still marks Failed with backoff, then Dead, when onFailure throws, and logs it once per failure', async () => {
    const kind = kindName('hookthrows');
    register(kind, async () => { throw new Error('handler-error'); }, { onFailure: async () => { throw new Error('hook-error'); } });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { id } = await enqueue(w.owner, kind, {}, { maxAttempts: 2 });
      await tick(w.handle.db, { now: BASE });
      let r = (await jobRow(id))!;
      expect(r.status).toBe('Failed');
      expect(r.last_error).toContain('handler-error');
      expect(ms(r.run_at)).toBeGreaterThanOrEqual(BASE.getTime() + 30_000);
      expect(ms(r.run_at)).toBeLessThanOrEqual(BASE.getTime() + 33_000);
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]![0]).toBe(`[jobs ${id}] onFailure`);
      await tick(w.handle.db, { now: at(MIN) });
      r = (await jobRow(id))!;
      expect(r.status).toBe('Dead');
      expect(r.last_error).toContain('handler-error');
      expect(log).toHaveBeenCalledTimes(2);
    } finally { log.mockRestore(); }
  });

  it('behaves as before for a job registered without onFailure', async () => {
    const kind = kindName('nohook');
    register(kind, async () => { throw new Error('plain'); });
    const { id } = await enqueue(w.owner, kind, {}, { maxAttempts: 2 });
    await tick(w.handle.db, { now: BASE });
    expect((await jobRow(id))!.status).toBe('Failed');
    await tick(w.handle.db, { now: at(MIN) });
    expect((await jobRow(id))!.status).toBe('Dead');
  });
});

describe('tick: reclaiming crashed runs', () => {
  it('reclaims a stale Running job, counting the reclaim as an attempt', async () => {
    const kind = kindName('stale');
    const attempts: number[] = [];
    register(kind, async (_c, _p, info) => { attempts.push(info.attempt); });
    const { id } = await enqueue(w.owner, kind, {}, { maxAttempts: 3 });
    await setJob(id, sql`"status" = 'Running', "attempts" = 1, "locked_until" = ${iso(at(-MIN))}::timestamptz`);
    const res = await tick(w.handle.db, { now: BASE });
    expect(res).toMatchObject({ claimed: 1, done: 1, dead: 0 });
    expect(attempts).toEqual([2]);
    const r = (await jobRow(id))!;
    expect(r.status).toBe('Done');
    expect(r.attempts).toBe(2);
  });

  it('goes Dead (without running) when the stale Running job already used its last attempt', async () => {
    const kind = kindName('stalelast');
    let calls = 0;
    register(kind, async () => { calls++; });
    const { id } = await enqueue(w.owner, kind, {}, { maxAttempts: 2 });
    await setJob(id, sql`"status" = 'Running', "attempts" = 2, "locked_until" = ${iso(at(-MIN))}::timestamptz`);
    const res = await tick(w.handle.db, { now: BASE });
    expect(res).toMatchObject({ claimed: 1, done: 0, dead: 1 });
    expect(calls).toBe(0);
    const r = (await jobRow(id))!;
    expect(r.status).toBe('Dead');
    expect(r.attempts).toBeGreaterThanOrEqual(2);
  });

  it('leaves a Running job alone while its lock is still valid', async () => {
    const kind = kindName('locked');
    let calls = 0;
    register(kind, async () => { calls++; });
    const { id } = await enqueue(w.owner, kind, {});
    await setJob(id, sql`"status" = 'Running', "attempts" = 1, "locked_until" = ${iso(at(4 * MIN))}::timestamptz`);
    expect((await tick(w.handle.db, { now: BASE })).claimed).toBe(0);
    expect(calls).toBe(0);
    expect((await jobRow(id))!.status).toBe('Running');
  });
});

describe('platform.prune', () => {
  it('is registered on a daily schedule', async () => {
    expect(PRUNE_KIND).toBe('platform.prune');
    const found = await rows<JobRow>(w.handle.db, sql`select * from "job" where "kind" = ${PRUNE_KIND} and "dedupe_key" like 'schedule:platform-prune:%'`);
    expect(found.length).toBeGreaterThanOrEqual(1);
    const slot = Math.floor(BASE.getTime() / MIN / 1440);
    expect(found.map((j) => j.dedupe_key)).toContain(`schedule:platform-prune:${slot}`);
  });

  it('hard-deletes only Done jobs finished over 30 days ago', async () => {
    const kind = kindName('prune');
    register(kind, async () => {});
    const mk = async () => (await enqueue(w.owner, kind, {})).id;
    const oldDone = await mk();
    const recentDone = await mk();
    const oldDead = await mk();
    const oldQueued = await mk();
    await tick(w.handle.db, { now: BASE });
    await setJob(oldDone, sql`"finished_at" = ${iso(at(-31 * DAY))}::timestamptz`);
    await setJob(recentDone, sql`"finished_at" = ${iso(at(-29 * DAY))}::timestamptz`);
    await setJob(oldDead, sql`"status" = 'Dead', "finished_at" = ${iso(at(-60 * DAY))}::timestamptz`);
    // Future run_at keeps it Queued through the prune tick; it is old by finished_at only.
    await setJob(oldQueued, sql`"status" = 'Queued', "run_at" = ${iso(at(DAY))}::timestamptz, "finished_at" = ${iso(at(-60 * DAY))}::timestamptz`);

    await enqueue(w.owner, PRUNE_KIND, {}, { dedupeKey: `prune-test:${kind}` });
    await tick(w.handle.db, { now: BASE });

    expect(await jobRow(oldDone)).toBeUndefined();
    expect((await jobRow(recentDone))?.status).toBe('Done');
    expect((await jobRow(oldDead))?.status).toBe('Dead');
    expect((await jobRow(oldQueued))?.status).toBe('Queued');
  });
});

describe('backoffMs', () => {
  it('is min(30s * 2^(attempt-1), 1h) plus up to 10% jitter', () => {
    for (let attempt = 1; attempt <= 12; attempt++) {
      const base = Math.min(30_000 * 2 ** (attempt - 1), 3_600_000);
      for (let i = 0; i < 25; i++) {
        const v = backoffMs(attempt);
        expect(v).toBeGreaterThanOrEqual(base);
        expect(v).toBeLessThanOrEqual(base * 1.1 + 1);
      }
    }
  });
  it('caps at one hour (plus jitter) for huge attempt numbers', () => {
    const v = backoffMs(60);
    expect(v).toBeGreaterThanOrEqual(3_600_000);
    expect(v).toBeLessThanOrEqual(3_960_001);
  });
});

describe('cronAuthError', () => {
  const req = (auth?: string) => new Request('http://localhost/api/cron/tick', { headers: auth ? { authorization: auth } : {} });
  const saved = { secret: process.env.CRON_SECRET, node: process.env.NODE_ENV };
  const restore = (key: 'CRON_SECRET' | 'NODE_ENV', v: string | undefined) => { if (v === undefined) delete process.env[key]; else (process.env as Record<string, string>)[key] = v; };
  afterEach(() => { restore('CRON_SECRET', saved.secret); restore('NODE_ENV', saved.node); });

  it('returns null for the right bearer secret', () => {
    expect(cronAuthError(req('Bearer fake-secret'), { CRON_SECRET: 'fake-secret', NODE_ENV: 'production' })).toBeNull();
  });
  it('returns 401 for a missing, wrong, same-length-wrong or non-bearer credential', () => {
    const env = { CRON_SECRET: 'fake-secret', NODE_ENV: 'production' };
    for (const auth of [undefined, 'Bearer nope', 'Bearer fake-secreX', 'fake-secret', 'Basic fake-secret', 'Bearer ']) {
      expect(cronAuthError(req(auth), env)?.status, String(auth)).toBe(401);
    }
  });
  it('returns 503 in production when CRON_SECRET is unset, whatever the request says', () => {
    expect(cronAuthError(req(), { NODE_ENV: 'production' })?.status).toBe(503);
    expect(cronAuthError(req('Bearer anything'), { NODE_ENV: 'production' })?.status).toBe(503);
  });
  it('allows the request outside production when CRON_SECRET is unset', () => {
    expect(cronAuthError(req(), { NODE_ENV: 'development' })).toBeNull();
    expect(cronAuthError(req(), { NODE_ENV: 'test' })).toBeNull();
    expect(cronAuthError(req(), {})).toBeNull();
  });
  it('defaults env to process.env', () => {
    process.env.CRON_SECRET = 'fake-env-secret';
    expect(cronAuthError(req('Bearer fake-env-secret'))).toBeNull();
    expect(cronAuthError(req('Bearer wrong'))?.status).toBe(401);
    delete process.env.CRON_SECRET;
    (process.env as Record<string, string>).NODE_ENV = 'production';
    expect(cronAuthError(req())?.status).toBe(503);
  });
});

describe('systemCtx', () => {
  it('is an inactive System user that holds permissions in memory and cannot sign in', async () => {
    const ctx: Ctx = await systemCtx(w.handle.db, BASE);
    expect(ctx.channel).toBe('Job');
    expect(ctx.actor.email).toBe('system@practice-ops.invalid');
    expect(ctx.actor.grants.size).toBeGreaterThan(0);
    expect(ctx.now.getTime()).toBe(BASE.getTime());
    expect(await loadActor(w.handle.db, { email: 'system@practice-ops.invalid' })).toBeNull();
    expect(await loadActor(w.handle.db, { userId: ctx.actor.userId })).toBeNull();
    const [u] = await rows<{ is_active: boolean; user_type: string }>(w.handle.db, sql`select "is_active", "user_type" from "app_user" where "id" = ${ctx.actor.userId}`);
    expect(u).toMatchObject({ is_active: false, user_type: 'System' });
    const persisted = await rows(w.handle.db, sql`select 1 from "permission_grant" where "user_id" = ${ctx.actor.userId}`);
    expect(persisted).toHaveLength(0);
  });
  it('creates the user once', async () => {
    const a = await systemCtx(w.handle.db);
    const b = await systemCtx(w.handle.db);
    expect(b.actor.userId).toBe(a.actor.userId);
    const n = await rows(w.handle.db, sql`select 1 from "app_user" where "email" = 'system@practice-ops.invalid'`);
    expect(n).toHaveLength(1);
  });
});

// Keep last: schedule() registrations are global and would add jobs to every later tick.
describe('schedule', () => {
  it('enqueues once per slot as the System actor, however often tick runs', async () => {
    const kind = kindName('sched');
    const seen: { email: string; channel: string }[] = [];
    register(kind, async (c) => { seen.push({ email: c.actor.email, channel: c.channel }); });
    schedule(`sched-${kind}`, 60, kind);

    await tick(w.handle.db, { now: BASE });
    await tick(w.handle.db, { now: BASE });
    await tick(w.handle.db, { now: at(30 * MIN) });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ email: 'system@practice-ops.invalid', channel: 'Job' });
    const slot = Math.floor(BASE.getTime() / MIN / 60);
    expect((await jobsOfKind(kind)).map((j) => j.dedupe_key)).toEqual([`schedule:sched-${kind}:${slot}`]);

    await tick(w.handle.db, { now: at(60 * MIN) });
    expect(seen).toHaveLength(2);
    expect((await jobsOfKind(kind)).map((j) => j.dedupe_key).sort()).toEqual([`schedule:sched-${kind}:${slot}`, `schedule:sched-${kind}:${slot + 1}`].sort());
  });
});
