import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, EmptyState, PageHeader, RecordLink, StatusBadge } from '@/components/ui';
import { has, records } from '@/services';
import { KindBadge } from './kind-badge';
import { NewSequence } from './new-sequence';

export const metadata = { title: 'Sequences' };

export default async function SequencesPage() {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  const [seqs, types, enrollments] = await Promise.all([
    records.query(ctx, 'Sequence', { fields: ['Name', 'Kind', 'Status'], orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 100 }),
    records.query(ctx, 'SubscriptionType', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 100 }),
    records.query(ctx, 'Enrollment', { fields: ['SequenceId', 'Status'], where: [{ field: 'Status', op: 'in', value: ['Active', 'Paused'] }], limit: 500 }),
  ]);
  const live = new Map<string, number>();
  for (const e of enrollments.records) live.set(String(e.SequenceId), (live.get(String(e.SequenceId)) ?? 0) + 1);
  const canMarketing = has(ctx, 'marketing.edit');
  const canSales = has(ctx, 'marketing.salesSequences');
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Sequences" lead="A series of steps for each enrolled contact. Marketing sequences send designed emails; sales sequences send from your own mailbox." />
      {(canMarketing || canSales) && <NewSequence canMarketing={canMarketing} canSales={canSales} types={types.records.map((t) => ({ id: String(t.Id), name: String(t.Name) }))} />}
      <Card className="overflow-x-auto">
        {seqs.records.length === 0 ? <EmptyState title="No sequences yet">Create one, add steps, then activate it.</EmptyState> : (
          <table className="w-full">
            <thead><tr><th className="th">Name</th><th className="th">Kind</th><th className="th">Status</th><th className="th text-right">Contacts in it</th></tr></thead>
            <tbody>
              {seqs.records.map((s) => (
                <tr key={String(s.Id)} className="row">
                  <td className="td"><RecordLink href={`/marketing/sequences/${String(s.Id)}`}>{String(s.Name)}</RecordLink></td>
                  <td className="td"><KindBadge kind={String(s.Kind)} /></td>
                  <td className="td"><StatusBadge status={s.Status as string} /></td>
                  <td className="td num text-right">{live.get(String(s.Id)) ?? 0}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
