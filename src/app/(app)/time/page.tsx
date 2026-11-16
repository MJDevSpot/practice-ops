import Link from 'next/link';
import { screenCtx } from '@/auth/session';
import { ExportLink } from '@/components/export-link';
import { cx } from '@/components/ui';
import { core, has, records, time, today } from '@/services';
import { TimeBoard } from './time-board';
import { WeekGrid } from './week-grid';

export const metadata = { title: 'Time' };

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export default async function TimePage({ searchParams }: { searchParams: Promise<{ week?: string; project?: string; duration?: string; view?: string; day?: string }> }) {
  const sp = await searchParams;
  const ctx = await screenCtx();
  const day = today(ctx);
  const settings = await core.getSettings(ctx);
  const from = core.weekStartOf(DATE.test(sp.week ?? '') ? sp.week! : day, settings.weekStart);
  const view = sp.view === 'week' ? 'week' : 'day';
  const tasksQuery = has(ctx, 'projects.view')
    ? records.query(ctx, 'ProjectTask', { fields: ['Name', 'ProjectId'], where: [{ field: 'StatusGroup', op: 'in', value: ['Not started', 'Active'] }], orderBy: [{ field: 'Name' }], limit: 500 })
    : Promise.resolve({ records: [] as { Id: string; Name: string; ProjectId: string }[] });
  const tasks = (await tasksQuery).records.map((t) => ({ Id: t.Id, Name: t.Name, ProjectId: t.ProjectId }));
  const tab = (v: 'day' | 'week', label: string) => (
    <Link href={`/time?${v === 'week' ? 'view=week&' : ''}week=${from}`} aria-current={view === v ? 'page' : undefined}
      className={cx('-mb-px border-b-2 px-3.5 py-2 text-[15px] font-semibold transition-colors', view === v ? 'border-ink text-ink' : 'border-transparent text-ink-soft hover:text-ink')}>{label}</Link>
  );
  const nav = (
    <nav className="mb-5 flex items-end justify-between gap-3 border-b border-rule" aria-label="Time views">
      <div className="flex gap-1">{tab('day', 'Day')}{tab('week', 'Week grid')}</div>
      <div className="mb-2 flex items-center gap-3">
        {has(ctx, 'time.approve') && <Link href="/time/approvals" className="text-[15px] font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4 hover:decoration-ink">Approve time</Link>}
        {has(ctx, 'close.export') && <ExportLink href={`/api/export/time?from=${from}&to=${core.addDays(from, 6)}`} label="Export week (CSV)" />}
      </div>
    </nav>
  );

  if (view === 'week') {
    const grid = await time.weekGrid(ctx, { weekOf: from });
    return (
      <>
        {nav}
        <WeekGrid grid={grid} today={day} prevWeek={core.addDays(from, -7)} nextWeek={core.addDays(from, 7)} allowFuture={settings.allowFutureEntries} tasks={tasks} />
      </>
    );
  }

  const week = await time.listTime(ctx, { from, to: core.addDays(from, 6) });
  return (
    <>
      {nav}
      <TimeBoard
        key={from}
        from={from}
        today={day}
        initialDay={DATE.test(sp.day ?? '') ? sp.day : undefined}
        prevWeek={core.addDays(from, -7)}
        nextWeek={core.addDays(from, 7)}
        entries={week.entries.map((e) => ({
          Id: e.Id, WorkDate: e.WorkDate, DurationMinutes: e.DurationMinutes, ProjectId: e.ProjectId, ProjectName: e.ProjectName, TaskName: e.TaskName,
          CategoryName: e.CategoryName, Description: e.Description, IsBillable: e.IsBillable, Status: e.Status, Source: e.Source,
        }))}
        tasks={tasks}
        prefill={{ project: sp.project, minutes: sp.duration ? Number(sp.duration) : undefined }}
        requireCategory={settings.requireCategory}
      />
    </>
  );
}
