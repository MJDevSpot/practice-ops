import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { ConsentLookup } from '@/components/marketing/texts/consent-lookup';
import { PageHeader } from '@/components/ui';
import { has } from '@/services';
import { consentLookupAction, liftSuppressionAction } from '../actions';

export const metadata = { title: 'Text consent' };

export default async function ConsentPage({ searchParams }: { searchParams: Promise<{ phone?: string; contact?: string }> }) {
  const sp = await searchParams;
  const ctx = await screenCtx();
  if (!has(ctx, 'texts.view')) notFound();
  return (
    <>
      <PageHeader eyebrow={<Link href="/marketing/texts" className="hover:underline">Texts</Link>} title="Text consent"
        lead="Look up a number to see what the person agreed to, when they opted out, and any hold on the number." />
      <ConsentLookup initialPhone={sp.phone ?? ''} initialContactId={sp.contact ?? ''} canLift={has(ctx, 'texts.liftSuppression')} lookup={consentLookupAction} lift={liftSuppressionAction} />
    </>
  );
}
