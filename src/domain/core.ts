import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { need, withTx, type Ctx } from '../platform/context';
import { OpsError } from '../platform/errors';
import { OBJECTS } from '../platform/objects';
import { audit, create, loadRaw } from '../platform/records';

// ── Dates (plain YYYY-MM-DD strings; a work date has no time zone) ──────────────────────────────────
export const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
export const monthOf = (d: string) => d.slice(0, 7);
export const monthStart = (ym: string) => `${ym}-01`;
export function monthEnd(ym: string): string {
  const [y, m] = ym.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let [y, m] = monthOf(from).split('-').map(Number) as [number, number];
  const last = monthOf(to);
  for (let i = 0; i < 600; i++) {
    const ym = `${y}-${String(m).padStart(2, '0')}`;
    if (ym > last) break;
    out.push(ym);
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}
export function weekStartOf(d: string, weekStart: 'Monday' | 'Sunday'): string {
  const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
  return addDays(d, -(weekStart === 'Monday' ? (dow + 6) % 7 : dow));
}

// ── Settings ───────────────────────────────────────────────────────────────────────────────────────
export const SETTING_DEFAULTS = {
  /** Minutes each entry is rounded to. Example Co logs time in 15-minute increments. */
  rounding: 15 as 0 | 6 | 15,
  requireTask: false,
  requireCategory: true,
  requireDescription: false,
  autoApprove: true,
  weekStart: 'Monday' as 'Monday' | 'Sunday',
  longDayHours: 12,
  allowFutureEntries: false,
};
export type Settings = typeof SETTING_DEFAULTS;

export async function getSettings(ctx: Ctx): Promise<Settings> {
  const found = await rows<{ name: string; value: unknown }>(ctx.db, sql`select "name", "value" from "setting" where not "is_deleted"`);
  return { ...SETTING_DEFAULTS, ...Object.fromEntries(found.filter((r) => r.name in SETTING_DEFAULTS).map((r) => [r.name, r.value])) } as Settings;
}

export async function setSetting<K extends keyof Settings>(ctx: Ctx, key: K, value: Settings[K]): Promise<Settings> {
  need(ctx, 'admin.manageSettings');
  if (!(key in SETTING_DEFAULTS) || typeof value !== typeof SETTING_DEFAULTS[key]) {
    throw new OpsError('VALIDATION', `"${String(key)}" is not a setting, or the value has the wrong type.`, `Settings: ${Object.keys(SETTING_DEFAULTS).join(', ')}.`);
  }
  const o = OBJECTS.Setting!;
  const [hit] = await rows<{ id: string; value: unknown }>(ctx.db, sql`select "id", "value" from "setting" where "name" = ${key} and not "is_deleted"`);
  if (hit) {
    await ctx.db.execute(sql`update "setting" set "value" = ${JSON.stringify(value)}::jsonb, "system_modstamp" = now(), "last_modified_date" = now(), "last_modified_by_id" = ${ctx.actor.userId} where "id" = ${hit.id}`);
    await audit(ctx, 'Update', o, hit.id, key, { Value: hit.value }, { Value: value });
  } else {
    await create(ctx, 'Setting', { Name: key, Value: value }, { system: true });
  }
  return getSettings(ctx);
}

// ── Financial periods ──────────────────────────────────────────────────────────────────────────────
/** The calendar-month period a date falls in; created on first use. */
export async function periodFor(ctx: Ctx, date: string): Promise<Row> {
  const ym = monthOf(date);
  const [hit] = await rows<{ id: string }>(ctx.db, sql`select "id" from "financial_period" where "name" = ${ym} and not "is_deleted"`);
  if (hit) return (await loadRaw(ctx, OBJECTS.FinancialPeriod!, hit.id, { unscoped: true }))!;
  // Two requests can ask for a new month at the same moment (a page and its layout load in parallel).
  // A transaction-scoped lock on the month makes the second one wait, then find the row the first created.
  await withTx(ctx, async (tx) => {
    await tx.db.execute(sql`select pg_advisory_xact_lock(hashtext(${`financial_period:${ym}`}))`);
    const [now] = await rows<{ id: string }>(tx.db, sql`select "id" from "financial_period" where "name" = ${ym} and not "is_deleted"`);
    if (!now) await create(tx, 'FinancialPeriod', { Name: ym, StartDate: monthStart(ym), EndDate: monthEnd(ym), Status: 'Open', Version: 0 }, { system: true });
  });
  return periodFor(ctx, date);
}

export async function openPeriodFor(ctx: Ctx, date: string, what: string): Promise<Row> {
  const p = await periodFor(ctx, date);
  if (p.Status === 'Closed') {
    throw new OpsError('PERIOD_CLOSED', `${p.Name} is closed, so ${what} dated ${date} cannot be changed.`,
      'Log an adjusting entry in the open period and flag it as a prior-period adjustment, or reopen the period.', { period: p.Name });
  }
  return p;
}
