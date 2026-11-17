import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, EmptyState, PageHeader, RecordLink, StatusBadge } from '@/components/ui';
import { has, records } from '@/services';
import { MonthCalendar } from './calendar';
import { monthCalendarFor } from './ops';
import { NewCampaign } from './new-campaign';

export const metadata = { title: 'Campaigns' };

const dollars = (cents: unknown) => (cents === null || cents === undefined ? '—' : `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

export default async function CampaignsPage({ searchParams }: { searchParams: Promise<{ month?: string }> }) {
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  const asked = (await searchParams).month;
  const month = asked && /^\d{4}-(0[1-9]|1[0-2])$/.test(asked) ? asked : ctx.now.toISOString().slice(0, 7);
  const [campaigns, calendar] = await Promise.all([
    records.query(ctx, 'Campaign', { fields: ['Name', 'Status', 'Goal', 'Budget', 'StartDate', 'EndDate'], orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 200 }),
    monthCalendarFor(ctx, month),
  ]);
  return (
    <>
      <PageHeader eyebrow="Marketing" title="Campaigns" lead="A campaign ties together the forms, emails, broadcasts and journeys that work toward one goal, and the people they reach." />
      {has(ctx, 'marketing.edit') && <NewCampaign />}
      <Card className="mb-6 overflow-x-auto">
        {campaigns.records.length === 0 ? (
          <EmptyState title="No campaigns yet">Create one, then add its forms, emails, broadcasts and journeys.</EmptyState>
        ) : (
          <table className="w-full">
            <thead><tr><th className="th">Name</th><th className="th">Status</th><th className="th">Dates</th><th className="th text-right">Budget</th></tr></thead>
            <tbody>
              {campaigns.records.map((c) => (
                <tr key={String(c.Id)} className="row">
                  <td className="td"><RecordLink href={`/marketing/campaigns/${String(c.Id)}`}>{String(c.Name)}</RecordLink></td>
                  <td className="td"><StatusBadge status={c.Status as string} /></td>
                  <td className="td num">{c.StartDate ? String(c.StartDate) : '—'} to {c.EndDate ? String(c.EndDate) : '—'}</td>
                  <td className="td num text-right">{dollars(c.Budget)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <MonthCalendar month={month} items={calendar} basePath="/marketing/campaigns" />
    </>
  );
}
