import { crm, records, type Ctx } from '../../../../services';

/** Forecast rows for a date range; refused without money.viewRevenue. `from`/`to` are YYYY-MM-DD. */
export const forecastFor = (ctx: Ctx, input: { from: string; to: string; pipeline?: string }) => crm.forecast.forecast(ctx, input);

/** First and last day of the calendar quarter containing `isoDate` (YYYY-MM-DD). */
export function quarterRange(isoDate: string): { from: string; to: string } {
  const y = Number(isoDate.slice(0, 4));
  const q = Math.floor((Number(isoDate.slice(5, 7)) - 1) / 3);
  const lastMonth = q * 3 + 3;
  const lastDay = new Date(Date.UTC(y, lastMonth, 0)).getUTCDate();
  const pad = (n: number) => String(n).padStart(2, '0');
  return { from: `${y}-${pad(q * 3 + 1)}-01`, to: `${y}-${pad(lastMonth)}-${pad(lastDay)}` };
}

/** Owner names for the table, by user Id. */
export async function ownerNames(ctx: Ctx, ids: string[]): Promise<Record<string, string>> {
  if (!ids.length) return {};
  const r = await records.query(ctx, 'User', { fields: ['Name'], where: [{ field: 'Id', op: 'in', value: ids }], limit: 500 }).catch(() => null);
  return Object.fromEntries((r?.records ?? []).map((u) => [String(u.Id), String(u.Name)]));
}
