import { CircleCheck, CircleDashed, CircleDot, Lock } from 'lucide-react';
import Link from 'next/link';
import { screenCtx } from '@/auth/session';
import { CloseItem, ClosePeriodPanel, ReopenPeriodPanel, RunChecksButton, type CloseItemView } from '@/components/close-items';
import { ExportLink } from '@/components/export-link';
import { Card, cx, EmptyState, PageHeader, RecordLink, Stat, StatusBadge } from '@/components/ui';
import { fmtHours, fmtMoney } from '@/platform/money';
import { close, has } from '@/services';

export const metadata = { title: 'Financials' };

const STEP_ICON = { Done: CircleCheck, Open: CircleDot, Ready: Lock, Waiting: CircleDashed, 'Not checked': CircleDashed } as const;

export default async function Page({ searchParams }: { searchParams: Promise<{ period?: string }> }) {
  const ctx = await screenCtx();
  const { period: asked } = await searchParams;
  if (!has(ctx, 'close.viewReports')) {
    const mine = (await close.myCloseQuestions(ctx)) as CloseItemView[];
    return (
      <>
        <PageHeader title="Financials" lead="Questions the monthly close has for you." />
        <Card>
          {mine.length === 0 ? <EmptyState title="Nothing is waiting on you">When a month is being closed and something of yours needs an answer, it shows up here and on Home.</EmptyState>
            : <ul className="divide-y divide-rule-soft">{mine.map((i) => <CloseItem key={i.Id} item={i} userId={ctx.actor.userId} canManage={false} showPeriod={i.Period ? close.monthLabel(i.Period) : undefined} />)}</ul>}
        </Card>
      </>
    );
  }
  await close.ensureCloseChecks(ctx, { includeCurrent: true });
  const periods = await close.listPeriods(ctx);
  const oldestDue = [...periods].reverse().find((p) => p.ended && p.status !== 'Closed');
  const ym = periods.find((p) => p.period === asked)?.period ?? oldestDue?.period ?? periods[0]!.period;
  const canManage = has(ctx, 'close.closePeriods');
  const [status, report] = await Promise.all([close.closeStatus(ctx, ym), close.periodReport(ctx, ym)]);
  const preview = canManage && status.readyToClose ? await close.closePreview(ctx, ym) : null;
  const t = report.total;

  return (
    <>
      <PageHeader title="Financials" eyebrow="Monthly close"
        lead={oldestDue ? <>{oldestDue.label} is the next month to close. {status.period.Name === oldestDue.period ? status.nextAction : null}</> : 'Every finished month is closed.'} />

      <div className="mb-6 flex gap-2 overflow-x-auto pb-1" role="tablist" aria-label="Months">
        {periods.map((p) => (
          <Link key={p.period} href={`/financials?period=${p.period}`} role="tab" aria-selected={p.period === ym}
            className={cx('flex shrink-0 items-center gap-2 rounded-lg border px-3 py-2 text-[14px] font-semibold transition-colors', p.period === ym ? 'border-ink bg-surface shadow-card' : 'border-rule text-ink-soft hover:border-ink/40')}>
            {p.status === 'Closed' ? <Lock className="size-3.5" aria-hidden /> : null}
            {p.label}
            {p.status !== 'Closed' && p.ended && p.openItems > 0 && <span className="num rounded-full bg-gold px-1.5 text-[12px] text-on-gold" aria-label={`${p.openItems} open items`}>{p.openItems}</span>}
          </Link>
        ))}
      </div>

      <Card className="mb-8">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule-soft px-5 py-4">
          <div className="flex items-center gap-3">
            <h2 className="text-[21px] text-ink">{status.period.Label}</h2>
            <StatusBadge status={status.period.Status} />
            {status.period.Version > 0 && <span className="text-[13px] text-ink-soft">Version {status.period.Version}</span>}
          </div>
          <div className="flex items-center gap-2">
            {has(ctx, 'bank.view') && <Link href={`/financials/bank?period=${ym}`} className="rounded-md border border-rule px-3 py-1.5 text-[13px] font-semibold text-ink hover:border-ink/40">Bank</Link>}
            {has(ctx, 'close.export') && <ExportLink href={`/api/export/period?ym=${ym}`} label="Export report (CSV)" />}
            {status.period.Status !== 'Closed' && canManage && <RunChecksButton period={ym} />}
            {status.period.Status === 'Closed' && has(ctx, 'close.reopenPeriods') && <ReopenPeriodPanel period={ym} label={status.period.Label} />}
          </div>
        </div>
        <div className="grid grid-cols-2 divide-rule-soft max-md:divide-y md:grid-cols-4 md:divide-x">
          <Stat label="Hours" value={fmtHours(t.minutes)} sub={`${fmtHours(t.billableMinutes)} billable`} />
          {t.revenue != null && <Stat label="Revenue" value={fmtMoney(t.revenue, true)} sub="Earned, not cash received" />}
          {t.totalCost != null && <Stat label="Cost" value={fmtMoney(t.totalCost, true)} sub="Time at internal rates, plus expenses" />}
          {t.margin != null && <Stat label="Margin" value={fmtMoney(t.margin, true)} tone={t.margin < 0 ? 'negative' : undefined} sub={t.marginPercent != null ? `${t.marginPercent}% of revenue` : 'No revenue'} />}
        </div>
        <p className="border-t border-rule-soft px-5 py-2.5 text-[13px] text-ink-soft">{report.basis}{status.period.ReopenReason && status.period.Status !== 'Closed' ? ` Reopened: ${status.period.ReopenReason}` : ''}</p>
      </Card>

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <section aria-labelledby="h-checklist">
          <h2 id="h-checklist" className="mb-3 text-[19px] text-ink">Close checklist</h2>
          <div className="space-y-4">
            {status.steps.map((st) => {
              const Icon = STEP_ICON[st.state as keyof typeof STEP_ICON] ?? CircleDashed;
              return (
                <Card key={st.step} className="overflow-hidden">
                  <div className="flex items-start gap-3 px-5 py-3.5">
                    <Icon className={cx('mt-0.5 size-5 shrink-0', st.state === 'Done' ? 'text-ink-soft' : 'text-ink')} aria-hidden />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline justify-between gap-3">
                        <h3 className="text-[16px] text-ink">{st.step}. {st.name}</h3>
                        <span className="shrink-0 text-[13px] font-semibold text-ink-soft">{st.state === 'Open' ? `${st.items.filter((i) => i.Status === 'Open').length} open` : st.state}</span>
                      </div>
                      <p className="text-[14px] text-ink-soft">{st.purpose}</p>
                    </div>
                  </div>
                  {st.items.length > 0 && <ul className="divide-y divide-rule-soft border-t border-rule-soft">{(st.items as CloseItemView[]).map((i) => <CloseItem key={i.Id} item={i} userId={ctx.actor.userId} canManage={canManage && status.period.Status !== 'Closed'} />)}</ul>}
                  {st.step === 6 && status.period.Status !== 'Closed' && canManage && (
                    <div className="border-t border-rule-soft">
                      {!status.ended ? <p className="px-5 py-4 text-[14px] text-ink-soft">{status.nextAction} Until then the checks above run as an early warning.</p>
                        : <ClosePeriodPanel period={ym} label={status.period.Label} ready={status.readyToClose}
                            summary={preview ? { locks: preview.locks, revenue: preview.totals.revenue != null ? fmtMoney(preview.totals.revenue, true) : null, cost: preview.totals.totalCost != null ? fmtMoney(preview.totals.totalCost, true) : null, margin: preview.totals.margin != null ? fmtMoney(preview.totals.margin, true) : null } : null} />}
                    </div>
                  )}
                </Card>
              );
            })}
          </div>
        </section>

        <section aria-labelledby="h-report">
          <h2 id="h-report" className="mb-3 text-[19px] text-ink">By project</h2>
          <Card className="overflow-hidden">
            {report.projects.length === 0 ? <EmptyState title="No activity this month">No time, expenses or revenue fall in {status.period.Label}.</EmptyState> : (
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead><tr><th className="th">Project</th><th className="th text-right">Hours</th>{t.revenue != null && <th className="th text-right">Revenue</th>}{t.margin != null && <th className="th text-right">Margin</th>}</tr></thead>
                  <tbody>
                    {report.projects.map((p) => (
                      <tr key={p.Id} className="row">
                        <td className="td"><RecordLink href={`/projects/${p.Id}`}>{p.Name}</RecordLink></td>
                        <td className="td num text-right">{fmtHours(p.minutes)}</td>
                        {t.revenue != null && <td className="td num text-right">{fmtMoney(p.revenue, true)}</td>}
                        {t.margin != null && <td className={cx('td num text-right font-semibold', (p.margin ?? 0) < 0 && 'text-signal')}>{p.marginPercent != null ? `${p.marginPercent}%` : fmtMoney(p.margin, true)}</td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
          <p className="mt-3 text-[13px] text-ink-soft">How the close works, step by step, is written down in <code>docs/close-process.md</code>. Ask your agent to “run the close” and it will put each open question to you.</p>
        </section>
      </div>
    </>
  );
}
