import { screenCtx } from '@/auth/session';
import { RecordForm } from '@/components/record-form';
import { Card, EmptyState, PageHeader, RecordLink, StatusBadge } from '@/components/ui';
import { fmtMoney } from '@/platform/money';
import { contracts, has, records, today } from '@/services';

export const metadata = { title: 'Contracts' };

export default async function Contracts() {
  const ctx = await screenCtx();
  const [list, accounts] = await Promise.all([
    records.query(ctx, 'Contract', { orderBy: [{ field: 'StartDate', dir: 'desc' }], limit: 300, where: [{ field: 'IsInternal', value: false }] }),
    records.query(ctx, 'Account', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 500, where: [{ field: 'Type', op: 'ne', value: 'Internal' }] }),
  ]);
  const account = new Map(accounts.records.map((a) => [a.Id, a.Name]));
  const totals = await contracts.contractValues(ctx);
  return (
    <>
      <PageHeader title="Contracts" lead="A contract holds priced lines. Each line builds its own revenue schedule, and the contract has one project."
        actions={has(ctx, 'contracts.manage') && <RecordForm kind="contract" title="New contract" lead="Creates the contract and its one project. Add priced lines on the next screen." trigger="New contract" fields={[
          { name: 'account', label: 'Account', type: 'select', required: true, options: accounts.records.map((a) => ({ value: a.Id, label: a.Name })) },
          { name: 'name', label: 'Contract name', required: true },
          { name: 'projectName', label: 'Project name', help: 'Defaults to the contract name.' },
          { name: 'startDate', label: 'Start', type: 'date', required: true, default: today(ctx), half: true },
          { name: 'endDate', label: 'End', type: 'date', half: true },
          { name: 'billingModel', label: 'Billing model', type: 'select', options: ['Retainer', 'Fixed fee', 'Time and materials', 'Mixed'].map((v) => ({ value: v, label: v })) },
        ]} />} />
      <Card className="overflow-hidden">
        {list.records.length === 0 ? <EmptyState title="No contracts yet">Enter a signed agreement and its lines to see scheduled revenue by month.</EmptyState> : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead><tr><th className="th">Contract</th><th className="th">Account</th><th className="th">Status</th><th className="th">Model</th><th className="th">Term</th>{totals && <th className="th text-right">Value</th>}</tr></thead>
              <tbody>
                {list.records.map((c) => (
                  <tr key={c.Id} className="row">
                    <td className="td"><RecordLink href={`/contracts/${c.Id}`}>{c.Name}</RecordLink><div className="num text-[13px] text-ink-soft">{c.ContractNumber}</div></td>
                    <td className="td text-ink-soft">{account.get(c.AccountId)}</td>
                    <td className="td"><StatusBadge status={c.Status} /></td>
                    <td className="td text-ink-soft">{c.BillingModel ?? '—'}</td>
                    <td className="td num whitespace-nowrap text-ink-soft">{c.StartDate}{c.EndDate && ` to ${c.EndDate}`}</td>
                    {totals && <td className="td num text-right font-semibold">{fmtMoney(totals.get(c.Id) ?? 0, true)}</td>}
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
