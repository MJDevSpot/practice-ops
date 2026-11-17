import { screenCtx } from '@/auth/session';
import { CrmTabs } from '@/components/crm/tabs';
import { has } from '@/services';

/** Every CRM screen starts with the same tabs, so companies, contacts and deals are one click from each other. */
export default async function CrmLayout({ children }: { children: React.ReactNode }) {
  const ctx = await screenCtx().catch(() => null);
  return <>{ctx && has(ctx, 'crm.view') && <CrmTabs />}{children}</>;
}
