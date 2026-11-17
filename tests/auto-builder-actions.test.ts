/** Package 3.S2: journey builder and CRM rule screen actions. Create, save (valid and invalid), review then confirm activation, pause, explain. */
import { beforeAll, describe, expect, it } from 'vitest';
import { engine } from '../src/automation';
import type { AutomationGraph, TriggerSpec } from '../src/automation/types';
import {
  activateFor, archiveFor, createAutomationFor, explainFor, listRunsFor, pauseFor, prepareActivationFor, resumeFor, saveGraphFor, saveSettingsFor,
} from '../src/components/automation/ops';
import { grantPermission } from '../src/domain/access';
import type { Ctx } from '../src/platform/context';
import { create, get } from '../src/platform/records';
import { world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z');
const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
const fail = (p: Promise<unknown>) => p.then(() => null, (e: { code?: string; details?: Record<string, unknown> }) => e);

const MANUAL: TriggerSpec[] = [{ id: 't1', kind: 'manual' }];
const EXIT_ONLY: AutomationGraph = { start: 'end', steps: { end: { id: 'end', type: 'exit', config: {} } } };
const WAIT_THEN_EXIT: AutomationGraph = { start: 'w', steps: { w: { id: 'w', type: 'wait', config: { minutes: 60 }, next: 'end' }, end: { id: 'end', type: 'exit', config: {} } } };

let w: World;
let owner: Ctx;
let editor: Ctx; // automation.view + automation.edit, but not automation.activate
let viewer: Ctx; // automation.view only
let n = 0;

async function userWith(name: string, perms: string[]): Promise<Ctx> {
  const email = `${name.toLowerCase()}@example.test`;
  const u = await create(w.owner, 'User', { FirstName: name, Email: email, UserType: 'Employee' });
  for (const permission of perms) await grantPermission(w.owner, { user: u.Id as string, permission });
  return w.as(email);
}
const journey = async (graph?: AutomationGraph) =>
  (await createAutomationFor(owner, { name: `Builder journey ${++n}`, kind: 'Journey', subjectType: 'Contact', triggers: MANUAL, graph })).Id as string;

beforeAll(async () => {
  w = await world(NOW.toISOString());
  owner = w.owner;
  editor = await userWith('Edie', ['automation.view', 'automation.edit']);
  viewer = await userWith('Vera', ['automation.view', 'crm.view']); // SR-10: explaining a run needs read access to its subject
});

describe('create', () => {
  it('creates a Draft journey and a Draft rule on a Deal; refuses without automation.edit', async () => {
    const j = await createAutomationFor(owner, { name: 'Welcome journey', kind: 'Journey', subjectType: 'Contact', triggers: MANUAL });
    expect(j.Status).toBe('Draft');
    expect(j.Kind).toBe('Journey');
    const r = await createAutomationFor(owner, { name: 'Won deal rule', kind: 'Rule', subjectType: 'Deal', triggers: [{ id: 't1', kind: 'record.created', object: 'Deal' }] });
    expect(r.SubjectType).toBe('Deal');
    expect(await code(createAutomationFor(viewer, { name: 'Nope', kind: 'Journey', subjectType: 'Contact', triggers: MANUAL }))).toBe('PERMISSION_DENIED');
  });

  it('a blank name or a trigger missing its filter is a plain validation error', async () => {
    expect(await code(createAutomationFor(owner, { name: '  ', kind: 'Journey', subjectType: 'Contact', triggers: MANUAL }))).toBe('VALIDATION');
    expect(await code(createAutomationFor(owner, { name: 'Bad trigger', kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 't1', kind: 'form.submitted' }] }))).toBe('VALIDATION');
  });
});

describe('save graph', () => {
  it('saves a valid graph on a Draft in place (no new version)', async () => {
    const id = await journey();
    const r = await saveGraphFor(editor, id, WAIT_THEN_EXIT, 'First pass');
    expect(r.newVersion).toBe(false);
    expect(r.version).toBe(1);
  });

  it('an invalid graph is refused with the step id; a viewer cannot save', async () => {
    const id = await journey();
    const bad: AutomationGraph = { start: 'b', steps: { b: { id: 'b', type: 'branch', config: { rule: { all: [] } }, yes: 'end' }, end: { id: 'end', type: 'exit', config: {} } } };
    const e = await fail(saveGraphFor(owner, id, bad));
    expect(e?.code).toBe('VALIDATION');
    expect(e?.details?.stepId).toBe('b');
    expect(await code(saveGraphFor(viewer, id, WAIT_THEN_EXIT))).toBe('PERMISSION_DENIED');
  });

  it('saving an Active automation reports a new version', async () => {
    const id = await journey();
    await activateFor(owner, id, true);
    const r = await saveGraphFor(owner, id, WAIT_THEN_EXIT, 'Live tweak');
    expect(r.newVersion).toBe(true);
    expect(r.version).toBe(2);
  });

  it('settings: entry policy and re-entry triggers are validated by the service', async () => {
    const id = await journey();
    expect((await saveSettingsFor(editor, id, { entryPolicy: 'ReEnter', reEntryTriggerIds: ['t1'] })).EntryPolicy).toBe('ReEnter');
    expect(await code(saveSettingsFor(editor, id, { reEntryTriggerIds: ['missing'] }))).toBe('VALIDATION');
    expect(await code(saveSettingsFor(viewer, id, { entryPolicy: 'Once' }))).toBe('PERMISSION_DENIED');
  });
});

describe('activation', () => {
  it('prepare shows the summary and changes nothing; activating without the confirm is refused', async () => {
    const id = await journey(WAIT_THEN_EXIT);
    const p = await prepareActivationFor(editor, id);
    expect(p.summary).toContain('Triggers:');
    expect(typeof p.estimatedEntrants).toBe('number');
    expect((await get(owner, 'Automation', id)).Status).toBe('Draft');
    expect(await code(activateFor(owner, id, false))).toBe('VALIDATION');
    expect((await get(owner, 'Automation', id)).Status).toBe('Draft');
  });

  it('is denied without automation.activate, allowed with it after the confirm', async () => {
    const id = await journey();
    expect(await code(activateFor(editor, id, true))).toBe('PERMISSION_DENIED');
    expect((await get(owner, 'Automation', id)).Status).toBe('Draft');
    expect((await activateFor(owner, id, true)).Status).toBe('Active');
  });

  it('pause, resume and archive go through the services with their permissions', async () => {
    const id = await journey();
    await activateFor(owner, id, true);
    expect(await code(pauseFor(viewer, id))).toBe('PERMISSION_DENIED');
    expect((await pauseFor(editor, id)).Status).toBe('Paused');
    expect(await code(resumeFor(editor, id))).toBe('PERMISSION_DENIED');
    expect((await resumeFor(owner, id)).Status).toBe('Active');
    expect((await archiveFor(editor, id)).Status).toBe('Archived');
  });
});

describe('runs and explain', () => {
  it('lists runs for an automation and explains one in plain words', async () => {
    const id = await journey(EXIT_ONLY);
    await activateFor(owner, id, true);
    const c = await create(owner, 'Contact', { FirstName: 'Run', LastName: 'Person', Email: 'run.person@example.test' }, SYS);
    expect((await engine.enrolManually(owner, { automationId: id, subjectIds: [c.Id as string], now: NOW })).entered).toBe(1);
    await engine.tickAutomations(owner, { now: new Date(NOW.getTime() + 1000) });
    const runs = await listRunsFor(viewer, id);
    expect(runs).toHaveLength(1);
    const ex = await explainFor(viewer, String(runs[0]!.Id));
    expect(ex.status).toBe('Completed');
    expect(ex.steps.length).toBeGreaterThan(0);
  });

  it('explain and run lists refuse without automation.view', async () => {
    const none = await userWith('Nobody', ['marketing.view']);
    expect(await code(explainFor(none, 'run_missing'))).toBe('PERMISSION_DENIED');
    expect(await code(listRunsFor(none, 'aut_missing'))).toBe('PERMISSION_DENIED');
  });
});
