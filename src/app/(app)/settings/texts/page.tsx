import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { PageHeader } from '@/components/ui';
import { has } from '@/services';
import { saveTextSettingsAction, setRegistrationAction } from './actions';
import { textSettingsView } from './ops';
import { TextSettingsForm, type TextSettingsRow } from './texts-settings';

export const metadata = { title: 'Text settings' };

export default async function TextSettingsPage() {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  const v = await textSettingsView(ctx);
  return (
    <>
      <PageHeader
        eyebrow={<Link href="/settings" className="hover:underline">Settings</Link>}
        title="Texts"
        lead="The number texts come from, who may be texted and when, and the wording that goes with every text."
      />
      <TextSettingsForm
        settings={v.settings as unknown as TextSettingsRow} webhooks={v.webhooks} readiness={v.readiness}
        canEdit={has(ctx, 'marketing.configure')} save={saveTextSettingsAction} setRegistration={setRegistrationAction}
      />
    </>
  );
}
