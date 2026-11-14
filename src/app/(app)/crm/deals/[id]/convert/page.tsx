import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, EmptyState, PageHeader, RecordLink } from '@/components/ui';
import { fmtMoney, fmtQty } from '@/platform/money';
import { crm, has, OpsError, records } from '@/services';
import { ConvertForm } from './convert-form';

const missing = (e: unknown): never => { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; };

/** Preview of a deal's conversion to a contract, with a start date and a confirm button. */
export default async function ConvertDealPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await screenCtx();
  const [deal, preview] = await Promise.all([records.get(ctx, 'Deal', id).catch(missing), crm.convert.previewConversion(ctx, { deal: id }).catch(missing)]);
  const converted = deal.ConvertedContractId as string | null | undefined;
  const mayConvert = has(ctx, 'crm.manageDeals') && has(ctx, 'contracts.manage') && has(ctx, 'projects.manage');
  const blocked = deal.Status !== 'Won' || !deal.AccountId || preview.lines.length === 0 || preview.lines.some((l) => l.UnitPrice === undefined);
  const defaultStart = preview.lines.map((l) => l.StartDate as string | null).filter((d): d is string => !!d).sort()[0] ?? (deal.CloseDate as string);
  const priced = preview.lines.every((l) => l.TotalPrice !== undefined);
  const total = priced ? preview.lines.reduce((n, l) => n + Number(l.TotalPrice ?? 0), 0) : null;

  return (
    <>
      <PageHeader eyebrow={<RecordLink href={`/crm/deals/${id}`}>{deal.Name as string}</RecordLink>} title="Convert to contract" lead={preview.summary} />

      {preview.warnings.length > 0 && (
        <Card className="mb-6 border-gold p-5" role="status">
          <h2 className="mb-2 text-[15px] font-semibold text-ink">Check before converting</h2>
          <ul className="list-disc space-y-1 pl-5 text-[15px] text-ink-soft">
            {preview.warnings.map((w) => <li key={w}>{w}</li>)}
          </ul>
        </Card>
      )}

      <section aria-labelledby="h-lines" className="mb-6">
        <h2 id="h-lines" className="mb-3 text-[19px] text-ink">Contract lines</h2>
        <Card className="overflow-hidden">
          {preview.lines.length === 0 ? <EmptyState title="No lines to copy">Add deal lines, or accept a quote with lines.</EmptyState> : (
            <div className="overflow-x-auto">
              <table className="w-full text-[15px]">
                <thead className="border-b border-rule text-left text-[13px] text-ink-soft">
                  <tr>
                    <th className="px-4 py-2 font-semibold">Line</th>
                    <th className="px-4 py-2 font-semibold max-md:hidden">Schedule</th>
                    <th className="px-4 py-2 text-right font-semibold">Qty</th>
                    {priced && <th className="px-4 py-2 text-right font-semibold max-md:hidden">Unit price</th>}
                    {priced && <th className="px-4 py-2 text-right font-semibold">Total</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-rule-soft">
                  {preview.lines.map((l) => (
                    <tr key={l.Id as string}>
                      <td className="px-4 py-2 text-ink">
                        {l.Name as string}
                        <div className="num text-[13px] text-ink-soft">{[l.StartDate, l.EndDate].filter(Boolean).join(' to ') || 'Contract dates'}</div>
                      </td>
                      <td className="px-4 py-2 text-ink-soft max-md:hidden">{l.RevenueSchedule as string}</td>
                      <td className="num px-4 py-2 text-right">{fmtQty(l.Quantity as number)} {l.Unit as string}</td>
                      {priced && <td className="num px-4 py-2 text-right max-md:hidden">{fmtMoney(l.UnitPrice as number)}</td>}
                      {priced && <td className="num px-4 py-2 text-right">{fmtMoney(l.TotalPrice as number)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
              {total != null && (
                <div className="flex justify-between border-t border-rule px-4 py-2 font-semibold text-ink"><span>Total</span><span className="num">{fmtMoney(total)}</span></div>
              )}
            </div>
          )}
        </Card>
      </section>

      {converted ? (
        <Card className="p-5"><p className="text-[15px] text-ink">This deal is already converted. <RecordLink href={`/contracts/${converted}`}>Open the contract</RecordLink></p></Card>
      ) : mayConvert ? (
        <Card className="p-5">
          <p className="mb-4 text-[15px] text-ink-soft">Creates the contract, its project and revenue schedule in one step, and links the contract to this deal. The deal then stays in its Won stage.</p>
          <ConvertForm deal={id} defaultStart={defaultStart} disabled={blocked} />
        </Card>
      ) : null}
    </>
  );
}
