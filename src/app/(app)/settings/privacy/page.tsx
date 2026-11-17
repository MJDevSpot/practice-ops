import Link from 'next/link';
import { screenCtx } from '@/auth/session';
import { EmptyState, PageHeader } from '@/components/ui';
import { has } from '@/services';
import {
  cancelRequestAction, confirmEraseAction, downloadExportAction, openRequestAction, runExportAction, searchContactsAction,
} from './actions';
import { privacyView } from './ops';
import { PrivacySettings } from './privacy-settings';

export const metadata = { title: 'Privacy requests' };
export const dynamic = 'force-dynamic';

/** Data export and erase requests (privacy.manage); confirming an erase also needs privacy.confirm. */
export default async function PrivacySettingsPage() {
  const ctx = await screenCtx();
  const eyebrow = <Link href="/settings" className="hover:underline">Settings</Link>;
  if (!has(ctx, 'privacy.manage')) {
    return <div className="grid gap-6"><PageHeader eyebrow={eyebrow} title="Privacy requests" /><EmptyState title="You do not have access to privacy requests">Ask an owner for privacy access.</EmptyState></div>;
  }
  const v = await privacyView(ctx);
  return (
    <>
      <PageHeader eyebrow={eyebrow} title="Privacy requests" lead="Export or erase everything held about one person. An erase is permanent and needs a second, typed confirmation." />
      <PrivacySettings
        requests={v.requests} canConfirm={v.canConfirm} search={searchContactsAction} open={openRequestAction} confirm={confirmEraseAction}
        cancel={cancelRequestAction} build={runExportAction} download={downloadExportAction}
      />
    </>
  );
}
