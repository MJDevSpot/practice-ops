import Link from 'next/link';
import { screenCtx } from '@/auth/session';
import { EmptyState, PageHeader } from '@/components/ui';
import { has } from '@/services';
import { saveThresholdAction } from './actions';
import { alertsView } from './ops';
import { AlertsSettings } from './alerts-settings';

export const metadata = { title: 'Delivery alerts' };
export const dynamic = 'force-dynamic';

/** Deliverability alert thresholds (ops.configure to edit, marketing.view to read) and recent alerts. */
export default async function AlertsSettingsPage() {
  const ctx = await screenCtx();
  const eyebrow = <Link href="/settings" className="hover:underline">Settings</Link>;
  if (!has(ctx, 'marketing.view')) {
    return <div className="grid gap-6"><PageHeader eyebrow={eyebrow} title="Delivery alerts" /><EmptyState title="You do not have access to alerts">Ask an owner for marketing access.</EmptyState></div>;
  }
  const v = await alertsView(ctx);
  return (
    <>
      <PageHeader eyebrow={eyebrow} title="Delivery alerts" lead="When bounces, complaints, blocks or failed texts climb too high, you are told, and past the pause level sending stops until someone looks." />
      <AlertsSettings thresholds={v.thresholds} recent={v.recent} canEdit={v.canEdit} save={saveThresholdAction} />
    </>
  );
}
