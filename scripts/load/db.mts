/**
 * Load-test database (package 6.L): local file-backed PGlite by default, or the Postgres named by LOAD_DATABASE_URL
 * (a schema-only Neon branch). Every statement the app runs is timed by a tap on the driver; a slow read is re-run under
 * `explain (analyze, buffers)` on the same connection, a slow write under plain `explain` (no second execution).
 *
 * The tap keeps statement text (all values are bound parameters, so the text holds no row data) and plans with quoted
 * literals masked. It never keeps parameters or result rows. The connection string is read from the environment only
 * and is never printed or written anywhere.
 */
import { performance } from 'node:perf_hooks';
import type { DbHandle, Db } from '../../src/db/client';

export interface Stat { scenario: string; text: string; calls: number; totalMs: number; maxMs: number; plan?: string; planMs?: number }

type QueryFn = (text: string, params?: unknown[]) => Promise<unknown>;

const DML = /^\s*(insert|update|delete)\b|^\s*with\b[\s\S]*\b(insert\s+into|delete\s+from|update\s+")/i;
const SKIP = /^\s*(begin|commit|rollback|savepoint|release|set\s|explain|analyze|vacuum)\b/i;

/** Statement text without bound values, whitespace collapsed. */
const norm = (t: string) => t.replace(/\s+/g, ' ').trim();
/** A plan with quoted literals masked, so no seeded value is copied into the results. */
export const maskPlan = (p: string) => p.replace(/'(?:[^']|'')*'/g, "'?'");

export class Tap {
  scenario = 'setup';
  explainMs = Number(process.env.LOAD_EXPLAIN_MS ?? 100);
  enabled = true;
  readonly stats = new Map<string, Stat>();

  async record(text: string, params: unknown[] | undefined, ms: number, run: QueryFn): Promise<void> {
    if (!this.enabled || SKIP.test(text)) return;
    const t = norm(text);
    const key = `${this.scenario}\u0000${t}`;
    let s = this.stats.get(key);
    if (!s) { s = { scenario: this.scenario, text: t, calls: 0, totalMs: 0, maxMs: 0 }; this.stats.set(key, s); }
    s.calls += 1;
    s.totalMs += ms;
    if (ms <= s.maxMs) return;
    s.maxMs = ms;
    if (ms < this.explainMs) return;
    this.enabled = false;
    try {
      const write = DML.test(text);
      const res = await run(`explain (${write ? 'format text' : 'analyze, buffers, format text'}) ${text}`, params) as { rows: Record<string, unknown>[] };
      s.plan = maskPlan(res.rows.map((r) => String(Object.values(r)[0])).join('\n'));
      s.planMs = Math.round(ms);
    } catch (e) {
      s.plan = `explain failed: ${e instanceof Error ? e.message.slice(0, 200) : 'error'}`;
    } finally {
      this.enabled = true;
    }
  }

  /** Statements of one scenario, slowest total first. */
  of(scenario: string): Stat[] {
    return [...this.stats.values()].filter((s) => s.scenario === scenario).sort((a, b) => b.totalMs - a.totalMs);
  }
}

const textOf = (q: unknown) => (typeof q === 'string' ? q : String((q as { text?: string }).text ?? ''));

/** Wraps an object's `query` so every call is timed and reported to the tap. */
function tapQuery(tap: Tap, target: { query: (...a: any[]) => Promise<any> }): void {
  const orig = target.query.bind(target);
  target.query = (...a: any[]) => {
    // node-postgres calls query(text, values, callback) internally (pool.query on its client): pass those straight
    // through. They are already timed by the wrapper on the pool.
    if (typeof a[a.length - 1] === 'function') return orig(...a);
    return timed(...a);
  };
  const timed = async (...a: any[]) => {
    const t0 = performance.now();
    const r = await orig(...a);
    const ms = performance.now() - t0;
    const text = textOf(a[0]);
    const params = Array.isArray(a[1]) ? a[1] : undefined;
    await tap.record(text, params, ms, (t, p) => orig(t, p));
    return r;
  };
}

export interface LoadDb { handle: DbHandle; tap: Tap; kind: 'pglite' | 'postgres' }

/** Opens the load database. LOAD_DATABASE_URL set: that server; otherwise PGlite stored at `dir`. */
export async function openLoadDb(dir: string): Promise<LoadDb> {
  const tap = new Tap();
  const url = process.env.LOAD_DATABASE_URL;
  if (url) {
    const { Pool } = await import('@neondatabase/serverless');
    const { drizzle } = await import('drizzle-orm/neon-serverless');
    const pool = new Pool({ connectionString: url });
    tapQuery(tap, pool as never);
    const connect = pool.connect.bind(pool);
    (pool as unknown as { connect: (cb?: unknown) => unknown }).connect = (cb?: unknown) => {
      // pool.query checks a client out with connect(callback): leave that form alone, or it never calls back.
      if (typeof cb === 'function') return (connect as (c: unknown) => unknown)(cb);
      return tappedClient();
    };
    const tappedClient = async () => {
      const client = await connect();
      if (!(client as { __tapped?: boolean }).__tapped) { tapQuery(tap, client as never); (client as { __tapped?: boolean }).__tapped = true; }
      return client;
    };
    const handle: DbHandle = { kind: 'neon', db: drizzle(pool) as unknown as Db, exec: async (s) => { await pool.query(s); }, close: () => pool.end() };
    return { handle, tap, kind: 'postgres' };
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  (await import('node:fs')).mkdirSync(dir, { recursive: true });
  const client = new PGlite(dir);
  await client.waitReady;
  tapQuery(tap, client as never);
  const tx = client.transaction.bind(client);
  (client as unknown as { transaction: (cb: (t: unknown) => Promise<unknown>) => Promise<unknown> }).transaction = (cb) =>
    tx(async (t) => { tapQuery(tap, t as never); return cb(t); });
  const handle: DbHandle = { kind: 'pglite', db: drizzle(client) as unknown as Db, exec: async (s) => { await client.exec(s); }, close: () => client.close() };
  return { handle, tap, kind: 'pglite' };
}
