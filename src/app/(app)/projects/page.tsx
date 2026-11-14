import { screenCtx } from '@/auth/session';
import { Card, EmptyState, PageHeader, RecordLink, StatusBadge } from '@/components/ui';
import { fmtHours, fmtMoney } from '@/platform/money';
import { contracts, records, today } from '@/services';

export const metadata = { title: 'Projects' };

export default async function Projects() {
  const ctx = await screenCtx();
  const [fin, accounts] = await Promise.all([contracts.projectFinancials(ctx, { to: today(ctx) }), records.query(ctx, 'Account', { fields: ['Name'], limit: 500 })]);
  const account = new Map(accounts.records.map((a) => [a.Id, a.Name]));
  const t = fin.total;
  return (
    <>
      <PageHeader title="Projects" lead="One project per contract. Hours, cost, revenue and margin roll up from here to the contract and the account." />
      <Card className="overflow-hidden">
        {fin.projects.length === 0 ? <EmptyState title="No projects yet">A project is created with its contract. Start on the Contracts page.</EmptyState> : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead><tr><th className="th">Project</th><th className="th">Account</th><th className="th">Status</th><th className="th text-right">Hours</th>
                {t.revenue != null && <th className="th text-right">Revenue to date</th>}{t.totalCost != null && <th className="th text-right">Cost</th>}{t.margin != null && <th className="th text-right">Margin</th>}</tr></thead>
              <tbody>
                {fin.projects.map((p) => (
                  <tr key={p.project.Id} className="row">
                    <td className="td"><RecordLink href={`/projects/${p.project.Id}`}>{p.project.Name}</RecordLink></td>
                    <td className="td text-ink-soft">{account.get(p.project.AccountId)}</td>
                    <td className="td"><StatusBadge status={p.project.Status} /></td>
                    <td className="td num text-right">{fmtHours(p.minutes)}</td>
                    {t.revenue != null && <td className="td num text-right">{fmtMoney(p.revenue, true)}</td>}
                    {t.totalCost != null && <td className="td num text-right">{fmtMoney(p.totalCost, true)}</td>}
                    {t.margin != null && <td className={`td num text-right font-semibold ${(p.margin ?? 0) < 0 ? 'text-signal' : ''}`}>{p.marginPercent != null ? `${p.marginPercent}%` : '—'}</td>}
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
