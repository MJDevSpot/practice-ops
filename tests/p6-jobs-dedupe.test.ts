import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { sql0160P63Jobs } from '../src/db/migrations/0160_p6_3_jobs';
import { newId } from '../src/platform/ids';
import { enqueue, listSchedules, register, schedule, tick, unschedule } from '../src/platform/jobs';
import { world, type World } from './helpers';

// Module-level schedules would add due jobs to every tick; these tests cover dedupe only.
for (const name of listSchedules()) if (name !== 'platform-prune') unschedule(name);

const BASE = new Date('2026-11-12T15:00:00Z');
const MIN = 60_000;

let w: World; // the real migrated state: 0170_mu_1_job_dedupe_drop has dropped ux_job_dedupe_key
let f: World; // a second migrated world; the explicit drop below is a no-op kept to pin the follow-up state
let seq = 0;
const kindName = (label: string) => `test.dd${label}.${++seq}`;
const jobsWithKey = (x: World, key: string) =>
  rows<{ id: string; kind: string; status: string }>(x.handle.db, sql`select "id", "kind", "status" from "job" where "dedupe_key" = ${key} order by "kind"`);
const uniqueDefs = async (x: World) =>
  (await rows<{ indexdef: string }>(x.handle.db, sql`select "indexdef" from pg_indexes where tablename = 'job' and indexdef like 'CREATE UNIQUE%'`)).map((i) => i.indexdef);
const PAIR = /\(kind, dedupe_key\) WHERE \(NOT is_deleted\)/;
const KEY_ONLY = /\(dedupe_key\) WHERE \(NOT is_deleted\)/;
const keyOnly = (defs: string[]) => defs.some((d) => KEY_ONLY.test(d) && !PAIR.test(d));

/** A row exactly as the pre-change code wrote it, in the given status. */
async function legacyRow(x: World, kind: string, key: string, status: 'Queued' | 'Running' | 'Done', now: Date): Promise<string> {
  const id = newId('job');
  const uid = x.owner.actor.userId;
  const t = now.toISOString();
  const locked = status === 'Running' ? new Date(now.getTime() + 5 * MIN).toISOString() : null;
  await x.handle.db.execute(sql`
    insert into "job" ("id", "name", "owner_id", "created_date", "created_by_id", "last_modified_date", "last_modified_by_id", "system_modstamp", "is_deleted",
      "kind", "payload", "run_at", "attempts", "max_attempts", "status", "dedupe_key", "actor_user_id", "locked_until")
    values (${id}, ${kind}, ${uid}, ${t}::timestamptz, ${uid}, ${t}::timestamptz, ${uid}, ${t}::timestamptz, false,
      ${kind}, '{}'::jsonb, ${t}::timestamptz, ${status === 'Queued' ? 0 : 1}, 5, ${status}, ${key}, ${uid}, ${locked}::timestamptz)`);
  return id;
}

async function migrated(): Promise<World> {
  const x = await world();
  // Until the PM registers 0160_p6_3_jobs in src/db/client.ts, apply it here; afterwards this is a no-op.
  await x.handle.exec(sql0160P63Jobs);
  await tick(x.handle.db, { now: BASE });
  return x;
}

beforeAll(async () => {
  w = await migrated();
  f = await migrated();
  await f.handle.exec('drop index if exists "ux_job_dedupe_key";'); // 0170_mu_1 already ran; must not fail
});
beforeEach(async () => {
  for (const x of [w, f]) await x.handle.db.execute(sql`delete from "job" where "kind" like 'test.dd%'`);
});

describe('migrated state: 0170_mu_1 has dropped the old global index', () => {
  it('has only the (kind, dedupe_key) unique index', async () => {
    const defs = await uniqueDefs(w);
    expect(defs.some((d) => PAIR.test(d))).toBe(true);
    expect(keyOnly(defs)).toBe(false);
  });

  it('still dedupes the same kind and key, returning the existing id, before and after it runs', async () => {
    const k = kindName('same');
    let runs = 0;
    register(k, async () => { runs++; });
    const key = `same:${seq}`;
    const first = await enqueue(w.owner, k, { n: 1 }, { dedupeKey: key });
    expect(first.deduped).toBe(false);
    expect(await enqueue(w.owner, k, { n: 2 }, { dedupeKey: key })).toEqual({ id: first.id, deduped: true });
    await tick(w.handle.db, { now: new Date(BASE.getTime() + MIN) });
    expect(await enqueue(w.owner, k, { n: 3 }, { dedupeKey: key })).toEqual({ id: first.id, deduped: true });
    await tick(w.handle.db, { now: new Date(BASE.getTime() + 2 * MIN) });
    expect(runs).toBe(1);
    expect(await jobsWithKey(w, key)).toHaveLength(1);
  });

  it('keeps jobs without a key independent', async () => {
    const k = kindName('nokey');
    register(k, async () => {});
    const a = await enqueue(w.owner, k, {});
    const b = await enqueue(w.owner, k, {});
    expect(a.deduped || b.deduped).toBe(false);
    expect(a.id).not.toBe(b.id);
  });

  it('scopes keys by kind: a second kind with the same key gets its own job, without an error', async () => {
    const a = kindName('ga');
    const b = kindName('gb');
    register(a, async () => {});
    register(b, async () => {});
    const key = `global:${seq}`;
    const ra = await enqueue(w.owner, a, {}, { dedupeKey: key });
    const rb = await enqueue(w.owner, b, {}, { dedupeKey: key });
    expect(rb.deduped).toBe(false);
    expect(rb.id).not.toBe(ra.id);
  });

  it('runs a schedule slot once however often tick is called', async () => {
    const k = kindName('sched');
    let runs = 0;
    register(k, async () => { runs++; });
    const name = `dd-sched-${seq}`;
    const now = new Date(BASE.getTime() + 10 * MIN);
    schedule(name, 60, k);
    try {
      expect((await tick(w.handle.db, { now })).scheduled).toBe(1);
      expect((await tick(w.handle.db, { now })).scheduled).toBe(0);
      await tick(w.handle.db, { now: new Date(now.getTime() + 5 * MIN) });
      expect(runs).toBe(1);
    } finally {
      unschedule(name);
    }
  });

  it('dedupes against rows written before the change, so a queued or in-flight job never runs twice (both states)', async () => {
    const k = kindName('legacy');
    let runs = 0;
    register(k, async () => { runs++; });
    const now = new Date(BASE.getTime() + 20 * MIN);
    for (const x of [w, f]) {
      for (const status of ['Queued', 'Running', 'Done'] as const) {
        const key = `legacy:${status}:${seq}`;
        const id = await legacyRow(x, k, key, status, now);
        expect(await enqueue(x.owner, k, {}, { dedupeKey: key })).toEqual({ id, deduped: true });
        expect(await jobsWithKey(x, key)).toHaveLength(1);
      }
      await tick(x.handle.db, { now });
    }
    expect(runs).toBe(2); // one Queued row per world; the Running row's lock has not expired and Done never reruns
  });
});

describe('after the follow-up drops ux_job_dedupe_key', () => {
  it('has only the (kind, dedupe_key) unique index', async () => {
    const defs = await uniqueDefs(f);
    expect(defs.some((d) => PAIR.test(d))).toBe(true);
    expect(keyOnly(defs)).toBe(false);
  });

  it('lets two kinds enqueue the same key, and both run', async () => {
    const a = kindName('a');
    const b = kindName('b');
    const ran: string[] = [];
    register(a, async () => { ran.push(a); });
    register(b, async () => { ran.push(b); });
    const key = `deal_${seq}:Won`;
    const ra = await enqueue(f.owner, a, {}, { dedupeKey: key });
    const rb = await enqueue(f.owner, b, {}, { dedupeKey: key });
    expect(ra.deduped).toBe(false);
    expect(rb.deduped).toBe(false);
    expect(rb.id).not.toBe(ra.id);
    await tick(f.handle.db, { now: new Date(BASE.getTime() + MIN) });
    expect(ran.sort()).toEqual([a, b].sort());
    expect((await jobsWithKey(f, key)).map((j) => [j.kind, j.status])).toEqual([[a, 'Done'], [b, 'Done']].sort());
  });

  it('still dedupes the same kind and key', async () => {
    const k = kindName('fsame');
    register(k, async () => {});
    const key = `fsame:${seq}`;
    const first = await enqueue(f.owner, k, {}, { dedupeKey: key });
    expect(await enqueue(f.owner, k, {}, { dedupeKey: key })).toEqual({ id: first.id, deduped: true });
  });

  it('runs a schedule slot once, and another kind holding the slot key does not block it', async () => {
    const k = kindName('fsched');
    const other = kindName('squat');
    let runs = 0;
    register(k, async () => { runs++; });
    register(other, async () => {});
    const name = `dd-fsched-${seq}`;
    const now = new Date(BASE.getTime() + 10 * MIN);
    const key = `schedule:${name}:${Math.floor(now.getTime() / MIN / 60)}`;
    expect((await enqueue(f.owner, other, {}, { dedupeKey: key })).deduped).toBe(false);
    schedule(name, 60, k);
    try {
      expect((await tick(f.handle.db, { now })).scheduled).toBe(1);
      expect((await tick(f.handle.db, { now })).scheduled).toBe(0);
      await tick(f.handle.db, { now: new Date(now.getTime() + 5 * MIN) });
      expect(runs).toBe(1);
      expect((await jobsWithKey(f, key)).map((j) => j.kind)).toEqual([k, other].sort());
    } finally {
      unschedule(name);
    }
  });
});
