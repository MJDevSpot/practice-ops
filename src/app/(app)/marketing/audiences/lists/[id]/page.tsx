import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { PageHeader } from '@/components/ui';
import { has, OpsError, records } from '@/services';
import { listMembersFor } from '../../ops';
import { ListMembers } from './list-members';

export const metadata = { title: 'List' };

export default async function ListPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ page?: string }> }) {
  const { id } = await params;
  const page = Math.max(1, Number((await searchParams).page) || 1);
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  let list;
  try { list = await records.get(ctx, 'List', id); } catch (e) { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; }
  const members = await listMembersFor(ctx, id, page);
  const source = list.SourceSegmentId ? await records.get(ctx, 'Segment', String(list.SourceSegmentId)).catch(() => null) : null;
  const isStatic = list.Kind === 'Static';
  return (
    <>
      <PageHeader
        eyebrow={<Link href="/marketing/audiences" className="hover:underline">Audiences</Link>}
        title={String(list.Name)}
        lead={`${isStatic ? 'Static list' : 'Snapshot list, frozen'}: ${String(list.MemberCount ?? 0)} members.${source ? ` Taken from the segment "${String(source.Name)}".` : ''}${list.Description ? ` ${String(list.Description)}` : ''}`}
      />
      <ListMembers
        listId={id} isStatic={isStatic} rows={members.rows} page={page} hasMore={members.hasMore}
        canEdit={has(ctx, 'marketing.edit')} canImport={has(ctx, 'marketing.import')}
      />
    </>
  );
}
