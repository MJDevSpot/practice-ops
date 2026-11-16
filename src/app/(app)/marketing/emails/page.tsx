import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { EmptyState, PageHeader, StatusBadge } from '@/components/ui';
import { has, records } from '@/services';
import { NewEmailButton } from './new-email';

export const metadata = { title: 'Emails' };

/** Every email (not templates) with its class, status and last saved version. */
export default async function EmailsPage() {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  const [emails, versions] = await Promise.all([
    records.query(ctx, 'Email', { fields: ['Name', 'Kind', 'Class', 'Status', 'CurrentVersionId', 'LastModifiedDate'], where: [{ field: 'IsTemplate', value: false }], orderBy: [{ field: 'LastModifiedDate', dir: 'desc' }], limit: 200 }),
    records.query(ctx, 'EmailVersion', { fields: ['EmailId', 'VersionNumber', 'CreatedDate'], orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 1000 }),
  ]);
  const last = new Map<string, { n: number; at: string }>();
  for (const v of versions.records) {
    const id = String(v.EmailId);
    if (!last.has(id)) last.set(id, { n: Number(v.VersionNumber), at: String(v.CreatedDate ?? '') });
  }
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Emails" lead="Design an email, save a version, then send it from a broadcast or a sequence."
        actions={has(ctx, 'marketing.edit') ? <NewEmailButton canOperational={has(ctx, 'marketing.configure')} /> : undefined} />
      {emails.records.length === 0 ? (
        <EmptyState title="No emails yet">Create one with New email. Designed emails use blocks; Plain emails look typed by hand.</EmptyState>
      ) : (
        <table className="w-full text-left text-[14px]">
          <thead><tr className="border-b border-rule text-[13px] text-ink-soft"><th className="py-2 pr-3">Name</th><th className="pr-3">Kind</th><th className="pr-3">Class</th><th className="pr-3">Status</th><th>Last version</th></tr></thead>
          <tbody>
            {emails.records.map((e) => {
              const v = last.get(String(e.Id));
              return (
                <tr key={String(e.Id)} className="border-b border-rule/60">
                  <td className="py-2 pr-3"><Link className="font-semibold underline-offset-2 hover:underline" href={`/marketing/emails/${String(e.Id)}`}>{String(e.Name)}</Link></td>
                  <td className="pr-3">{String(e.Kind)}</td>
                  <td className="pr-3">{String(e.Class)}</td>
                  <td className="pr-3"><StatusBadge status={String(e.Status ?? 'Draft')} /></td>
                  <td>{v ? `v${v.n}${v.at ? `, ${new Date(v.at).toLocaleDateString()}` : ''}` : 'None yet'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
}
