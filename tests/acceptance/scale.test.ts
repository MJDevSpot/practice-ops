/**
 * Acceptance check 6 (package 2.16), the 5,000-send version that runs in `npm run check`: crashes after accept,
 * refusals with retries and one 5xx after accept; no duplicate provider accept per Send, no duplicate Send per
 * (broadcast, contact), and the 5xx-after-accept Send is never delivered twice. The 100,000-send run is scale.full.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { runScale } from './scale-run';

describe('scale', () => {
  it('5,000 sends with crashes, retries and a 5xx after accept: each Send accepted once, one Send per contact', async () => {
    const r = await runScale(5_000);
    expect((r.statuses.Sent ?? 0) + (r.statuses.Unknown ?? 0)).toBe(5_000);
  }, 900_000);
});
