/**
 * Phase 3 acceptance check 4 (package 3.X), the 2,000-contact version that runs in `npm run check`: a three-step journey
 * with crashes injected mid-tick and a live edit mid-run. The 10,000-contact run is p3-scale.full.test.ts (acceptance config).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { restoreEnv, setEnv, setup, type Kit } from './kit';
import { restoreP3Env, runP3Scale, setP3Env } from './p3-helpers';

let k: Kit;
beforeAll(async () => { setEnv(); setP3Env(); k = await setup(); setEmailChannel(fakeProvider()); });
afterAll(() => { setEmailChannel(null); restoreP3Env(); restoreEnv(); });

describe('engine at scale', () => {
  it('2,000 runs, crashes mid-tick, a live edit mid-run: each step once per run, one Send per (run, step), later steps only', async () => {
    const N = 2_000;
    const r = await runP3Scale(k, N);
    expect(r.crashes).toHaveLength(2);
    expect(r.waitingBeforeEdit).toBe(N);
    expect(r.statuses).toEqual([{ status: 'Completed', n: N }]);
    expect(r.sends).toEqual({ n: N, runs: N, dup: 0, second: 0, origin: 'Journey' });
    expect(r.logs).toEqual([
      { step_id: 'f', outcome: 'Done', version_number: 2, n: N, runs: N },
      { step_id: 'm', outcome: 'Done', version_number: 1, n: N, runs: N },
      { step_id: 'w', outcome: 'Done', version_number: 2, n: N, runs: N },
      { step_id: 'w', outcome: 'Waiting', version_number: 1, n: N, runs: N },
    ]);
    expect(r.departments).toEqual([{ department: 'Version two', n: N }]);
  }, 600_000);
});
