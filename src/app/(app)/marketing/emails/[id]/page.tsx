import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { EmailEditor } from '@/components/marketing/editor/canvas/editor';
import { has, OpsError, records } from '@/services';
import { editorOptionsFor } from '../handlers';

export const metadata = { title: 'Email editor' };

/** The editor for one email. Needs marketing.view; without marketing.edit it opens read-only. */
export default async function EmailEditorPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  let email;
  try { email = await records.get(ctx, 'Email', id); } catch (e) { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; }
  const [contacts, sections, versions, options] = await Promise.all([
    records.query(ctx, 'Contact', { fields: ['Name', 'Email'], orderBy: [{ field: 'Name' }], limit: 200 }),
    records.query(ctx, 'SavedSection', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 100 }),
    records.query(ctx, 'EmailVersion', { fields: ['VersionNumber'], where: [{ field: 'EmailId', value: id }], orderBy: [{ field: 'VersionNumber', dir: 'desc' }], limit: 1 }),
    editorOptionsFor(ctx),
  ]);
  const doc = email.Document as { version: 1; root: string[]; blocks: Record<string, never> } | null;
  return (
    <EmailEditor
      emailId={id} name={String(email.Name)} kind={email.Kind === 'Plain' ? 'Plain' : 'Designed'} messageClass={String(email.Class)} status={String(email.Status ?? 'Draft')}
      document={doc && Array.isArray(doc.root) && doc.blocks ? doc : { version: 1, root: [], blocks: {} }}
      subject={String(email.Subject ?? '')} previewText={String(email.PreviewText ?? '')} lastVersion={Number(versions.records[0]?.VersionNumber ?? 0)}
      canEdit={has(ctx, 'marketing.edit') && email.Status !== 'Archived'}
      contacts={contacts.records.filter((c) => c.Email).map((c) => ({ id: String(c.Id), label: `${String(c.Name)} (${String(c.Email)})` }))}
      sections={sections.records.map((s) => ({ id: String(s.Id), name: String(s.Name) }))}
      sender={{ fromName: String(email.FromName ?? ''), replyTo: String(email.ReplyTo ?? ''), subscriptionTypeId: String(email.SubscriptionTypeId ?? ''), allowRepeat: email.AllowRepeat === true }}
      subscriptionTypes={options.types} aiAvailable={options.aiAvailable} seedCount={options.seedCount} myEmail={ctx.actor.email}
    />
  );
}
