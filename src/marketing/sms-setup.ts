/**
 * Phase 4 setup (PM, wave 0): the TextSettings row (texts disabled, registration Unregistered). Runs on every migrate
 * and app start; guarded by a Setting row so it happens once.
 */
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { withTx, type Ctx } from '../platform/context';
import { systemCtx } from '../platform/jobs';
import { OpsError } from '../platform/errors';
import { OBJECTS } from '../platform/objects';
import { create, loadRaw } from '../platform/records';

const P4_DEFAULTS_DONE = 'p4.defaultsSeeded';

/** Creates the TextSettings singleton once. Idempotent. */
export async function ensureP4Setup(db: Db): Promise<{ seeded: boolean }> {
  const [hit] = await rows(db, sql`select 1 from "setting" where "name" = ${P4_DEFAULTS_DONE} and not "is_deleted"`);
  if (hit) return { seeded: false };
  const ctx = await systemCtx(db);
  await withTx(ctx, async (t) => {
    const o = { system: true } as const;
    await create(t, 'TextSettings', { Name: 'default', Enabled: false }, o);
    await create(t, 'Setting', { Name: P4_DEFAULTS_DONE, Value: true }, o);
  });
  return { seeded: true };
}

/** The singleton text settings row, every column, for services (never returned raw to a caller). */
export async function textSettingsRow(ctx: Ctx): Promise<Row> {
  const o = OBJECTS.TextSettings!;
  const [r] = await rows<{ id: string }>(ctx.db, sql`select "id" from "text_settings" where "name" = 'default' and not "is_deleted" limit 1`);
  const row = r ? await loadRaw(ctx, o, r.id, { unscoped: true }) : null;
  if (!row) throw new OpsError('UNAVAILABLE', 'Text settings are missing.', 'Run the migration, which creates the text defaults.');
  return row;
}
