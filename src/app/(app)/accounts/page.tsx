import { screenCtx } from '@/auth/session';
import { RecordForm } from '@/components/record-form';
import { Card, EmptyState, PageHeader, RecordLink, StatusBadge } from '@/components/ui';
import { has, records } from '@/services';

export const metadata = { title: 'Accounts' };

export default async function Accounts() {
  const ctx = await screenCtx();
  const [list, industries] = await Promise.all([
    records.query(ctx, 'Account', { orderBy: [{ field: 'Name' }], limit: 500 }),
    records.query(ctx, 'PicklistValue', { fields: ['Name'], where: [{ field: 'ObjectName', value: 'Account' }, { field: 'FieldName', value: 'Industry' }], orderBy: [{ field: 'SortOrder' }] }),
  ]);
  return (
    <>
      <PageHeader title="Accounts" lead="The companies you work with. Contracts and projects hang off an account."
        actions={records.canWrite(ctx, 'Account', 'create') && <RecordForm kind="record" object="Account" go="/accounts" title="New account" trigger="New account" fields={[
          { name: 'Name', label: 'Company name', required: true },
          { name: 'Type', label: 'Type', type: 'select', required: true, default: 'Client', options: ['Client', 'Prospect', 'Partner'].map((v) => ({ value: v, label: v })), half: true },
          { name: 'Industry', label: 'Industry', type: 'select', options: industries.records.map((i) => ({ value: i.Name, label: i.Name })), half: true },
          { name: 'Phone', label: 'Phone', half: true },
          { name: 'Website', label: 'Website', type: 'url' },
          { name: 'BillingCity', label: 'City', half: true }, { name: 'BillingState', label: 'State', half: true },
        ]} />} />
      <Card className="overflow-hidden">
        {list.records.length === 0 ? <EmptyState title="No accounts yet" /> : (
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead><tr><th className="th">Account</th><th className="th">Type</th><th className="th">Industry</th><th className="th">Phone</th><th className="th">Website</th><th className="th">Location</th><th className="th">Status</th></tr></thead>
              <tbody>
                {list.records.map((a) => (
                  <tr key={a.Id} className="row">
                    <td className="td"><RecordLink href={`/accounts/${a.Id}`}>{a.Name}</RecordLink></td>
                    <td className="td text-ink-soft">{a.Type}</td>
                    <td className="td text-ink-soft">{a.Industry ?? '—'}</td>
                    <td className="td text-ink-soft">{a.Phone ?? '—'}</td>
                    <td className="td text-ink-soft">{a.Website ? String(a.Website).replace('https://', '').replace('http://', '') : '—'}</td>
                    <td className="td text-ink-soft">{[a.BillingCity, a.BillingState].filter(Boolean).join(', ') || '—'}</td>
                    <td className="td"><StatusBadge status={a.Status} /></td>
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
