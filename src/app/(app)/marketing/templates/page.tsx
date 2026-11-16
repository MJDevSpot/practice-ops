import { screenCtx } from '@/auth/session';
import { BrandKitPanel } from '@/components/marketing/editor/panels';
import { Card, EmptyState, PageHeader } from '@/components/ui';
import { has, records } from '@/services';
import { SectionsList, TemplatesList, type SectionRow, type TemplateRow } from './templates-client';

export const metadata = { title: 'Templates' };
export const dynamic = 'force-dynamic';

/** Templates gallery (start an email from one), saved sections, and the brand kit when opened with ?brand=1. */
export default async function TemplatesPage({ searchParams }: { searchParams: Promise<{ brand?: string }> }) {
  const params = await searchParams;
  const ctx = await screenCtx();
  const canEdit = has(ctx, 'marketing.edit');
  const [templates, sections] = await Promise.all([
    records.query(ctx, 'Email', { where: [{ field: 'IsTemplate', value: true }], orderBy: [{ field: 'Name' }], limit: 200 }),
    records.query(ctx, 'SavedSection', { orderBy: [{ field: 'Name' }], limit: 200 }),
  ]);
  const tRows: TemplateRow[] = templates.records.map((t) => ({ Id: t.Id as string, Name: t.Name as string, Subject: (t.Subject as string | null) ?? null, Kind: t.Kind as string }));
  const sRows: SectionRow[] = sections.records.map((s) => ({
    Id: s.Id as string, Name: s.Name as string, Category: (s.Category as string | null) ?? null, Blocks: ((s.Blocks as { root?: string[] } | null)?.root ?? []).length,
  }));
  return (
    <>
      <PageHeader title="Templates" lead="Start an email from a saved design, or reuse a saved section." />
      {params.brand && (
        <Card className="mb-6 max-w-xl">
          {has(ctx, 'marketing.configure') ? <BrandKitPanel /> : <p className="p-4 text-[14px]">Changing the brand kit needs the marketing.configure permission. Ask a user who manages permissions.</p>}
        </Card>
      )}
      <section aria-labelledby="tpl-h" className="mb-8">
        <h2 id="tpl-h" className="mb-3 font-display text-[18px] font-extrabold">Email templates</h2>
        {tRows.length === 0
          ? <EmptyState title="No templates yet">Open an email and choose Save as template.</EmptyState>
          : <TemplatesList templates={tRows} canEdit={canEdit} />}
      </section>
      <section aria-labelledby="sec-h">
        <h2 id="sec-h" className="mb-3 font-display text-[18px] font-extrabold">Saved sections</h2>
        <SectionsList sections={sRows} canEdit={canEdit} />
      </section>
    </>
  );
}
