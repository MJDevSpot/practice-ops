import { screenCtx } from '@/auth/session';
import { core, has, records, time, today } from '@/services';
import { TimeBoard } from './time-board';

export const metadata = { title: 'Time' };

export default async function TimePage({ searchParams }: { searchParams: Promise<{ week?: string; project?: string; duration?: string }> }) {
  const sp = await searchParams;
  const ctx = await screenCtx();
  const day = today(ctx);
  const settings = await core.getSettings(ctx);
  const from = core.weekStartOf(/^\d{4}-\d{2}-\d{2}$/.test(sp.week ?? '') ? sp.week! : day, settings.weekStart);
  const [week, tasks] = await Promise.all([
    time.listTime(ctx, { from, to: core.addDays(from, 6) }),
    has(ctx, 'projects.view') ? records.query(ctx, 'ProjectTask', { fields: ['Name', 'ProjectId'], where: [{ field: 'StatusGroup', op: 'in', value: ['Not started', 'Active'] }], orderBy: [{ field: 'Name' }], limit: 500 }) : { records: [] },
  ]);
  return (
    <TimeBoard
      key={from}
      from={from}
      today={day}
      prevWeek={core.addDays(from, -7)}
      nextWeek={core.addDays(from, 7)}
      entries={week.entries.map((e) => ({
        Id: e.Id, WorkDate: e.WorkDate, DurationMinutes: e.DurationMinutes, ProjectId: e.ProjectId, ProjectName: e.ProjectName, TaskName: e.TaskName,
        CategoryName: e.CategoryName, Description: e.Description, IsBillable: e.IsBillable, Status: e.Status, Source: e.Source,
      }))}
      tasks={tasks.records.map((t) => ({ Id: t.Id, Name: t.Name, ProjectId: t.ProjectId }))}
      prefill={{ project: sp.project, minutes: sp.duration ? Number(sp.duration) : undefined }}
      requireCategory={settings.requireCategory}
    />
  );
}
