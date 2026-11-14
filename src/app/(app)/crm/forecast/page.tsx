import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, EmptyState, PageHeader } from '@/components/ui';
import { fmtMoney } from '@/platform/money';
import { crm, has, today } from '@/services';
import { ownerNames, quarterRange } from './data';

export const metadata = { title: 'Forecast' };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export default async function ForecastPage({ searchParams }: { searchParams: Promise<{ from?: string; to?: string }> }) {
  const q = await searchParams;
  const ctx = await screenCtx();
  if (!has(ctx, 'crm.view')) notFound();
  if (!has(ctx, 'money.viewRevenue')) {
    return (
      <>
        <PageHeader title="Forecast" />
        <Card><EmptyState title="You do not have permission to view the forecast">The forecast shows deal amounts. Ask a user who manages permissions to grant revenue access.</EmptyState></Card>
      </>
    );
  }
  const dflt = quarterRange(today(ctx));
  const from = q.from && DATE.test(q.from) ? q.from : dflt.from;
  const to = q.to && DATE.test(q.to) ? q.to : dflt.to;
  const bad = from > to;
  const rows = bad ? [] : (await crm.forecast.forecast(ctx, { from, to })).rows;
  const owners = await ownerNames(ctx, [...new Set(rows.map((r) => r.ownerId))]);
  // Month periods in order; the 'No close date' row last.
  const periods = [...new Set(rows.map((r) => r.period))].sort((a, b) => (a === crm.forecast.NO_CLOSE_DATE ? 1 : b === crm.forecast.NO_CLOSE_DATE ? -1 : a < b ? -1 : a > b ? 1 : 0));
  const ownerIds = [...new Set(rows.map((r) => r.ownerId))].sort((a, b) => (owners[a] ?? a).localeCompare(owners[b] ?? b));
  const cell = (o: string, p: string) => rows.find((r) => r.ownerId === o && r.period === p);
  const sum = (f: (r: (typeof rows)[number]) => number, list = rows) => list.reduce((n, r) => n + f(r), 0);

  return (
    <>
      <PageHeader title="Forecast" lead="Deals by owner and the month they are expected to close. Weighted is the amount times the stage probability." />
      <form className="mb-6 flex flex-wrap items-end gap-3" method="get">
        <div><label className="label" htmlFor="fc-from">From</label><input id="fc-from" name="from" type="date" className="field" defaultValue={from} required /></div>
        <div><label className="label" htmlFor="fc-to">To</label><input id="fc-to" name="to" type="date" className="field" defaultValue={to} required /></div>
        <button type="submit" className="inline-flex h-10 items-center rounded-md border border-rule bg-surface px-4 text-[15px] font-semibold text-ink shadow-card hover:border-ink/40">Show</button>
      </form>
      {bad && <p className="mb-4 text-[15px] text-signal">The from date is after the to date.</p>}
      <Card className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr>
              <th className="th">Owner</th>
              {periods.map((p) => <th key={p} className="th text-right">{p}</th>)}
              <th className="th text-right">Total</th>
            </tr>
          </thead>
          <tbody>
            {ownerIds.length === 0 && <tr><td colSpan={periods.length + 2} className="td text-ink-soft">No deals close in this range.</td></tr>}
            {ownerIds.map((o) => {
              const mine = rows.filter((r) => r.ownerId === o);
              return (
                <tr key={o} className="row align-top">
                  <td className="td font-semibold">{owners[o] ?? 'Unknown owner'}</td>
                  {periods.map((p) => {
                    const c = cell(o, p);
                    return (
                      <td key={p} className="td num text-right">
                        {c ? (<><div>{fmtMoney(c.weighted, true)}</div><div className="text-[12px] text-ink-soft">{fmtMoney(c.commit + c.closed, true)} commit + closed · {c.count} {c.count === 1 ? 'deal' : 'deals'}</div></>) : <span className="text-ink-soft">—</span>}
                      </td>
                    );
                  })}
                  <td className="td num text-right font-semibold">{fmtMoney(sum((r) => r.weighted, mine), true)}</td>
                </tr>
              );
            })}
          </tbody>
          {ownerIds.length > 0 && (
            <tfoot>
              <tr className="border-t border-rule">
                <td className="td font-semibold">Total weighted</td>
                {periods.map((p) => <td key={p} className="td num text-right font-semibold">{fmtMoney(sum((r) => r.weighted, rows.filter((r) => r.period === p)), true)}</td>)}
                <td className="td num text-right font-semibold">{fmtMoney(sum((r) => r.weighted), true)}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </Card>
    </>
  );
}
