import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { fmtMoney, fmtQty } from '@/platform/money';
import { crm, OpsError, records } from '@/services';

const missing = (e: unknown) => { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; };

/** A print-styled proposal for one quote: use the browser's "Save as PDF". Amounts show only to callers who may see revenue. */
export default async function QuotePrintPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await screenCtx();
  const raw = await crm.scope.loadParent(ctx, 'Quote', id, 'read').catch(missing);
  const dealId = raw.DealId as string;
  const [related, deal] = await Promise.all([crm.quotes.dealRelated(ctx, dealId).catch(missing), records.get(ctx, 'Deal', dealId).catch(missing)]);
  const quote = related.quotes.find((q) => q.Id === id);
  if (!quote) notFound();
  const account = deal.AccountId ? await records.get(ctx, 'Account', deal.AccountId as string).catch(() => null) : null;
  const priced = quote.TotalAmount !== undefined;

  return (
    <main className="mx-auto max-w-3xl bg-surface p-8 text-ink print:max-w-none print:p-0 print:text-black">
      <header className="mb-8 flex items-start justify-between gap-6 border-b border-rule pb-6 print:border-black">
        <div>
          <p className="text-[13px] uppercase tracking-wide text-ink-soft print:text-black">Proposal</p>
          <h1 className="text-[28px] leading-tight">{quote.Name as string}</h1>
          <p className="num mt-1 text-[14px] text-ink-soft print:text-black">{quote.QuoteNumber as string} · {quote.Status as string}{quote.ExpiresOn ? ` · valid until ${quote.ExpiresOn}` : ''}</p>
        </div>
        <p className="max-w-[14rem] text-right text-[13px] text-ink-soft print:hidden">Use the browser Print command and choose Save as PDF.</p>
      </header>

      <section className="mb-8 grid grid-cols-2 gap-6 text-[15px]">
        <div>
          <h2 className="mb-1 text-[13px] uppercase tracking-wide text-ink-soft print:text-black">Prepared for</h2>
          <p>{(account?.Name as string | undefined) ?? '—'}</p>
          {account && (account.BillingCity || account.BillingState) && <p className="text-ink-soft print:text-black">{[account.BillingCity, account.BillingState].filter(Boolean).join(', ')}</p>}
        </div>
        <div>
          <h2 className="mb-1 text-[13px] uppercase tracking-wide text-ink-soft print:text-black">Opportunity</h2>
          <p>{deal.Name as string}</p>
          {quote.AcceptedDate ? <p className="text-ink-soft print:text-black">Accepted {quote.AcceptedDate as string}</p> : null}
        </div>
      </section>

      <div className="overflow-x-auto">
      <table className="w-full border-collapse text-[14px]">
        <thead>
          <tr className="border-b border-rule text-left print:border-black">
            <th className="py-2 pr-3">#</th><th className="py-2 pr-3">Item</th><th className="py-2 pr-3">Unit</th>
            <th className="num py-2 pr-3 text-right">Qty</th>{priced && <><th className="num py-2 pr-3 text-right">Unit price</th><th className="num py-2 text-right">Total</th></>}
          </tr>
        </thead>
        <tbody>
          {quote.lines.map((l) => (
            <tr key={l.Id as string} className="break-inside-avoid border-b border-rule-soft print:border-gray-400">
              <td className="num py-2 pr-3">{l.LineNumber as number}</td>
              <td className="py-2 pr-3">{l.Name as string}{l.StartDate ? <span className="block text-[12px] text-ink-soft print:text-black">{l.StartDate as string}{l.EndDate ? ` to ${l.EndDate}` : ''}</span> : null}</td>
              <td className="py-2 pr-3">{l.Unit as string}</td>
              <td className="num py-2 pr-3 text-right">{fmtQty(l.Quantity as number)}</td>
              {priced && <><td className="num py-2 pr-3 text-right">{fmtMoney(l.UnitPrice as number)}</td><td className="num py-2 text-right">{fmtMoney(l.TotalPrice as number)}</td></>}
            </tr>
          ))}
        </tbody>
        {priced && (
          <tfoot>
            <tr><td colSpan={5} className="py-3 pr-3 text-right font-semibold">Total</td><td className="num py-3 text-right text-[16px] font-semibold">{fmtMoney(quote.TotalAmount as number)}</td></tr>
          </tfoot>
        )}
      </table>
      </div>

      {quote.Terms ? (
        <section className="mt-8 break-inside-avoid">
          <h2 className="mb-1 text-[13px] uppercase tracking-wide text-ink-soft print:text-black">Terms</h2>
          <p className="whitespace-pre-wrap text-[14px]">{quote.Terms as string}</p>
        </section>
      ) : null}
    </main>
  );
}
