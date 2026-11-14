import Link from 'next/link';
import { screenCtx } from '@/auth/session';
import { Card, EmptyState, PageHeader, RecordLink, Stat, ViaAgent } from '@/components/ui';
import { fmtHours, fmtMoney } from '@/platform/money';
import { CloseItem, type CloseItemView } from '@/components/close-items';
import { close, contracts, core, has, records, time, today } from '@/services';

export const metadata = { title: 'Home' };

export default async function Home() {
  const ctx = await screenCtx();
  const day = today(ctx);
  const settings = await core.getSettings(ctx);
  const weekFrom = core.weekStartOf(day, settings.weekStart);
  const ym = core.monthOf(day);
  const canSeeProjects = has(ctx, 'projects.view');
  // Finished months that are not closed get their checks re-run here, so questions reach people without anyone starting the close.
  await close.ensureCloseChecks(ctx);
  const questions = (await close.myCloseQuestions(ctx)) as CloseItemView[];
  const [week, month, period, activity] = await Promise.all([
    time.listTime(ctx, { from: weekFrom, to: core.addDays(weekFrom, 6) }),
    canSeeProjects ? contracts.projectFinancials(ctx, { from: core.monthStart(ym), to: core.monthEnd(ym) }) : null,
    core.periodFor(ctx, day),
    has(ctx, 'admin.viewAudit') ? records.query(ctx, 'AuditEvent', { orderBy: [{ field: 'EventDate', dir: 'desc' }], limit: 9, where: [{ field: 'Channel', op: 'ne', value: 'Job' }, { field: 'ObjectType', op: 'in', value: ['TimeEntry', 'Contract', 'Project', 'ProjectTask', 'Account', 'ContractLineItem', 'ProjectExpense', 'CostRate', 'PermissionGrant'] }] }) : null,
  ]);
  const monthName = new Date(`${ym}-15T00:00:00Z`).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
  const date = new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
  const t = month?.total;
  const busy = month?.projects.filter((p) => p.minutes > 0 || (p.revenue ?? 0) !== 0) ?? [];

  return (
    <>
      <PageHeader eyebrow={date} title={`Hello, ${ctx.actor.name.split(' ')[0]}`}
        lead={<>{monthName} is {String(period.Status).toLowerCase()}. You have logged <strong className="num text-ink">{fmtHours(week.totalMinutes)}</strong> this week, <strong className="num text-ink">{fmtHours(week.billableMinutes)}</strong> of it billable.</>} />

      <Card className="mb-8 grid grid-cols-2 divide-rule-soft max-md:divide-y md:grid-cols-4 md:divide-x">
        <Stat label="This week" value={fmtHours(week.totalMinutes)} sub={`${fmtHours(week.billableMinutes)} billable`} />
        {t?.revenue != null && <Stat label={`${monthName} revenue`} value={fmtMoney(t.revenue, true)} sub="Earned on the contract schedule" />}
        {t?.totalCost != null && <Stat label={`${monthName} cost`} value={fmtMoney(t.totalCost, true)} sub={`${fmtHours(t.minutes)} at internal rates`} />}
        {t?.margin != null && <Stat label={`${monthName} margin`} value={fmtMoney(t.margin, true)} tone={t.margin < 0 ? 'negative' : undefined} sub={t.marginPercent != null ? `${t.marginPercent}% of revenue` : 'No revenue yet'} />}
      </Card>

      {questions.length > 0 && (
        <section aria-labelledby="h-needs" className="mb-8">
          <div className="mb-3 flex items-baseline justify-between gap-3">
            <h2 id="h-needs" className="text-[19px] text-ink">The close needs you</h2>
            {has(ctx, 'close.viewReports') && <Link href="/financials" className="text-[14px] font-semibold text-ink hover:underline">Open the close</Link>}
          </div>
          <Card className="overflow-hidden ring-1 ring-gold/60">
            <ul className="divide-y divide-rule-soft">
              {questions.slice(0, 6).map((q) => <CloseItem key={q.Id} item={q} userId={ctx.actor.userId} canManage={false} showPeriod={q.Period ? close.monthLabel(q.Period) : undefined} />)}
            </ul>
            {questions.length > 6 && <div className="border-t border-rule-soft px-5 py-3 text-[14px] text-ink-soft">And {questions.length - 6} more on the Financials page.</div>}
          </Card>
        </section>
      )}

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <section aria-labelledby="h-projects">
          <h2 id="h-projects" className="mb-3 text-[19px] text-ink">Projects this month</h2>
          <Card className="overflow-hidden">
            {busy.length === 0 ? (
              <EmptyState title="Nothing logged this month yet">Log time from the Time page, or press Ctrl K and type “1.5h” and a project name.</EmptyState>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead><tr><th className="th">Project</th><th className="th text-right">Hours</th>{t?.revenue != null && <th className="th text-right">Revenue</th>}{t?.totalCost != null && <th className="th text-right">Cost</th>}{t?.margin != null && <th className="th text-right">Margin</th>}</tr></thead>
                  <tbody>
                    {busy.map((p) => (
                      <tr key={p.project.Id} className="row">
                        <td className="td"><RecordLink href={`/projects/${p.project.Id}`}>{p.project.Name}</RecordLink></td>
                        <td className="td num text-right">{fmtHours(p.minutes)}</td>
                        {t?.revenue != null && <td className="td num text-right">{fmtMoney(p.revenue, true)}</td>}
                        {t?.totalCost != null && <td className="td num text-right">{fmtMoney(p.totalCost, true)}</td>}
                        {t?.margin != null && <td className={`td num text-right font-semibold ${(p.margin ?? 0) < 0 ? 'text-signal' : ''}`}>{p.marginPercent != null ? `${p.marginPercent}%` : fmtMoney(p.margin, true)}</td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </section>

        <section aria-labelledby="h-activity">
          <h2 id="h-activity" className="mb-3 text-[19px] text-ink">Recent changes</h2>
          <Card>
            {!activity?.records.length ? (
              <EmptyState title="No changes yet">Every change, by a person or an agent, is recorded here.</EmptyState>
            ) : (
              <ul className="divide-y divide-rule-soft">
                {activity.records.map((e) => (
                  <li key={e.Id} className="flex items-start justify-between gap-3 px-5 py-3">
                    <div className="min-w-0">
                      <div className="truncate text-[15px]"><span className="font-semibold">{verb(e.Action)}</span> {label(e.ObjectType)} <span className="text-ink-soft">{e.RecordName}</span></div>
                      <div className="text-[13px] text-ink-soft">{ago(e.EventDate, ctx.now)}</div>
                    </div>
                    {e.Channel === 'MCP' && <ViaAgent />}
                  </li>
                ))}
              </ul>
            )}
            {activity && <div className="border-t border-rule-soft px-5 py-3 text-[14px]"><Link href="/settings?tab=audit" className="font-semibold text-ink hover:underline">Open the audit log</Link></div>}
          </Card>
        </section>
      </div>
    </>
  );
}

const verb = (a: string) => ({ Create: 'Added', Update: 'Changed', Delete: 'Deleted', Undelete: 'Restored', Approve: 'Approved', Grant: 'Granted', Revoke: 'Revoked' })[a] ?? a;
const label = (o: string) => o.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
function ago(iso: string, now: Date): string {
  const mins = Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 60000));
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 60 * 24) return `${Math.round(mins / 60)} hr ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
