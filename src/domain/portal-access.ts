/**
 * Who among a client's contacts may sign in to the portal, and for which projects. A contact is never a user: they
 * hold no permissions, never appear in the people matrix, and cannot reach a staff screen or the staff MCP endpoint.
 * Giving access is a human decision, because it lets someone outside Example Co read shared work.
 */
import { sql } from 'drizzle-orm';
import { rows } from '../db/client';
import { need, withTx, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { OBJECTS } from '../platform/objects';
import { create, loadRaw, resolve, update } from '../platform/records';

/** The project's account contacts, each with whether they have portal access. */
export async function listPortalAccess(ctx: Ctx, projectRef: string) {
  need(ctx, 'projects.view', 'view projects');
  const project = await resolve(ctx, 'Project', projectRef);
  const contacts = await rows<{ id: string; name: string; email: string | null; access_id: string | null; active: boolean | null; last_seen: string | null }>(ctx.db, sql`
    select c."id", c."name", c."email", a."id" as access_id, a."is_active" as active,
      to_char(a."last_seen_date" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as last_seen
    from "contact" c left join "portal_access" a on a."contact_id" = c."id" and a."project_id" = ${project.Id} and not a."is_deleted"
    where c."account_id" = ${project.AccountId} and not c."is_deleted" order by c."name"`);
  return {
    project: { Id: project.Id as string, Name: project.Name as string },
    contacts: contacts.map((c) => ({ ContactId: c.id, Name: c.name, Email: c.email, HasAccess: !!c.access_id && !!c.active, LastSeenDate: c.last_seen })),
  };
}

async function target(ctx: Ctx, input: { contact: string; project: string }) {
  const project = await resolve(ctx, 'Project', input.project);
  const contact = await loadRaw(ctx, OBJECTS.Contact!, input.contact, { unscoped: true });
  if (!contact) throw new OpsError('NOT_FOUND', `No contact ${input.contact}.`, 'Use list_portal_access to see the contacts on this project\'s account.');
  if (contact.AccountId !== project.AccountId) throw invalid(`${contact.Name} does not belong to this project's account.`, 'Only contacts of the client the project is for can be given access to it.');
  return { project, contact };
}

/** What granting would do, for the person confirming it. */
export async function portalAccessPreview(ctx: Ctx, input: { contact: string; project: string }) {
  need(ctx, 'portal.manageAccess');
  const { project, contact } = await target(ctx, input);
  const [n] = await rows<{ n: string }>(ctx.db, sql`select count(*) as n from "project_task" where "project_id" = ${project.Id} and not "is_deleted" and "visibility" = 'Client'`);
  return { action: 'Give portal access', contact: contact.Name, email: contact.Email ?? null, project: project.Name, sharedTasksTheyWillSee: Number(n!.n),
    theyCan: 'See the tasks shared with the client and the agreement without prices, and add requests to the backlog.', theyCannot: 'See internal tasks, hours, cost, margin, or any other client.' };
}

/** Lets a client contact sign in to the portal for one project. They sign in with the email on their contact record. */
export async function grantPortalAccess(ctx: Ctx, input: { contact: string; project: string }) {
  need(ctx, 'portal.manageAccess', 'give a client portal access');
  return withTx(ctx, async (tx) => {
    const { project, contact } = await target(tx, input);
    if (!contact.Email) throw invalid(`${contact.Name} has no email address.`, 'Add an email to the contact first; it is what they sign in with.');
    const [dupe] = await rows(tx.db, sql`select 1 from "contact" where lower("email") = lower(${contact.Email}) and "id" <> ${contact.Id} and not "is_deleted" limit 1`);
    if (dupe) throw invalid('Another contact has the same email address.', 'An email must identify one person before it can be used to sign in. Merge or correct the contacts.');
    const [staff] = await rows(tx.db, sql`select 1 from "app_user" where lower("email") = lower(${contact.Email}) and not "is_deleted" limit 1`);
    if (staff) throw invalid('That email belongs to a Practice Ops user.', 'Staff use ops, not the portal. Use a different email for the client contact.');
    const [existing] = await rows<{ id: string }>(tx.db, sql`select "id" from "portal_access" where "contact_id" = ${contact.Id} and "project_id" = ${project.Id} and not "is_deleted"`);
    const stamp = { IsActive: true, InvitedById: tx.actor.userId, InvitedDate: tx.now.toISOString() };
    const access = existing
      ? await update(tx, 'PortalAccess', existing.id, stamp, { system: true, action: 'Grant' })
      : await create(tx, 'PortalAccess', { Name: `${contact.Name}: ${project.Name}`, ContactId: contact.Id, ProjectId: project.Id, ...stamp }, { system: true, action: 'Grant' });
    return { access: { Id: access.Id, IsActive: true }, contact: contact.Name, email: contact.Email, project: project.Name };
  });
}

/** Ends a contact's access to one project at once. */
export async function revokePortalAccess(ctx: Ctx, input: { contact: string; project: string }) {
  need(ctx, 'portal.manageAccess', 'remove portal access');
  return withTx(ctx, async (tx) => {
    const { project, contact } = await target(tx, input);
    const [existing] = await rows<{ id: string }>(tx.db, sql`select "id" from "portal_access" where "contact_id" = ${contact.Id} and "project_id" = ${project.Id} and not "is_deleted"`);
    if (!existing) throw new OpsError('CONFLICT', `${contact.Name} has no portal access to ${project.Name}.`);
    await update(tx, 'PortalAccess', existing.id, { IsActive: false }, { system: true, action: 'Revoke' });
    return { contact: contact.Name, project: project.Name, IsActive: false };
  });
}
