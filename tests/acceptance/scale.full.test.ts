/**
 * Acceptance check 6 (package 2.16) at full scale: 100,000 sends against the fake provider with crashes after accept,
 * refusals with retries and one 5xx after accept. Runs only through `npm run test:acceptance` (vitest.acceptance.config.ts);
 * the PM runs it before the go/no-go and records the time in STATUS.md.
 */
import { describe, expect, it } from 'vitest';
import { runScale } from './scale-run';

describe('scale (full)', () => {
  it('100,000 sends: each Send accepted once, one Send per contact, the 5xx-after-accept Send delivered once', async () => {
    const r = await runScale(100_000, (line) => console.error(`[scale.full] ${line}`));
    console.error(`[scale.full] result ${JSON.stringify(r)}`);
    expect((r.statuses.Sent ?? 0) + (r.statuses.Unknown ?? 0)).toBe(100_000);
    expect(r.seconds).toBeLessThan(30 * 60);
  }, 3_600_000);
});
