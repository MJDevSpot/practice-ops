import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { rows } from '../db/client';
import * as access from '../domain/access';
import * as close from '../domain/close';
import * as contracts from '../domain/contracts';
import { getSettings, monthEnd, monthOf, monthStart, periodFor, setSetting, weekStartOf, addDays, type Settings } from '../domain/core';
import * as time from '../domain/time';
import * as expenses from '../domain/expenses';
import { dryRun, need, today, withTx, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { parseDuration } from '../platform/money';
import * as rec from '../platform/records';
import { cents, date, filter, hundredths, ref, tool, values, type ToolDef } from './tool-kit';
import { BANK_TOOLS } from './bank-tools';
import { CLIENT_TOOLS } from './client-tools';
import { PLATFORM_TOOLS } from './platform-tools';
import { CRM_TOOLS } from './crm-tools';
import { BASECAMP_TOOLS } from './basecamp-tools';
import { BOARD_TOOLS } from './board-tools';
import { MARKETING_TOOLS } from './marketing-tools';
import { P3_TOOLS } from './p3-tools';
import { P4_TOOLS } from './p4-tools';
import { P5_TOOLS } from './p5-tools';
import { P6_TOOLS } from './p6-tools';
import { MU_TOOLS } from './mu-tools';
import { P8_TOOLS } from './p8-tools';

export type { Kind, ToolDef } from './tool-kit';
const durationArgs = {
  minutes: z.number().int().optional().describe('Duration in whole minutes. 90 is an hour and a half.'),
  duration: z.string().optional().describe('Duration as text instead of minutes: "1:30", "1.5h", "90m".'),
};
function minutesOf(a: { minutes?: number; duration?: string }): number {
  const m = a.minutes ?? (a.duration ? parseDuration(a.duration) : null);
  if (m == null) throw invalid('Give a duration.', 'Pass minutes (90) or duration ("1:30", "1.5h", "90m").');
  return m;
}

const MONTH = z.string().regex(/^\d{4}-\d{2}$/).describe('The month as YYYY-MM, for example 2026-10');

const CORE_TOOLS: ToolDef[] = [
  // ── Records: the Salesforce verb set, reaching every object ───────────────────────────────────────
  tool({
    name: 'describe_objects', title: 'List objects', kind: 'read', input: {},
    description: 'Lists every object in Practice Ops with its Id prefix and whether you can read and write it. Start here when unsure where data lives.',
    run: async (ctx) => ({ objects: rec.describeObjects(ctx), verbs: ['query', 'get', 'create', 'update', 'upsert', 'delete', 'undelete'] }),
  }),
  tool({
    name: 'describe_object', title: 'Describe an object', kind: 'read', input: { object: z.string().describe('Object name, e.g. Project or TimeEntry') },
    description: 'Returns one object\'s fields, types, units, required flags and picklist values. Fields you may not see are absent.',
    run: (ctx, a) => rec.describeObject(ctx, a.object),
  }),
  tool({
    name: 'query_records', title: 'Query records', kind: 'read',
    description: 'A structured filter over one object (not SQL). Your permissions apply to every row and field. Returns records and nextCursor.',
    input: {
      object: z.string(), fields: z.array(z.string()).optional().describe('Omit for every field you can see.'),
      where: z.array(filter).optional().describe('All conditions must hold.'),
      orderBy: z.array(z.object({ field: z.string(), dir: z.enum(['asc', 'desc']).optional() })).optional(),
      limit: z.number().int().min(1).max(500).optional(), cursor: z.string().optional(), includeDeleted: z.boolean().optional(),
    },
    run: (ctx, a) => rec.query(ctx, a.object, a),
  }),
  tool({
    name: 'get_record', title: 'Get a record', kind: 'read', input: { object: z.string(), record: ref('The record') },
    description: 'Returns one record by Id or by name.',
    run: (ctx, a) => rec.resolve(ctx, a.object, a.record),
  }),
  tool({
    name: 'create_record', title: 'Create a record', kind: 'write', input: { object: z.string(), values },
    description: 'Creates a record of any object that allows it. The same rules run as on screen. Prefer the task-shaped tools (log_time, create_contract, …) when one fits.',
    run: (ctx, a) => rec.create(ctx, a.object, a.values),
  }),
  tool({
    name: 'update_record', title: 'Update a record', kind: 'write', input: { object: z.string(), record: ref('The record'), values },
    description: 'Changes fields on one record. Only the fields you pass change.',
    run: async (ctx, a) => rec.update(ctx, a.object, (await rec.resolve(ctx, a.object, a.record)).Id, a.values),
  }),
  tool({
    name: 'upsert_record', title: 'Upsert a record', kind: 'write',
    input: { object: z.string(), keyFields: z.array(z.string()).min(1).describe('Fields that identify the record, e.g. ["ExternalSource","ExternalId"] or ["Name"].'), values },
    description: 'Updates the record matching the key fields, or creates it. Safe to repeat.',
    run: (ctx, a) => rec.upsert(ctx, a.object, a.keyFields, a.values),
  }),
  tool({
    name: 'delete_record', title: 'Delete a record', kind: 'human', destructive: true, input: { object: z.string(), record: ref('The record') },
    description: 'Soft-deletes a record; it can be restored for 30 days. A person must confirm. Records still in use, or locked by a closed period, are refused.',
    prepare: async (ctx, a) => { const r = await rec.resolve(ctx, a.object, a.record); return { action: 'Delete', object: a.object, Id: r.Id, Name: r.Name }; },
    run: async (ctx, a) => rec.remove(ctx, a.object, (await rec.resolve(ctx, a.object, a.record)).Id),
  }),
  tool({
    name: 'undelete_record', title: 'Restore a record', kind: 'write', input: { object: z.string(), id: z.string().describe('The deleted record\'s Id') },
    description: 'Restores a record deleted in the last 30 days.',
    run: (ctx, a) => rec.undelete(ctx, a.object, a.id),
  }),

  // ── Time ──────────────────────────────────────────────────────────────────────────────────────────
  tool({
    name: 'log_time', title: 'Log time', kind: 'write',
    description: 'Logs time for a person on a date against a project and optionally a task. Cost is calculated from the internal rate and frozen. Defaults: today, the calling user.',
    input: {
      project: ref('Project'), task: ref('Task within the project').optional(), category: ref('Time category, e.g. Build').optional(), ...durationArgs,
      date: date('Work date').optional(), description: z.string().optional(), billable: z.boolean().optional().describe('Defaults from the category.'),
      user: ref('Person the time is for (needs "Edit others\' time")').optional(), contractLine: z.string().optional().describe('ContractLineItem Id, so hours count against a contracted quantity.'),
      priorPeriodAdjustment: z.boolean().optional().describe('Marks a correction to a closed month, logged in the open period. May be negative.'),
    },
    run: (ctx, a) => time.logTime(ctx, { ...a, minutes: minutesOf(a) }),
  }),
  tool({
    name: 'start_timer', title: 'Start timer', kind: 'write',
    input: { project: ref('Project'), task: ref('Task').optional(), category: ref('Time category').optional(), description: z.string().optional() },
    description: 'Starts the calling user\'s timer. Each person has one; a running timer must be stopped first.',
    run: (ctx, a) => time.startTimer(ctx, a),
  }),
  tool({
    name: 'stop_timer', title: 'Stop timer', kind: 'write',
    input: { category: ref('Time category').optional(), description: z.string().optional(), discard: z.boolean().optional().describe('Throw the timer away without logging time.') },
    description: 'Stops the running timer and logs its minutes as a time entry.',
    run: (ctx, a) => time.stopTimer(ctx, a),
  }),
  tool({
    name: 'list_time_entries', title: 'List time', kind: 'read',
    input: { from: date('First day').optional(), to: date('Last day').optional(), user: z.string().optional().describe('A person, or "all" (needs "View all time"). Defaults to you.'), project: ref('Project').optional() },
    description: 'Time entries for a date range with project, task and category names and totals. Defaults to the current week. Also reports the running timer.',
    run: async (ctx, a) => {
      const s = await getSettings(ctx);
      const from = a.from ?? weekStartOf(today(ctx), s.weekStart);
      return { ...(await time.listTime(ctx, { ...a, from, to: a.to ?? addDays(from, 6) })), runningTimer: await time.getTimer(ctx) };
    },
  }),
  tool({
    name: 'update_time_entry', title: 'Update time entry', kind: 'write',
    input: {
      id: z.string(), ...durationArgs, date: date('Work date').optional(), description: z.string().optional(), billable: z.boolean().optional(),
      project: ref('Project').optional(), task: ref('Task').optional(), category: ref('Time category').optional(),
    },
    description: 'Changes a time entry in an open period. Cost follows the duration at the entry\'s frozen rate. Locked entries are refused: log an adjustment instead.',
    run: (ctx, a) => withTx(ctx, async (tx) => {
      const cur = await rec.get(tx, 'TimeEntry', a.id);
      const project = a.project ? await rec.resolve(tx, 'Project', a.project) : null;
      const projectId = project?.Id ?? cur.ProjectId;
      return rec.update(tx, 'TimeEntry', a.id, {
        ...(a.minutes != null || a.duration ? { DurationMinutes: minutesOf(a) } : {}), WorkDate: a.date, Description: a.description, IsBillable: a.billable,
        ProjectId: project?.Id,
        ProjectTaskId: a.task ? (await rec.resolve(tx, 'ProjectTask', a.task, [{ field: 'ProjectId', value: projectId }])).Id : undefined,
        TimeCategoryId: a.category ? (await rec.resolve(tx, 'TimeCategory', a.category)).Id : undefined,
      });
    }),
  }),
  tool({
    name: 'approve_time', title: 'Approve time', kind: 'human', input: { ids: z.array(z.string()).min(1).describe('TimeEntry Ids in Draft or Submitted') },
    description: 'Approves time entries. Approval is a human decision: a person must confirm.',
    prepare: async (ctx, a) => {
      const { records } = await rec.query(ctx, 'TimeEntry', { where: [{ field: 'Id', op: 'in', value: a.ids }], fields: ['Name', 'Status', 'WorkDate', 'DurationMinutes', 'UserId'], limit: 500 });
      return { action: 'Approve time', entries: records.length, minutes: records.reduce((n, r) => n + r.DurationMinutes, 0), names: records.map((r) => r.Name).sort() };
    },
    run: (ctx, a) => time.approveTime(ctx, a.ids),
  }),
  tool({
    name: 'week_grid', title: 'Week of time as a grid', kind: 'read',
    input: { weekOf: date('Any day in the week').optional(), user: z.string().optional().describe('A person (needs "View all time"). Defaults to you.') },
    description: 'One person\'s week as rows (project + task + category) by day, in minutes, with row, day, grand and billable totals and locked cells. Defaults to this week.',
    run: (ctx, a) => time.weekGrid(ctx, { weekOf: a.weekOf ?? today(ctx), user: a.user }),
  }),
  tool({
    name: 'list_time_awaiting_approval', title: 'Time awaiting approval', kind: 'read', input: {},
    description: 'Draft and Submitted time grouped by person and week, in minutes. Needs "Approve time". Empty when time is auto-approved. Approve with approve_time.',
    run: (ctx) => time.approvalQueue(ctx),
  }),
  tool({
    name: 'list_expenses', title: 'List expenses', kind: 'read', input: { month: z.string().optional().describe('YYYY-MM; defaults to this month') },
    description: 'Project expenses for a month with totals by project and category. Amounts are integer cents and are left out without "View cost and margin".',
    run: (ctx, a) => expenses.listExpenses(ctx, { month: a.month }),
  }),

  // ── Projects and tasks ────────────────────────────────────────────────────────────────────────────
  tool({
    name: 'list_projects', title: 'List projects', kind: 'read', input: { status: z.string().optional().describe('Planned, Active, On hold, Completed or Cancelled'), account: ref('Account').optional() },
    description: 'Projects you can see, with account and contract.',
    run: async (ctx, a) => {
      const where = [...(a.status ? [{ field: 'Status', value: a.status }] : []), ...(a.account ? [{ field: 'AccountId', value: (await rec.resolve(ctx, 'Account', a.account)).Id }] : [])];
      return rec.query(ctx, 'Project', { where, orderBy: [{ field: 'Name' }], limit: 200, fields: ['Name', 'ProjectNumber', 'Status', 'AccountId', 'ContractId', 'PlannedStartDate', 'PlannedEndDate'] });
    },
  }),
  tool({
    name: 'create_project', title: 'Create project', kind: 'write',
    input: { contract: ref('Contract'), name: z.string(), status: z.string().optional(), plannedStartDate: date('Planned start').optional(), plannedEndDate: date('Planned end').optional(), budgetedMinutes: z.number().int().optional(), budgetedCost: cents('Budgeted cost').optional() },
    description: 'Creates the one project delivered under a contract. A contract that already has a project is refused. To create a contract and its project together, use create_contract.',
    run: async (ctx, a) => rec.create(ctx, 'Project', {
      Name: a.name, ContractId: (await rec.resolve(ctx, 'Contract', a.contract)).Id, Status: a.status, PlannedStartDate: a.plannedStartDate, PlannedEndDate: a.plannedEndDate,
      BudgetedMinutes: a.budgetedMinutes, BudgetedCost: a.budgetedCost,
    }),
  }),
  tool({
    name: 'get_project_summary', title: 'Project summary', kind: 'read', input: { project: ref('Project'), month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe('YYYY-MM; defaults to this month') },
    description: 'A project with its tasks, hours, and revenue, cost and margin to date and for one month. Money you may not see comes back null.',
    run: (ctx, a) => contracts.projectSummary(ctx, a.project, a.month),
  }),
  tool({
    name: 'create_task', title: 'Create task', kind: 'write',
    input: {
      project: ref('Project'), name: z.string(), description: z.string().optional(), status: z.string().optional(), assignee: ref('User').optional(),
      priority: z.enum(['Low', 'Normal', 'High', 'Urgent']).optional(), dueDate: date('Due date').optional(), estimatedMinutes: z.number().int().optional(), parentTask: ref('Parent task').optional(),
    },
    description: 'Adds a task (or a subtask, one level deep) to a project. Tasks are client delivery work that time is logged against.',
    run: (ctx, a) => withTx(ctx, async (tx) => {
      const project = await rec.resolve(tx, 'Project', a.project);
      return rec.create(tx, 'ProjectTask', {
        ProjectId: project.Id, Name: a.name, Description: a.description, Status: a.status, Priority: a.priority, DueDate: a.dueDate, EstimatedMinutes: a.estimatedMinutes,
        AssigneeId: a.assignee ? (await rec.resolve(tx, 'User', a.assignee)).Id : undefined,
        ParentTaskId: a.parentTask ? (await rec.resolve(tx, 'ProjectTask', a.parentTask, [{ field: 'ProjectId', value: project.Id }])).Id : undefined,
      });
    }),
  }),
  tool({
    name: 'update_task', title: 'Update task', kind: 'write',
    input: {
      task: ref('Task'), project: ref('Project, to narrow a task name').optional(), name: z.string().optional(), status: z.string().optional(), assignee: ref('User').optional(),
      priority: z.enum(['Low', 'Normal', 'High', 'Urgent']).optional(), dueDate: date('Due date').optional(), estimatedMinutes: z.number().int().optional(), description: z.string().optional(),
    },
    description: 'Changes a task: status, assignee, due date, estimate.',
    run: (ctx, a) => withTx(ctx, async (tx) => {
      const scope = a.project ? [{ field: 'ProjectId', value: (await rec.resolve(tx, 'Project', a.project)).Id }] : [];
      const task = await rec.resolve(tx, 'ProjectTask', a.task, scope);
      return rec.update(tx, 'ProjectTask', task.Id, {
        Name: a.name, Status: a.status, Priority: a.priority, DueDate: a.dueDate, EstimatedMinutes: a.estimatedMinutes, Description: a.description,
        AssigneeId: a.assignee ? (await rec.resolve(tx, 'User', a.assignee)).Id : undefined,
      });
    }),
  }),
  tool({
    name: 'list_tasks', title: 'List tasks', kind: 'read', input: { project: ref('Project').optional(), statusGroup: z.enum(['Not started', 'Active', 'Done', 'Closed']).optional(), assignee: ref('User').optional() },
    description: 'Tasks, filtered by project, status group or assignee.',
    run: async (ctx, a) => rec.query(ctx, 'ProjectTask', {
      limit: 300, orderBy: [{ field: 'Rank' }],
      where: [
        ...(a.project ? [{ field: 'ProjectId', value: (await rec.resolve(ctx, 'Project', a.project)).Id }] : []),
        ...(a.statusGroup ? [{ field: 'StatusGroup', value: a.statusGroup }] : []),
        ...(a.assignee ? [{ field: 'AssigneeId', value: (await rec.resolve(ctx, 'User', a.assignee)).Id }] : []),
      ],
    }),
  }),

  // ── Contracts ─────────────────────────────────────────────────────────────────────────────────────
  tool({
    name: 'create_contract', title: 'Create contract', kind: 'write',
    input: {
      account: ref('Account'), name: z.string(), startDate: date('Start'), endDate: date('End').optional(),
      billingModel: z.enum(['Retainer', 'Fixed fee', 'Time and materials', 'Mixed']).optional(), status: z.enum(['Draft', 'Active']).optional(),
      projectName: z.string().optional().describe('Defaults to the contract name.'),
      lines: z.array(z.object({
        name: z.string(), unit: z.string().optional().describe('Hour, Day, Month, Session, Seat, Each or Fixed'), quantity: hundredths('Quantity'), unitPrice: cents('Unit price'),
        revenueSchedule: z.enum(['Even over term', 'On set dates', 'As delivered']).optional(), startDate: date('Line start').optional(), endDate: date('Line end').optional(),
      })).optional(),
    },
    description: 'Creates a signed agreement, its one project, and its priced lines in one call. Each line generates its monthly revenue schedule.',
    run: (ctx, a) => contracts.createContract(ctx, a),
  }),
  tool({
    name: 'add_contract_line', title: 'Add contract line', kind: 'write',
    input: {
      contract: ref('Contract'), name: z.string(), unit: z.string().optional(), quantity: hundredths('Quantity'), unitPrice: cents('Unit price'),
      revenueSchedule: z.enum(['Even over term', 'On set dates', 'As delivered']).optional(), startDate: date('Line start').optional(), endDate: date('Line end').optional(),
    },
    description: 'Adds one priced commitment to a contract. Amount is quantity times unit price. "Even over term" spreads revenue by month; "On set dates" lands it on the start date; "As delivered" earns as units are delivered or hours approved.',
    run: (ctx, a) => contracts.addContractLine(ctx, a),
  }),
  tool({
    name: 'record_delivery', title: 'Record delivery', kind: 'write',
    input: { line: z.string().describe('ContractLineItem Id (see get_contract_summary)'), quantity: hundredths('Units delivered'), date: date('Delivery date').optional(), description: z.string().optional() },
    description: 'Records units delivered on a non-hour line, e.g. one workshop. On an "As delivered" line this also earns the revenue. Hour lines count from approved time instead.',
    run: (ctx, a) => contracts.recordDelivery(ctx, a),
  }),
  tool({
    name: 'get_contract_summary', title: 'Contract summary', kind: 'read', input: { contract: ref('Contract') },
    description: 'A contract with its lines, quantities delivered and remaining, revenue schedule by month, and revenue, cost and margin to date.',
    run: (ctx, a) => contracts.contractSummary(ctx, a.contract),
  }),

  // ── Financials ────────────────────────────────────────────────────────────────────────────────────
  tool({
    name: 'get_profitability', title: 'Profitability', kind: 'read',
    input: { from: date('First day').optional(), to: date('Last day').optional(), month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe('YYYY-MM, instead of from and to'), project: ref('Project').optional() },
    description: 'Revenue, labor cost, expense cost, margin, hours and realized rate per project, with a firm total. Revenue is earned on the contract schedule, not cash received.',
    run: async (ctx, a) => contracts.projectFinancials(ctx, {
      from: a.month ? monthStart(a.month) : a.from, to: a.month ? monthEnd(a.month) : a.to,
      projectIds: a.project ? [(await rec.resolve(ctx, 'Project', a.project)).Id] : undefined,
    }),
  }),
  tool({
    name: 'get_period_status', title: 'Period status', kind: 'read', input: { month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe('YYYY-MM; defaults to this month') },
    description: 'Whether a month is Open, In review or Closed, with its version and close details.',
    run: async (ctx, a) => {
      const p = await periodFor(ctx, monthStart(a.month ?? monthOf(today(ctx))));
      return rec.get(ctx, 'FinancialPeriod', p.Id);
    },
  }),

  // ── Settings, users and audit ─────────────────────────────────────────────────────────────────────
  tool({
    name: 'list_time_categories', title: 'List time categories', kind: 'read', input: {},
    description: 'The configurable categories for time, with default billable flags.',
    run: (ctx) => rec.query(ctx, 'TimeCategory', { orderBy: [{ field: 'SortOrder' }], limit: 100 }),
  }),
  tool({
    name: 'upsert_time_category', title: 'Add or change a time category', kind: 'write',
    input: { name: z.string(), billableByDefault: z.boolean().optional(), color: z.string().optional(), sortOrder: z.number().int().optional(), active: z.boolean().optional().describe('False retires it; old entries keep it.') },
    description: 'Adds a time category, or changes the one with that name.',
    run: (ctx, a) => rec.upsert(ctx, 'TimeCategory', ['Name'], { Name: a.name, IsBillableDefault: a.billableByDefault, Color: a.color, SortOrder: a.sortOrder, IsActive: a.active }),
  }),
  tool({
    name: 'get_settings', title: 'Get settings', kind: 'read', input: {},
    description: 'Workspace options: rounding, required fields, auto-approve, week start, long-day warning, future-dated entries.',
    run: (ctx) => getSettings(ctx),
  }),
  tool({
    name: 'update_setting', title: 'Change a setting', kind: 'write', input: { key: z.string(), value: z.union([z.boolean(), z.number(), z.string()]) },
    description: 'Changes one workspace option. See get_settings for keys and current values.',
    run: (ctx, a) => setSetting(ctx, a.key as keyof Settings, a.value as never),
  }),
  tool({
    name: 'set_cost_rate', title: 'Set a cost rate', kind: 'human',
    input: { user: ref('User'), hourlyCost: cents('Internal hourly cost'), effectiveStartDate: date('First day the rate applies'), project: ref('Project, for a project-specific override').optional(), notes: z.string().optional() },
    description: 'Sets a person\'s internal hourly cost from a date. A person must confirm. Saved time entries keep the rate they were logged at.',
    prepare: async (ctx, a) => {
      need(ctx, 'money.manageCostRates');
      const user = await rec.resolve(ctx, 'User', a.user);
      const project = a.project ? await rec.resolve(ctx, 'Project', a.project) : null;
      const current = await time.costRateOn(ctx, user.Id, project?.Id ?? '', a.effectiveStartDate);
      return { action: 'Set cost rate', user: user.Name, project: project?.Name ?? null, currentHourlyCostCents: current, newHourlyCostCents: a.hourlyCost, effectiveStartDate: a.effectiveStartDate };
    },
    run: (ctx, a) => time.setCostRate(ctx, a),
  }),
  // ── Monthly close ─────────────────────────────────────────────────────────────────────────────────
  tool({
    name: 'list_periods', title: 'List periods', kind: 'read', input: {},
    description: 'Every month up to now with its status (Open, In review, Closed), version and how many close items are open.',
    run: (ctx) => close.listPeriods(ctx),
  }),
  tool({
    name: 'get_close_status', title: 'Close status', kind: 'read', input: { period: MONTH },
    description: 'The close checklist for one month: six steps (cutoff, revenue, cost, cash and billing, review, lock), each item with its status, who it is waiting on, the question and the answers offered. Start here when asked to close the books.',
    run: (ctx, a) => close.closeStatus(ctx, a.period),
  }),
  tool({
    name: 'list_my_close_questions', title: 'My close questions', kind: 'read', input: {},
    description: 'Open close questions waiting on the signed-in person, across every month that has ended and is not closed. Ask them one at a time.',
    run: async (ctx) => ({ questions: await close.myCloseQuestions(ctx) }),
  }),
  tool({
    name: 'run_close_checks', title: 'Run close checks', kind: 'write', input: { period: MONTH },
    description: 'Re-runs every check for a month. New findings open items, fixed findings pass on their own, and an answered item reopens only if the facts behind it changed.',
    run: (ctx, a) => close.runCloseChecks(ctx, a.period),
  }),
  tool({
    name: 'answer_close_question', title: 'Answer a close question', kind: 'write',
    input: { id: z.string().describe('CloseItem Id from get_close_status'), answer: z.string().describe('One of the answers offered on the item, word for word'), note: z.string().optional().describe('The person\x27s explanation. Required on review questions.') },
    description: 'Records a person\x27s answer to a close question or attestation. Relay the person\x27s own answer; never answer for them. Checks cannot be answered: they pass when the data is fixed.',
    run: (ctx, a) => close.answerCloseItem(ctx, a),
  }),
  tool({
    name: 'waive_close_item', title: 'Waive a close item', kind: 'human', input: { id: z.string().describe('CloseItem Id'), reason: z.string().min(3) },
    description: 'Sets a close item aside with a reason so it no longer holds up the close. A person must confirm.',
    prepare: async (ctx, a) => { need(ctx, 'close.closePeriods'); const i = await rec.get(ctx, 'CloseItem', a.id); return { action: 'Waive close item', item: i.Name, reason: a.reason }; },
    run: (ctx, a) => close.waiveCloseItem(ctx, a),
  }),
  tool({
    name: 'close_period', title: 'Close a period', kind: 'human', input: { period: MONTH },
    description: 'Locks a month: time, expenses and revenue freeze and a snapshot is stored. Refused while any close item is open, or before the month ends. A person must confirm.',
    prepare: (ctx, a) => close.closePreview(ctx, a.period),
    run: (ctx, a) => close.closePeriod(ctx, a.period),
  }),
  tool({
    name: 'reopen_period', title: 'Reopen a period', kind: 'human', destructive: true, input: { period: MONTH, reason: z.string().min(5).describe('What has to be corrected') },
    description: 'Reopens a closed month so it can be corrected. The earlier snapshot is kept and the next close writes a new version. A person must confirm.',
    prepare: async (ctx, a) => { need(ctx, 'close.reopenPeriods'); return { action: `Reopen ${close.monthLabel(a.period)}`, reason: a.reason, effect: 'Locked time, expenses and revenue in the month become editable again. The stored snapshot stays as the earlier version.' }; },
    run: (ctx, a) => close.reopenPeriod(ctx, a),
  }),
  tool({
    name: 'get_period_report', title: 'Period report', kind: 'read', input: { period: MONTH },
    description: 'Revenue, cost, margin and hours by project for one month. A closed month returns its frozen snapshot; an open month is calculated live. Money you may not see is null.',
    run: (ctx, a) => close.periodReport(ctx, a.period),
  }),
  tool({
    name: 'list_users', title: 'List users', kind: 'read', input: {},
    description: 'People in Practice Ops. Their permission grants are included if you manage users.',
    run: (ctx) => access.listUsers(ctx),
  }),
  tool({
    name: 'grant_permission', title: 'Grant a permission', kind: 'human',
    input: { user: ref('User'), permission: z.string().describe('A permission key such as time.viewAll; see list_permissions'), scope: z.enum(['All', 'Assigned']).optional().describe('For project-related permissions: all projects, or assigned projects only.') },
    description: 'Gives one permission to one user. A person must confirm. Always audited.',
    prepare: async (ctx, a) => { need(ctx, 'admin.manageUsers'); return { action: 'Grant permission', user: (await rec.resolve(ctx, 'User', a.user)).Name, permission: a.permission, scope: a.scope ?? 'All' }; },
    run: (ctx, a) => access.grantPermission(ctx, a),
  }),
  tool({
    name: 'revoke_permission', title: 'Revoke a permission', kind: 'human', destructive: true, input: { user: ref('User'), permission: z.string() },
    description: 'Removes one permission from one user. A person must confirm. Refused if it would leave no one able to manage users.',
    prepare: async (ctx, a) => { need(ctx, 'admin.manageUsers'); return { action: 'Revoke permission', user: (await rec.resolve(ctx, 'User', a.user)).Name, permission: a.permission }; },
    run: (ctx, a) => access.revokePermission(ctx, a),
  }),
  tool({
    name: 'set_user_group', title: 'Turn a permission group on or off for a user', kind: 'human', destructive: true,
    input: { user: ref('User'), group: z.enum(['Admin', 'Sales', 'Billing', 'Marketing', 'Ops']), on: z.boolean().describe('true grants the group; false removes it') },
    description: 'Switches one user into or out of a permission group (Admin, Sales, Billing, Marketing, Ops). On grants every permission of the group. Off removes the ones no other group of theirs gives. A person must confirm. See list_permissions for what each group holds.',
    prepare: async (ctx, a) => { need(ctx, 'admin.manageUsers'); return { action: a.on ? 'Turn group on' : 'Turn group off', user: (await rec.resolve(ctx, 'User', a.user)).Name, group: a.group }; },
    run: (ctx, a) => access.setUserGroup(ctx, a),
  }),
  tool({
    name: 'list_permissions', title: 'List permissions', kind: 'read', input: {},
    description: 'The permission catalog, the five permission groups and what each holds, the presets, plus the permissions and groups you hold.',
    run: async (ctx) => {
      const { GROUPS, PERMISSIONS, PRESETS } = await import('../platform/permissions');
      return {
        catalog: PERMISSIONS, groups: Object.fromEntries(Object.entries(GROUPS).map(([k, v]) => [k, { description: v.description, permissions: v.permissions }])),
        presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, v.permissions])),
        yours: Object.fromEntries(ctx.actor.grants), yourGroups: access.groupsOf(ctx.actor.grants.keys()),
      };
    },
  }),
  tool({
    name: 'get_audit_log', title: 'Audit log', kind: 'read',
    input: { record: z.string().optional().describe('A record Id'), object: z.string().optional(), action: z.string().optional(), channel: z.enum(['Screen', 'MCP', 'Job']).optional(), since: z.string().optional().describe('ISO date-time'), limit: z.number().int().max(200).optional() },
    description: 'Who changed what, when, and through which door (screen, MCP with client name, or job). Append-only.',
    run: (ctx, a) => rec.query(ctx, 'AuditEvent', {
      limit: a.limit ?? 50, orderBy: [{ field: 'EventDate', dir: 'desc' }],
      where: [
        ...(a.record ? [{ field: 'RecordId', value: a.record }] : []), ...(a.object ? [{ field: 'ObjectType', value: a.object }] : []),
        ...(a.action ? [{ field: 'Action', value: a.action }] : []), ...(a.channel ? [{ field: 'Channel', value: a.channel }] : []),
        ...(a.since ? [{ field: 'EventDate', op: 'gte' as const, value: a.since }] : []),
      ],
    }),
  }),
];

// ── Execution: dry run, idempotency, and the two-step confirmation, applied uniformly ────────────────
/** Every tool the server exposes: the core practice tools, then the Phase 0 platform tools. */
export const TOOLS: ToolDef[] = [...CORE_TOOLS, ...BANK_TOOLS, ...CLIENT_TOOLS, ...PLATFORM_TOOLS, ...CRM_TOOLS, ...BASECAMP_TOOLS, ...BOARD_TOOLS, ...MARKETING_TOOLS, ...P3_TOOLS,
  ...P4_TOOLS, ...P5_TOOLS, ...P6_TOOLS, ...MU_TOOLS, ...P8_TOOLS];

export const COMMON_WRITE = {
  dry_run: z.boolean().optional().describe('True: run every check and return exactly what would change, then change nothing.'),
  idempotency_key: z.string().max(200).optional().describe('Any unique string. Repeating a call with the same key returns the first result instead of writing twice.'),
};
export const COMMON_HUMAN = {
  ...COMMON_WRITE,
  confirmation_token: z.string().optional().describe('Omit to prepare: you get a summary and a token. Show the summary to the person; pass the token only after they explicitly confirm.'),
};
export const inputShape = (t: ToolDef): z.ZodRawShape => ({ ...t.input, ...(t.kind === 'human' || t.humanWhen ? COMMON_HUMAN : t.kind === 'write' ? COMMON_WRITE : {}) });

const TOKEN_MINUTES = 10;

export async function runTool(ctx: Ctx, t: ToolDef, raw: unknown): Promise<unknown> {
  const parsed = z.object(inputShape(t)).strict().safeParse(raw ?? {});
  if (!parsed.success) {
    throw invalid(`The arguments for ${t.name} are not valid.`, parsed.error.issues.map((i) => `${i.path.join('.') || 'arguments'}: ${i.message}`).join('; '));
  }
  const { dry_run, idempotency_key, confirmation_token, ...args } = parsed.data as Record<string, unknown> & { dry_run?: boolean; idempotency_key?: string; confirmation_token?: string };
  if (t.kind === 'read') return t.run(ctx, args);
  need(ctx, 'agent.connect');
  if (dry_run) return { dryRun: true, wouldChange: await dryRun(ctx, (tx) => t.run(tx, args)), note: 'Nothing was changed.' };
  const argsHash = rec.hashOf(args);

  if (idempotency_key) {
    const [seen] = await rows<{ args_hash: string; result: unknown }>(ctx.db, sql`select "args_hash", "result" from "idempotency_key"
      where "user_id" = ${ctx.actor.userId} and "tool" = ${t.name} and "name" = ${idempotency_key} and "expires_at" > ${ctx.now.toISOString()}::timestamptz and not "is_deleted"`);
    if (seen) {
      if (seen.args_hash !== argsHash) throw new OpsError('CONFLICT', 'This idempotency key was already used with different arguments.', 'Use a new key for a new request.');
      return { ...(seen.result as object), replayed: true };
    }
  }

  const human = t.kind === 'human' || (t.kind === 'write' && !!t.humanWhen && (await t.humanWhen(ctx, args)));
  if (human) {
    if (!t.prepare) throw new OpsError('INTERNAL', `${t.name} needs a confirmation but has no prepare step.`);
    const summary = await t.prepare(ctx, args);
    const summaryHash = rec.hashOf(summary);
    if (!confirmation_token) {
      await dryRun(ctx, (tx) => t.run(tx, args)); // fail now, not after the person has said yes
      const expires = new Date(ctx.now.getTime() + TOKEN_MINUTES * 60000).toISOString();
      const row = await rec.create(ctx, 'ConfirmationToken', { Name: t.name, UserId: ctx.actor.userId, Tool: t.name, ArgsHash: argsHash, SummaryHash: summaryHash, ExpiresAt: expires }, { system: true });
      return {
        status: 'confirmation_required', summary, confirmation_token: row.Id, expires_at: expires,
        instruction: 'This is a human decision. Show the summary to the person and ask them to confirm. Call this tool again with the same arguments and confirmation_token only after they explicitly say yes. Nothing has changed yet.',
      };
    }
    const [tok] = await rows<{ id: string; args_hash: string; summary_hash: string; used_at: string | null; expired: boolean }>(ctx.db, sql`select "id", "args_hash", "summary_hash", "used_at", ("expires_at" < ${ctx.now.toISOString()}::timestamptz) as expired
      from "confirmation_token" where "id" = ${confirmation_token} and "user_id" = ${ctx.actor.userId} and "tool" = ${t.name}`);
    const bad = (why: string) => new OpsError('CONFIRMATION_INVALID', why, 'Call the tool again without confirmation_token to prepare a fresh summary, and confirm that one with the person.');
    if (!tok) throw bad('That confirmation token is not valid for this tool and user.');
    if (tok.used_at) throw bad('That confirmation token was already used.');
    if (tok.expired) throw bad(`That confirmation token expired. Tokens last ${TOKEN_MINUTES} minutes.`);
    if (tok.args_hash !== argsHash) throw bad('The arguments differ from the ones that were prepared.');
    if (tok.summary_hash !== summaryHash) throw bad('The data changed since this action was prepared, so the summary the person saw is out of date.');
    return withTx(ctx, async (tx) => {
      await tx.db.execute(sql`update "confirmation_token" set "used_at" = ${tx.now.toISOString()}::timestamptz where "id" = ${tok.id}`);
      const result = { status: 'done', confirmed: summary, result: await t.run(tx, args) };
      if (idempotency_key) await remember(tx, t.name, idempotency_key, argsHash, result);
      return result;
    });
  }

  return withTx(ctx, async (tx) => {
    const result = { result: await t.run(tx, args) };
    if (idempotency_key) await remember(tx, t.name, idempotency_key, argsHash, result);
    return result;
  });
}

async function remember(ctx: Ctx, toolName: string, key: string, argsHash: string, result: unknown) {
  await rec.create(ctx, 'IdempotencyKey', {
    Name: key, UserId: ctx.actor.userId, Tool: toolName, ArgsHash: argsHash, Result: result, ExpiresAt: new Date(ctx.now.getTime() + 864e5).toISOString(),
  }, { system: true });
}
