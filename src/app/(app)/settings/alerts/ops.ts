import { need } from '../../../../platform/context';
import { invalid } from '../../../../platform/errors';
import { has, records, type Ctx } from '../../../../services';

/**
 * What the Alerts settings section does. Reading needs marketing.view; editing needs ops.configure. Rates are shown as
 * percentages and stored as basis points (100 = 1%).
 */
type Row = Record<string, unknown>;

export interface ThresholdView { id: string; metric: string; scope: string; warnPercent: number; pausePercent: number; minVolume: number; enabled: boolean }
export interface AlertView { firedAt: string; key: string; level: string; detail: string }
export interface AlertsView { thresholds: ThresholdView[]; recent: AlertView[]; canEdit: boolean }

const DAY_MS = 86_400_000;

/** Thresholds and the last 30 days of alerts. */
export async function alertsView(ctx: Ctx): Promise<AlertsView> {
  need(ctx, 'marketing.view', 'see alerts');
  const t = (await records.query(ctx, 'AlertThreshold', { orderBy: [{ field: 'Metric' }, { field: 'Scope' }], limit: 100 })).records as Row[];
  const since = new Date(ctx.now.getTime() - 30 * DAY_MS).toISOString();
  const a = (await records.query(ctx, 'AlertState', { where: [{ field: 'FiredAt', op: 'gte', value: since }], orderBy: [{ field: 'FiredAt', dir: 'desc' }], limit: 100 })).records as Row[];
  return {
    canEdit: has(ctx, 'ops.configure'),
    thresholds: t.map((r) => ({
      id: String(r.Id), metric: String(r.Metric), scope: String(r.Scope), warnPercent: Number(r.WarnBps) / 100, pausePercent: Number(r.PauseBps) / 100,
      minVolume: Number(r.MinVolume), enabled: r.Enabled === true,
    })),
    recent: a.map((r) => ({ firedAt: String(r.FiredAt).slice(0, 16).replace('T', ' '), key: String(r.Key), level: String(r.Level), detail: r.Detail ? JSON.stringify(r.Detail) : '' })),
  };
}

const bps = (p: unknown, what: string): number => {
  if (typeof p !== 'number' || !Number.isFinite(p) || p < 0.01 || p > 100) throw invalid(`${what} must be a percentage from 0.01 to 100.`);
  return Math.round(p * 100);
};

/** Saves one threshold: percentages become basis points. Warn must be below pause. */
export async function saveThresholdFor(ctx: Ctx, input: { id: string; warnPercent: number; pausePercent: number; minVolume: number; enabled: boolean }): Promise<Row> {
  need(ctx, 'ops.configure', 'change alert thresholds');
  const warn = bps(input?.warnPercent, 'The warning level');
  const pause = bps(input?.pausePercent, 'The pause level');
  if (warn >= pause) throw invalid('The warning level must be lower than the pause level.', 'Lower the warning level or raise the pause level.');
  if (!Number.isInteger(input.minVolume) || input.minVolume < 0 || input.minVolume > 1_000_000) throw invalid('The minimum volume must be a whole number from 0 to 1,000,000.');
  return records.update(ctx, 'AlertThreshold', String(input.id), { WarnBps: warn, PauseBps: pause, MinVolume: input.minVolume, Enabled: !!input.enabled });
}
