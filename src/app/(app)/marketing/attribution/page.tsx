import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { AttributionView } from '@/components/reports/attribution-view';
import { PageHeader } from '@/components/ui';
import { has } from '@/services';
import {
  attributionReportAction, campaignRevenueAction, funnelReportAction, saveAttributionSettingsAction, velocityReportAction,
} from './actions';
import { attributionSettingsFor, campaignRevenueFor } from './ops';

export const metadata = { title: 'Attribution' };

/** Campaign revenue: spend, leads, deals, revenue and margin by campaign, under the chosen model. Columns the viewer may not see are absent. */
export default async function AttributionPage() {
  const ctx = await screenCtx();
  if (!has(ctx, 'reports.view')) notFound();
  const to = ctx.now.toISOString().slice(0, 10);
  const from = new Date(ctx.now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  const settings = await attributionSettingsFor(ctx);
  const initial = await campaignRevenueFor(ctx, { from, to, model: settings.DefaultModel });
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Attribution" lead="What each campaign cost, and the leads, deals and revenue it brought in." />
      <AttributionView
        initial={initial} from={from} to={to} model={settings.DefaultModel} settings={settings}
        canConfigure={has(ctx, 'marketing.configure')} canExport={has(ctx, 'crm.export')}
        actions={{
          revenue: campaignRevenueAction as never, attribution: attributionReportAction as never, funnel: funnelReportAction as never,
          velocity: velocityReportAction as never, saveSettings: saveAttributionSettingsAction as never,
        }} />
    </>
  );
}
