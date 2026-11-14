import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { has, need, today, withTx, type Ctx } from '../platform/context';
import { denied, invalid, OpsError } from '../platform/errors';
import { laborCost } from '../platform/money';
import { OBJECTS } from '../platform/objects';
import { audit, create, loadRaw, query, registerHooks, resolve, update } from '../platform/records';
import { addDays, getSettings, openPeriodFor } from './core';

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

/** A week of time for one person: entries plus the labels a screen or an agent needs to read them. */
export async function listTime(ctx: Ctx, opts: { from: string; to: string; user?: string; project?: string }) {
  const where = [{ field: 'WorkDate', op: 'gte' as const, value: opts.from }, { field: 'WorkDate', op: 'lte' as const, value: opts.to }];
  const userId = opts.user === 'all' ? null : opts.user ? (await resolve(ctx, 'User', opts.user)).Id : ctx.actor.userId;
  const filters = [...where, ...(userId ? [{ field: 'UserId', value: userId }] : []), ...(opts.project ? [{ field: 'ProjectId', value: (await resolve(ctx, 'Project', opts.project)).Id }] : [])];
  const { records } = await query(ctx, 'TimeEntry', { where: filters, orderBy: [{ field: 'WorkDate', dir: 'desc' }, { field: 'CreatedDate', dir: 'desc' }], limit: 500 });
  const names = async (table: string, ids: unknown[]) => {
    const list = [...new Set(ids.filter(Boolean))] as string[];
    if (!list.length) return new Map<string, string>();
    const found = await rows<{ id: string; name: string }>(ctx.db, sql`select "id", "name" from ${sql.raw(`"${table}"`)} where "id" in (${sql.join(list.map((i) => sql`${i}`), sql`, `)})`);
    return new Map(found.map((r) => [r.id, r.name]));
  };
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
