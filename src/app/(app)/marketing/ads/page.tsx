import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { AccountsPanel } from '@/components/marketing/ads/accounts-panel';
import { ConversionsPanel } from '@/components/marketing/ads/conversions-panel';
import { LeadGenPanel } from '@/components/marketing/ads/leadgen-panel';
import { MappingTable } from '@/components/marketing/ads/mapping-table';
import { SpendPanel } from '@/components/marketing/ads/spend-panel';
import { PageHeader, cx } from '@/components/ui';
import { has } from '@/services';
import {
  confirmTextsAction, disconnectAccountAction, importNowAction, mapCampaignAction, saveConversionSettingsAction,
  saveLeadGenAction, sendUploadNowAction, spendAction, syncLeadGenAction,
} from './actions';
import { listAccountsFor, listCampaignMappingFor, listLeadGenFor, listUploadsFor, spendFor } from './ops';

export const metadata = { title: 'Ads' };

const TABS = [
  { key: 'accounts', label: 'Accounts' }, { key: 'mapping', label: 'Campaign mapping' }, { key: 'spend', label: 'Spend' },
  { key: 'conversions', label: 'Conversions' }, { key: 'leadgen', label: 'Lead-gen forms' },
] as const;
const NOTICE: Record<string, string> = {
  connected: 'Ad account connected.', cancelled: 'Connecting was cancelled. Nothing changed.',
  error: 'The ad platform could not be connected. Nothing changed; try again, or ask an owner if it keeps happening.',
};

export default async function AdsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const q = await searchParams;
  const ctx = await screenCtx();
  if (!has(ctx, 'ads.view')) notFound();
  const tab = TABS.some((t) => t.key === q.tab) ? (q.tab as (typeof TABS)[number]['key']) : 'accounts';
  const canConnect = has(ctx, 'ads.connect');
  const to = ctx.now.toISOString().slice(0, 10);
  const from = new Date(ctx.now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  const { accounts, platforms } = await listAccountsFor(ctx);
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Ads" lead="Connect ad accounts, see spend by campaign, and report won deals back to the platforms." />
      {q.ads && NOTICE[q.ads] && <p role="status" className="mb-4 rounded-md border border-rule bg-surface p-3 text-[15px] text-ink">{NOTICE[q.ads]}</p>}
      <nav aria-label="Ads sections" className="mb-6 flex flex-wrap gap-1 border-b border-rule">
        {TABS.map((t) => (
          <Link key={t.key} href={`/marketing/ads?tab=${t.key}`} aria-current={t.key === tab ? 'page' : undefined}
            className={cx('-mb-px border-b-2 px-4 py-2 text-[15px] font-semibold', t.key === tab ? 'border-navy text-ink' : 'border-transparent text-ink-soft hover:text-ink')}>{t.label}</Link>
        ))}
      </nav>
      {tab === 'accounts' && <AccountsPanel accounts={accounts} platforms={platforms} canConnect={canConnect} importNow={importNowAction} disconnect={disconnectAccountAction} />}
      {tab === 'mapping' && await (async () => {
        const m = await listCampaignMappingFor(ctx);
        return <MappingTable entities={m.entities} campaigns={m.campaigns} accounts={m.accounts} canEdit={canConnect} map={mapCampaignAction} />;
      })()}
      {tab === 'spend' && <SpendPanel initial={await spendFor(ctx, { from, to })} from={from} to={to} load={spendAction as never} />}
      {tab === 'conversions' && <ConversionsPanel accounts={accounts} uploads={await listUploadsFor(ctx, {})} canEdit={canConnect} canSend={has(ctx, 'ads.sendConversions')}
        confirmTexts={confirmTextsAction as never} save={saveConversionSettingsAction} sendNow={sendUploadNowAction} />}
      {tab === 'leadgen' && await (async () => {
        const l = await listLeadGenFor(ctx);
        return <LeadGenPanel forms={l.forms} opsForms={l.opsForms} campaigns={l.campaigns} accounts={l.accounts} canEdit={canConnect} save={saveLeadGenAction} sync={syncLeadGenAction as never} />;
      })()}
    </>
  );
}
