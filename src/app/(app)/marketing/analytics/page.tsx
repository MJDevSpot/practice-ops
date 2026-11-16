import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { AnalyticsView } from '@/components/reports/analytics-view';
import { PageHeader } from '@/components/ui';
import { has } from '@/services';
import {
  deleteDashboardAction, deleteReportAction, runDashboardAction, runReportAction, runSpecAction, saveDashboardAction, saveReportAction,
} from './actions';
import { builderOptionsFor, listDashboardsFor, listReportsFor } from './ops';

export const metadata = { title: 'Analytics' };

/** Build, save and share reports, and arrange them on dashboards. Every run is as the person looking at it. */
export default async function AnalyticsPage() {
  const ctx = await screenCtx();
  if (!has(ctx, 'reports.view')) notFound();
  const [options, reports, dashboards] = await Promise.all([builderOptionsFor(ctx), listReportsFor(ctx), listDashboardsFor(ctx)]);
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Analytics" lead="Build a report from your CRM and marketing data, save it, share it, or put it on a dashboard." />
      <AnalyticsView
        objects={options.objects} reports={reports} dashboards={dashboards} canEdit={has(ctx, 'reports.edit')} canExport={has(ctx, 'crm.export')}
        actions={{
          run: runSpecAction as never, save: saveReportAction as never, runSaved: runReportAction as never, remove: deleteReportAction as never,
          saveDashboard: saveDashboardAction as never, runDashboard: runDashboardAction as never, removeDashboard: deleteDashboardAction as never,
        }} />
    </>
  );
}
