import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { has, need, today, withTx, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { divRound, lineTotal, spreadEven } from '../platform/money';
import { OBJECTS } from '../platform/objects';
import { create, get, loadRaw, query, registerHooks, resolve, update } from '../platform/records';
import { monthEnd, monthOf, monthsBetween, monthStart, openPeriodFor, periodFor } from './core';

const projectOfContract = async (ctx: Ctx, contractId: string) =>
  (await rows<{ id: string }>(ctx.db, sql`select "id" from "project" where "contract_id" = ${contractId} and not "is_deleted"`))[0]?.id ?? null;

registerHooks('ContractLineItem', {
  async beforeSave(ctx, next, prev) {
    const contract = await loadRaw(ctx, OBJECTS.Contract!, next.ContractId, { unscoped: true });
    if (!contract) throw invalid('That contract does not exist.');
    next.ProjectId = await projectOfContract(ctx, contract.Id);
    next.StartDate ??= contract.StartDate;
    next.EndDate ??= contract.EndDate ?? next.StartDate;
    next.TotalPrice = lineTotal(next.Quantity, next.UnitPrice);
    next.QuantityDelivered ??= 0;
    if (!prev) {
      const [m] = await rows<{ n: number }>(ctx.db, sql`select coalesce(max("line_number"), 0) + 1 as n from "contract_line_item" where "contract_id" = ${contract.Id}`);
      next.LineNumber = Number(m!.n);
    }
  },
  afterSave: (ctx, row) => regenerateSchedule(ctx, row),
  async beforeDelete(ctx, row) {
    const [rec] = await rows(ctx.db, sql`select 1 from "project_revenue" where "contract_line_item_id" = ${row.Id} and "status" = 'Recognized' and not "is_deleted" limit 1`);
    if (rec) throw new OpsError('PERIOD_CLOSED', 'This line has revenue recognized in a closed period and cannot be deleted.', 'Reduce its quantity or end date instead.');
    await ctx.db.execute(sql`update "project_revenue" set "is_deleted" = true, "deleted_date" = now(), "system_modstamp" = now() where "contract_line_item_id" = ${row.Id} and not "is_deleted"`);
  },
});

registerHooks('Project', {
  async beforeSave(ctx, next) {
    const contract = await loadRaw(ctx, OBJECTS.Contract!, next.ContractId, { unscoped: true });
    if (!contract) throw invalid('That contract does not exist.');
    next.AccountId = contract.AccountId; // copied from the contract; cannot differ
  },
  async afterSave(ctx, row, prev) {
    if (prev) return;
    // The contract's lines now have their one project: attach them and build their revenue schedules.
    await ctx.db.execute(sql`update "contract_line_item" set "project_id" = ${row.Id}, "system_modstamp" = now() where "contract_id" = ${row.ContractId} and not "is_deleted"`);
    const lines = await rows<{ id: string }>(ctx.db, sql`select "id" from "contract_line_item" where "contract_id" = ${row.ContractId} and not "is_deleted"`);
    for (const l of lines) await regenerateSchedule(ctx, (await loadRaw(ctx, OBJECTS.ContractLineItem!, l.id, { unscoped: true }))!);
  },
});

registerHooks('ProjectRevenue', {
  async beforeSave(ctx, next, prev) {
    if (prev?.Status === 'Recognized') throw new OpsError('PERIOD_CLOSED', 'This revenue is recognized in a closed period.', 'Reopen the period, or post an adjustment in the open period.');
    if (prev && prev.RevenueDate !== next.RevenueDate) await openPeriodFor(ctx, prev.RevenueDate, 'revenue');
    next.FinancialPeriodId = (await openPeriodFor(ctx, next.RevenueDate, 'revenue')).Id;
    next.Status ??= 'Scheduled';
    if (next.ContractLineItemId) {
      const line = await loadRaw(ctx, OBJECTS.ContractLineItem!, next.ContractLineItemId, { unscoped: true });
      if (line?.ProjectId !== next.ProjectId) throw invalid('That contract line belongs to a different project.');
    } else if (next.Source !== 'Manual adjustment') {
      throw invalid('Revenue needs a contract line unless it is a manual adjustment.');
    }
    next.Name ??= `${next.RevenueDate} ${next.Source}`;
  },
  async beforeDelete(ctx, row) {
    if (row.Status === 'Recognized') throw new OpsError('PERIOD_CLOSED', 'This revenue is recognized in a closed period.');
  },
});

/**
 * Rebuilds a line's scheduled revenue. Recognized rows (closed periods) are never touched: what remains of the
 * line's total is spread over the open months, so the schedule always sums to the line total.
 */
export async function regenerateSchedule(ctx: Ctx, line: Row): Promise<void> {
  if (!line.ProjectId) return; // no project yet; Project.afterSave will call back
  await ctx.db.execute(sql`update "project_revenue" set "is_deleted" = true, "deleted_date" = now(), "system_modstamp" = now()
    where "contract_line_item_id" = ${line.Id} and "source" = 'Schedule' and "status" = 'Scheduled' and not "is_deleted"`);
  if (line.RevenueSchedule === 'As delivered') return;
  const recognized = await rows<{ ym: string; amount: string }>(ctx.db, sql`select to_char("revenue_date", 'YYYY-MM') as ym, sum("amount") as amount
    from "project_revenue" where "contract_line_item_id" = ${line.Id} and "source" = 'Schedule' and "status" = 'Recognized' and not "is_deleted" group by 1`);
  const done = new Set(recognized.map((r) => r.ym));
  const remaining = line.TotalPrice - recognized.reduce((n, r) => n + Number(r.amount), 0);
  const all = line.RevenueSchedule === 'On set dates' ? [monthOf(line.StartDate)] : monthsBetween(line.StartDate, line.EndDate ?? line.StartDate);
  const months: string[] = [];
  for (const ym of all) if (!done.has(ym) && (await periodFor(ctx, monthStart(ym))).Status !== 'Closed') months.push(ym);
  if (!months.length) return;
  const amounts = spreadEven(remaining, months.length);
  const qty = spreadEven(line.Quantity, all.length);
  for (const [i, ym] of months.entries()) {
    const first = ym === monthOf(line.StartDate) ? line.StartDate : monthStart(ym);
    await create(ctx, 'ProjectRevenue', {
      Name: `${line.Name} ${ym}`, ProjectId: line.ProjectId, ContractLineItemId: line.Id, RevenueDate: first,
      Amount: amounts[i], Quantity: qty[all.indexOf(ym)], Source: 'Schedule', Status: 'Scheduled',
    }, { system: true });
  }
}

/** One call creates the signed agreement and its one project. */
export async function createContract(ctx: Ctx, input: {
  account: string; name: string; startDate: string; endDate?: string; billingModel?: string; status?: string; projectName?: string;
  lines?: { name: string; unit?: string; quantity: number; unitPrice: number; revenueSchedule?: string; startDate?: string; endDate?: string }[];
}) {
  need(ctx, 'contracts.manage');
  need(ctx, 'projects.manage');
  return withTx(ctx, async (tx) => {
    const account = await resolve(tx, 'Account', input.account);
    const term = input.endDate ? monthsBetween(input.startDate, input.endDate).length : null;
    const contract = await create(tx, 'Contract', {
      Name: input.name, AccountId: account.Id, StartDate: input.startDate, EndDate: input.endDate, ContractTerm: term,
      BillingModel: input.billingModel, Status: input.status ?? 'Active',
    });
    const project = await create(tx, 'Project', { Name: input.projectName ?? input.name, ContractId: contract.Id, Status: 'Active', PlannedStartDate: input.startDate, PlannedEndDate: input.endDate, Term: term });
    const lines: Row[] = [];
    for (const l of input.lines ?? []) lines.push(await addContractLine(tx, { contract: contract.Id, ...l }));
    return { contract, project, lines };
  });
}

export async function addContractLine(ctx: Ctx, input: { contract: string; name: string; unit?: string; quantity: number; unitPrice: number; revenueSchedule?: string; startDate?: string; endDate?: string }) {
  const contract = await resolve(ctx, 'Contract', input.contract);
  return create(ctx, 'ContractLineItem', {
    ContractId: contract.Id, Name: input.name, Unit: input.unit ?? 'Fixed', Quantity: input.quantity, UnitPrice: input.unitPrice,
    RevenueSchedule: input.revenueSchedule ?? 'Even over term', StartDate: input.startDate, EndDate: input.endDate,
  });
}

/** Records units delivered on a line. On an "As delivered" line it also earns the revenue for those units. */
export async function recordDelivery(ctx: Ctx, input: { line: string; quantity: number; date?: string; description?: string }) {
  need(ctx, 'contracts.manage');
  return withTx(ctx, async (tx) => {
    const line = await loadRaw(tx, OBJECTS.ContractLineItem!, input.line);
    if (!line) throw new OpsError('NOT_FOUND', `No contract line ${input.line}.`, 'Use get_contract_summary to list the lines and their Ids.');
    if (line.Unit === 'Hour') throw invalid('Hour lines count delivery from approved time entries.', 'Log time against this contract line instead.');
    if (!line.ProjectId) throw invalid('This contract has no project yet.');
    const date = input.date ?? today(tx);
    let revenue: Row | null = null;
    if (line.RevenueSchedule === 'As delivered') {
      revenue = await create(tx, 'ProjectRevenue', {
        Name: `${line.Name} delivered ${date}`, ProjectId: line.ProjectId, ContractLineItemId: line.Id, RevenueDate: date,
        Amount: lineTotal(input.quantity, line.UnitPrice), Quantity: input.quantity, Source: 'Delivery', Description: input.description,
      }, { system: true });
    } else {
      await openPeriodFor(tx, date, 'a delivery');
    }
    const updated = await update(tx, 'ContractLineItem', line.Id, { QuantityDelivered: line.QuantityDelivered + input.quantity }, { system: true });
    return { line: updated, revenue, quantityRemaining: updated.Quantity - updated.QuantityDelivered };
  });
}

// ── Profitability: open periods are calculated live on every read ──────────────────────────────────
export interface Financials {
  revenue: number | null; laborCost: number | null; expenseCost: number | null; totalCost: number | null;
  margin: number | null; marginPercent: number | null; minutes: number; billableMinutes: number; realizedRate: number | null;
}
const COUNTED = sql`("status" in ('Approved', 'Locked'))`;

/**
 * Revenue, cost and margin per project for a date range. Money fields the caller may not see come back null:
 * hidden by field, on every door.
 */
export async function projectFinancials(ctx: Ctx, opts: { from?: string; to?: string; projectIds?: string[]; /** The close: every project and every number, whoever is asking. */ system?: boolean } = {}) {
  if (!opts.system) need(ctx, 'projects.view', 'view projects');
  const from = opts.from ?? '1900-01-01';
  const to = opts.to ?? '2999-12-31';
  const { records: projects } = opts.system
    ? { records: await rows(ctx.db, sql`select "id" as "Id", "name" as "Name", "contract_id" as "ContractId", "account_id" as "AccountId", "status" as "Status" from "project" where not "is_deleted" order by "name"`) }
    : await query(ctx, 'Project', { fields: ['Name', 'ContractId', 'AccountId', 'Status', 'BudgetedMinutes'], limit: 500, orderBy: [{ field: 'Name' }], where: opts.projectIds ? [{ field: 'Id', op: 'in', value: opts.projectIds }] : [] });
  const range = (c: string) => sql`${sql.raw(`"${c}"`)} between ${from}::date and ${to}::date and not "is_deleted"`;
  const num = (rs: Row[], key = 'project_id') => new Map(rs.map((r) => [r[key] as string, r]));
  const [revRows, hourly, labor, expense] = await Promise.all([
    rows(ctx.db, sql`select "project_id", sum("amount") as amount from "project_revenue" where ${range('revenue_date')} group by 1`),
    // Hour lines sold "As delivered" earn as hours are approved; rounded once per line per month.
    rows(ctx.db, sql`select t."project_id", t."contract_line_item_id", to_char(t."work_date", 'YYYY-MM') as ym, sum(t."duration_minutes") as minutes, max(l."unit_price") as unit_price
      from "time_entry" t join "contract_line_item" l on l."id" = t."contract_line_item_id"
      where t."work_date" between ${from}::date and ${to}::date and not t."is_deleted" and t."status" in ('Approved', 'Locked')
        and l."unit" = 'Hour' and l."revenue_schedule" = 'As delivered' group by 1, 2, 3`),
    rows(ctx.db, sql`select "project_id", sum("cost_amount") as cost, sum("duration_minutes") as minutes,
      sum("duration_minutes") filter (where "is_billable") as billable from "time_entry" where ${range('work_date')} and ${COUNTED} group by 1`),
    rows(ctx.db, sql`select "project_id", sum("amount") as amount from "project_expense" where ${range('expense_date')} and ${COUNTED} group by 1`),
  ]);
  const rev = num(revRows), lab = num(labor), exp = num(expense);
  const hourlyBy = new Map<string, number>();
  for (const h of hourly) hourlyBy.set(h.project_id, (hourlyBy.get(h.project_id) ?? 0) + divRound(Number(h.minutes) * Number(h.unit_price), 60));
  const seeRev = opts.system || has(ctx, 'money.viewRevenue'), seeCost = opts.system || has(ctx, 'money.viewCost');
  const result = projects.map((p) => {
    const revenue = Number(rev.get(p.Id)?.amount ?? 0) + (hourlyBy.get(p.Id) ?? 0);
    const laborCost = Number(lab.get(p.Id)?.cost ?? 0), expenseCost = Number(exp.get(p.Id)?.amount ?? 0);
    const minutes = Number(lab.get(p.Id)?.minutes ?? 0);
    return { project: p, ...shape({ revenue, laborCost, expenseCost, minutes, billableMinutes: Number(lab.get(p.Id)?.billable ?? 0) }, seeRev, seeCost) };
  });
  const sum = (k: 'revenue' | 'laborCost' | 'expenseCost' | 'minutes' | 'billableMinutes') => result.reduce((n, r) => n + (r[k] ?? 0), 0);
  return {
    from: opts.from ?? null, to: opts.to ?? null, basis: 'Earned revenue on the contract schedule; not cash received.',
    projects: result,
    total: shape({ revenue: sum('revenue'), laborCost: sum('laborCost'), expenseCost: sum('expenseCost'), minutes: sum('minutes'), billableMinutes: sum('billableMinutes') }, seeRev, seeCost),
  };
}

export const shapeFinancials = (...a: Parameters<typeof shape>) => shape(...a);
function shape(v: { revenue: number; laborCost: number; expenseCost: number; minutes: number; billableMinutes: number }, seeRev: boolean, seeCost: boolean): Financials {
  const totalCost = v.laborCost + v.expenseCost;
  const margin = v.revenue - totalCost;
  return {
    revenue: seeRev ? v.revenue : null,
    laborCost: seeCost ? v.laborCost : null, expenseCost: seeCost ? v.expenseCost : null, totalCost: seeCost ? totalCost : null,
    // Margin reveals cost when revenue is known, so it needs both permissions.
    margin: seeRev && seeCost ? margin : null,
    marginPercent: seeRev && seeCost && v.revenue !== 0 ? Math.round((margin / v.revenue) * 1000) / 10 : null,
    minutes: v.minutes, billableMinutes: v.billableMinutes,
    realizedRate: seeRev && v.minutes > 0 ? divRound(v.revenue * 60, v.minutes) : null,
  };
}

export async function contractSummary(ctx: Ctx, ref: string) {
  const contract = await resolve(ctx, 'Contract', ref);
  const account = await get(ctx, 'Account', contract.AccountId);
  const { records: lines } = await query(ctx, 'ContractLineItem', { where: [{ field: 'ContractId', value: contract.Id }], orderBy: [{ field: 'LineNumber' }] });
  const projectId = await projectOfContract(ctx, contract.Id);
  // Hour lines count delivery from approved time; rolled up here, never typed in.
  const hours = await rows<{ id: string; minutes: string }>(ctx.db, sql`select "contract_line_item_id" as id, sum("duration_minutes") as minutes from "time_entry"
    where "contract_line_item_id" in (select "id" from "contract_line_item" where "contract_id" = ${contract.Id}) and not "is_deleted" and ${COUNTED} group by 1`);
  const hoursBy = new Map(hours.map((h) => [h.id, Number(h.minutes)]));
  const seeRev = has(ctx, 'money.viewRevenue');
  const schedule = seeRev && projectId
    ? await rows<{ ym: string; status: string; amount: string }>(ctx.db, sql`select to_char("revenue_date", 'YYYY-MM') as ym, "status", sum("amount") as amount
        from "project_revenue" where "project_id" = ${projectId} and not "is_deleted" group by 1, 2 order by 1`)
    : [];
  // "To date" stops at today: revenue scheduled for future months is not earned yet.
  const fin = projectId ? (await projectFinancials(ctx, { projectIds: [projectId], to: today(ctx) })).projects[0] : undefined;
  return {
    contract, account: { Id: account.Id, Name: account.Name }, projectId,
    lines: lines.map((l): Row => {
      const delivered = l.Unit === 'Hour' ? divRound((hoursBy.get(l.Id) ?? 0) * 100, 60) : l.QuantityDelivered;
      return { ...l, QuantityDelivered: delivered, QuantityRemaining: l.Quantity - delivered };
    }),
    totalContractValue: seeRev ? lines.reduce((n, l) => n + (l.TotalPrice ?? 0), 0) : null,
    schedule: schedule.map((s) => ({ month: s.ym, status: s.status, amount: Number(s.amount) })),
    scheduledRevenue: seeRev ? schedule.filter((s) => s.status === 'Scheduled').reduce((n, s) => n + Number(s.amount), 0) : null,
    recognizedRevenue: seeRev ? schedule.filter((s) => s.status === 'Recognized').reduce((n, s) => n + Number(s.amount), 0) : null,
    toDate: fin ? { revenue: fin.revenue, laborCost: fin.laborCost, expenseCost: fin.expenseCost, totalCost: fin.totalCost, margin: fin.margin, marginPercent: fin.marginPercent, minutes: fin.minutes, realizedRate: fin.realizedRate } : null,
  };
}

export async function projectSummary(ctx: Ctx, ref: string, month?: string) {
  const project = await resolve(ctx, 'Project', ref);
  const ym = month ?? monthOf(today(ctx));
  const [toDate, thisMonth, tasks] = await Promise.all([
    projectFinancials(ctx, { projectIds: [project.Id], to: today(ctx) }),
    projectFinancials(ctx, { projectIds: [project.Id], from: monthStart(ym), to: monthEnd(ym) }),
    query(ctx, 'ProjectTask', { where: [{ field: 'ProjectId', value: project.Id }], orderBy: [{ field: 'Rank' }, { field: 'CreatedDate' }], limit: 200 }),
  ]);
  const pick = (f: Awaited<ReturnType<typeof projectFinancials>>) => { const { project: _p, ...rest } = f.projects[0]!; void _p; return rest; };
  const full = await get(ctx, 'Project', project.Id);
  const td = pick(toDate);
  return {
    project: full, month: ym, toDate: td, thisMonth: pick(thisMonth),
    budgetBurnPercent: full.BudgetedCost && td.totalCost != null ? Math.round((td.totalCost / full.BudgetedCost) * 1000) / 10 : null,
    tasks: tasks.records,
  };
}

/** Total contract value per contract, for list screens. Needs the revenue permission. */
export async function contractValues(ctx: Ctx): Promise<Map<string, number> | null> {
  if (!has(ctx, 'money.viewRevenue') || !has(ctx, 'contracts.view')) return null;
  const found = await rows<{ id: string; total: string }>(ctx.db, sql`select "contract_id" as id, sum("total_price") as total from "contract_line_item" where not "is_deleted" group by 1`);
  return new Map(found.map((r) => [r.id, Number(r.total)]));
}
