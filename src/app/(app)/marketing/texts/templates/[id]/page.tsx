import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { TemplateEditor, type TemplateView } from '@/components/marketing/texts/template-editor';
import { PageHeader } from '@/components/ui';
import { has, marketing, OpsError } from '@/services';
import { archiveTextTemplateAction, markTextReadyAction, previewTextAction, saveTextTemplateAction } from '../actions';
import { contactOptionsFor, textTemplateFor } from '../ops';

export const metadata = { title: 'Text template' };

export default async function TextTemplatePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  let t;
  try { t = await textTemplateFor(ctx, id); } catch (e) { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; }
  const [contacts, settings] = await Promise.all([contactOptionsFor(ctx), marketing.textSettingsRow(ctx)]);
  const view: TemplateView = {
    Id: String(t.Id), Name: String(t.Name), Body: String(t.Body ?? ''), Status: String(t.Status), Version: Number(t.Version ?? 1),
    AllowRepeat: t.AllowRepeat === true, CheckResults: (t.CheckResults as TemplateView['CheckResults']) ?? null,
  };
  return (
    <>
      <PageHeader
        eyebrow={<Link href="/marketing/texts/templates" className="hover:underline">Text templates</Link>}
        title={view.Name}
        lead={`${view.Status}. Version ${view.Version}.`}
      />
      <TemplateEditor
        template={view} canEdit={has(ctx, 'marketing.edit')} maxSegments={Number(settings.MaxSegments ?? 4)} contacts={contacts} preview={previewTextAction}
        save={saveTextTemplateAction.bind(null, id)} markReady={markTextReadyAction.bind(null, id)} archive={archiveTextTemplateAction.bind(null, id)}
      />
    </>
  );
}
