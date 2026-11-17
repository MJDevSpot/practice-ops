/**
 * One-time marketing setup (PM, wave 0). Runs on every migrate and app start; guarded by a Setting row so it happens
 * once, even if an owner later deletes a default on purpose. Audited on channel Job as the System actor.
 */
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { withTx, type Ctx } from '../platform/context';
import { systemCtx } from '../platform/jobs';
import { OpsError } from '../platform/errors';
import { OBJECTS } from '../platform/objects';
import { create, loadRaw } from '../platform/records';
import './segment-watch'; // P8.4: registers the record-change listener and its refresh job

const DEFAULTS_DONE = 'mkt.defaultsSeeded';
const P3_DEFAULTS_DONE = 'p3.defaultsSeeded';
const P5_DEFAULTS_DONE = 'p5.defaultsSeeded';

export const DEFAULT_SUBSCRIPTION_TYPES = [
  { Name: 'News and insights', PublicLabel: 'News and insights from Example Co', SortOrder: 1 },
  { Name: 'Events', PublicLabel: 'Event and webinar invitations', SortOrder: 2 },
] as const;

/** The singleton marketing settings row, every column, for services (never returned raw to a caller). */
export async function settingsRow(ctx: Ctx): Promise<Row> {
  return singleton(ctx, 'MarketingSettings', 'default');
}
/** The Example Co brand kit, every column, for services. */
export async function brandKitRow(ctx: Ctx): Promise<Row> {
  return singleton(ctx, 'BrandKit', 'Example Co');
}
/** The singleton website tracking settings row (Phase 3), every column, for services. */
export async function trackingSettingsRow(ctx: Ctx): Promise<Row> {
  return singleton(ctx, 'TrackingSettings', 'default');
}
/** The singleton attribution settings row (Phase 5), every column, for services. */
export async function attributionSettingsRow(ctx: Ctx): Promise<Row> {
  return singleton(ctx, 'AttributionSettings', 'default');
}
async function singleton(ctx: Ctx, name: string, label: string): Promise<Row> {
  const o = OBJECTS[name]!;
  const [r] = await rows<{ id: string }>(ctx.db, sql`select "id" from ${sql.raw(`"${o.table}"`)} where "name" = ${label} and not "is_deleted" limit 1`);
  const row = r ? await loadRaw(ctx, o, r.id, { unscoped: true }) : null;
  if (!row) throw new OpsError('UNAVAILABLE', `${o.label} ${label} is missing.`, 'Run the migration, which creates the marketing defaults.');
  return row;
}

/** Settings row, Example Co brand kit (postal address blank until filled), default subscription types. Idempotent. */
export async function ensureMarketingSetup(db: Db): Promise<{ seeded: boolean }> {
  const [hit] = await rows(db, sql`select 1 from "setting" where "name" = ${DEFAULTS_DONE} and not "is_deleted"`);
  if (hit) return { seeded: false };
  const ctx = await systemCtx(db);
  await withTx(ctx, async (t) => {
    const o = { system: true } as const;
    await create(t, 'MarketingSettings', { Name: 'default' }, o);
    await create(t, 'BrandKit', { Name: 'Example Co', CompanyName: 'Example Co' }, o);
    for (const s of DEFAULT_SUBSCRIPTION_TYPES) await create(t, 'SubscriptionType', { ...s, DefaultState: 'Subscribed' }, o);
    await create(t, 'Setting', { Name: DEFAULTS_DONE, Value: true }, o);
  });
  return { seeded: true };
}

/** Phase 3 defaults: the TrackingSettings row (tracking disabled) and the default ScoringModel "Default" with no rules, Contact.Source values Form and Booking. Idempotent. */
export async function ensureP3Setup(db: Db): Promise<{ seeded: boolean }> {
  const [hit] = await rows(db, sql`select 1 from "setting" where "name" = ${P3_DEFAULTS_DONE} and not "is_deleted"`);
  if (hit) return { seeded: false };
  const ctx = await systemCtx(db);
  await withTx(ctx, async (t) => {
    const o = { system: true } as const;
    await create(t, 'TrackingSettings', { Name: 'default', Enabled: false }, o);
    await create(t, 'ScoringModel', { Name: 'Default', IsDefault: true, Status: 'Active', Thresholds: [] }, o);
    // Contact.Source values used by form submissions and booking intake (the CRM seed predates them).
    for (const name of ['Form', 'Booking']) {
      const [has] = await rows(t.db, sql`select 1 from "picklist_value" where "object_name" = 'Contact' and "field_name" = 'Source' and "name" = ${name} and not "is_deleted" limit 1`);
      if (has) continue;
      const [n] = await rows<{ n: number }>(t.db, sql`select coalesce(max("sort_order"), 0)::int + 1 as "n" from "picklist_value" where "object_name" = 'Contact' and "field_name" = 'Source' and not "is_deleted"`);
      await create(t, 'PicklistValue', { Name: name, ObjectName: 'Contact', FieldName: 'Source', SortOrder: n?.n ?? 99, IsDefault: false }, o);
    }
    await create(t, 'Setting', { Name: P3_DEFAULTS_DONE, Value: true }, o);
  });
  return { seeded: true };
}

/** Phase 5 defaults: the AttributionSettings row (registry defaults) and Contact.Source value `LinkedIn Lead Gen`. Idempotent. */
export async function ensureP5Setup(db: Db): Promise<{ seeded: boolean }> {
  const [hit] = await rows(db, sql`select 1 from "setting" where "name" = ${P5_DEFAULTS_DONE} and not "is_deleted"`);
  if (hit) return { seeded: false };
  const ctx = await systemCtx(db);
  await withTx(ctx, async (t) => {
    const o = { system: true } as const;
    await create(t, 'AttributionSettings', { Name: 'default' }, o);
    const name = 'LinkedIn Lead Gen';
    const [has] = await rows(t.db, sql`select 1 from "picklist_value" where "object_name" = 'Contact' and "field_name" = 'Source' and "name" = ${name} and not "is_deleted" limit 1`);
    if (!has) {
      const [n] = await rows<{ n: number }>(t.db, sql`select coalesce(max("sort_order"), 0)::int + 1 as "n" from "picklist_value" where "object_name" = 'Contact' and "field_name" = 'Source' and not "is_deleted"`);
      await create(t, 'PicklistValue', { Name: name, ObjectName: 'Contact', FieldName: 'Source', SortOrder: n?.n ?? 99, IsDefault: false }, o);
    }
    await create(t, 'Setting', { Name: P5_DEFAULTS_DONE, Value: true }, o);
  });
  return { seeded: true };
}
