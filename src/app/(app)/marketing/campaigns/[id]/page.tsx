import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, PageHeader, StatusBadge } from '@/components/ui';
import { has, OpsError, records } from '@/services';
import { CampaignAssets } from '../assets';
import { MonthCalendar } from '../calendar';
import { EditCampaign } from '../edit-campaign';
import { Members, type MemberPage } from '../members';
import { assetsFor, membersFor, monthCalendarFor } from '../ops';

export const metadata = { title: 'Campaign' };

const dollars = (cents: unknown) => (cents === null || cents === undefined ? '—' : `$${(Number(cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

export default async function CampaignPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ month?: string }> }) {
  const { id } = await params;
  const ctx = await screenCtx();
  if (!has(ctx, 'marketing.view')) notFound();
  let c;
  try { c = await records.get(ctx, 'Campaign', id); } catch (e) { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; }
  const asked = (await searchParams).month;
  const month = asked && /^\d{4}-(0[1-9]|1[0-2])$/.test(asked) ? asked : (c.StartDate ? String(c.StartDate).slice(0, 7) : ctx.now.toISOString().slice(0, 7));
  const [assets, calendar, members] = await Promise.all([
    assetsFor(ctx, id),
    monthCalendarFor(ctx, month),
    membersFor(ctx, { campaignId: id }),
  ]);
  const canEdit = has(ctx, 'marketing.edit');
  const cents = c.Budget === null || c.Budget === undefined ? '' : (Number(c.Budget) / 100).toFixed(2);
  const mine = calendar.filter((i) => i.CampaignId === id);
  return (
    <>
      <PageHeader
        eyebrow={<Link href="/marketing/campaigns" className="hover:underline">Campaigns</Link>} title={String(c.Name)}
        lead={c.Goal ? String(c.Goal) : undefined} actions={<div className="flex items-center gap-3"><StatusBadge status={c.Status as string} />{canEdit && (
          <EditCampaign campaignId={id} initial={{
            name: String(c.Name), status: String(c.Status ?? 'Planned'), startDate: c.StartDate ? String(c.StartDate).slice(0, 10) : '', endDate: c.EndDate ? String(c.EndDate).slice(0, 10) : '',
            budgetDollars: cents, goalMetric: c.GoalMetric ? String(c.GoalMetric) : '', goalTarget: c.GoalTarget === null || c.GoalTarget === undefined ? '' : String(c.GoalTarget),
          }} />
        )}</div>}
      />
      <Card className="mb-6 grid grid-cols-2 gap-4 p-4 md:grid-cols-4">
        <div><div className="text-[12px] font-semibold uppercase tracking-wider text-ink-soft">Budget</div><div className="num text-[20px] font-extrabold text-ink">{dollars(c.Budget)}</div></div>
        <div><div className="text-[12px] font-semibold uppercase tracking-wider text-ink-soft">Starts</div><div className="num text-[20px] font-extrabold text-ink">{c.StartDate ? String(c.StartDate) : '—'}</div></div>
        <div><div className="text-[12px] font-semibold uppercase tracking-wider text-ink-soft">Ends</div><div className="num text-[20px] font-extrabold text-ink">{c.EndDate ? String(c.EndDate) : '—'}</div></div>
        <div><div className="text-[12px] font-semibold uppercase tracking-wider text-ink-soft">Tracking name</div><div className="num text-[16px] font-semibold text-ink">{c.UtmCampaign ? String(c.UtmCampaign) : '—'}</div></div>
      </Card>
      {c.GoalMetric ? <p className="mb-6 text-[15px] text-ink">Goal: <span className="font-semibold">{c.GoalTarget !== null && c.GoalTarget !== undefined ? `${String(c.GoalTarget)} ` : ''}{String(c.GoalMetric).toLowerCase()}</span></p> : null}
      <Members campaignId={id} initial={members as unknown as MemberPage} canEdit={canEdit} />
      <CampaignAssets
        campaignId={id} assets={JSON.parse(JSON.stringify(assets))} canEdit={canEdit}
        canEditJourneys={has(ctx, 'automation.edit')} canEditSequences={has(ctx, 'marketing.salesSequences')}
      />
      <MonthCalendar month={month} items={mine} basePath={`/marketing/campaigns/${id}`} />
    </>
  );
}
