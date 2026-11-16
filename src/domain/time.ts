import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { has, need, today, withTx, type Ctx } from '../platform/context';
import { denied, invalid, OpsError } from '../platform/errors';
import { laborCost } from '../platform/money';
import { OBJECTS } from '../platform/objects';
import { audit, create, loadRaw, query, registerHooks, remove, resolve, update } from '../platform/records';
import { addDays, getSettings, openPeriodFor, weekStartOf } from './core';

/** The user's internal cost rate on a date: a project-specific rate wins over the general one. */
export async function costRateOn(ctx: Ctx, userId: string, projectId: string, date: string): Promise<number | null> {
  const [r] = await rows<{ hourly_cost: string }>(ctx.db, sql`select "hourly_cost" from "cost_rate"
    where "user_id" = ${userId} and not "is_deleted" and "effective_start_date" <= ${date}::date
      and ("effective_end_date" is null or "effective_end_date" >= ${date}::date)
      and ("project_id" = ${projectId} or "project_id" is null)
    order by ("project_id" is not null) desc, "effective_start_date" desc limit 1`);
  return r ? Number(r.hourly_cost) : null;
}

registerHooks('TimeEntry', {
  async beforeSave(ctx, next, prev) {
    const mine = next.UserId === ctx.actor.userId && (!prev || prev.UserId === ctx.actor.userId);
    if (!mine && !has(ctx, 'time.editOthers')) throw denied("change another person's time", "Edit others' time");
    if (mine && !has(ctx, prev ? 'time.editOwn' : 'time.logOwn')) throw denied(prev ? 'edit your time' : 'log time', prev ? 'Edit own time' : 'Log own time');
    if (prev?.Status === 'Locked') {
      throw new OpsError('PERIOD_CLOSED', 'This entry is locked by a closed period.', 'Log an adjusting entry in the open period instead.');
    }
    const s = await getSettings(ctx);
    const project = await loadRaw(ctx, OBJECTS.Project!, next.ProjectId, { unscoped: true });
    if (!project) throw invalid('That project does not exist.');
    if (project.Status !== 'Active' && (!prev || prev.ProjectId !== next.ProjectId)) {
      throw invalid(`${project.Name} is ${String(project.Status).toLowerCase()}, so time cannot be logged to it.`, 'Set the project to Active, or pick another project.');
    }
    for (const [field, object, label] of [['ProjectTaskId', 'ProjectTask', 'task'], ['ContractLineItemId', 'ContractLineItem', 'contract line']] as const) {
      if (!next[field]) continue;
      const child = await loadRaw(ctx, OBJECTS[object]!, next[field], { unscoped: true });
      if (child?.ProjectId !== next.ProjectId) throw invalid(`That ${label} does not belong to ${project.Name}.`);
    }
    if (s.requireTask && !next.ProjectTaskId) throw invalid('A task is required on every time entry.', 'Pick a task, or turn the requirement off in Settings.');
    if (s.requireCategory && !next.TimeCategoryId) throw invalid('A category is required on every time entry.', 'Pick a category such as Build or Meetings.');
    if (s.requireDescription && !next.Description) throw invalid('A description is required on every time entry.');
    if (next.TimeCategoryId) {
      const cat = await loadRaw(ctx, OBJECTS.TimeCategory!, next.TimeCategoryId, { unscoped: true });
      if (!cat?.IsActive && next.TimeCategoryId !== prev?.TimeCategoryId) throw invalid('That category is retired.', 'Pick an active category.');
      const allowed: string[] = project.AllowedTimeCategoryIds ?? [];
      if (allowed.length && !allowed.includes(next.TimeCategoryId)) throw invalid(`${cat?.Name} is not allowed on ${project.Name}.`);
      next.IsBillable ??= cat?.IsBillableDefault ?? true;
    }
    next.IsBillable ??= true;
    if (typeof next.DurationMinutes === 'number') {
      if (next.DurationMinutes < 0 && !next.IsPriorPeriodAdjustment) throw invalid('Duration must be greater than zero.', 'Negative time is allowed only on a prior-period adjustment.');
      if (s.rounding && next.DurationMinutes !== 0 && next.DurationMinutes !== prev?.DurationMinutes) {
        // Nearest increment, never less than one: 7 minutes is 15, 38 is 45, and a correction of -20 is -15.
        const sign = Math.sign(next.DurationMinutes);
        next.DurationMinutes = sign * Math.max(s.rounding, Math.round(Math.abs(next.DurationMinutes) / s.rounding) * s.rounding);
      }
      if (Math.abs(next.DurationMinutes) > 24 * 60) throw invalid('One entry cannot be longer than 24 hours.');
    }
    if (!s.allowFutureEntries && next.WorkDate > today(ctx)) throw invalid('Time cannot be logged for a future date.', 'Use today or an earlier date.');
    if (prev && prev.WorkDate !== next.WorkDate) await openPeriodFor(ctx, prev.WorkDate, 'time');
    next.FinancialPeriodId = (await openPeriodFor(ctx, next.WorkDate, 'time')).Id;
    // Cost is copied from the rate on the work date and frozen. A later rate change never touches a saved entry;
    // the rate is looked up again only when the person, project or date of this entry changes.
    if (!prev || prev.UserId !== next.UserId || prev.ProjectId !== next.ProjectId || prev.WorkDate !== next.WorkDate) {
      next.CostRateSnapshot = await costRateOn(ctx, next.UserId, next.ProjectId, next.WorkDate);
    }
    next.CostAmount = next.CostRateSnapshot == null ? null : laborCost(next.DurationMinutes, next.CostRateSnapshot);
    if (!prev) {
      next.Source ??= ctx.channel === 'MCP' ? 'Agent' : 'Screen';
      next.Status = s.autoApprove ? 'Approved' : 'Draft';
      if (s.autoApprove) Object.assign(next, { ApprovedById: ctx.actor.userId, ApprovedDate: ctx.now.toISOString() });
    }
  },
  async beforeDelete(ctx, row) {
    const mine = row.UserId === ctx.actor.userId;
    if (!has(ctx, mine ? 'time.editOwn' : 'time.editOthers')) throw denied('delete this time entry', mine ? 'Edit own time' : "Edit others' time");
    if (row.Status === 'Locked') throw new OpsError('PERIOD_CLOSED', 'This entry is locked by a closed period.', 'Log an adjusting entry instead.');
    await openPeriodFor(ctx, row.WorkDate, 'time');
  },
});

export interface LogTimeInput {
  project: string; task?: string; category?: string; minutes: number; date?: string; description?: string;
  billable?: boolean; user?: string; contractLine?: string; priorPeriodAdjustment?: boolean;
}

export async function logTime(ctx: Ctx, input: LogTimeInput) {
  return withTx(ctx, async (tx) => {
    const project = await resolve(tx, 'Project', input.project);
    const task = input.task ? await resolve(tx, 'ProjectTask', input.task, [{ field: 'ProjectId', value: project.Id }]) : null;
    const category = input.category ? await resolve(tx, 'TimeCategory', input.category) : null;
    const user = input.user ? await resolve(tx, 'User', input.user) : null;
    const date = input.date ?? today(tx);
    const entry = await create(tx, 'TimeEntry', {
      UserId: user?.Id ?? tx.actor.userId, ProjectId: project.Id, ProjectTaskId: task?.Id, TimeCategoryId: category?.Id,
      ContractLineItemId: input.contractLine, WorkDate: date, DurationMinutes: input.minutes, Description: input.description,
      IsBillable: input.billable, IsPriorPeriodAdjustment: input.priorPeriodAdjustment ?? false,
    });
    const s = await getSettings(tx);
    const [day] = await rows<{ total: string }>(tx.db, sql`select coalesce(sum("duration_minutes"), 0) as total from "time_entry"
      where "user_id" = ${entry.UserId} and "work_date" = ${date}::date and not "is_deleted"`);
    const warnings = Number(day!.total) > s.longDayHours * 60
      ? [`That makes ${(Number(day!.total) / 60).toFixed(1)} hours on ${date}, above the ${s.longDayHours}-hour warning. Check the entry is right.`] : [];
    return { entry, project: project.Name, task: task?.Name ?? null, category: category?.Name ?? null, warnings };
  });
}

// ── Timer: one running timer per user ──────────────────────────────────────────────────────────────
export async function getTimer(ctx: Ctx): Promise<Row | null> {
  const [t] = await rows(ctx.db, sql`select t."id" as "Id", t."project_id" as "ProjectId", p."name" as "ProjectName", t."project_task_id" as "ProjectTaskId",
    k."name" as "TaskName", t."time_category_id" as "TimeCategoryId", t."description" as "Description",
    to_char(t."started_at" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "StartedAt"
    from "running_timer" t join "project" p on p."id" = t."project_id" left join "project_task" k on k."id" = t."project_task_id"
    where t."user_id" = ${ctx.actor.userId} and not t."is_deleted"`);
  return t ?? null;
}

export async function startTimer(ctx: Ctx, input: { project: string; task?: string; category?: string; description?: string }) {
  need(ctx, 'time.logOwn', 'log time');
  return withTx(ctx, async (tx) => {
    const running = await getTimer(tx);
    if (running) throw new OpsError('CONFLICT', `A timer is already running on ${running.ProjectName}.`, 'Stop it first; each person has one timer.', { running });
    const project = await resolve(tx, 'Project', input.project);
    if (project.Status !== 'Active') throw invalid(`${project.Name} is not active.`);
    const task = input.task ? await resolve(tx, 'ProjectTask', input.task, [{ field: 'ProjectId', value: project.Id }]) : null;
    const category = input.category ? await resolve(tx, 'TimeCategory', input.category) : null;
    await create(tx, 'RunningTimer', {
      Name: `Timer ${tx.actor.name}`, UserId: tx.actor.userId, ProjectId: project.Id, ProjectTaskId: task?.Id,
      TimeCategoryId: category?.Id, Description: input.description, StartedAt: tx.now.toISOString(),
    }, { system: true });
    return (await getTimer(tx))!;
  });
}

export async function stopTimer(ctx: Ctx, input: { category?: string; description?: string; discard?: boolean } = {}) {
  return withTx(ctx, async (tx) => {
    const t = await getTimer(tx);
    if (!t) throw new OpsError('NOT_FOUND', 'No timer is running.', 'Start one with start_timer, or log the time directly.');
    await tx.db.execute(sql`delete from "running_timer" where "id" = ${t.Id}`);
    if (input.discard) return { discarded: true, entry: null };
    const category = input.category ? await resolve(tx, 'TimeCategory', input.category) : null;
    const user = await loadRaw(tx, OBJECTS.User!, tx.actor.userId, { unscoped: true });
    const minutes = Math.max(1, Math.round((tx.now.getTime() - Date.parse(t.StartedAt)) / 60000));
    const entry = await create(tx, 'TimeEntry', {
      UserId: tx.actor.userId, ProjectId: t.ProjectId, ProjectTaskId: t.ProjectTaskId,
      TimeCategoryId: category?.Id ?? t.TimeCategoryId ?? user?.DefaultTimeCategoryId, WorkDate: today(tx), DurationMinutes: minutes,
      Description: input.description ?? t.Description, StartedAt: t.StartedAt, EndedAt: tx.now.toISOString(), Source: 'Timer',
    }, { system: true });
    return { discarded: false, entry };
  });
}

/** Approval is a human decision; it is recorded with the approver and the time. */
export async function approveTime(ctx: Ctx, ids: string[]) {
  need(ctx, 'time.approve');
  return withTx(ctx, async (tx) => {
    const approved: Row[] = [];
    for (const id of ids) {
      const e = await loadRaw(tx, OBJECTS.TimeEntry!, id);
      if (!e) throw new OpsError('NOT_FOUND', `No time entry ${id}.`);
      if (e.Status !== 'Draft' && e.Status !== 'Submitted') continue;
      await tx.db.execute(sql`update "time_entry" set "status" = 'Approved', "approved_by_id" = ${tx.actor.userId}, "approved_date" = ${tx.now.toISOString()}::timestamptz, "system_modstamp" = now() where "id" = ${id}`);
      await audit(tx, 'Approve', OBJECTS.TimeEntry!, id, e.Name, { Status: e.Status }, { Status: 'Approved' });
      approved.push({ Id: id, Name: e.Name });
    }
    return { approved, skipped: ids.length - approved.length };
  });
}

/** Id-to-name map for a table, for labelling rows without a join per row. */
async function nameMap(ctx: Ctx, table: string, ids: unknown[]): Promise<Map<string, string>> {
  const list = [...new Set(ids.filter(Boolean))] as string[];
  if (!list.length) return new Map<string, string>();
  const found = await rows<{ id: string; name: string }>(ctx.db, sql`select "id", "name" from ${sql.raw(`"${table}"`)} where "id" in (${sql.join(list.map((i) => sql`${i}`), sql`, `)})`);
  return new Map(found.map((r) => [r.id, r.name]));
}

/** A week of time for one person: entries plus the labels a screen or an agent needs to read them. */
export async function listTime(ctx: Ctx, opts: { from: string; to: string; user?: string; project?: string }) {
  const where = [{ field: 'WorkDate', op: 'gte' as const, value: opts.from }, { field: 'WorkDate', op: 'lte' as const, value: opts.to }];
  const userId = opts.user === 'all' ? null : opts.user ? (await resolve(ctx, 'User', opts.user)).Id : ctx.actor.userId;
  const filters = [...where, ...(userId ? [{ field: 'UserId', value: userId }] : []), ...(opts.project ? [{ field: 'ProjectId', value: (await resolve(ctx, 'Project', opts.project)).Id }] : [])];
  const { records } = await query(ctx, 'TimeEntry', { where: filters, orderBy: [{ field: 'WorkDate', dir: 'desc' }, { field: 'CreatedDate', dir: 'desc' }], limit: 500 });
  const names = (table: string, ids: unknown[]) => nameMap(ctx, table, ids);
  const [p, t, c, u] = await Promise.all([
    names('project', records.map((r) => r.ProjectId)), names('project_task', records.map((r) => r.ProjectTaskId)),
    names('time_category', records.map((r) => r.TimeCategoryId)), names('app_user', records.map((r) => r.UserId)),
  ]);
  const entries: Row[] = records.map((r) => ({
    ...r, ProjectName: p.get(r.ProjectId) ?? null, TaskName: t.get(r.ProjectTaskId) ?? null,
    CategoryName: c.get(r.TimeCategoryId) ?? null, UserName: u.get(r.UserId) ?? null,
  }));
  return {
    from: opts.from, to: opts.to, entries,
    totalMinutes: entries.reduce((n, e) => n + e.DurationMinutes, 0),
    billableMinutes: entries.reduce((n, e) => n + (e.IsBillable ? e.DurationMinutes : 0), 0),
  };
}

/** Changing a cost rate is a human decision. The new rate closes the previous open-ended one the day before. */
export async function setCostRate(ctx: Ctx, input: { user: string; hourlyCost: number; effectiveStartDate: string; project?: string; notes?: string }) {
  need(ctx, 'money.manageCostRates');
  return withTx(ctx, async (tx) => {
    const user = await resolve(tx, 'User', input.user);
    const project = input.project ? await resolve(tx, 'Project', input.project) : null;
    const existing = await rows<{ id: string; start: string; end: string | null }>(tx.db, sql`select "id", to_char("effective_start_date",'YYYY-MM-DD') as start, to_char("effective_end_date",'YYYY-MM-DD') as "end"
      from "cost_rate" where "user_id" = ${user.Id} and not "is_deleted" and "project_id" is not distinct from ${project?.Id ?? null}
        and ("effective_end_date" is null or "effective_end_date" >= ${input.effectiveStartDate}::date)`);
    for (const r of existing) {
      if (r.start >= input.effectiveStartDate) {
        throw new OpsError('CONFLICT', `A rate for ${user.Name} already starts on ${r.start}.`, 'Pick a later start date, or delete the future rate first.');
      }
      await update(tx, 'CostRate', r.id, { EffectiveEndDate: addDays(input.effectiveStartDate, -1) }, { system: true });
    }
    const rate = await create(tx, 'CostRate', {
      Name: `${user.Name} from ${input.effectiveStartDate}${project ? ` on ${project.Name}` : ''}`, UserId: user.Id, ProjectId: project?.Id,
      HourlyCost: input.hourlyCost, EffectiveStartDate: input.effectiveStartDate, Notes: input.notes,
    }, { system: true });
    return { rate, closedPrevious: existing.length };
  });
}

// ── Week grid and approvals: the shapes the Time screens and agents read ───────────────────────────
/** Months (YYYY-MM) touching a date range whose financial period is closed. Never creates a period. */
async function closedMonths(ctx: Ctx, from: string, to: string): Promise<Set<string>> {
  const found = await rows<{ name: string }>(ctx.db, sql`select "name" from "financial_period"
    where "status" = 'Closed' and not "is_deleted" and "start_date" <= ${to}::date and "end_date" >= ${from}::date`);
  return new Set(found.map((r) => r.name));
}

export interface WeekGridCell { date: string; minutes: number; billableMinutes: number; entryIds: string[]; locked: boolean }
export interface WeekGridRow {
  key: string; projectId: string; projectName: string | null; taskId: string | null; taskName: string | null;
  categoryId: string | null; categoryName: string | null; cells: WeekGridCell[]; totalMinutes: number; billableMinutes: number;
}
export interface WeekGrid {
  from: string; to: string; userId: string; days: { date: string; locked: boolean; totalMinutes: number }[];
  rows: WeekGridRow[]; totalMinutes: number; billableMinutes: number;
}

/**
 * One person's week as a grid: a row per project + task + category used that week and a cell per day, in the
 * workspace week order. A cell is locked when its day sits in a closed period or any entry in it is Locked. Row,
 * day and grand totals always add up to the entries listed.
 */
export async function weekGrid(ctx: Ctx, opts: { weekOf: string; user?: string }): Promise<WeekGrid> {
  const s = await getSettings(ctx);
  const from = weekStartOf(opts.weekOf, s.weekStart);
  const to = addDays(from, 6);
  const userId = opts.user ? (await resolve(ctx, 'User', opts.user)).Id : ctx.actor.userId;
  const week = await listTime(ctx, { from, to, user: userId });
  const closed = await closedMonths(ctx, from, to);
  const dates = Array.from({ length: 7 }, (_, i) => addDays(from, i));
  const dayLocked = (d: string) => closed.has(d.slice(0, 7));
  const byKey = new Map<string, WeekGridRow>();
  for (const e of week.entries) {
    const key = [e.ProjectId, e.ProjectTaskId ?? '', e.TimeCategoryId ?? ''].join('|');
    const row = byKey.get(key) ?? {
      key, projectId: e.ProjectId, projectName: e.ProjectName, taskId: e.ProjectTaskId ?? null, taskName: e.TaskName,
      categoryId: e.TimeCategoryId ?? null, categoryName: e.CategoryName, totalMinutes: 0, billableMinutes: 0,
      cells: dates.map((date) => ({ date, minutes: 0, billableMinutes: 0, entryIds: [] as string[], locked: dayLocked(date) })),
    };
    byKey.set(key, row);
    const cell = row.cells[dates.indexOf(e.WorkDate)]!;
    cell.minutes += e.DurationMinutes;
    if (e.IsBillable) cell.billableMinutes += e.DurationMinutes;
    cell.entryIds.push(e.Id);
    if (e.Status === 'Locked') cell.locked = true;
    row.totalMinutes += e.DurationMinutes;
    if (e.IsBillable) row.billableMinutes += e.DurationMinutes;
  }
  const label = (r: WeekGridRow) => [r.projectName, r.taskName, r.categoryName].map((v) => v ?? '').join('\u0000');
  const list = [...byKey.values()].sort((a, b) => label(a).localeCompare(label(b)));
  return {
    from, to, userId, rows: list,
    days: dates.map((date, i) => ({ date, locked: dayLocked(date), totalMinutes: list.reduce((n, r) => n + r.cells[i]!.minutes, 0) })),
    totalMinutes: week.totalMinutes, billableMinutes: week.billableMinutes,
  };
}

/**
 * Sets one week-grid cell to a duration for the signed-in person. An empty cell becomes a new entry through logTime,
 * a single entry is updated, and zero deletes it; every path runs the TimeEntry hooks, so rounding, period locks and
 * cost freezing apply. A cell holding more than one entry is refused: those are edited in the day view.
 */
export async function setWeekCell(ctx: Ctx, input: { date: string; project: string; task?: string | null; category?: string | null; minutes: number }) {
  if (!Number.isInteger(input.minutes) || input.minutes < 0) throw invalid('That is not a duration.', 'Type 1:30, 1.5 or 90m, or clear the cell to remove the time.');
  return withTx(ctx, async (tx) => {
    const found = await rows<{ id: string }>(tx.db, sql`select "id" from "time_entry"
      where "user_id" = ${tx.actor.userId} and "project_id" = ${input.project} and "work_date" = ${input.date}::date and not "is_deleted"
        and "project_task_id" is not distinct from ${input.task ?? null} and "time_category_id" is not distinct from ${input.category ?? null}`);
    if (found.length > 1) throw new OpsError('CONFLICT', `That day holds ${found.length} entries on this row.`, 'Open the day view to change them one at a time.');
    const [one] = found;
    if (!one) {
      if (!input.minutes) return { entry: null, removed: false, warnings: [] as string[] };
      const r = await logTime(tx, { project: input.project, task: input.task ?? undefined, category: input.category ?? undefined, minutes: input.minutes, date: input.date });
      return { entry: r.entry, removed: false, warnings: r.warnings };
    }
    if (!input.minutes) return { entry: await remove(tx, 'TimeEntry', one.id), removed: true, warnings: [] as string[] };
    return { entry: await update(tx, 'TimeEntry', one.id, { DurationMinutes: input.minutes }), removed: false, warnings: [] as string[] };
  });
}

export interface ApprovalGroup { userId: string; userName: string | null; weekOf: string; totalMinutes: number; entries: Row[] }

/**
 * Time waiting for approval (Draft or Submitted) that the caller can see, grouped by person and week, newest week
 * first. Empty, with `autoApprove: true`, when the workspace approves time automatically.
 */
export async function approvalQueue(ctx: Ctx): Promise<{ autoApprove: boolean; groups: ApprovalGroup[] }> {
  need(ctx, 'time.approve');
  const s = await getSettings(ctx);
  if (s.autoApprove) return { autoApprove: true, groups: [] };
  const { records } = await query(ctx, 'TimeEntry', {
    where: [{ field: 'Status', op: 'in', value: ['Draft', 'Submitted'] }], orderBy: [{ field: 'WorkDate', dir: 'asc' }, { field: 'CreatedDate', dir: 'asc' }], limit: 500,
  });
  const [p, t, c, u] = await Promise.all([
    nameMap(ctx, 'project', records.map((r) => r.ProjectId)), nameMap(ctx, 'project_task', records.map((r) => r.ProjectTaskId)),
    nameMap(ctx, 'time_category', records.map((r) => r.TimeCategoryId)), nameMap(ctx, 'app_user', records.map((r) => r.UserId)),
  ]);
  const groups = new Map<string, ApprovalGroup>();
  for (const r of records) {
    const weekOf = weekStartOf(r.WorkDate, s.weekStart);
    const key = `${r.UserId}|${weekOf}`;
    const g = groups.get(key) ?? { userId: r.UserId, userName: u.get(r.UserId) ?? null, weekOf, totalMinutes: 0, entries: [] as Row[] };
    g.entries.push({ ...r, ProjectName: p.get(r.ProjectId) ?? null, TaskName: t.get(r.ProjectTaskId) ?? null, CategoryName: c.get(r.TimeCategoryId) ?? null });
    g.totalMinutes += r.DurationMinutes;
    groups.set(key, g);
  }
  return { autoApprove: false, groups: [...groups.values()].sort((a, b) => b.weekOf.localeCompare(a.weekOf) || String(a.userName).localeCompare(String(b.userName))) };
}
