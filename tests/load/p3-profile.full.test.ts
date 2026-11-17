/**
 * Package 6.L: the Phase 3 10,000-contact journey run (tests/acceptance/p3-scale.full.test.ts) with every SQL statement
 * timed, so the report can say where its time goes. Not part of `npm run check`; run it with
 * `npx vitest run --config tests/load/vitest.load.config.ts tests/load/p3-profile.full.test.ts` (LOAD_P3_N overrides 10,000).
 * Prints statement text (values are bound parameters), call counts and times only; never parameters or rows.
 */
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { restoreEnv, setEnv, setup, type Kit } from '../acceptance/kit';
import { restoreP3Env, runP3Scale, setP3Env } from '../acceptance/p3-helpers';

interface Agg { calls: number; ms: number; max: number }
const stats = new Map<string, Agg>();
let sqlMs = 0;
let sqlCalls = 0;
let phase = 'setup';
const phaseSql = new Map<string, { ms: number; calls: number }>();

type Q = (...a: unknown[]) => Promise<unknown>;
function tap(target: { query: Q }): void {
  const orig = target.query.bind(target);
  target.query = async (...a: unknown[]) => {
    const t0 = performance.now();
    try {
      return await orig(...a);
    } finally {
      const ms = performance.now() - t0;
      const text = String(typeof a[0] === 'string' ? a[0] : (a[0] as { text?: string }).text).replace(/\s+/g, ' ').trim().slice(0, 300);
      const s = stats.get(text) ?? { calls: 0, ms: 0, max: 0 };
      s.calls += 1; s.ms += ms; s.max = Math.max(s.max, ms);
      stats.set(text, s);
      sqlMs += ms; sqlCalls += 1;
      const p = phaseSql.get(phase) ?? { ms: 0, calls: 0 };
      p.ms += ms; p.calls += 1; phaseSql.set(phase, p);
    }
  };
}

// Every PGlite in this process is tapped: its query method and the query method of each transaction it opens.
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

let k: Kit;
beforeAll(async () => { setEnv(); setP3Env(); k = await setup(); setEmailChannel(fakeProvider()); });
afterAll(() => { setEmailChannel(null); restoreP3Env(); restoreEnv(); });

describe('journey run profile', () => {
  it('times every statement of the 10,000-contact journey run', async () => {
    const N = Number(process.env.LOAD_P3_N ?? 10_000);
    stats.clear(); sqlMs = 0; sqlCalls = 0; phase = 'run';
    const t0 = performance.now();
    const r = await runP3Scale(k, N);
    const wall = performance.now() - t0;
    expect(r.statuses).toEqual([{ status: 'Completed', n: N }]);
    const top = [...stats.entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, 25)
      .map(([text, s]) => ({ ms: Math.round(s.ms), calls: s.calls, avgMs: Math.round((s.ms / s.calls) * 100) / 100, maxMs: Math.round(s.max), text }));
    const summary = { n: N, wallMs: Math.round(wall), phasesMs: r.ms, sqlMs: Math.round(sqlMs), sqlCalls, jsAndDriverMs: Math.round(wall - sqlMs), top };
    const out = process.env.LOAD_P3_OUT;
    if (out) writeFileSync(out, JSON.stringify(summary, null, 1));
    console.error(`[p3-profile] ${JSON.stringify({ ...summary, top: top.slice(0, 12) })}`);
  }, 3_600_000);
});
