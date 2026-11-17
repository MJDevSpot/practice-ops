import { need } from '../../../../platform/context';
import { invalid } from '../../../../platform/errors';
import { ops, records, type Ctx } from '../../../../services';

/** What the Retention settings section does (ops.configure). The RetentionPolicy hook enforces the floors; its message is returned as is. */
type Row = Record<string, unknown>;

export interface PolicyView { id: string; target: string; days: number; enabled: boolean; floor: number; lastRunAt: string | null; lastRemoved: number | null }

/** One row per policy with the floor for its target. */
export async function retentionView(ctx: Ctx): Promise<PolicyView[]> {
  need(ctx, 'ops.configure', 'see retention policies');
  const list = (await records.query(ctx, 'RetentionPolicy', { orderBy: [{ field: 'Target' }], limit: 100 })).records as Row[];
  return list.map((r) => ({
    id: String(r.Id), target: String(r.Target), days: Number(r.Days), enabled: r.Enabled === true, floor: ops.retention.floorFor(String(r.Target)),
    lastRunAt: r.LastRunAt ? String(r.LastRunAt).slice(0, 16).replace('T', ' ') : null, lastRemoved: r.LastRemoved == null ? null : Number(r.LastRemoved),
  }));
}

/** Saves the period and switch of one policy. The hook refuses a period below the floor. */
export async function saveRetentionFor(ctx: Ctx, input: { id: string; days: number; enabled: boolean }): Promise<Row> {
  need(ctx, 'ops.configure', 'change a retention policy');
  if (!Number.isInteger(input?.days)) throw invalid('Days must be a whole number.');
  return records.update(ctx, 'RetentionPolicy', String(input.id), { Days: input.days, Enabled: !!input.enabled });
}

/** How many rows the policy would remove now (reads only). */
export async function previewRetentionFor(ctx: Ctx, target: string) {
  return ops.retention.previewRetention(ctx, target);
}
