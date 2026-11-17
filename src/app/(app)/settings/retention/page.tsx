import Link from 'next/link';
import { screenCtx } from '@/auth/session';
import { EmptyState, PageHeader } from '@/components/ui';
import { has } from '@/services';
import { previewRetentionAction, saveRetentionAction } from './actions';
import { retentionView } from './ops';
import { RetentionSettings } from './retention-settings';

export const metadata = { title: 'Data retention' };
export const dynamic = 'force-dynamic';

/** How long each ledger is kept (ops.configure). Suppression, consent records and the audit log are never removed. */
export default async function RetentionSettingsPage() {
  const ctx = await screenCtx();
  const eyebrow = <Link href="/settings" className="hover:underline">Settings</Link>;
  if (!has(ctx, 'ops.configure')) {
    return <div className="grid gap-6"><PageHeader eyebrow={eyebrow} title="Data retention" /><EmptyState title="You do not have access to retention settings">Ask an owner for access.</EmptyState></div>;
  }
  const policies = await retentionView(ctx);
  return (
    <>
      <PageHeader
        eyebrow={eyebrow} title="Data retention"
        lead="Old rows are removed once they pass the period you set. Nothing is removed while a policy is off. Opt-outs, consent records and the audit log are always kept."
      />
      <RetentionSettings policies={policies} save={saveRetentionAction} preview={previewRetentionAction} />
    </>
  );
}
