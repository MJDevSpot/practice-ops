import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { Card, EmptyState, PageHeader, RecordLink, StatusBadge } from '@/components/ui';
import { has, OpsError, records } from '@/services';
import { MonthCalendar } from '../calendar';
import { monthCalendarFor } from '../ops';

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
  const [broadcasts, sequences, calendar] = await Promise.all([
    records.query(ctx, 'Broadcast', { fields: ['Name', 'Status', 'ScheduledAt', 'Sent'], where: [{ field: 'CampaignId', value: id }], orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 100 }),
    records.query(ctx, 'Sequence', { fields: ['Name', 'Status', 'Kind'], where: [{ field: 'CampaignId', value: id }], orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 100 }),
    monthCalendarFor(ctx, month),
  ]);
  const mine = calendar.filter((i) => i.CampaignId === id);
  return (
    <>
      <PageHeader
        eyebrow={<Link href="/marketing/campaigns" className="hover:underline">Campaigns</Link>} title={String(c.Name)}
        lead={c.Goal ? String(c.Goal) : undefined} actions={<StatusBadge status={c.Status as string} />}
      />
      <Card className="mb-6 grid grid-cols-2 gap-4 p-4 md:grid-cols-4">
        <div><div className="text-[12px] font-semibold uppercase tracking-wider text-ink-soft">Budget</div><div className="num text-[20px] font-extrabold text-ink">{dollars(c.Budget)}</div></div>
        <div><div className="text-[12px] font-semibold uppercase tracking-wider text-ink-soft">Starts</div><div className="num text-[20px] font-extrabold text-ink">{c.StartDate ? String(c.StartDate) : '—'}</div></div>
        <div><div className="text-[12px] font-semibold uppercase tracking-wider text-ink-soft">Ends</div><div className="num text-[20px] font-extrabold text-ink">{c.EndDate ? String(c.EndDate) : '—'}</div></div>
        <div><div className="text-[12px] font-semibold uppercase tracking-wider text-ink-soft">Tracking name</div><div className="num text-[16px] font-semibold text-ink">{c.UtmCampaign ? String(c.UtmCampaign) : '—'}</div></div>
      </Card>
      <div className="mb-6 grid gap-6 md:grid-cols-2">
        <Card className="overflow-x-auto">
          <h2 className="px-4 pt-4 text-[19px] text-ink">Broadcasts</h2>
          {broadcasts.records.length === 0 ? <EmptyState title="No broadcasts">Attach a broadcast to this campaign when you set it up.</EmptyState> : (
            <table className="w-full"><tbody>
              {broadcasts.records.map((b) => (
                <tr key={String(b.Id)} className="row">
                  <td className="td"><RecordLink href={`/marketing/broadcasts/${String(b.Id)}`}>{String(b.Name)}</RecordLink></td>
                  <td className="td"><StatusBadge status={b.Status as string} /></td>
                  <td className="td num text-right">{b.ScheduledAt ? String(b.ScheduledAt).slice(0, 10) : '—'}</td>
                </tr>
              ))}
            </tbody></table>
          )}
        </Card>
        <Card className="overflow-x-auto">
          <h2 className="px-4 pt-4 text-[19px] text-ink">Sequences</h2>
          {sequences.records.length === 0 ? <EmptyState title="No sequences">Attach a sequence to this campaign when you set it up.</EmptyState> : (
            <table className="w-full"><tbody>
              {sequences.records.map((s) => (
                <tr key={String(s.Id)} className="row">
                  <td className="td"><RecordLink href={`/marketing/sequences/${String(s.Id)}`}>{String(s.Name)}</RecordLink></td>
                  <td className="td">{String(s.Kind)}</td>
                  <td className="td"><StatusBadge status={s.Status as string} /></td>
                </tr>
              ))}
            </tbody></table>
          )}
        </Card>
      </div>
      <MonthCalendar month={month} items={mine} basePath={`/marketing/campaigns/${id}`} />
    </>
  );
}
