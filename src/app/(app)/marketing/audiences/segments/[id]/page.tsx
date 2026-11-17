import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { PageHeader } from '@/components/ui';
import { has, OpsError, records } from '@/services';
import { builderFields, type BuilderField } from '../../ops';
import { RuleBuilder } from '../rule-builder';

export const metadata = { title: 'Segment' };

/** Deal fields the builder offers as Deal.<name>, as the caller may see them; empty when the caller cannot read deals. */
async function deals(ctx: Awaited<ReturnType<typeof screenCtx>>): Promise<BuilderField[]> {
  const SKIP = new Set(['Id', 'CreatedById', 'LastModifiedById', 'SystemModstamp', 'IsDeleted', 'DeletedDate', 'Custom', 'ImportKey', 'ConvertedContractId', 'PrimaryContactId', 'AccountId']);
  try {
    const d = await records.describeObject(ctx, 'Deal');
    const out: BuilderField[] = [];
    for (const f of d.fields) {
      if (SKIP.has(f.name) || f.type === 'Json' || f.type === 'IdList') continue;
      out.push({ name: `Deal.${f.name}`, label: `Deal: ${f.label ?? f.name}`, kind: f.type, options: f.picklistValues ? [...f.picklistValues] : undefined });
    }
    for (const c of (d.customFields ?? []) as { apiName?: string; label?: string; kind?: string; options?: string[] | null }[]) {
      if (c.apiName) out.push({ name: `Deal.Custom.${c.apiName}`, label: `Deal: ${c.label ?? c.apiName}`, kind: c.kind ?? 'Text', options: c.options ?? undefined });
    }
    return out;
  } catch (e) {
    if (e instanceof OpsError) return [];
    throw e;
  }
}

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
  const pick = async (object: string, where?: { field: string; op: 'eq'; value: string }[]) => {
    try {
      const r = await records.query(ctx, object, { fields: ['Name'], where, orderBy: [{ field: 'Name' }], limit: 200 });
      return r.records.map((x) => ({ id: String(x.Id), name: String(x.Name) }));
    } catch (e) {
      if (e instanceof OpsError) return []; // the caller cannot read this object: the picker is empty, saved Ids are kept
      throw e;
    }
  };
  const [fields, dealFields, lists, emails, segments, journeys, sequences, subscriptionTypes, scoringModels] = await Promise.all([
    builderFields(ctx),
    deals(ctx),
    records.query(ctx, 'List', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 200 }),
    pick('Email'), pick('Segment'), pick('Automation', [{ field: 'Kind', op: 'eq', value: 'Journey' }]), pick('Sequence'), pick('SubscriptionType'), pick('ScoringModel'),
  ]);
  return (
    <>
      <PageHeader eyebrow="Marketing / Audiences" title={seg ? String(seg.Name) : 'New segment'} lead="Describe who belongs. The count on the right updates as you build." />
      <RuleBuilder
        canEdit={canEdit} fields={[...fields, ...dealFields]} pickers={{ emails, segments, journeys, sequences, subscriptionTypes, scoringModels }} lists={lists.records.map((l) => ({ id: String(l.Id), name: String(l.Name) }))}
        segment={seg ? {
          id, name: String(seg.Name), description: String(seg.Description ?? ''), refreshMinutes: Number(seg.RefreshMinutes ?? 60), rules: seg.Rules,
          memberCount: seg.MemberCount === null || seg.MemberCount === undefined ? null : Number(seg.MemberCount), refreshedAt: seg.LastRefreshedAt ? String(seg.LastRefreshedAt) : null,
        } : null}
      />
    </>
  );
}
