import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { PageHeader } from '@/components/ui';
import { has, OpsError, records } from '@/services';
import { builderFields } from '../../ops';
import { RuleBuilder } from '../rule-builder';

export const metadata = { title: 'Segment' };

export default async function SegmentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  const canEdit = has(ctx, 'marketing.edit');
  if (id === 'new' && !canEdit) notFound();
  let seg: Record<string, unknown> | null = null;
  if (id !== 'new') {
    try { seg = await records.get(ctx, 'Segment', id); } catch (e) { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; }
  }
  const [fields, lists] = await Promise.all([
    builderFields(ctx),
    records.query(ctx, 'List', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 200 }),
  ]);
  return (
    <>
      <PageHeader eyebrow="Marketing / Audiences" title={seg ? String(seg.Name) : 'New segment'} lead="Describe who belongs. The count on the right updates as you build." />
      <RuleBuilder
        canEdit={canEdit} fields={fields} lists={lists.records.map((l) => ({ id: String(l.Id), name: String(l.Name) }))}
        segment={seg ? {
          id, name: String(seg.Name), description: String(seg.Description ?? ''), refreshMinutes: Number(seg.RefreshMinutes ?? 60), rules: seg.Rules,
          memberCount: seg.MemberCount === null || seg.MemberCount === undefined ? null : Number(seg.MemberCount), refreshedAt: seg.LastRefreshedAt ? String(seg.LastRefreshedAt) : null,
        } : null}
      />
    </>
  );
}
