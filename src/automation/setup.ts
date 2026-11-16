/**
 * One-time automation setup (PM, wave 0). Runs on every migrate and app start; guarded by a Setting row so it happens
 * once. Nothing is seeded yet: automations start empty and every one is created as a Draft by a person.
 */
import { sql } from 'drizzle-orm';
import { rows, type Db } from '../db/client';
import { withTx } from '../platform/context';
import { systemCtx } from '../platform/jobs';
import { create } from '../platform/records';

const DEFAULTS_DONE = 'auto.defaultsSeeded';

/** Records that automation setup ran. Idempotent. */
export async function ensureAutomationSetup(db: Db): Promise<{ seeded: boolean }> {
  const [hit] = await rows(db, sql`select 1 from "setting" where "name" = ${DEFAULTS_DONE} and not "is_deleted"`);
  if (hit) return { seeded: false };
  const ctx = await systemCtx(db);
  await withTx(ctx, async (t) => { await create(t, 'Setting', { Name: DEFAULTS_DONE, Value: true }, { system: true }); });
  return { seeded: true };
}
