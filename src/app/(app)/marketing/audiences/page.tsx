import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Button, Card, EmptyState, PageHeader, RecordLink } from '@/components/ui';
import { has, records } from '@/services';
import { NewList } from './new-list';

export const metadata = { title: 'Audiences' };

const when = (v: unknown) => (v ? `${new Date(String(v)).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '—');

export default async function AudiencesPage() {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  const [lists, segments] = await Promise.all([
    records.query(ctx, 'List', { fields: ['Name', 'Kind', 'MemberCount', 'Description'], orderBy: [{ field: 'Name' }], limit: 200 }),
    records.query(ctx, 'Segment', { fields: ['Name', 'MemberCount', 'LastRefreshedAt', 'Description'], orderBy: [{ field: 'Name' }], limit: 200 }),
  ]);
  const canEdit = has(ctx, 'marketing.edit');
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Audiences" lead="Lists are people you add by hand or import. Segments find people by rules and stay up to date." />

      <section aria-labelledby="lists-h" className="mb-10">
        <div className="mb-3 flex items-center justify-between"><h2 id="lists-h" className="text-[22px] text-ink">Lists</h2></div>
        {canEdit && <NewList />}
        <Card className="overflow-x-auto">
          {lists.records.length === 0 ? (
            <EmptyState title="No lists yet">Create a list, then add contacts to it or import a CSV.</EmptyState>
          ) : (
            <table className="w-full">
              <thead><tr><th className="th">Name</th><th className="th">Kind</th><th className="th text-right">Members</th></tr></thead>
              <tbody>
                {lists.records.map((l) => (
                  <tr key={String(l.Id)} className="row">
                    <td className="td"><RecordLink href={`/marketing/audiences/lists/${String(l.Id)}`}>{String(l.Name)}</RecordLink></td>
                    <td className="td">{String(l.Kind) === 'Snapshot' ? 'Snapshot (frozen)' : 'Static'}</td>
                    <td className="td num text-right">{String(l.MemberCount ?? 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </section>

      <section aria-labelledby="segs-h">
        <div className="mb-3 flex items-center justify-between">
          <h2 id="segs-h" className="text-[22px] text-ink">Segments</h2>
          {canEdit && <Link href="/marketing/audiences/segments/new"><Button size="sm" variant="primary">New segment</Button></Link>}
        </div>
        <Card className="overflow-x-auto">
          {segments.records.length === 0 ? (
            <EmptyState title="No segments yet">A segment is a set of rules, such as everyone at a client account who opened an email this month.</EmptyState>
          ) : (
            <table className="w-full">
              <thead><tr><th className="th">Name</th><th className="th text-right">Members</th><th className="th">Last refreshed</th></tr></thead>
              <tbody>
                {segments.records.map((s) => (
                  <tr key={String(s.Id)} className="row">
                    <td className="td"><RecordLink href={`/marketing/audiences/segments/${String(s.Id)}`}>{String(s.Name)}</RecordLink></td>
                    <td className="td num text-right">{String(s.MemberCount ?? 0)}</td>
                    <td className="td num">{when(s.LastRefreshedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </section>
    </>
  );
}
