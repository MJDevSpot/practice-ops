import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { ChooseForm } from '@/components/marketing/ads/choose-form';
import { PageHeader } from '@/components/ui';
import { ads, has, OpsError } from '@/services';
import { chooseAccountsAction } from '../actions';
import { pendingAccountsFor } from '../ops';

export const metadata = { title: 'Choose ad accounts' };

const NAMES: Record<string, string> = { google: 'Google', meta: 'Meta', linkedin: 'LinkedIn' };

/** The step after a callback that found several accounts: the sign-in is parked behind a cookie until these are chosen. */
export default async function ChoosePage({ searchParams }: { searchParams: Promise<{ platform?: string }> }) {
  const { platform } = await searchParams;
  const ctx = await screenCtx();
  if (!has(ctx, 'ads.connect')) notFound();
  const name = NAMES[String(platform ?? '').toLowerCase()] ?? 'Ad platform';
  const pendingId = (await cookies()).get(ads.accounts.ADS_PENDING_COOKIE)?.value ?? '';
  let accounts: { externalId: string; name: string; currency: string }[] = [];
  let problem: string | null = null;
  try {
    accounts = await pendingAccountsFor(ctx, pendingId);
  } catch (e) {
    if (!(e instanceof OpsError)) throw e;
    problem = e.message;
  }
  return (
    <>
      <PageHeader eyebrow="Marketing / Ads" title={`Choose ${name} accounts`} lead="This sign-in can reach more than one ad account. Choose the ones to connect. This choice expires after 30 minutes." />
      <ChooseForm platform={name} accounts={accounts} problem={problem} choose={chooseAccountsAction} />
    </>
  );
}
