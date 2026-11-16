/**
 * The client portal's own service layer. It is deliberately separate from the staff service layer:
 *
 * - A portal caller is a PortalCtx (a contact and the projects they may see), not a Ctx. No staff function accepts
 *   one, so the record verbs, time, cost, the close and the bank are unreachable from here by construction.
 * - Every read goes through the client projection (src/domain/client-view.ts) or a query below that names its
 *   columns. Nothing returns a record.
 * - Every operation checks the project against the contact's own list first, and answers NOT_FOUND for anything else,
 *   so the portal never confirms that another client's project exists.
 *
 * tests/portal.test.ts signs in as a contact, calls every operation here, and fails the build if an internal field,
 * an internal string or another account's Id appears in any response.
 */
import { sql } from 'drizzle-orm';
import { rows, type Db } from '../db/client';
import { clientProjection } from '../domain/client-view';
import { invalid, OpsError } from '../platform/errors';
import { systemCtx } from '../platform/jobs';
import { create } from '../platform/records';

export interface PortalCtx {
  db: Db;
  contact: { id: string; name: string; email: string; accountId: string; accountName: string };
  /** Projects this contact has active access to. Every operation is limited to these. */
  projectIds: string[];
  now: Date;
}

const MAX_REQUESTS_PER_DAY = 20;
const notFound = () => new OpsError('NOT_FOUND', 'That project is not available.', 'Go back to your projects.');

/**
 * Resolves a signed-in identity to a portal caller, or null when it has no active access. The first sign-in is
 * matched on a verified email and linked to the sign-in Id; after that the Id alone identifies the contact, so a later
 * change of email on either side cannot move access to someone else.
 */
export async function portalIdentity(db: Db, who: { clerkUserId?: string; verifiedEmails?: string[] }, now = new Date()): Promise<PortalCtx | null> {
  type Hit = { access_id: string; project_id: string; contact_id: string; name: string; email: string; account_id: string; account_name: string; linked: string | null };
  const base = sql`select a."id" as access_id, a."project_id", c."id" as contact_id, c."name", c."email", acc."id" as account_id, acc."name" as account_name, a."clerk_user_id" as linked
    from "portal_access" a join "contact" c on c."id" = a."contact_id" and not c."is_deleted"
    join "project" p on p."id" = a."project_id" and not p."is_deleted"
    join "account" acc on acc."id" = p."account_id" and not acc."is_deleted" and acc."id" = c."account_id"
    where not a."is_deleted" and a."is_active"`;
  let hits: Hit[] = who.clerkUserId ? await rows<Hit>(db, sql`${base} and a."clerk_user_id" = ${who.clerkUserId}`) : [];
  if (!hits.length) {
    const emails = (who.verifiedEmails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean);
    if (!emails.length) return null;
    hits = await rows<Hit>(db, sql`${base} and a."clerk_user_id" is null and lower(c."email") in (${sql.join(emails.map((e) => sql`${e}`), sql`, `)})`);
    // One email must mean one contact. Two contacts sharing it is refused rather than guessed at.
    if (new Set(hits.map((h) => h.contact_id)).size > 1) return null;
    if (hits.length && who.clerkUserId) {
      await db.execute(sql`update "portal_access" set "clerk_user_id" = ${who.clerkUserId}, "system_modstamp" = now() where "contact_id" = ${hits[0]!.contact_id} and "clerk_user_id" is null and not "is_deleted"`);
    }
  }
  if (!hits.length) return null;
  const first = hits[0]!;
  await db.execute(sql`update "portal_access" set "last_seen_date" = ${now.toISOString()}::timestamptz where "contact_id" = ${first.contact_id} and not "is_deleted" and "is_active"
    and ("last_seen_date" is null or "last_seen_date" < ${new Date(now.getTime() - 10 * 60000).toISOString()}::timestamptz)`);
  return {
    db, now, projectIds: [...new Set(hits.map((h) => h.project_id))],
    contact: { id: first.contact_id, name: first.name, email: first.email, accountId: first.account_id, accountName: first.account_name },
  };
}

async function projectFor(p: PortalCtx, projectId: string): Promise<{ Id: string; Name: string }> {
  if (!p.projectIds.includes(projectId)) throw notFound();
  const [row] = await rows<{ id: string; name: string }>(p.db, sql`select "id", "name" from "project" where "id" = ${projectId} and "account_id" = ${p.contact.accountId} and not "is_deleted"`);
  if (!row) throw notFound();
  return { Id: row.id, Name: row.name };
}

/** The contact's projects, with how much is shared and how much is waiting on them. */
export async function portalHome(p: PortalCtx) {
  const projects = [];
  for (const id of p.projectIds) {
    const view = await clientProjection(p.db, await projectFor(p, id));
    projects.push({ Id: view.project.Id, Name: view.project.Name, sharedTasks: view.tasks.length, waitingOnYou: view.waitingOnYou,
      open: view.tasks.filter((t) => !t.CompletedDate).length });
  }
  return { you: { Name: p.contact.name, Company: p.contact.accountName }, projects };
}

/** One project as the client sees it: shared tasks by stage, and the agreement without prices. */
export async function portalProject(p: PortalCtx, projectId: string) {
  const project = await projectFor(p, projectId);
  const view = await clientProjection(p.db, project);
  const lines = await rows<{ contract: string; start: string | null; end: string | null; line: string; unit: string | null; quantity: string; delivered: string | null }>(p.db, sql`
    select c."name" as contract, to_char(c."start_date", 'YYYY-MM-DD') as start, to_char(c."end_date", 'YYYY-MM-DD') as "end",
      l."name" as line, l."unit", l."quantity", l."quantity_delivered" as delivered
    from "project" pr join "contract" c on c."id" = pr."contract_id" and not c."is_deleted"
    left join "contract_line_item" l on l."contract_id" = c."id" and not l."is_deleted"
    where pr."id" = ${project.Id} order by l."line_number"`);
  const first = lines[0];
  return {
    ...view,
    // What was agreed, never what it costs: there is no price, amount or revenue column in this query.
    agreement: first ? {
      Name: first.contract, StartDate: first.start, EndDate: first.end,
      Lines: lines.filter((l) => l.line).map((l) => ({ Name: l.line, Unit: l.unit, Quantity: Number(l.quantity) / 100, Delivered: Number(l.delivered ?? 0) / 100 })),
    } : null,
  };
}

/**
 * A client adds a request to the project's backlog. It becomes a task the client can see, in the Backlog stage where
 * the project has one, and is recorded in the audit trail as coming through the portal. What the client typed is
 * stored as data and shown to staff as the client's words, never treated as instructions.
 */
export async function portalRequest(p: PortalCtx, input: { projectId: string; title: string; details?: string }) {
  const project = await projectFor(p, input.projectId);
  const title = (input.title ?? '').trim().replace(/\s+/g, ' ');
  const details = (input.details ?? '').trim();
  if (title.length < 3) throw invalid('Give the request a short title.', 'A few words that say what you need.');
  if (title.length > 200) throw invalid('The title is too long.', 'Keep it under 200 characters and put the rest in the details.');
  if (details.length > 4000) throw invalid('The details are too long.', 'Keep them under 4,000 characters.');
  const [today] = await rows<{ n: string }>(p.db, sql`select count(*) as n from "project_task" where "external_source" = 'Portal' and "external_id" like ${`${p.contact.id}:%`}
    and "created_date" > ${new Date(p.now.getTime() - 864e5).toISOString()}::timestamptz`);
  if (Number(today!.n) >= MAX_REQUESTS_PER_DAY) throw invalid('That is a lot of requests for one day.', 'Try again tomorrow, or email your Example Co contact.');
  const stages = await rows<{ name: string }>(p.db, sql`select "name" from "picklist_value" where "object_name" = 'ProjectTask' and "field_name" = 'Status' and "project_id" = ${project.Id}
    and not "is_deleted" order by (lower("name") = 'backlog') desc, "sort_order" limit 1`);
  const sys = await systemCtx(p.db, p.now);
  const ctx = { ...sys, channel: 'Portal' as const, clientName: `portal:${p.contact.name}` };
  const task = await create(ctx, 'ProjectTask', {
    ProjectId: project.Id, Name: title, Status: stages[0]?.name ?? 'To do',
    Description: `Requested through the client portal by ${p.contact.name} (${p.contact.accountName}).`,
    ClientDescription: details || null, Visibility: 'Client', ExternalSource: 'Portal', ExternalId: `${p.contact.id}:${p.now.getTime()}`,
  }, { system: true });
  return { Id: task.Id as string, Title: title, Status: task.Status as string };
}
