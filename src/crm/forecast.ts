import { sql, type SQL } from 'drizzle-orm';
import { rows } from '../db/client';
import { need, type Ctx } from '../platform/context';
import { invalid } from '../platform/errors';
import { looksLikeId } from '../platform/ids';
import { OBJECTS } from '../platform/objects';
import { assertReadable, coerce, resolve, rowScope } from '../platform/records';

/** The period of the extra row holding a forecast owner's deals with no close date. Sorts after every month. */
export const NO_CLOSE_DATE = 'No close date';

export interface ForecastRow { ownerId: string; period: string; pipeline: number; bestCase: number; commit: number; closed: number; weighted: number; count: number }

/**
 * Forecast by owner and calendar month of CloseDate over deals the caller can see (package 1.1). Needs
 * money.viewRevenue. Weighted = Amount x Probability / 100, rounded to cents. `from`/`to` are YYYY-MM-DD. Deals with no
 * close date are left out of the month rows and come back as one extra row per owner with period 'No close date'.
 */
export async function forecast(ctx: Ctx, input: { from: string; to: string; pipeline?: string; owners?: string[] }): Promise<{ rows: ForecastRow[] }> {
  const deal = OBJECTS.Deal!;
  assertReadable(ctx, deal);
  need(ctx, 'money.viewRevenue', 'see the forecast');
  const from = coerce(deal, 'CloseDate', deal.fields.CloseDate!, input.from) as string | null;
  const to = coerce(deal, 'CloseDate', deal.fields.CloseDate!, input.to) as string | null;
  if (!from || !to) throw invalid('A forecast needs from and to dates as YYYY-MM-DD.', undefined, { missing: [...(from ? [] : ['from']), ...(to ? [] : ['to'])] });
  if (from > to) throw invalid('The forecast "from" date is after its "to" date.');

  const base: SQL[] = [sql`not "is_deleted"`, ...rowScope(ctx, deal)];
  const conds: SQL[] = [...base];
  if (input.pipeline) conds.push(sql`"pipeline_id" = ${(await resolve(ctx, 'Pipeline', input.pipeline)).Id}`);
  if (input.owners?.length) {
    const ids: string[] = [];
    for (const o of input.owners) ids.push(looksLikeId(o) ? o : ((await resolve(ctx, 'User', o)).Id as string));
    conds.push(sql`"owner_id" in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`);
  }
  // Dated deals in range go in month rows; undated deals (any range) go in one 'No close date' row per owner.
  const period = sql`case when "close_date" is null then ${NO_CLOSE_DATE} else to_char("close_date", 'YYYY-MM') end`;
  conds.push(sql`("close_date" is null or "close_date" between ${from}::date and ${to}::date)`);
  // Each deal's amount lands in the column of its ForecastCategory (Omitted lands in none); weighted rounds per deal.
  const cat = (c: string) => sql`coalesce(sum("amount") filter (where "forecast_category" = ${c}), 0)`;
  const found = await rows<Record<string, string | number>>(ctx.db, sql`
    select "owner_id" as "ownerId", ${period} as "period",
      ${cat('Pipeline')} as "pipeline", ${cat('Best case')} as "bestCase", ${cat('Commit')} as "commit", ${cat('Closed')} as "closed",
      coalesce(sum(round(coalesce("amount", 0) * coalesce("probability", 0) / 100.0)), 0) as "weighted", count(*)::int as "count"
    from "deal" where ${sql.join(conds, sql` and `)}
    group by 1, 2 order by 1, 2`);
  return {
    rows: found.map((r) => ({
      ownerId: String(r.ownerId), period: String(r.period), pipeline: Number(r.pipeline), bestCase: Number(r.bestCase),
      commit: Number(r.commit), closed: Number(r.closed), weighted: Number(r.weighted), count: Number(r.count),
    })),
  };
}
