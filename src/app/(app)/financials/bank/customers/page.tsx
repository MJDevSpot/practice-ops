import Link from 'next/link';
import { screenCtx } from '@/auth/session';
import { MapCustomerControl } from '@/components/receivables';
import { Card, EmptyState, PageHeader } from '@/components/ui';
import { has, invoices } from '@/services';

export const metadata = { title: 'Mercury customers' };

export default async function Page() {
  const ctx = await screenCtx();
  if (!has(ctx, 'bank.view')) {
    return <><PageHeader title="Mercury customers" /><Card><EmptyState title="You do not have access to bank transactions">Ask someone who manages users for the “View bank transactions” permission.</EmptyState></Card></>;
  }
  const { customers, accounts } = await invoices.listMercuryCustomers(ctx);
  const canMatch = has(ctx, 'bank.match');

  return (
    <>
      <PageHeader eyebrow={<Link href="/financials/bank" className="hover:underline">Bank</Link>} title="Mercury customers"
        lead="Each Mercury customer is mapped to an account once, and a person confirms it. After that, an invoice links to that account’s contract on its own, but only when exactly one contract is in force on the invoice date." />
      <Card className="overflow-hidden">
        {customers.length === 0 ? <EmptyState title="No Mercury customers yet">Customers appear here after Mercury invoices sync.</EmptyState> : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead><tr><th className="th">Customer</th><th className="th text-right">Invoices</th><th className="th text-right">Unlinked</th><th className="th">Account</th></tr></thead>
              <tbody>
                {customers.map((c) => (
                  <tr key={c.Id} className="row">
                    <td className="td">
                      <div className="font-semibold">{c.Name}{c.RemovedInMercury && <span className="ml-2 rounded-md border border-rule px-1.5 py-0.5 text-[12px] font-normal text-ink-soft">Removed in Mercury</span>}</div>
                      {c.Email && <div className="text-[13px] text-ink-soft">{c.Email}</div>}
                    </td>
                    <td className="td num text-right">{c.Invoices}</td>
                    <td className={`td num text-right ${c.Unlinked > 0 ? 'font-semibold text-signal' : 'text-ink-soft'}`}>{c.Unlinked}</td>
                    <td className="td">
                      {c.AccountId ? <div className="font-semibold">{c.AccountName}</div> : <div className="mb-1 text-[13px] font-semibold text-signal">Not mapped</div>}
                      {canMatch && <MapCustomerControl customerId={c.Id} accounts={accounts} current={c.AccountId ?? undefined} />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
