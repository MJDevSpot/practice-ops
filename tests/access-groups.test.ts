import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { ensureAccessSetup, grantPermission, groupsOf, listUsers, revokePermission, setUserGroup } from '../src/domain/access';
import { GROUP_KEYS, GROUPS, PRESETS, VERBS_OF, type PermissionKey } from '../src/platform/permissions';
import { canWrite, create, update } from '../src/platform/records';
import { world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let n = 0;
beforeAll(async () => { w = await world(); });

async function person(): Promise<{ id: string; email: string }> {
  const email = `group${++n}@example.test`;
  const u = await create(w.owner, 'User', { FirstName: `Group${n}`, Email: email, UserType: 'Employee' });
  return { id: u.Id as string, email };
}
const held = async (userId: string) => new Set((await rows<{ p: string }>(w.handle.db, sql`select "permission" as "p" from "permission_grant" where "user_id" = ${userId} and not "is_deleted"`)).map((r) => r.p));

describe('the catalog', () => {
  it('every group holds its core permission, and every "manage" permission in a group or preset brings its create and edit switches', () => {
    for (const g of GROUP_KEYS) expect(GROUPS[g].permissions, g).toContain(GROUPS[g].core);
    const sets: [string, PermissionKey[]][] = [...GROUP_KEYS.map((g) => [g, GROUPS[g].permissions] as [string, PermissionKey[]]), ...Object.entries(PRESETS).map(([k, v]) => [`preset ${k}`, v.permissions] as [string, PermissionKey[]])];
    for (const [name, perms] of sets) {
      for (const [base, verbs] of Object.entries(VERBS_OF)) {
        if (perms.includes(base as PermissionKey)) for (const v of verbs ?? []) expect(perms, `${name}: ${base} without ${v}`).toContain(v);
      }
    }
  });
});

describe('create and edit switches', () => {
  it('granting "manage" grants its create and edit switches; each can then be taken away on its own', async () => {
    const p = await person();
    await grantPermission(w.owner, { user: p.id, permission: 'crm.view' });
    await grantPermission(w.owner, { user: p.id, permission: 'crm.manage' });
    expect([...(await held(p.id))].sort()).toEqual(['crm.createAccounts', 'crm.createContacts', 'crm.editAccounts', 'crm.editContacts', 'crm.manage', 'crm.view']);
    let ctx = await w.as(p.email);
    const c = await create(ctx, 'Contact', { LastName: 'Made' });
    expect(canWrite(ctx, 'Contact', 'create')).toBe(true);

    await revokePermission(w.owner, { user: p.id, permission: 'crm.createContacts' });
    ctx = await w.as(p.email);
    expect(canWrite(ctx, 'Contact', 'create')).toBe(false);
    expect(await code(create(ctx, 'Contact', { LastName: 'Refused' }))).toBe('PERMISSION_DENIED');
    expect((await update(ctx, 'Contact', c.Id as string, { Title: 'Still editable' })).Title).toBe('Still editable');
    // Accounts are unaffected: the switch is per record type.
    expect((await create(ctx, 'Account', { Name: `Group account ${n}` })).Id).toBeTruthy();

    await revokePermission(w.owner, { user: p.id, permission: 'crm.editContacts' });
    ctx = await w.as(p.email);
    expect(await code(update(ctx, 'Contact', c.Id as string, { Title: 'No' }))).toBe('PERMISSION_DENIED');
  });

  it('a create switch without the "manage" permission allows nothing', async () => {
    const p = await person();
    await grantPermission(w.owner, { user: p.id, permission: 'crm.view' });
    await grantPermission(w.owner, { user: p.id, permission: 'crm.createDeals' });
    const ctx = await w.as(p.email);
    expect(canWrite(ctx, 'Deal', 'create')).toBe(false);
  });
});

describe('groups', () => {
  it('turning a group on grants its permissions; turning it off removes only what no other group gives', async () => {
    const p = await person();
    expect((await setUserGroup(w.owner, { user: p.id, group: 'Sales', on: true })).granted).toBeGreaterThan(0);
    expect([...(await held(p.id))].sort()).toEqual([...GROUPS.Sales.permissions].sort());
    expect(groupsOf(await held(p.id))).toEqual(['Sales']);
    await setUserGroup(w.owner, { user: p.id, group: 'Billing', on: true });
    const both = await held(p.id);
    expect(groupsOf(both)).toEqual(['Sales', 'Billing']);
    for (const perm of [...GROUPS.Sales.permissions, ...GROUPS.Billing.permissions]) expect(both.has(perm), perm).toBe(true);

    await setUserGroup(w.owner, { user: p.id, group: 'Sales', on: false });
    const after = await held(p.id);
    expect(groupsOf(after)).toEqual(['Billing']);
    expect([...after].sort()).toEqual([...GROUPS.Billing.permissions].sort());
    // Shared ones stayed because Billing gives them too.
    for (const shared of ['crm.view', 'contracts.view', 'money.viewRevenue', 'agent.connect', 'reports.view']) expect(after.has(shared), shared).toBe(true);
    expect(after.has('crm.manageDeals')).toBe(false);
  });

  it('a single switch inside a group can be turned off, and the group stays on', async () => {
    const p = await person();
    await setUserGroup(w.owner, { user: p.id, group: 'Marketing', on: true });
    await revokePermission(w.owner, { user: p.id, permission: 'marketing.send' });
    const now = await held(p.id);
    expect(groupsOf(now)).toEqual(['Marketing']);
    expect(now.has('marketing.send')).toBe(false);
    const listed = (await listUsers(w.owner)).find((u) => u.Id === p.id)!;
    expect(listed.groups).toEqual(['Marketing']);
  });

  it('refuses to turn Admin off for the last person who can manage users, and changes nothing', async () => {
    const admins = await rows<{ u: string }>(w.handle.db, sql`select g."user_id" as "u" from "permission_grant" g join "app_user" a on a."id" = g."user_id"
      where g."permission" = 'admin.manageUsers' and not g."is_deleted" and a."is_active" and not a."is_deleted"`);
    expect(admins).toHaveLength(1);
    const before = await held(admins[0]!.u);
    expect(await code(setUserGroup(w.owner, { user: admins[0]!.u, group: 'Admin', on: false }))).toBe('CONFLICT');
    expect(await held(admins[0]!.u)).toEqual(before);
  });

  it('needs "manage users", and refuses an unknown group', async () => {
    const p = await person();
    await setUserGroup(w.owner, { user: p.id, group: 'Ops', on: true });
    const ctx = await w.as(p.email);
    expect(await code(setUserGroup(ctx, { user: p.id, group: 'Admin', on: true }))).toBe('PERMISSION_DENIED');
    expect(await code(setUserGroup(w.owner, { user: p.id, group: 'Everything', on: true }))).toBe('VALIDATION');
  });
});

describe('carry-over for people who already had access', () => {
  it('adds the create and edit switches to holders of "manage", once, and gives nobody anything else', async () => {
    const manager = await person();
    const viewer = await person();
    await grantPermission(w.owner, { user: manager.id, permission: 'projects.manage' });
    await grantPermission(w.owner, { user: viewer.id, permission: 'projects.view' });
    // Put the database back to how it looked before the switches existed.
    await w.handle.db.execute(sql`delete from "permission_grant" where "user_id" = ${manager.id} and "permission" <> 'projects.manage'`);
    await w.handle.db.execute(sql`delete from "setting" where "name" = 'access.verbsBackfilled'`);

    expect((await ensureAccessSetup(w.handle.db)).verbs).toBeGreaterThanOrEqual(4);
    expect([...(await held(manager.id))].sort()).toEqual(['projects.createProjects', 'projects.createTasks', 'projects.editProjects', 'projects.editTasks', 'projects.manage']);
    expect([...(await held(viewer.id))]).toEqual(['projects.view']);
    expect((await ensureAccessSetup(w.handle.db)).verbs).toBe(0);
  });
});
