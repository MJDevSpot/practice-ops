import { screenCtx } from '@/auth/session';
import { MarketingTabs } from '@/components/marketing/tabs';
import { has } from '@/services';

/** Every marketing screen starts with the same tabs, so emails, templates, audiences and journeys are one click apart. */
export default async function MarketingLayout({ children }: { children: React.ReactNode }) {
  const ctx = await screenCtx().catch(() => null);
  return <>{ctx && has(ctx, 'marketing.view') && <MarketingTabs />}{children}</>;
}
