import { ChevronLeft, ChevronRight, Lock } from 'lucide-react';
import Link from 'next/link';
import { screenCtx } from '@/auth/session';
import { RecordForm, type FormField } from '@/components/record-form';
import { ExportLink } from '@/components/export-link';
import { Card, EmptyState, PageHeader, RecordLink, StatusBadge } from '@/components/ui';
import { fmtMoney } from '@/platform/money';
import { expenses, has, records, today } from '@/services';

export const metadata = { title: 'Expenses' };

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const shiftMonth = (m: string, n: number) => {
  const d = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + n, 1));
  return d.toISOString().slice(0, 7);
};
const monthLabel = (m: string) => new Date(`${m}-01T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });
const navBtn = 'flex size-10 items-center justify-center rounded-md border border-rule bg-surface shadow-card hover:border-ink/40';

export default async function ExpensesPage({ searchParams }: { searchParams: Promise<{ month?: string }> }) {
  const sp = await searchParams;
  const ctx = await screenCtx();
  const month = sp.month && MONTH.test(sp.month) ? sp.month : undefined;
  const [data, projects, categories] = await Promise.all([
    expenses.listExpenses(ctx, { month }),
    records.query(ctx, 'Project', { fields: ['Name'], where: [{ field: 'Status', value: 'Active' }], orderBy: [{ field: 'Name' }], limit: 500 }),
    records.query(ctx, 'PicklistValue', { fields: ['Name'], where: [{ field: 'ObjectName', value: 'ProjectExpense' }, { field: 'FieldName', value: 'Category' }], orderBy: [{ field: 'SortOrder' }] }),
  ]);
  const { canSeeAmount, closed } = data;
  const canManage = has(ctx, 'money.manageExpenses');
  const thisMonth = today(ctx).slice(0, 7);

  const fieldsFor = (r?: (typeof data.rows)[number]): FormField[] => [
    { name: 'ProjectId', label: 'Project', type: 'select', required: true, default: r ? String(r.ProjectId) : undefined, options: projects.records.map((p) => ({ value: p.Id, label: p.Name })) },
    { name: 'ExpenseDate', label: 'Date', type: 'date', required: true, default: r ? String(r.ExpenseDate).slice(0, 10) : today(ctx), half: true },
    ...(canSeeAmount ? [{ name: 'Amount', label: 'Amount', type: 'money' as const, required: true, default: r ? (Number(r.Amount ?? 0) / 100).toFixed(2) : undefined, half: true }] : []),
    { name: 'Vendor', label: 'Vendor', default: r?.Vendor ?? undefined, half: true },
    { name: 'Category', label: 'Category', type: 'select', default: r?.Category ?? undefined, options: categories.records.map((c) => ({ value: c.Name, label: c.Name })), half: true },
    { name: 'IsBillable', label: 'Billable to the client', type: 'bool', required: true, default: String(r?.IsBillable ?? false), options: [{ value: 'false', label: 'Not billable' }, { value: 'true', label: 'Billable' }] },
    { name: 'ReceiptUrl', label: 'Receipt link', type: 'url', default: r?.ReceiptUrl ?? undefined },
    { name: 'Description', label: 'Description', type: 'textarea', default: r?.Description ?? undefined },
  ];

  const summary = (title: string, list: typeof data.byProject, label: string) => (
    <Card className="overflow-hidden">
      <h2 className="px-4 pt-4 font-display text-[18px] font-extrabold text-ink">{title}</h2>
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead><tr><th className="th">{label}</th><th className="th text-right">Expenses</th>{canSeeAmount && <th className="th text-right">Amount</th>}</tr></thead>
          <tbody>
            {list.length === 0 && <tr className="row"><td className="td text-ink-soft" colSpan={canSeeAmount ? 3 : 2}>Nothing this month.</td></tr>}
            {list.map((t) => (
              <tr key={t.key} className="row">
                <td className="td">{t.name}</td>
                <td className="td num text-right">{t.count}</td>
                {canSeeAmount && <td className="td num text-right">{fmtMoney(t.amount)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );

  return (
    <>
      <PageHeader title="Expenses"
        lead={<>Project expenses for {monthLabel(data.month)}.{canSeeAmount && <> Total <strong className="num text-ink">{fmtMoney(data.total)}</strong>{data.truncated ? ' for the first 500 shown' : ''}.</>}{data.truncated && <> This month has more than 500 expenses, so the list and totals are incomplete.</>}</>}
        actions={(
          <div className="flex items-center gap-2">
            <Link href={`/expenses?month=${shiftMonth(data.month, -1)}`} aria-label="Previous month" className={navBtn}><ChevronLeft className="size-5" aria-hidden /></Link>
            <Link href="/expenses" className="flex h-10 items-center rounded-md border border-rule bg-surface px-3 text-[15px] font-semibold text-ink shadow-card hover:border-ink/40" aria-current={data.month === thisMonth ? 'date' : undefined}>This month</Link>
            <Link href={`/expenses?month=${shiftMonth(data.month, 1)}`} aria-label="Next month" className={navBtn}><ChevronRight className="size-5" aria-hidden /></Link>
            {has(ctx, 'close.export') && <ExportLink href={`/api/export/expenses?month=${data.month}`} label="Export month (CSV)" />}
            {/* A new expense needs an amount, so only people who can see amounts can add one. */}
            {canManage && canSeeAmount && !closed && (
              <RecordForm kind="record" object="ProjectExpense" fixed={{ UserId: ctx.actor.userId }} title="New expense" trigger="New expense" fields={fieldsFor()} />
            )}
          </div>
        )} />
      {closed && <p className="mb-4 flex items-center gap-2 text-[15px] text-ink-soft"><Lock className="size-4" aria-hidden /> This month is closed. Expenses are read-only.</p>}
      <Card className="overflow-hidden">
        {data.rows.length === 0 ? <EmptyState title="No expenses this month" /> : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr>
                  <th className="th">Date</th><th className="th">Project</th><th className="th">Vendor</th><th className="th">Category</th>
                  {canSeeAmount && <th className="th text-right">Amount</th>}
                  <th className="th">Billable</th><th className="th">Receipt</th><th className="th">Status</th><th className="th">Edit</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={r.Id} className="row">
                    <td className="td num">{String(r.ExpenseDate).slice(0, 10)}</td>
                    <td className="td"><RecordLink href={`/projects/${r.ProjectId}`}>{r.ProjectName ?? 'Unknown project'}</RecordLink></td>
                    <td className="td text-ink-soft">{r.Vendor ?? '—'}</td>
                    <td className="td text-ink-soft">{r.Category ?? '—'}</td>
                    {canSeeAmount && <td className="td num text-right">{fmtMoney(Number(r.Amount ?? 0))}</td>}
                    <td className="td text-ink-soft">{r.IsBillable ? 'Billable' : 'Not billable'}</td>
                    <td className="td">{r.ReceiptUrl ? <a href={r.ReceiptUrl} target="_blank" rel="noreferrer" className="font-semibold text-ink underline">Receipt</a> : <span className="text-ink-soft">—</span>}</td>
                    <td className="td"><StatusBadge status={r.Status} /></td>
                    <td className="td">
                      {r.locked ? <Lock className="size-4 text-ink-soft" aria-label="Locked by a closed period" />
                        : canManage ? <RecordForm kind="update" object="ProjectExpense" id={r.Id} variant="secondary" trigger="Edit" title="Edit expense" fields={fieldsFor(r)} />
                        : <span className="text-ink-soft">—</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {!canSeeAmount && <p className="mt-6 text-[15px] text-ink-soft">Amounts are hidden: you do not have View cost and margin.</p>}
      <div className="mt-6 grid gap-6 md:grid-cols-2">
        {summary('By project', data.byProject, 'Project')}
        {summary('By category', data.byCategory, 'Category')}
      </div>
    </>
  );
}
