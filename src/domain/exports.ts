/** CSV exports of the monthly report, time and expenses. Each needs close.export, hides money the caller may not see, and is audited as Export. */
import { has, need, type Ctx } from '../platform/context';
import { invalid } from '../platform/errors';
import { OBJECTS } from '../platform/objects';
import { audit } from '../platform/records';
import { periodReport } from './close';
import { listExpenses } from './expenses';
import { listTime } from './time';

const MAX_DAYS = 366;
const TIME_LIMIT = 500;

/** One CSV cell: text a spreadsheet would run as a formula gets a leading ', and cells with commas, quotes or line breaks are quoted. */
function cell(v: unknown): string {
  if (v == null) return '';
  let s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV text with CRLF line ends. Text cells that look like formulas are neutralised; numbers stay numbers. */
export function toCsv(headers: string[], rows: unknown[][]): string {
  return [headers, ...rows].map((r) => r.map(cell).join(',') + '\r\n').join('');
}

// Numbers, not strings: a negative amount stays a number in the spreadsheet instead of being escaped as a formula.
const dollars = (cents: unknown): number | null => (cents == null ? null : Math.round(Number(cents)) / 100);
const hours = (minutes: unknown): number => Math.round((Number(minutes ?? 0) / 60) * 100) / 100;
const isDate = (s: string): boolean => {
  const t = Date.parse(`${s}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
};

/** Month report as CSV, one row per project plus a total. Needs close.export (and close.viewReports to read the report). */
export async function periodReportCsv(ctx: Ctx, ym: string): Promise<{ filename: string; csv: string }> {
  need(ctx, 'close.export', 'export financial data');
  const r = await periodReport(ctx, ym);
  const rev = has(ctx, 'money.viewRevenue'), cost = has(ctx, 'money.viewCost');
  const headers = ['Project', 'Hours', 'Billable hours', ...(rev ? ['Revenue'] : []), ...(cost ? ['Labor cost', 'Expense cost', 'Total cost'] : []),
    ...(rev && cost ? ['Margin', 'Margin %'] : []), ...(rev ? ['Realized rate per hour'] : [])];
  const line = (name: string, f: (typeof r.projects)[number] | typeof r.total) => [
    name, hours(f.minutes), hours(f.billableMinutes), ...(rev ? [dollars(f.revenue)] : []),
    ...(cost ? [dollars(f.laborCost), dollars(f.expenseCost), dollars(f.totalCost)] : []),
    ...(rev && cost ? [dollars(f.margin), f.marginPercent ?? ''] : []), ...(rev ? [dollars(f.realizedRate)] : []),
  ];
  const csv = toCsv(headers, [...r.projects.map((p) => line(p.Name, p)), line('Total', r.total)]);
  await audit(ctx, 'Export', OBJECTS.FinancialPeriod!, `period:${ym}`, `Report ${ym}`, null, { Rows: r.projects.length, Period: ym });
  return { filename: `ops-report-${ym}.csv`, csv };
}

/** Time entries in a date range as CSV (everyone's with time.viewAll, otherwise the caller's own). Refuses ranges over 366 days or 500 rows. */
export async function timeEntriesCsv(ctx: Ctx, opts: { from: string; to: string; user?: string; project?: string }): Promise<{ filename: string; csv: string }> {
  need(ctx, 'close.export', 'export financial data');
  if (!isDate(opts.from) || !isDate(opts.to)) throw invalid('The dates must be real days written as YYYY-MM-DD.', 'For example from=2026-11-01&to=2026-11-30.');
  const days = (Date.parse(opts.to) - Date.parse(opts.from)) / 86_400_000;
  if (days < 0) throw invalid('The start date is after the end date.', 'Swap the two dates.');
  if (days > MAX_DAYS) throw invalid('That range is longer than a year.', 'Export one year or less at a time.');
  const cost = has(ctx, 'money.viewCost');
  const t = await listTime(ctx, { from: opts.from, to: opts.to, user: opts.user ?? (has(ctx, 'time.viewAll') ? 'all' : undefined), project: opts.project });
  if (t.entries.length >= TIME_LIMIT) throw invalid(`That range has ${TIME_LIMIT} or more time entries, more than one export holds.`, 'Choose a shorter range and export again.');
  const headers = ['Date', 'Person', 'Project', 'Task', 'Category', 'Hours', 'Billable', 'Status', 'Description', ...(cost ? ['Cost rate per hour', 'Cost'] : [])];
  const rows = t.entries.map((e) => [
    e.WorkDate, e.UserName, e.ProjectName, e.TaskName, e.CategoryName, hours(e.DurationMinutes), e.IsBillable ? 'Yes' : 'No', e.Status, e.Description,
    ...(cost ? [dollars(e.CostRateSnapshot), dollars(e.CostAmount)] : []),
  ]);
  const csv = toCsv(headers, rows);
  await audit(ctx, 'Export', OBJECTS.TimeEntry!, `time:${opts.from}..${opts.to}`, `Time ${opts.from} to ${opts.to}`, null, { Rows: rows.length, From: opts.from, To: opts.to });
  return { filename: `ops-time-${opts.from}-to-${opts.to}.csv`, csv };
}

/** One month of expenses as CSV. The amount column appears only with money.viewCost. Refuses a month too big for one page. */
export async function expensesCsv(ctx: Ctx, month: string): Promise<{ filename: string; csv: string }> {
  need(ctx, 'close.export', 'export financial data');
  const cost = has(ctx, 'money.viewCost');
  const m = await listExpenses(ctx, { month });
  if (m.truncated) throw invalid('That month has more expenses than one export holds.', 'Narrow the expenses in the app, or ask for a split export.');
  const headers = ['Date', 'Project', 'Category', 'Vendor', 'Description', 'Billable', 'Status', ...(cost ? ['Amount'] : [])];
  const rows = m.rows.map((e) => [e.ExpenseDate, e.ProjectName, e.Category, e.Vendor, e.Description, e.IsBillable ? 'Yes' : 'No', e.Status, ...(cost ? [dollars(e.Amount)] : [])]);
  const csv = toCsv(headers, rows);
  await audit(ctx, 'Export', OBJECTS.ProjectExpense!, `expenses:${month}`, `Expenses ${month}`, null, { Rows: rows.length, Period: month });
  return { filename: `ops-expenses-${month}.csv`, csv };
}
