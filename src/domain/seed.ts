import { sql } from 'drizzle-orm';
import { rows, type Db } from '../db/client';
import { makeCtx, today, withTx, type Actor, type Ctx } from '../platform/context';
import { newId } from '../platform/ids';
import { ALL_PERMISSIONS } from '../platform/permissions';
import { OBJECTS } from '../platform/objects';
import { audit, create } from '../platform/records';
import { SITE } from '../site/config';
import { addDays, monthOf, monthStart, weekStartOf } from './core';
import { addContractLine, createContract, recordDelivery } from './contracts';
import { logTime, setCostRate } from './time';

const PICKLISTS: [object: string, field: string, values: (string | [string, string])[]][] = [
  ['ProjectTask', 'Status', [['To do', 'Not started'], ['In progress', 'Active'], ['Waiting on client', 'Active'], ['Done', 'Done'], ['Cancelled', 'Closed']]],
  ['ProjectTeamMember', 'ProjectRole', ['Lead', 'Consultant', 'Builder', 'Trainer', 'Reviewer']],
  ['ProjectExpense', 'Category', ['Software', 'Travel', 'Contractor pass-through', 'Materials', 'Other']],
  ['ContractLineItem', 'Unit', ['Hour', 'Day', 'Month', 'Session', 'Seat', 'Each', 'Fixed']],
  ['Account', 'Industry', ['Professional services', 'Trade and field service', 'Manufacturing', 'Other']],
  ['Card', 'Labels', ['Client', 'Internal', 'Sales', 'Admin']],
];
const CATEGORIES: [string, boolean, string][] = [
  ['Discovery', true, '#65B5DC'], ['Build', true, '#173A52'], ['Training', true, '#4E8FB3'], ['Meetings', true, '#8FA6B5'],
  ['Project management', true, '#5B7688'], ['Admin', false, '#B9B2A0'], ['Business development', false, '#D8CFB8'],
];

/**
 * Every active Owner holds every permission in the catalog at scope All. Runs on every migrate and app start, so a
 * permission added to the catalog reaches existing owners. Idempotent; each change is audited on channel Job.
 */
export async function ensureOwnerGrants(db: Db): Promise<{ granted: number; widened: number }> {
  const owners = await rows<{ id: string; name: string; email: string; time_zone: string | null }>(db, sql`select "id", "name", "email", "time_zone"
    from "app_user" where "user_type" = 'Owner' and "is_active" and not "is_deleted"`);
  let granted = 0;
  let widened = 0;
  for (const u of owners) {
    const held = await rows<{ id: string; permission: string; scope: string }>(db, sql`select "id", "permission", "scope" from "permission_grant"
      where "user_id" = ${u.id} and not "is_deleted"`);
    const byPerm = new Map(held.map((g) => [g.permission, g]));
    const missing = ALL_PERMISSIONS.filter((p) => !byPerm.has(p));
    const narrow = held.filter((g) => g.scope !== 'All' && (ALL_PERMISSIONS as string[]).includes(g.permission));
    if (!missing.length && !narrow.length) continue;
    const actor: Actor = { userId: u.id, name: u.name, email: u.email, timeZone: u.time_zone ?? 'America/Chicago', grants: new Map(ALL_PERMISSIONS.map((p) => [p, 'All'])) };
    await withTx(makeCtx(db, actor, 'Job', 'ensure-owner-grants'), async (t) => {
      for (const p of missing) {
        await create(t, 'PermissionGrant', { Name: `${u.name}: ${p}`, UserId: u.id, Permission: p, Scope: 'All', GrantedById: u.id, GrantedDate: t.now.toISOString() }, { system: true, action: 'Grant' });
        granted++;
      }
      for (const g of narrow) {
        await t.db.execute(sql`update "permission_grant" set "scope" = 'All', "system_modstamp" = now() where "id" = ${g.id}`);
        await audit(t, 'Grant', OBJECTS.PermissionGrant!, g.id, `${u.name}: ${g.permission}`, { Scope: g.scope }, { Scope: 'All' });
        widened++;
      }
    });
  }
  return { granted, widened };
}

/**
 * First-run setup: the owner, every permission, launch picklists and categories, the $100 cost rate,
 * the company's internal account with one contract per internal project, and the default board.
 */
export async function bootstrap(db: Db, owner: { firstName: string; lastName?: string; email: string }): Promise<Ctx | null> {
  const [any] = await rows(db, sql`select 1 from "app_user" limit 1`);
  if (any) return null;
  const userId = newId('usr');
  const name = [owner.firstName, owner.lastName].filter(Boolean).join(' ');
  await db.execute(sql`insert into "app_user" ("id","name","owner_id","created_date","created_by_id","last_modified_date","last_modified_by_id","system_modstamp","is_deleted",
      "first_name","last_name","email","user_type","is_active","time_zone")
    values (${userId}, ${name}, ${userId}, now(), ${userId}, now(), ${userId}, now(), false, ${owner.firstName}, ${owner.lastName ?? null}, ${owner.email}, 'Owner', true, 'America/Chicago')`);
  const actor: Actor = { userId, name, email: owner.email, timeZone: 'America/Chicago', grants: new Map(ALL_PERMISSIONS.map((p) => [p, 'All'])) };
  const ctx = makeCtx(db, actor, 'Job', 'bootstrap');
  return db.transaction(async (tx) => {
    const t: Ctx = { ...ctx, db: tx as unknown as Db, inTx: true };
    for (const p of ALL_PERMISSIONS) {
      await create(t, 'PermissionGrant', { Name: `${name}: ${p}`, UserId: userId, Permission: p, Scope: 'All', GrantedById: userId, GrantedDate: t.now.toISOString() }, { system: true, action: 'Grant' });
    }
    for (const [object, field, values] of PICKLISTS) {
      for (const [i, v] of values.entries()) {
        const [label, group] = Array.isArray(v) ? v : [v, null];
        await create(t, 'PicklistValue', { Name: label, ObjectName: object, FieldName: field, SortOrder: i, StatusGroup: group, IsDefault: i === 0 });
      }
    }
    for (const [i, [label, billable, color]] of CATEGORIES.entries()) {
      await create(t, 'TimeCategory', { Name: label, IsBillableDefault: billable, Color: color, SortOrder: i });
    }
    await setCostRate(t, { user: userId, hourlyCost: 10000, effectiveStartDate: '2026-01-01', notes: 'Launch rate' });
    const internalAccount = await create(t, 'Account', { Name: SITE.company, Type: 'Internal', Description: 'Internal work, so every hour has a home.' });
    for (const internal of ['Admin', 'Business development']) {
      const c = await create(t, 'Contract', { Name: `Internal: ${internal}`, AccountId: internalAccount.Id, StartDate: '2026-01-01', Status: 'Active', IsInternal: true });
      await create(t, 'Project', { Name: internal, ContractId: c.Id, Status: 'Active' });
    }
    const board = await create(t, 'Board', {
      Name: `${SITE.company} board`, IsDefault: true,
      Rules: { cardOnBasecampAssign: true, doneOnBasecampComplete: true, doneOnTaskDone: true, archiveDoneAfterDays: 14 },
    });
    for (const [i, col] of ['Inbox', 'This week', 'In progress', 'Waiting on client', 'Done'].entries()) {
      await create(t, 'BoardColumn', { Name: col, BoardId: board.Id, SortOrder: i, IsDoneColumn: col === 'Done' });
    }
    return ctx;
  });
}

/** Fictional clients for development and previews. Real data never comes from here. */
export async function seedDemo(outer: Ctx): Promise<void> {
  return withTx(outer, (ctx) => seedDemoRows(ctx)); // all or nothing
}

async function seedDemoRows(ctx: Ctx): Promise<void> {
  const [any] = await rows(ctx.db, sql`select 1 from "account" where "type" = 'Client' limit 1`);
  if (any) return;
  const todayStr = today(ctx); // the owner's local date, the same one the future-date rule uses
  const ym = monthOf(todayStr);
  const start = monthStart(ym);
  const sixMonths = addDays(monthStart(monthOf(addDays(start, 190))), -1); // last day of the sixth month
  for (const a of [
    { Name: 'Harbor & Pine Architects', Industry: 'Professional services', Website: 'https://harborpine.example', BillingCity: 'Tulsa', BillingState: 'OK' },
    { Name: 'Redfield Mechanical', Industry: 'Trade and field service', Website: 'https://redfield.example', BillingCity: 'Wichita', BillingState: 'KS' },
    { Name: 'Calloway Press Works', Industry: 'Manufacturing', BillingCity: 'Springfield', BillingState: 'MO' },
  ]) await create(ctx, 'Account', a);

  const hp = await createContract(ctx, {
    account: 'Harbor & Pine Architects', name: 'Harbor & Pine operations retainer', projectName: 'Harbor & Pine onboarding', startDate: start, endDate: sixMonths, billingModel: 'Mixed',
    lines: [
      { name: 'Monthly retainer', unit: 'Month', quantity: 600, unitPrice: 400000, revenueSchedule: 'Even over term' },
      { name: 'Team workshops', unit: 'Session', quantity: 300, unitPrice: 250000, revenueSchedule: 'As delivered' },
    ],
  });
  const rm = await createContract(ctx, { account: 'Redfield Mechanical', name: 'Dispatch workflow redesign', startDate: start, endDate: addDays(start, 75), billingModel: 'Fixed fee' });
  await addContractLine(ctx, { contract: rm.contract.Id, name: 'Dispatch redesign, fixed fee', unit: 'Fixed', quantity: 100, unitPrice: 1800000, revenueSchedule: 'Even over term' });
  const hourly = await addContractLine(ctx, { contract: rm.contract.Id, name: 'Follow-on support hours', unit: 'Hour', quantity: 2000, unitPrice: 17500, revenueSchedule: 'As delivered' });

  const tasks: Record<string, string> = {};
  for (const [project, names] of [
    [hp.project.Id, ['Map intake to proposal handoff', 'Build proposal drafting workflow', 'Workshop 1: AI at the front desk', 'Review time tracking exceptions']],
    [rm.project.Id, ['Ride-along and dispatch observation', 'Redesign job assignment rules', 'Pilot with two crews']],
  ] as const) {
    for (const [i, n] of names.entries()) {
      const t = await create(ctx, 'ProjectTask', { Name: n, ProjectId: project, Status: i === 0 ? 'Done' : i === 1 ? 'In progress' : 'To do', Priority: i === 1 ? 'High' : 'Normal', EstimatedMinutes: 240 + i * 120 });
      tasks[n] = t.Id;
    }
  }
  const monday = weekStartOf(todayStr, 'Monday');
  const days = [0, 1, 2, 3, 4].map((d) => addDays(monday, d)).filter((d) => d <= todayStr && d >= start);
  const plan: [string, string, string, number, string, string?][] = [
    ['Harbor & Pine onboarding', 'Map intake to proposal handoff', 'Discovery', 150, 'Walked the intake desk through the current handoff'],
    ['Harbor & Pine onboarding', 'Build proposal drafting workflow', 'Build', 195, 'First pass of the drafting workflow'],
    ['Dispatch workflow redesign', 'Ride-along and dispatch observation', 'Discovery', 240, 'Morning ride-along, two crews'],
    ['Dispatch workflow redesign', 'Redesign job assignment rules', 'Build', 120, 'Assignment rules, draft two', hourly.Id],
    ['Admin', '', 'Admin', 45, 'Inbox and invoices'],
    ['Business development', '', 'Business development', 60, 'Calloway intro call prep'],
  ];
  for (const [i, d] of days.entries()) {
    for (const [j, [project, task, category, minutes, description, line]] of plan.entries()) {
      if ((i + j) % 2 === 1 && days.length > 1) continue;
      await logTime(ctx, { project, task: task || undefined, category, minutes, date: d, description, contractLine: line });
    }
  }
  const session = await rows<{ id: string }>(ctx.db, sql`select "id" from "contract_line_item" where "contract_id" = ${hp.contract.Id} and "unit" = 'Session'`);
  await recordDelivery(ctx, { line: session[0]!.id, quantity: 100, date: days[0] ?? start, description: 'Workshop 1 delivered' });
  await create(ctx, 'ProjectExpense', { ProjectId: hp.project.Id, UserId: ctx.actor.userId, ExpenseDate: days[0] ?? start, Amount: 15000, Category: 'Materials', Vendor: 'Print shop', Description: 'Workshop handouts' });
}
