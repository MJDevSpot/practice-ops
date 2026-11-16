import { beforeAll, describe, expect, it } from 'vitest';
import { CLIENT_TASK_KEYS, clientView, shareTask, unshareTask } from '../src/domain/client-view';
import { createContract } from '../src/domain/contracts';
import { logTime } from '../src/domain/time';
import { TOOLS, runTool } from '../src/mcp/tools';
import { create, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

let w: World;
let projectId: string;
const ids: Record<string, string> = {};
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
// Strings that must never reach a client. Each sits in an internal-only place.
const SECRET = { name: 'INTERNAL-NAME-zebra', description: 'INTERNAL-DESC-walrus', hidden: 'HIDDEN-TASK-ocelot', child: 'HIDDEN-CHILD-lemur' };

beforeAll(async () => {
  w = await world();
  await create(w.owner, 'Account', { Name: 'Northwind Fabrication' });
  const made = await createContract(w.owner, { account: 'Northwind Fabrication', name: 'Northwind retainer', projectName: 'Northwind rollout', startDate: '2026-11-01', endDate: '2026-12-31' });
  projectId = made.project.Id;
  const task = async (key: string, values: Record<string, unknown>) => { ids[key] = (await create(w.owner, 'ProjectTask', { ProjectId: projectId, ...values })).Id; };
  await task('shared', { Name: SECRET.name, Description: SECRET.description, Status: 'In progress', DueDate: '2026-11-20', EstimatedMinutes: 480, Priority: 'Urgent', AssigneeId: w.owner.actor.userId });
  await task('plain', { Name: 'Kickoff workshop', Status: 'Done' });
  await task('hidden', { Name: SECRET.hidden, Description: 'never shared' });
  await task('hiddenParent', { Name: 'Internal parent' });
  await task('orphanChild', { Name: SECRET.child, ParentTaskId: ids.hiddenParent });
  await task('visibleChild', { Name: 'Send the floor plan', ParentTaskId: ids.shared });
  await logTime(w.owner, { project: 'Northwind rollout', task: ids.shared, category: 'Build', minutes: 120, date: '2026-11-10' });
});

describe('tasks are internal until a person shares them', () => {
  it('shows a client nothing by default', async () => {
    expect((await clientView(w.owner, projectId)).tasks).toEqual([]);
  });

  it('cannot be switched through the ordinary record verbs', async () => {
    expect(await code(update(w.owner, 'ProjectTask', ids.hidden!, { Visibility: 'Client' }))).toBe('VALIDATION');
    expect(await code(create(w.owner, 'ProjectTask', { ProjectId: projectId, Name: 'Sneaky', Visibility: 'Client' }))).toBe('VALIDATION');
    expect(await code(update(w.owner, 'ProjectTask', ids.hidden!, { WaitingOnClient: true }))).toBe('VALIDATION'); // not shared, so it cannot wait on the client
  });

  it('needs the permission to manage projects', async () => {
    const { ctx: contributor } = await addUser(w, 'Robin', 'Contributor');
    expect(await code(shareTask(contributor, { task: ids.plain! }))).toBe('PERMISSION_DENIED');
  });
});

describe('the client projection', () => {
  it('shows only shared tasks, in client wording, and nothing internal', async () => {
    const shared = await shareTask(w.owner, { task: ids.shared!, clientTitle: 'Configure the quoting workflow', clientDescription: 'We are setting up quoting. Nothing needed from you yet.' });
    expect(shared.clientSees).toEqual({ Title: 'Configure the quoting workflow', Description: 'We are setting up quoting. Nothing needed from you yet.' });
    await shareTask(w.owner, { task: ids.plain! });
    await shareTask(w.owner, { task: ids.visibleChild! });
    const orphan = await shareTask(w.owner, { task: ids.orphanChild! });
    expect(orphan.clientSees).toBeNull(); // its parent is internal
    expect(orphan.note).toContain('parent');

    const view = await clientView(w.owner, projectId);
    expect(view.tasks.map((t) => t.Title).sort()).toEqual(['Configure the quoting workflow', 'Kickoff workshop', 'Send the floor plan']);
    for (const t of view.tasks) expect(Object.keys(t).sort()).toEqual([...CLIENT_TASK_KEYS].sort());
    const quoting = view.tasks.find((t) => t.Id === ids.shared)!;
    expect(quoting).toMatchObject({ Status: 'In progress', DueDate: '2026-11-20', WaitingOnYou: false, ParentId: null });
    expect(view.tasks.find((t) => t.Id === ids.visibleChild)!.ParentId).toBe(ids.shared);

    const text = JSON.stringify(view);
    for (const s of Object.values(SECRET)) expect(text).not.toContain(s);
    for (const id of [ids.hidden, ids.hiddenParent, ids.orphanChild]) expect(text).not.toContain(id);
    for (const key of ['Assignee', 'Estimated', 'Priority', 'Minutes', 'Cost', 'Rank', 'Owner', 'TaskNumber', 'External']) expect(text).not.toContain(key);
  });

  it('marks a shared task as waiting on the client, and clears that when it is finished or unshared', async () => {
    await update(w.owner, 'ProjectTask', ids.shared!, { WaitingOnClient: true });
    expect(await clientView(w.owner, projectId)).toMatchObject({ waitingOnYou: 1 });
    await update(w.owner, 'ProjectTask', ids.shared!, { Status: 'Done' });
    expect(await clientView(w.owner, projectId)).toMatchObject({ waitingOnYou: 0 });
    await unshareTask(w.owner, ids.shared!);
    const view = await clientView(w.owner, projectId);
    expect(view.tasks.map((t) => t.Title)).toEqual(['Kickoff workshop']); // the child goes with its parent
  });

  it('uses the project\'s own stages when it has them', async () => {
    for (const [i, name] of ['Backlog', 'Ready for QA', 'Shipped'].entries()) {
      await create(w.owner, 'PicklistValue', { Name: name, ObjectName: 'ProjectTask', FieldName: 'Status', ProjectId: projectId, SortOrder: i, StatusGroup: i === 2 ? 'Done' : i === 1 ? 'Active' : 'Not started' });
    }
    await update(w.owner, 'ProjectTask', ids.plain!, { Status: 'Ready for QA' });
    const view = await clientView(w.owner, projectId);
    expect(view.stages).toEqual(['Backlog', 'Ready for QA', 'Shipped']);
    expect(view.tasks[0]).toMatchObject({ Title: 'Kickoff workshop', Status: 'Ready for QA' });
  });
});

describe('through an agent', () => {
  it('sharing takes two steps, and the view tool returns only the projection', async () => {
    const agent = await w.as('owner@example.test', 'MCP');
    const tool = (name: string) => TOOLS.find((t) => t.name === name)!;
    const prepared = await runTool(agent, tool('share_task_with_client'), { task: ids.hidden }) as { status: string; confirmation_token: string };
    expect(prepared.status).toBe('confirmation_required');
    expect((await clientView(w.owner, projectId)).tasks.some((t) => t.Id === ids.hidden)).toBe(false); // nothing changed yet
    await runTool(agent, tool('share_task_with_client'), { task: ids.hidden, confirmation_token: prepared.confirmation_token });
    const view = await runTool(agent, tool('get_client_view'), { project: projectId }) as Awaited<ReturnType<typeof clientView>>;
    expect(view.tasks.map((t) => t.Title).sort()).toEqual([SECRET.hidden, 'Kickoff workshop'].sort()); // no client title set, so the task name shows
    expect(JSON.stringify(view)).not.toContain('never shared');
  });
});
