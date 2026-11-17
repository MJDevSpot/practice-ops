import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, EmptyState, PageHeader, RecordLink, StatusBadge } from '@/components/ui';
import { has, records } from '@/services';
import { NewBroadcast } from './new-broadcast';

export const metadata = { title: 'Broadcasts' };

const when = (v: unknown) => (v ? `${new Date(String(v)).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '—');

export default async function BroadcastsPage() {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  const [broadcasts, emails, segments, lists, texts, campaigns] = await Promise.all([
    records.query(ctx, 'Broadcast', { fields: ['Name', 'Status', 'ScheduledAt', 'Recipients', 'Sent', 'Blocked'], orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 100 }),
    records.query(ctx, 'Email', { fields: ['Name', 'Class', 'Status'], where: [{ field: 'Status', value: 'Ready' }, { field: 'Class', value: 'Marketing' }], orderBy: [{ field: 'Name' }], limit: 200 }),
    records.query(ctx, 'Segment', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 200 }),
    records.query(ctx, 'List', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 200 }),
    records.query(ctx, 'TextTemplate', { fields: ['Name'], where: [{ field: 'Status', value: 'Ready' }], orderBy: [{ field: 'Name' }], limit: 200 }).then((r) => r.records, () => [] as Record<string, unknown>[]),
    records.query(ctx, 'Campaign', { fields: ['Name', 'Status'], where: [{ field: 'Status', op: 'in', value: ['Planned', 'Active'] }], orderBy: [{ field: 'Name' }], limit: 200 }),
  ]);
  const opt = (r: Record<string, unknown>) => ({ id: String(r.Id), name: String(r.Name) });
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Broadcasts" lead="One email to one audience, sent once. Set it up, review who it reaches, then confirm." />
      <p className="-mt-2 mb-4 text-[14px]">
        <Link href="/marketing/consent" className="underline underline-offset-4">Email suppressions and consent</Link>
        <span className="text-ink-soft">: look up an address to see why it is skipped.</span>
      </p>
      {has(ctx, 'marketing.edit') && (
        <NewBroadcast emails={emails.records.map(opt)} textTemplates={texts.map(opt)} segments={segments.records.map(opt)} lists={lists.records.map(opt)} campaigns={campaigns.records.map(opt)} />
      )}
      <Card className="overflow-x-auto">
        {broadcasts.records.length === 0 ? (
          <EmptyState title="No broadcasts yet">A broadcast is drafted from a Ready email and a segment or list.</EmptyState>
        ) : (
          <table className="w-full">
            <thead><tr><th className="th">Name</th><th className="th">Status</th><th className="th">Scheduled</th><th className="th text-right">Recipients</th><th className="th text-right">Sent</th><th className="th text-right">Skipped</th></tr></thead>
            <tbody>
              {broadcasts.records.map((b) => (
                <tr key={String(b.Id)} className="row">
                  <td className="td"><RecordLink href={`/marketing/broadcasts/${String(b.Id)}`}>{String(b.Name)}</RecordLink></td>
                  <td className="td"><StatusBadge status={b.Status as string} /></td>
                  <td className="td num">{when(b.ScheduledAt)}</td>
                  <td className="td num text-right">{String(b.Recipients ?? 0)}</td>
                  <td className="td num text-right">{String(b.Sent ?? 0)}</td>
                  <td className="td num text-right">{String(b.Blocked ?? 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
