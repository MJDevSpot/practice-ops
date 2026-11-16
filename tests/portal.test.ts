import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { shareTask } from '../src/domain/client-view';
import { createContract } from '../src/domain/contracts';
import { grantPortalAccess, listPortalAccess, revokePortalAccess } from '../src/domain/portal-access';
import { logTime } from '../src/domain/time';
import { portalHome, portalIdentity, portalProject, portalRequest, type PortalCtx } from '../src/portal/service';
import { create } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

let w: World;
const id: Record<string, string> = {};
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const NOW = new Date('2026-11-12T15:00:00Z');
// Strings that live only in internal places, or belong to the other client.
const SECRET = ['INTERNAL-TASK-heron', 'INTERNAL-DESC-badger', 'OTHER-CLIENT-TASK-otter', 'Brightside'];

async function client(key: string, account: string, email: string) {
  const acc = await create(w.owner, 'Account', { Name: account });
  const made = await createContract(w.owner, { account, name: `${account} engagement`, projectName: `${account} rollout`, startDate: '2026-11-01', endDate: '2026-12-31',
    lines: [{ name: 'Workshops', unit: 'Session', quantity: 300, unitPrice: 987654, revenueSchedule: 'As delivered' }] });
  id[`${key}Account`] = acc.Id; id[`${key}Project`] = made.project.Id; id[`${key}Contract`] = made.contract.Id;
  id[`${key}Contact`] = (await create(w.owner, 'Contact', { AccountId: acc.Id, FirstName: 'Pat', LastName: key, Email: email })).Id;
}
const asContact = async (email: string) => (await portalIdentity(w.handle.db, { verifiedEmails: [email] }, NOW))!;

beforeAll(async () => {
  w = await world();
  await client('a', 'Northwind', 'pat@northwind.test');
  await client('b', 'Brightside', 'pat@brightside.test');
  const task = async (key: string, values: Record<string, unknown>) => { id[key] = (await create(w.owner, 'ProjectTask', values)).Id; };
  await task('aShared', { ProjectId: id.aProject, Name: 'Set up quoting', Status: 'In progress', EstimatedMinutes: 600, Priority: 'Urgent', AssigneeId: w.owner.actor.userId });
  await task('aInternal', { ProjectId: id.aProject, Name: SECRET[0], Description: SECRET[1] });
  await task('bShared', { ProjectId: id.bProject, Name: SECRET[2] });
  await shareTask(w.owner, { task: id.aShared!, clientDescription: 'We are configuring quoting for you.' });
  await shareTask(w.owner, { task: id.bShared! });
  await logTime(w.owner, { project: 'Northwind rollout', task: id.aShared, category: 'Build', minutes: 120, date: '2026-11-10' });
});

describe('giving a contact access', () => {
  it('is a permission of its own, limited to contacts of the project\'s client', async () => {
    const { ctx: lead } = await addUser(w, 'Jordan', 'Delivery lead');
    expect(await code(grantPortalAccess(lead, { contact: id.aContact!, project: id.aProject! }))).toBe('PERMISSION_DENIED');
    expect(await code(grantPortalAccess(w.owner, { contact: id.bContact!, project: id.aProject! }))).toBe('VALIDATION'); // another client's contact
    const noEmail = await create(w.owner, 'Contact', { AccountId: id.aAccount, FirstName: 'No', LastName: 'Email' });
    expect(await code(grantPortalAccess(w.owner, { contact: noEmail.Id, project: id.aProject! }))).toBe('VALIDATION');
    const staffish = await create(w.owner, 'Contact', { AccountId: id.aAccount, FirstName: 'Also', LastName: 'Staff', Email: 'owner@example.test' });
    expect(await code(grantPortalAccess(w.owner, { contact: staffish.Id, project: id.aProject! }))).toBe('VALIDATION'); // staff use ops, not the portal
  });

  it('lets nobody in until it is given, and nobody after it is removed', async () => {
    expect(await portalIdentity(w.handle.db, { verifiedEmails: ['pat@northwind.test'] }, NOW)).toBeNull();
    expect(await portalIdentity(w.handle.db, { verifiedEmails: ['owner@example.test'] }, NOW)).toBeNull(); // a staff user is not a portal user
    await grantPortalAccess(w.owner, { contact: id.aContact!, project: id.aProject! });
    await grantPortalAccess(w.owner, { contact: id.bContact!, project: id.bProject! });
    expect((await listPortalAccess(w.owner, id.aProject!)).contacts.find((c) => c.ContactId === id.aContact)).toMatchObject({ HasAccess: true });
    const p = await portalIdentity(w.handle.db, { clerkUserId: 'user_abc', verifiedEmails: ['Pat@Northwind.test'] }, NOW);
    expect(p).toMatchObject({ projectIds: [id.aProject], contact: { accountName: 'Northwind' } });
    // Linked on first sign-in: the sign-in Id now identifies them, and the email alone no longer does.
    expect(await portalIdentity(w.handle.db, { clerkUserId: 'user_abc', verifiedEmails: [] }, NOW)).not.toBeNull();
    expect(await portalIdentity(w.handle.db, { clerkUserId: 'user_other', verifiedEmails: ['pat@northwind.test'] }, NOW)).toBeNull();
    await revokePortalAccess(w.owner, { contact: id.aContact!, project: id.aProject! });
    expect(await portalIdentity(w.handle.db, { clerkUserId: 'user_abc' }, NOW)).toBeNull();
    await grantPortalAccess(w.owner, { contact: id.aContact!, project: id.aProject! });
  });
});

describe('what a signed-in client can reach', () => {
  let p: PortalCtx;
  beforeAll(async () => { p = (await portalIdentity(w.handle.db, { clerkUserId: 'user_abc' }, NOW))!; });

  it('returns only their own shared work, with nothing internal and no prices, from every operation', async () => {
    const home = await portalHome(p);
    const project = await portalProject(p, id.aProject!);
    expect(home.projects).toEqual([{ Id: id.aProject, Name: 'Northwind rollout', sharedTasks: 1, waitingOnYou: 0, open: 1 }]);
    expect(project.tasks.map((t) => t.Title)).toEqual(['Set up quoting']);
    expect(project.agreement).toMatchObject({ Name: 'Northwind engagement', Lines: [{ Name: 'Workshops', Unit: 'Session', Quantity: 3, Delivered: 0 }] });
    const text = JSON.stringify([home, project]);
    for (const s of SECRET) expect(text).not.toContain(s);
    for (const other of [id.bProject, id.bAccount, id.bContact, id.bShared, id.bContract, id.aInternal]) expect(text).not.toContain(other);
    for (const key of ['Price', 'Amount', 'Revenue', 'Cost', 'Margin', 'Minutes', 'Assignee', 'Priority', 'Estimated', '987654', '9876.54']) expect(text).not.toContain(key);
  });

  it('does not admit that another client\'s project exists', async () => {
    expect(await code(portalProject(p, id.bProject!))).toBe('NOT_FOUND');
    expect(await code(portalProject(p, 'prj_does_not_exist'))).toBe('NOT_FOUND');
    expect(await code(portalRequest(p, { projectId: id.bProject!, title: 'Let me in' }))).toBe('NOT_FOUND');
    // A forged caller that names the other project is still stopped: the project must belong to the contact's account.
    expect(await code(portalProject({ ...p, projectIds: [id.bProject!] }, id.bProject!))).toBe('NOT_FOUND');
  });

  it('lets them add a request to the backlog, and nothing else', async () => {
    for (const [i, name] of ['Triage', 'Backlog', 'In progress', 'Done'].entries()) {
      await create(w.owner, 'PicklistValue', { Name: name, ObjectName: 'ProjectTask', FieldName: 'Status', ProjectId: id.aProject, SortOrder: i, StatusGroup: i === 3 ? 'Done' : i === 2 ? 'Active' : 'Not started' });
    }
    expect(await code(portalRequest(p, { projectId: id.aProject!, title: ' x ' }))).toBe('VALIDATION');
    const made = await portalRequest(p, { projectId: id.aProject!, title: 'Add a report for open quotes', details: 'Weekly, by salesperson.' });
    expect(made).toMatchObject({ Title: 'Add a report for open quotes', Status: 'Backlog' });
    const view = await portalProject(p, id.aProject!);
    expect(view.tasks.find((t) => t.Id === made.Id)).toMatchObject({ Status: 'Backlog', Description: 'Weekly, by salesperson.' });
    const [audit] = await rows<{ channel: string; client_name: string }>(w.handle.db, sql`select "channel", "client_name" from "audit_event" where "record_id" = ${made.Id}`);
    expect(audit).toMatchObject({ channel: 'Portal', client_name: 'portal:Pat a' });
    const [task] = await rows<{ created_by: string; description: string }>(w.handle.db, sql`select u."email" as created_by, t."description" from "project_task" t join "app_user" u on u."id" = t."created_by_id" where t."id" = ${made.Id}`);
    expect(task).toMatchObject({ created_by: 'system@practice-ops.invalid' }); // a contact is never a user
    expect(task!.description).toContain('Pat a');
  });

  it('stops a flood of requests', async () => {
    for (let i = 0; i < 19; i++) await portalRequest({ ...p, now: new Date(NOW.getTime() + i + 1) }, { projectId: id.aProject!, title: `Request ${i}` });
    expect(await code(portalRequest({ ...p, now: new Date(NOW.getTime() + 60_000) }, { projectId: id.aProject!, title: 'One too many' }))).toBe('VALIDATION');
    expect(await asContact('pat@brightside.test').then((b) => portalRequest(b, { projectId: id.bProject!, title: 'Brightside is unaffected' }))).toMatchObject({ Status: 'To do' });
  });
});
