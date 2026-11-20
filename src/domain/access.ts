import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { has, makeCtx, need, today, withTx, type Actor, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { OBJECTS } from '../platform/objects';
import { GROUP_KEYS, GROUPS, isGroup, isPermission, PERMISSIONS, PRESETS, VERBS_OF, type GroupKey, type PermissionKey, type Scope } from '../platform/permissions';
import { systemCtx } from '../platform/jobs';
import { audit, create, loadRaw, query, registerHooks, resolve } from '../platform/records';
import { openPeriodFor } from './core';

export async function loadActor(db: Db, where: { userId?: string; clerkUserId?: string; email?: string }): Promise<Actor | null> {
  const cond = where.userId ? sql`"id" = ${where.userId}` : where.clerkUserId ? sql`"clerk_user_id" = ${where.clerkUserId}` : sql`lower("email") = ${String(where.email).toLowerCase()}`;
  const [u] = await rows(db, sql`select "id", "name", "email", "time_zone" from "app_user" where ${cond} and "is_active" and not "is_deleted"`);
  if (!u) return null;
  const grants = await rows<{ permission: string; scope: Scope }>(db, sql`select "permission", "scope" from "permission_grant" where "user_id" = ${u.id} and not "is_deleted"`);
  return {
    userId: u.id, name: u.name, email: u.email, timeZone: u.time_zone ?? 'America/Chicago',
    grants: new Map(grants.filter((g) => isPermission(g.permission)).map((g) => [g.permission as PermissionKey, g.scope ?? 'All'])),
  };
}

/**
 * First sign-in: ties a Clerk identity to the invited user with that verified email. Returns the user Id, or null
 * when no active, not-yet-linked user has the email. The link is recorded in the audit trail.
 */
export async function linkClerkUser(db: Db, email: string, clerkUserId: string): Promise<string | null> {
  const [u] = await rows<{ id: string; name: string }>(db, sql`update "app_user" set "clerk_user_id" = ${clerkUserId}, "system_modstamp" = now()
    where lower("email") = ${email.toLowerCase()} and "clerk_user_id" is null and "is_active" and not "is_deleted" returning "id", "name"`);
  if (!u) return null;
  const actor = await loadActor(db, { userId: u.id });
  if (actor) await audit(makeCtx(db, actor, 'Screen'), 'Connect', OBJECTS.User!, u.id, u.name, { ClerkUserId: null }, { ClerkUserId: 'linked at first sign-in' });
  return u.id;
}

export async function grantPermission(ctx: Ctx, input: { user: string; permission: string; scope?: Scope }) {
  need(ctx, 'admin.manageUsers');
  if (!isPermission(input.permission)) throw invalid(`"${input.permission}" is not a permission.`, `Permissions: ${Object.keys(PERMISSIONS).join(', ')}.`);
  const meta = PERMISSIONS[input.permission] as { scoped?: boolean };
  const scope: Scope = meta.scoped ? input.scope ?? 'All' : 'All';
  return withTx(ctx, async (tx) => {
    const user = await resolve(tx, 'User', input.user);
    const [hit] = await rows<{ id: string; scope: string }>(tx.db, sql`select "id", "scope" from "permission_grant" where "user_id" = ${user.Id} and "permission" = ${input.permission} and not "is_deleted"`);
    if (hit) {
      if (hit.scope === scope) return { user: user.Name, permission: input.permission, scope, changed: false };
      await tx.db.execute(sql`update "permission_grant" set "scope" = ${scope}, "system_modstamp" = now() where "id" = ${hit.id}`);
      await audit(tx, 'Grant', OBJECTS.PermissionGrant!, hit.id, `${user.Name}: ${input.permission}`, { Scope: hit.scope }, { Scope: scope });
    } else {
      // A "manage" permission brings its create and edit switches, so it keeps meaning what it always did.
      for (const verb of VERBS_OF[input.permission as PermissionKey] ?? []) await grantPermission(tx, { user: user.Id as string, permission: verb });
      await create(tx, 'PermissionGrant', { Name: `${user.Name}: ${input.permission}`, UserId: user.Id, Permission: input.permission, Scope: scope, GrantedById: tx.actor.userId, GrantedDate: tx.now.toISOString() }, { system: true, action: 'Grant' });
    }
    return { user: user.Name, permission: input.permission, scope, changed: true };
  });
}

export async function revokePermission(ctx: Ctx, input: { user: string; permission: string }) {
  need(ctx, 'admin.manageUsers');
  return withTx(ctx, async (tx) => {
    const user = await resolve(tx, 'User', input.user);
    const [hit] = await rows<{ id: string }>(tx.db, sql`select "id" from "permission_grant" where "user_id" = ${user.Id} and "permission" = ${input.permission} and not "is_deleted"`);
    if (!hit) return { user: user.Name, permission: input.permission, changed: false };
    if (input.permission === 'admin.manageUsers') {
      const [others] = await rows<{ n: string }>(tx.db, sql`select count(*) as n from "permission_grant" g join "app_user" u on u."id" = g."user_id"
        where g."permission" = 'admin.manageUsers' and not g."is_deleted" and u."is_active" and not u."is_deleted" and g."user_id" <> ${user.Id}`);
      if (Number(others!.n) === 0) throw new OpsError('CONFLICT', 'This would leave no one able to manage users.', 'Grant "Manage users and permissions" to another user first.');
    }
    await tx.db.execute(sql`update "permission_grant" set "is_deleted" = true, "deleted_date" = now(), "system_modstamp" = now() where "id" = ${hit.id}`);
    await audit(tx, 'Revoke', OBJECTS.PermissionGrant!, hit.id, `${user.Name}: ${input.permission}`, { Permission: input.permission }, null);
    return { user: user.Name, permission: input.permission, changed: true };
  });
}

export async function applyPreset(ctx: Ctx, user: string, preset: string) {
  const p = PRESETS[preset];
  if (!p) throw invalid(`"${preset}" is not a preset.`, `Presets: ${Object.keys(PRESETS).join(', ')}.`);
  return withTx(ctx, async (tx) => {
    for (const permission of p.permissions) await grantPermission(tx, { user, permission, scope: p.scope });
    return { user, preset, granted: p.permissions.length };
  });
}

/** The groups a set of grants amounts to: a group is on when its core permission is held. Nothing else is stored. */
export function groupsOf(held: Iterable<string>): GroupKey[] {
  const set = new Set(held);
  return GROUP_KEYS.filter((k) => set.has(GROUPS[k].core));
}

/**
 * Switches a person into or out of a permission group. On: grants every permission of the group they do not hold yet.
 * Off: takes away the group's permissions that no other group of theirs gives. Single permissions stay adjustable
 * afterwards with grantPermission and revokePermission.
 */
export async function setUserGroup(ctx: Ctx, input: { user: string; group: string; on: boolean }): Promise<{ user: string; group: GroupKey; on: boolean; granted: number; revoked: number }> {
  need(ctx, 'admin.manageUsers');
  if (!isGroup(input.group)) throw invalid(`"${input.group}" is not a permission group.`, `Groups: ${GROUP_KEYS.join(', ')}.`);
  const group: GroupKey = input.group;
  return withTx(ctx, async (tx) => {
    const user = await resolve(tx, 'User', input.user);
    const userId = user.Id as string;
    let granted = 0;
    let revoked = 0;
    if (input.on) {
      for (const permission of GROUPS[group].permissions) if ((await grantPermission(tx, { user: userId, permission })).changed) granted += 1;
    } else {
      const held = await rows<{ permission: string }>(tx.db, sql`select "permission" from "permission_grant" where "user_id" = ${userId} and not "is_deleted"`);
      const kept = new Set(groupsOf(held.map((h) => h.permission)).filter((g) => g !== group).flatMap((g) => GROUPS[g].permissions));
      // "Manage users" first: if this would leave no one able to manage users, the refusal comes before anything is taken away.
      const drop = GROUPS[group].permissions.filter((p) => !kept.has(p)).sort((a, b) => Number(b === 'admin.manageUsers') - Number(a === 'admin.manageUsers'));
      for (const permission of drop) if ((await revokePermission(tx, { user: userId, permission })).changed) revoked += 1;
    }
    return { user: user.Name as string, group, on: input.on, granted, revoked };
  });
}

/**
 * One-time carry-over for the create and edit switches. Nobody's access changes: each person holding a "manage"
 * permission gets its create and edit switches, which is what "manage" already allowed. Safe to call on every start.
 */
const VERBS_DONE = 'access.verbsBackfilled';
export async function ensureAccessSetup(db: Db): Promise<{ verbs: number }> {
  const [hit] = await rows(db, sql`select 1 from "setting" where "name" = ${VERBS_DONE} and not "is_deleted"`);
  if (hit) return { verbs: 0 };
  const ctx = await systemCtx(db);
  return withTx(ctx, async (tx) => {
    let verbs = 0;
    const grants = await rows<{ user_id: string; permission: string; name: string }>(tx.db, sql`select g."user_id", g."permission", u."name" from "permission_grant" g
      join "app_user" u on u."id" = g."user_id" where not g."is_deleted" and not u."is_deleted"`);
    const held = new Map<string, Set<string>>();
    const nameOf = new Map<string, string>();
    for (const g of grants) { (held.get(g.user_id) ?? held.set(g.user_id, new Set()).get(g.user_id)!).add(g.permission); nameOf.set(g.user_id, g.name); }
    for (const [userId, perms] of held) {
      for (const [base, list] of Object.entries(VERBS_OF)) {
        if (!perms.has(base)) continue;
        for (const verb of list ?? []) {
          if (perms.has(verb)) continue;
          await create(tx, 'PermissionGrant', { Name: `${nameOf.get(userId)}: ${verb}`, UserId: userId, Permission: verb, Scope: 'All', GrantedById: tx.actor.userId, GrantedDate: tx.now.toISOString() }, { system: true });
          verbs += 1;
        }
      }
    }
    await create(tx, 'Setting', { Name: VERBS_DONE, Value: true }, { system: true });
    return { verbs };
  });
}

export async function listUsers(ctx: Ctx) {
  const { records } = await query(ctx, 'User', { orderBy: [{ field: 'Name' }], limit: 200 });
  if (!has(ctx, 'admin.manageUsers')) return records.map((u): Row => ({ ...u, grants: undefined }));
  const grants = await rows<{ user_id: string; permission: string; scope: string }>(ctx.db, sql`select "user_id", "permission", "scope" from "permission_grant" where not "is_deleted"`);
  return records.map((u): Row => {
    const mine = grants.filter((g) => g.user_id === u.Id);
    return { ...u, grants: mine.map((g) => ({ permission: g.permission, scope: g.scope })), groups: groupsOf(mine.map((g) => g.permission)) };
  });
}

// ── Delivery hooks that belong with neither time nor contracts ─────────────────────────────────────
registerHooks('ProjectTask', {
  async beforeSave(ctx, next, prev) {
    if (next.ParentTaskId) {
      const parent = await loadRaw(ctx, OBJECTS.ProjectTask!, next.ParentTaskId, { unscoped: true });
      if (parent?.ProjectId !== next.ProjectId) throw invalid('A subtask must sit in the same project as its parent.');
      if (parent?.ParentTaskId || next.ParentTaskId === next.Id) throw invalid('Subtasks go one level deep.');
    }
    const [st] = await rows<{ status_group: string }>(ctx.db, sql`select "status_group" from "picklist_value" where "object_name" = 'ProjectTask' and "field_name" = 'Status'
      and "name" = ${next.Status} and not "is_deleted" and ("project_id" is null or "project_id" = ${next.ProjectId}) order by "project_id" nulls last limit 1`);
    next.StatusGroup = st?.status_group ?? 'Not started';
    const finished = next.StatusGroup === 'Done' || next.StatusGroup === 'Closed';
    if (finished && !next.CompletedDate) next.CompletedDate = today(ctx);
    if (!finished && prev?.CompletedDate && next.CompletedDate === prev.CompletedDate) next.CompletedDate = null;
    next.Rank ??= String(ctx.now.getTime());
    if (next.WaitingOnClient && next.Visibility !== 'Client') throw invalid('Only a task shared with the client can be waiting on them.', 'Share the task with the client first.');
  },
});

registerHooks('ProjectExpense', {
  async beforeSave(ctx, next, prev) {
    if (prev?.Status === 'Locked') throw new OpsError('PERIOD_CLOSED', 'This expense is locked by a closed period.', 'Post a correcting expense in the open period.');
    if (prev && prev.ExpenseDate !== next.ExpenseDate) await openPeriodFor(ctx, prev.ExpenseDate, 'an expense');
    next.FinancialPeriodId = (await openPeriodFor(ctx, next.ExpenseDate, 'an expense')).Id;
    next.Status ??= 'Approved';
    next.Name ??= `${next.Vendor ?? next.Category ?? 'Expense'} ${next.ExpenseDate}`;
  },
  async beforeDelete(ctx, row: Row) {
    if (row.Status === 'Locked') throw new OpsError('PERIOD_CLOSED', 'This expense is locked by a closed period.');
  },
});

registerHooks('Contact', {
  async beforeSave(_ctx, next) {
    next.Name = [next.FirstName, next.LastName].filter(Boolean).join(' ');
    if (typeof next.Email === 'string') next.Email = next.Email.trim().toLowerCase() || null;
  },
});
registerHooks('User', {
  async beforeSave(_ctx, next) {
    next.Name = [next.FirstName, next.LastName].filter(Boolean).join(' ') || next.Name || next.Email;
  },
});
