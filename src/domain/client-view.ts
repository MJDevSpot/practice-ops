/**
 * What a client may see of a project. A task is internal unless a person has shared it, and this module is the only
 * place a client-facing shape is built.
 *
 * Two rules do the protecting. Selection is positive: the query starts from tasks marked Client, never from "all tasks
 * minus the hidden ones", so a new kind of task is hidden by default. And the projection is a fixed list of columns
 * written out below: hours, cost, assignee, priority, the internal name and the internal description are not in the
 * SELECT, so no caller can ask for them. tests/client-view.test.ts fails the build if either rule slips.
 */
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { need, withTx, type Ctx } from '../platform/context';
import { invalid } from '../platform/errors';
import { resolve, update } from '../platform/records';

/** Every key a client-facing task can carry. Adding one here is a decision about what clients see. */
export const CLIENT_TASK_KEYS = ['Id', 'Title', 'Description', 'Status', 'WaitingOnYou', 'DueDate', 'CompletedDate', 'ParentId'] as const;
export type ClientTask = { Id: string; Title: string; Description: string | null; Status: string; WaitingOnYou: boolean; DueDate: string | null; CompletedDate: string | null; ParentId: string | null };

const GENERIC: Record<string, string> = { 'Not started': 'Planned', Active: 'In progress', Done: 'Done', Closed: 'Closed' };

/**
 * The client's view of one project: its shared tasks in the client projection, and the stages to group them by.
 * A project with its own stages (matched to the client's board) shows those; otherwise Planned, In progress, Done.
 */
export async function clientView(ctx: Ctx, projectRef: string) {
  need(ctx, 'projects.view', 'view projects');
  const project = await resolve(ctx, 'Project', projectRef);
  return clientProjection(ctx.db, { Id: project.Id, Name: project.Name });
}

/**
 * The projection itself, with no staff permission check: the portal calls it after it has established that the
 * signed-in contact may see this project. It takes a database and a project, never a record or a field list.
 */
export async function clientProjection(db: Db, project: { Id: string; Name: string }) {
  const own = await rows<{ name: string }>(db, sql`select "name" from "picklist_value" where "object_name" = 'ProjectTask' and "field_name" = 'Status'
    and "project_id" = ${project.Id} and not "is_deleted" and coalesce("is_active", true) order by "sort_order"`);
  const found = await rows<{ id: string; title: string; description: string | null; status: string | null; status_group: string | null; waiting: boolean | null; due: string | null; completed: string | null; parent_id: string | null }>(db, sql`
    select t."id", coalesce(nullif(t."client_title", ''), t."name") as title, t."client_description" as description, t."status", t."status_group",
      t."waiting_on_client" as waiting, to_char(t."due_date", 'YYYY-MM-DD') as due, to_char(t."completed_date", 'YYYY-MM-DD') as completed, t."parent_task_id" as parent_id
    from "project_task" t left join "project_task" p on p."id" = t."parent_task_id"
    where t."project_id" = ${project.Id} and not t."is_deleted" and t."visibility" = 'Client'
      and (t."parent_task_id" is null or (p."visibility" = 'Client' and not p."is_deleted"))
    order by t."rank", t."created_date"`);
  const tasks: ClientTask[] = found.map((t) => {
    const finished = t.status_group === 'Done' || t.status_group === 'Closed';
    return {
      Id: t.id, Title: t.title, Description: t.description,
      Status: own.length ? (t.status ?? own[0]!.name) : GENERIC[t.status_group ?? 'Not started'] ?? 'Planned',
      WaitingOnYou: !!t.waiting && !finished, DueDate: t.due, CompletedDate: t.completed, ParentId: t.parent_id,
    };
  });
  return {
    project: { Id: project.Id, Name: project.Name },
    stages: own.length ? own.map((o) => o.name) : ['Planned', 'In progress', 'Done', 'Closed'],
    tasks,
    waitingOnYou: tasks.filter((t) => t.WaitingOnYou).length,
  };
}

/**
 * Shares a task with the client. A human decision: it changes what someone outside Example Co can read. The client sees
 * the client title (or the task name when none is set) and the client description, never the internal description.
 */
export async function shareTask(ctx: Ctx, input: { task: string; clientTitle?: string; clientDescription?: string }) {
  need(ctx, 'projects.manage', 'share a task with a client');
  return withTx(ctx, async (tx) => {
    const t = await resolve(tx, 'ProjectTask', input.task);
    const saved = await update(tx, 'ProjectTask', t.Id, {
      Visibility: 'Client', SharedById: tx.actor.userId, SharedDate: tx.now.toISOString(),
      ...(input.clientTitle !== undefined ? { ClientTitle: input.clientTitle.trim() || null } : {}),
      ...(input.clientDescription !== undefined ? { ClientDescription: input.clientDescription.trim() || null } : {}),
    }, { system: true });
    const [parent] = t.ParentTaskId ? await rows<{ visibility: string | null; name: string }>(tx.db, sql`select "visibility", "name" from "project_task" where "id" = ${t.ParentTaskId}`) : [];
    const hiddenByParent = !!parent && parent.visibility !== 'Client';
    return {
      task: { Id: saved.Id, Name: saved.Name, Visibility: saved.Visibility },
      clientSees: hiddenByParent ? null : { Title: saved.ClientTitle || saved.Name, Description: saved.ClientDescription ?? null },
      note: hiddenByParent ? `Shared, but the client will not see it until its parent task "${parent!.name}" is shared too.` : null,
    };
  });
}

/** Makes a task internal again. Its client wording is kept in case it is shared later. */
export async function unshareTask(ctx: Ctx, taskRef: string) {
  need(ctx, 'projects.manage', 'stop sharing a task');
  const t = await resolve(ctx, 'ProjectTask', taskRef);
  const saved = await update(ctx, 'ProjectTask', t.Id, { Visibility: 'Internal', WaitingOnClient: false, SharedById: null, SharedDate: null }, { system: true });
  return { task: { Id: saved.Id, Name: saved.Name, Visibility: saved.Visibility } };
}

/** What sharing would show, for the person confirming it. Nothing changes. */
export async function sharePreview(ctx: Ctx, input: { task: string; clientTitle?: string; clientDescription?: string }): Promise<Row> {
  need(ctx, 'projects.manage');
  const t = await resolve(ctx, 'ProjectTask', input.task);
  if (t.Visibility === 'Client' && input.clientTitle === undefined && input.clientDescription === undefined) throw invalid('That task is already shared with the client.');
  return {
    action: 'Share task with client', task: t.Name,
    clientWillSee: { Title: (input.clientTitle ?? t.ClientTitle ?? '').trim() || t.Name, Description: (input.clientDescription ?? t.ClientDescription ?? '').trim() || null },
    neverShown: 'Hours, cost, assignee, priority, the internal description and internal comments.',
  };
}
