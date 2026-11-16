import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { NewTextTemplate } from '@/components/marketing/texts/new-template';
import { Card, EmptyState, PageHeader, RecordLink, StatusBadge } from '@/components/ui';
import { has, marketing } from '@/services';
import { createTextTemplateAction, previewTextAction } from './actions';
import { contactOptionsFor, listTextTemplatesFor } from './ops';

export const metadata = { title: 'Text templates' };

export default async function TextTemplatesPage() {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  const canEdit = has(ctx, 'marketing.edit');
  const [templates, contacts, settings] = await Promise.all([
    listTextTemplatesFor(ctx), canEdit ? contactOptionsFor(ctx) : Promise.resolve([]), marketing.textSettingsRow(ctx),
  ]);
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Text templates" lead="The words for texts. A template is frozen when you mark it ready, so what was approved is what goes out." />
      {canEdit && <NewTextTemplate maxSegments={Number(settings.MaxSegments ?? 4)} contacts={contacts} preview={previewTextAction} create={createTextTemplateAction} />}
      <Card className="overflow-x-auto">
        {templates.length === 0 ? (
          <EmptyState title="No text templates yet">Write a message above, then mark it ready to use it in a broadcast, sequence or journey.</EmptyState>
        ) : (
          <table className="w-full">
            <thead><tr><th className="th">Name</th><th className="th">Status</th><th className="th text-right">Version</th><th className="th">Starts with</th></tr></thead>
            <tbody>
              {templates.map((t) => (
                <tr key={String(t.Id)} className="row">
                  <td className="td"><RecordLink href={`/marketing/texts/templates/${String(t.Id)}`}>{String(t.Name)}</RecordLink></td>
                  <td className="td"><StatusBadge status={String(t.Status)} /></td>
                  <td className="td num text-right">{String(t.Version ?? 1)}</td>
                  <td className="td max-w-[320px] truncate text-ink-soft">{String(t.Body ?? '').slice(0, 80)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
