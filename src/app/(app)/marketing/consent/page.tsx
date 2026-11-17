import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { PageHeader } from '@/components/ui';
import { has } from '@/services';
import { addSuppressionAction, liftSuppressionAction, lookupAction } from './actions';
import { ConsentScreen } from './consent-screen';

export const metadata = { title: 'Email consent' };

/** The address is typed into the search, never carried in the URL (it would reach access logs). */
export default async function EmailConsentPage() {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  return (
    <>
      <PageHeader eyebrow={<Link href="/marketing/broadcasts" className="hover:underline">Broadcasts</Link>} title="Email suppressions and consent"
        lead="Look up an address to see what the person agreed to, when they opted out, and any suppression that stops email to it." />
      <ConsentScreen
        can={{ suppress: has(ctx, 'marketing.manageConsent'), lift: has(ctx, 'marketing.manageConsent') && has(ctx, 'marketing.liftSuppression') }}
        lookup={lookupAction} add={addSuppressionAction} lift={liftSuppressionAction}
      />
      <p className="mt-6 text-[14px] text-ink-soft">
        Text message consent has its own screen: <Link href="/marketing/texts/consent" className="underline underline-offset-4">Text consent</Link>.
      </p>
    </>
  );
}
