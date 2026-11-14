import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { RecordForm } from '@/components/record-form';
import { Card, EmptyState, Meter, PageHeader, RecordLink, Stat, StatusBadge } from '@/components/ui';
import { fmtMoney, fmtQty } from '@/platform/money';
import { contracts, has, OpsError, records, today } from '@/services';
import { ContractStatus } from './contract-status';

export default async function ContractPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await screenCtx();
  const s = await contracts.contractSummary(ctx, id).catch((e) => { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; });
  const c = s.contract;
  const units = await records.query(ctx, 'PicklistValue', { fields: ['Name'], where: [{ field: 'ObjectName', value: 'ContractLineItem' }, { field: 'FieldName', value: 'Unit' }], orderBy: [{ field: 'SortOrder' }] });
  const canManage = has(ctx, 'contracts.manage');
  const seeRev = s.totalContractValue != null;
  const peak = Math.max(1, ...s.schedule.map((m) => m.amount));
  const months = [...new Set(s.schedule.map((m) => m.month))];
  return (
    <>
      <PageHeader eyebrow={<>{c.ContractNumber} · <RecordLink href={`/accounts/${s.account.Id}`}>{s.account.Name}</RecordLink></>} title={c.Name}
        lead={<>{c.BillingModel ?? 'Contract'}, {c.StartDate}{c.EndDate ? ` to ${c.EndDate}` : ''}. {s.projectId && <RecordLink href={`/projects/${s.projectId}`}>Open its project</RecordLink>}</>}
        actions={canManage ? <ContractStatus id={c.Id} status={c.Status} /> : <StatusBadge status={c.Status} />} />

      {seeRev && (
        <Card className="mb-8 grid grid-cols-2 divide-rule-soft max-md:divide-y md:grid-cols-4 md:divide-x">
          <Stat label="Contract value" value={fmtMoney(s.totalContractValue, true)} sub={`${s.lines.length} ${s.lines.length === 1 ? 'line' : 'lines'}`} />
          <Stat label="Scheduled" value={fmtMoney(s.scheduledRevenue, true)} sub="Open and future months" />
          <Stat label="Recognized" value={fmtMoney(s.recognizedRevenue, true)} sub="Closed months" />
          {s.toDate?.margin != null && <Stat label="Margin to date" value={s.toDate.marginPercent != null ? `${s.toDate.marginPercent}%` : '—'} sub={`${fmtMoney(s.toDate.totalCost, true)} cost`} tone={s.toDate.margin < 0 ? 'negative' : undefined} />}
        </Card>
      )}

      <section aria-labelledby="h-lines" className="mb-8">
        <div className="mb-3 flex items-center justify-between">
          <h2 id="h-lines" className="text-[19px] text-ink">Lines</h2>
          {canManage && <RecordForm kind="line" contract={c.Id} title="Add a line" lead="Amount is quantity times unit price. Saving the line builds its revenue schedule." trigger="Add line" variant="secondary" fields={[
            { name: 'name', label: 'What is being sold', required: true },
            { name: 'unit', label: 'Unit', type: 'select', required: true, default: 'Fixed', options: units.records.map((u) => ({ value: u.Name, label: u.Name })), half: true },
            { name: 'revenueSchedule', label: 'Revenue schedule', type: 'select', required: true, default: 'Even over term', options: ['Even over term', 'On set dates', 'As delivered'].map((v) => ({ value: v, label: v })), half: true },
            { name: 'quantity', label: 'Quantity', type: 'quantity', required: true, default: '1', half: true },
            { name: 'unitPrice', label: 'Unit price', type: 'money', required: true, half: true },
            { name: 'startDate', label: 'Service start', type: 'date', default: c.StartDate, half: true },
            { name: 'endDate', label: 'Service end', type: 'date', default: c.EndDate ?? undefined, half: true },
          ]} />}
        </div>
        <Card className="overflow-hidden">
          {s.lines.length === 0 ? <EmptyState title="No lines yet">Add the priced commitments in this agreement: a retainer, a fixed fee, workshops, hours.</EmptyState> : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead><tr><th className="th">Line</th><th className="th">Schedule</th><th className="th text-right">Quantity</th>{seeRev && <><th className="th text-right">Unit price</th><th className="th text-right">Amount</th></>}<th className="th">Delivered</th><th className="th" /></tr></thead>
                <tbody>
                  {s.lines.map((l) => (
                    <tr key={l.Id} className="row">
                      <td className="td font-semibold">{l.Name}</td>
                      <td className="td text-ink-soft">{l.RevenueSchedule}</td>
                      <td className="td num text-right">{fmtQty(l.Quantity)} <span className="text-ink-soft">{String(l.Unit).toLowerCase()}</span></td>
                      {seeRev && <><td className="td num text-right">{fmtMoney(l.UnitPrice)}</td><td className="td num text-right font-semibold">{fmtMoney(l.TotalPrice)}</td></>}
                      <td className="td"><div className="num text-[14px]">{fmtQty(l.QuantityDelivered)} of {fmtQty(l.Quantity)}</div><Meter value={l.QuantityDelivered} max={l.Quantity} label={`${l.Name} delivered`} /></td>
                      <td className="td text-right">{canManage && l.Unit !== 'Hour' && <RecordForm kind="delivery" line={l.Id} title={`Record delivery: ${l.Name}`} lead={l.RevenueSchedule === 'As delivered' ? 'This earns the revenue for the units delivered.' : 'This updates the quantity delivered. Revenue follows the schedule.'} trigger="Record delivery" variant="secondary" fields={[
                        { name: 'quantity', label: `Units delivered (${String(l.Unit).toLowerCase()})`, type: 'quantity', required: true, default: '1', half: true },
                        { name: 'date', label: 'Date', type: 'date', required: true, default: today(ctx), half: true },
                        { name: 'description', label: 'Note' },
                      ]} />}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </section>

      {seeRev && months.length > 0 && (
        <section aria-labelledby="h-schedule">
          <h2 id="h-schedule" className="mb-3 text-[19px] text-ink">Revenue by month</h2>
          <Card className="p-5">
            <ol className="space-y-2.5">
              {months.map((m) => {
                const amount = s.schedule.filter((x) => x.month === m).reduce((n, x) => n + x.amount, 0);
                const recognized = s.schedule.some((x) => x.month === m && x.status === 'Recognized');
                return (
                  <li key={m} className="grid grid-cols-[5.5rem_1fr_7rem_6.5rem] items-center gap-3 text-[14px]">
                    <span className="num font-semibold">{new Date(`${m}-15T00:00:00Z`).toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })}</span>
                    <div className="h-2.5 overflow-hidden rounded-full bg-cloud-deep"><div className={`h-full rounded-full ${recognized ? 'bg-navy' : 'bg-navy/45'}`} style={{ width: `${(amount / peak) * 100}%` }} /></div>
                    <span className="num text-right font-semibold">{fmtMoney(amount, true)}</span>
                    <span className="text-ink-soft">{recognized ? 'Recognized' : 'Scheduled'}</span>
                  </li>
                );
              })}
            </ol>
          </Card>
        </section>
      )}
    </>
  );
}
