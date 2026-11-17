/**
 * Phase 6 setup (PM, wave 0): RetentionPolicy rows (all disabled) and AlertThreshold defaults. Runs on every migrate and
 * app start; guarded by a Setting row so it happens once.
 */
import { sql } from 'drizzle-orm';
import { rows, type Db } from '../db/client';
import { withTx } from '../platform/context';
import { systemCtx } from '../platform/jobs';
import { create } from '../platform/records';
import { ALERT_DEFAULTS, RETENTION_DEFAULTS } from './p6-objects';

const P6_DEFAULTS_DONE = 'p6.defaultsSeeded';

/** Seeds retention policies (disabled) and alert thresholds once. Idempotent. */
export async function ensureP6Setup(db: Db): Promise<{ seeded: boolean }> {
  const [hit] = await rows(db, sql`select 1 from "setting" where "name" = ${P6_DEFAULTS_DONE} and not "is_deleted"`);
  if (hit) return { seeded: false };
  const ctx = await systemCtx(db);
  await withTx(ctx, async (t) => {
    const o = { system: true } as const;
    for (const r of RETENTION_DEFAULTS) await create(t, 'RetentionPolicy', { Name: r.target, Target: r.target, Days: r.days, Enabled: false }, o);
    for (const a of ALERT_DEFAULTS) {
      const fields = { Name: `${a.metric} per ${a.scope.toLowerCase()}`, Metric: a.metric, Scope: a.scope, WarnBps: a.warnBps, PauseBps: a.pauseBps, MinVolume: a.minVolume, Enabled: true };
      await create(t, 'AlertThreshold', fields, o);
    }
    await create(t, 'Setting', { Name: P6_DEFAULTS_DONE, Value: true }, o);
  });
  return { seeded: true };
}
