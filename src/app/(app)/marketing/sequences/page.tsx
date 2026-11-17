import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import Link from 'next/link';
import { Card, EmptyState, PageHeader, RecordLink, StatusBadge } from '@/components/ui';
import { has, records } from '@/services';
import { KindBadge } from './kind-badge';
import { NewSequence } from './new-sequence';
import { sequenceScreenMode } from './ops';

export const metadata = { title: 'Sales sequences' };

export default async function SequencesPage() {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  const [seqs, enrollments] = await Promise.all([
    records.query(ctx, 'Sequence', { fields: ['Name', 'Kind', 'Status'], orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 100 }),
    records.query(ctx, 'Enrollment', { fields: ['SequenceId', 'Status'], where: [{ field: 'Status', op: 'in', value: ['Active', 'Paused'] }], limit: 500 }),
  ]);
  const live = new Map<string, number>();
  for (const e of enrollments.records) live.set(String(e.SequenceId), (live.get(String(e.SequenceId)) ?? 0) + 1);
  const canSales = has(ctx, 'marketing.salesSequences');
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Sales sequences" lead={<>One-to-one steps sent from a person&apos;s own mailbox, with manual tasks. For marketing email over time, build a <Link href="/marketing/journeys" className="underline underline-offset-4">journey</Link>.</>} />
      {canSales && <NewSequence />}
      <Card className="overflow-x-auto">
        {seqs.records.length === 0 ? <EmptyState title="No sales sequences yet">Create one, add steps, then activate it.</EmptyState> : (
          <table className="w-full">
            <thead><tr><th className="th">Name</th><th className="th">Kind</th><th className="th">Status</th><th className="th text-right">Contacts in it</th></tr></thead>
            <tbody>
              {seqs.records.map((s) => (
                <tr key={String(s.Id)} className="row">
                  <td className="td"><RecordLink href={`/marketing/sequences/${String(s.Id)}`}>{String(s.Name)}</RecordLink></td>
                  <td className="td"><KindBadge kind={String(s.Kind)} /></td>
                  <td className="td"><StatusBadge status={sequenceScreenMode(ctx, s).statusLabel} /></td>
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
