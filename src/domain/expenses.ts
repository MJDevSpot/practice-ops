import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { has, today, type Ctx } from '../platform/context';
import { invalid } from '../platform/errors';
import { query } from '../platform/records';
import { monthEnd, monthOf, monthStart } from './core';

const PAGE = 500;

export interface ExpenseTotal { key: string; name: string; count: number; amount: number | null }
export interface ExpenseMonth {
  month: string; closed: boolean; canSeeAmount: boolean; rows: Row[]; total: number | null;
  /** True when the month has more expenses than one page holds, so the rows and totals are incomplete. */
  truncated: boolean;
  byProject: ExpenseTotal[]; byCategory: ExpenseTotal[];
}

/**
 * Project expenses for one calendar month (YYYY-MM; defaults to this month), newest first, with project names, a
 * `locked` flag for rows in a closed period, and totals by project and category. Without "View cost and margin" the
 * rows carry no Amount and every total is null, so nothing about the money leaks through a sum.
 */
export async function listExpenses(ctx: Ctx, opts: { month?: string } = {}): Promise<ExpenseMonth> {
  const month = opts.month ?? monthOf(today(ctx));
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw invalid(`"${month}" is not a month.`, 'Use the form 2026-11.');
  const canSeeAmount = has(ctx, 'money.viewCost');
  const { records } = await query(ctx, 'ProjectExpense', {
    where: [{ field: 'ExpenseDate', op: 'gte', value: monthStart(month) }, { field: 'ExpenseDate', op: 'lte', value: monthEnd(month) }],
    orderBy: [{ field: 'ExpenseDate', dir: 'desc' }, { field: 'CreatedDate', dir: 'desc' }], limit: PAGE,
  });
  const [period] = await rows<{ status: string }>(ctx.db, sql`select "status" from "financial_period" where "name" = ${month} and not "is_deleted"`);
  const closed = period?.status === 'Closed';
  const ids = [...new Set(records.map((r) => r.ProjectId as string))];
  const projects = ids.length
    ? new Map((await rows<{ id: string; name: string }>(ctx.db, sql`select "id", "name" from "project" where "id" in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`)).map((p) => [p.id, p.name]))
    : new Map<string, string>();
  const list: Row[] = records.map((r) => {
    const { Amount, ...rest } = r;
    return { ...rest, ...(canSeeAmount ? { Amount } : {}), ProjectName: projects.get(r.ProjectId) ?? null, locked: closed || r.Status === 'Locked' };
  });
  const totals = (keyOf: (r: Row) => string, nameOf: (r: Row) => string) => {
    const m = new Map<string, ExpenseTotal>();
    for (const r of list) {
      const key = keyOf(r);
      const t = m.get(key) ?? { key, name: nameOf(r), count: 0, amount: canSeeAmount ? 0 : null };
      t.count += 1;
      if (t.amount != null) t.amount += Number(r.Amount ?? 0);
      m.set(key, t);
    }
    return [...m.values()].sort((a, b) => a.name.localeCompare(b.name));
  };
  return {
    month, closed, canSeeAmount, rows: list, truncated: records.length >= PAGE,
    total: canSeeAmount ? list.reduce((n, r) => n + Number(r.Amount ?? 0), 0) : null,
    byProject: totals((r) => r.ProjectId, (r) => r.ProjectName ?? 'Unknown project'),
    byCategory: totals((r) => r.Category ?? '', (r) => r.Category ?? 'No category'),
  };
}
