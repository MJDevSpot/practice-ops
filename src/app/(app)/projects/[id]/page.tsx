import Link from 'next/link';
import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { RecordForm } from '@/components/record-form';
import { Card, EmptyState, PageHeader, RecordLink, Stat, StatusBadge, ViaAgent } from '@/components/ui';
import { fmtHours, fmtMoney } from '@/platform/money';
import { basecamp, contracts, has, OpsError, portalAccess, records, time, today, core } from '@/services';
import { BasecampCard } from './basecamp-card';
import { PortalAccess, type PortalContact } from './portal-access';
import { TaskShare } from './task-share';
import { TaskStatus } from './task-status';

export default async function ProjectPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await screenCtx();
  const s = await contracts.projectSummary(ctx, id).catch((e) => { if (e instanceof OpsError && e.code === 'NOT_FOUND') notFound(); throw e; });
  const p = s.project;
  const day = today(ctx);
  const [account, contract, recent, statuses, users] = await Promise.all([
    records.get(ctx, 'Account', p.AccountId),
    has(ctx, 'contracts.view') ? records.get(ctx, 'Contract', p.ContractId) : null,
    time.listTime(ctx, { from: core.addDays(day, -30), to: day, project: p.Id, user: has(ctx, 'time.viewAll') ? 'all' : undefined }),
    records.query(ctx, 'PicklistValue', { fields: ['Name', 'ProjectId'], where: [{ field: 'ObjectName', value: 'ProjectTask' }, { field: 'FieldName', value: 'Status' }], orderBy: [{ field: 'SortOrder' }] }),
    records.query(ctx, 'User', { fields: ['Name'], where: [{ field: 'IsActive', value: true }] }),
  ]);
  const [portal, bc] = await Promise.all([portalAccess.listPortalAccess(ctx, p.Id), basecamp.projectBasecamp(ctx, p.Id)]);
  const td = s.toDate;
  // A project with its own stages (matched to its Basecamp card table, say) uses those; otherwise the workspace statuses.
  const own = statuses.records.filter((r) => r.ProjectId === p.Id);
  const options = (own.length ? own : statuses.records.filter((r) => !r.ProjectId)).map((r) => r.Name as string);
  const canManage = has(ctx, 'projects.manage');
  return (
    <>
      <PageHeader eyebrow={<>{p.ProjectNumber} · <RecordLink href={`/accounts/${account.Id}`}>{account.Name}</RecordLink></>} title={p.Name}
        lead={contract ? <>Delivered under <RecordLink href={`/contracts/${contract.Id}`}>{contract.Name}</RecordLink>.</> : undefined}
        actions={<StatusBadge status={p.Status} />} />

      <Card className="mb-8 grid grid-cols-2 divide-rule-soft max-md:divide-y md:grid-cols-5 md:divide-x">
        <Stat label="Hours to date" value={fmtHours(td.minutes)} sub={`${fmtHours(td.billableMinutes)} billable`} />
        {td.revenue != null && <Stat label="Revenue to date" value={fmtMoney(td.revenue, true)} sub={`${fmtMoney(s.thisMonth.revenue, true)} this month`} />}
        {td.totalCost != null && <Stat label="Cost to date" value={fmtMoney(td.totalCost, true)} sub={s.budgetBurnPercent != null ? `${s.budgetBurnPercent}% of budget` : `${fmtMoney(td.expenseCost, true)} in expenses`} />}
        {td.margin != null && <Stat label="Margin" value={td.marginPercent != null ? `${td.marginPercent}%` : '—'} sub={fmtMoney(td.margin, true)} tone={td.margin < 0 ? 'negative' : undefined} />}
        {td.realizedRate != null && <Stat label="Realized rate" value={fmtMoney(td.realizedRate, true)} sub="Revenue per hour worked" />}
      </Card>

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <section aria-labelledby="h-tasks">
          <div className="mb-3 flex items-center justify-between">
            <h2 id="h-tasks" className="text-[19px] text-ink">Tasks <Link href={`/projects/${p.Id}/client`} className="ml-2 text-[14px] font-semibold text-ink-soft underline decoration-rule underline-offset-4 hover:text-ink">Client preview</Link></h2>
            {canManage && <RecordForm kind="record" object="ProjectTask" fixed={{ ProjectId: p.Id }} title="New task" trigger="New task" variant="secondary" fields={[
              { name: 'Name', label: 'Task', required: true },
              { name: 'Status', label: 'Status', type: 'select', required: true, default: options.includes('To do') ? 'To do' : options[0], options: options.map((o) => ({ value: o, label: o })), half: true },
              { name: 'Priority', label: 'Priority', type: 'select', required: true, default: 'Normal', options: ['Low', 'Normal', 'High', 'Urgent'].map((o) => ({ value: o, label: o })), half: true },
              { name: 'AssigneeId', label: 'Assignee', type: 'select', options: users.records.map((u) => ({ value: u.Id, label: u.Name })), half: true },
              { name: 'DueDate', label: 'Due', type: 'date', half: true },
            ]} />}
          </div>
          <Card className="overflow-hidden">
            {s.tasks.length === 0 ? <EmptyState title="No tasks yet">Tasks are the client delivery work that time is logged against.</EmptyState> : (
              <ul className="divide-y divide-rule-soft">
                {s.tasks.map((t) => (
                  <li key={t.Id} className="flex flex-wrap items-center gap-3 px-4 py-2.5">
                    <div className="min-w-0 flex-1">
                      <div className={`truncate text-[15px] font-semibold ${t.StatusGroup === 'Done' || t.StatusGroup === 'Closed' ? 'text-ink-soft line-through decoration-rule' : ''}`}>{t.Name}</div>
                      <div className="num text-[13px] text-ink-soft">{t.TaskNumber}{t.DueDate && ` · due ${t.DueDate}`}{t.Priority !== 'Normal' && ` · ${t.Priority}`}</div>
                    </div>
                    {canManage && <TaskShare task={{ Id: t.Id, Name: t.Name, Visibility: t.Visibility, ClientTitle: t.ClientTitle, ClientDescription: t.ClientDescription, WaitingOnClient: t.WaitingOnClient }} />}
                    {canManage ? <TaskStatus id={t.Id} status={t.Status} options={options} /> : <StatusBadge status={t.Status} />}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </section>

        <div className="space-y-8">
        {portal.contacts.length > 0 && (
          <section aria-labelledby="h-portal">
            <h2 id="h-portal" className="mb-3 text-[19px] text-ink">Client portal access</h2>
            <Card className="overflow-hidden"><PortalAccess projectId={p.Id} contacts={portal.contacts as PortalContact[]} canManage={has(ctx, 'portal.manageAccess')} /></Card>
          </section>
        )}
        <section aria-labelledby="h-basecamp">
          <h2 id="h-basecamp" className="mb-3 text-[19px] text-ink">Basecamp</h2>
          <Card className="p-4"><BasecampCard projectId={p.Id} data={bc} /></Card>
        </section>
        <section aria-labelledby="h-time">
          <h2 id="h-time" className="mb-3 text-[19px] text-ink">Time, last 30 days</h2>
          <Card className="overflow-hidden">
            {recent.entries.length === 0 ? <EmptyState title="No time in the last 30 days" /> : (
              <ul className="divide-y divide-rule-soft">
                {recent.entries.slice(0, 14).map((e) => (
                  <li key={e.Id} className="flex items-center gap-3 px-4 py-2.5">
                    <span className="num w-12 text-right font-display text-[16px] font-extrabold text-ink">{fmtHours(e.DurationMinutes)}</span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[14px]">{e.Description ?? e.TaskName ?? e.CategoryName}</div>
                      <div className="num text-[13px] text-ink-soft">{e.WorkDate} · {e.UserName}{e.CategoryName && ` · ${e.CategoryName}`}</div>
                    </div>
                    {e.Source === 'Agent' && <ViaAgent />}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </section>
        </div>
      </div>
    </>
  );
}
