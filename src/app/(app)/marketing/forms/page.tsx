import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { EmptyState, PageHeader, RecordLink, Card, StatusBadge } from '@/components/ui';
import { has } from '@/services';
import { listFormsFor } from './ops';
import { NewForm } from './new-form';

export const metadata = { title: 'Forms' };

export default async function FormsPage() {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  const forms = await listFormsFor(ctx);
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Forms" lead="Capture people from your website. Each submission becomes or updates a contact, with the consent wording shown at the time." />
      {has(ctx, 'marketing.edit') && <NewForm />}
      <Card className="overflow-x-auto">
        {forms.length === 0 ? (
          <EmptyState title="No forms yet">Create a form, add its fields, then publish it to get the embed code.</EmptyState>
        ) : (
          <table className="w-full">
            <thead><tr><th className="th">Name</th><th className="th">Status</th><th className="th text-right">Submissions</th></tr></thead>
            <tbody>
              {forms.map((f) => (
                <tr key={String(f.Id)} className="row">
                  <td className="td"><RecordLink href={`/marketing/forms/${String(f.Id)}`}>{String(f.Name)}</RecordLink></td>
                  <td className="td"><StatusBadge status={String(f.Status)} /></td>
                  <td className="td num text-right">{String(f.Submissions ?? 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
