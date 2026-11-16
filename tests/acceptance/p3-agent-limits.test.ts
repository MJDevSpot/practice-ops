/**
 * Phase 3 acceptance check 7 (package 3.X): agent limits, all through runTool as an MCP actor. An agent builds a
 * journey that sends without any confirm (create, save the draft graph). Activation, resume, enrolment and a live edit
 * that sends each return confirmation_required and change nothing (table hashes equal, and the jobs then start and send
 * nothing) until a person confirms with the token; a wrong token is refused; a used token does not work twice.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tickAutomations } from '../../src/automation/engine';
import { matchSignals } from '../../src/automation/signals';
import { rows, type Row } from '../../src/db/client';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { dispatchDue } from '../../src/marketing/dispatch';
import { submitForm } from '../../src/marketing/submit';
import { P3_TOOLS } from '../../src/mcp/p3-tools';
import { runTool } from '../../src/mcp/tools';
import type { Ctx } from '../../src/platform/context';
import { get } from '../../src/platform/records';
import { at, code, contact, MARKETING_TABLES, MIN, readyEmail, restoreEnv, sesTo, setEnv, setup, tableHashes, type Kit } from './kit';
import { enableTracking, hostedSubmit, liveForm, P3_TABLES, restoreP3Env, runsOf, setP3Env } from './p3-helpers';

let k: Kit;
let mcp: Ctx;
const fake = fakeProvider();
const tool = (name: string) => {
  const t = P3_TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`no Phase 3 tool ${name}`);
  return t;
};
const run = (name: string, args: Record<string, unknown> = {}): Promise<any> => runTool(mcp, tool(name), args);
/** Everything a confirm protects: marketing and Phase 3 tables and contacts (confirmation tokens are the tool layer's own). */
const state = () => tableHashes(k.w.handle.db, [...new Set([...MARKETING_TABLES, ...P3_TABLES, 'contact', 'activity'])]);
async function jobs(now: Date): Promise<void> {
  await matchSignals(k.ctx, { now });
  await tickAutomations(k.ctx, { now });
  await dispatchDue(k.ctx, { now });
}
/** Prepares, checks nothing changed and that a wrong token is refused, then confirms. */
async function confirmed(name: string, args: Record<string, unknown>, between?: () => Promise<void>): Promise<any> {
  const before = await state();
  const prepared = await run(name, args);
  expect(prepared.status, name).toBe('confirmation_required');
  expect(typeof prepared.confirmation_token).toBe('string');
  expect(await state(), `${name} changed something before the confirm`).toEqual(before);
  expect(await code(run(name, { ...args, confirmation_token: 'cft_not_a_real_token' }))).toBe('CONFIRMATION_INVALID');
  expect(await state()).toEqual(before);
  if (between) await between();
  const done = await run(name, { ...args, confirmation_token: prepared.confirmation_token });
  expect(done.status, name).toBe('done');
  expect(await code(run(name, { ...args, confirmation_token: prepared.confirmation_token }))).toBe('CONFIRMATION_INVALID');
  return done;
}

beforeAll(async () => {
  setEnv();
  setP3Env();
  k = await setup();
  setEmailChannel(fake);
  await enableTracking(k.ctx);
  mcp = await k.w.as('owner@example.test', 'MCP');
  expect(mcp.channel).toBe('MCP');
});
afterAll(() => { setEmailChannel(null); restoreP3Env(); restoreEnv(); });

describe('agent limits', () => {
  it('an agent builds a sending journey; activation, enrolment, resume and a sending live edit wait for a person and do nothing until then', async () => {
    const db = k.w.handle.db;
    const form = await liveForm(k.ctx, k.ids.news);
    const welcome = await readyEmail(k.ctx, k.ids.news);
    const followUp = await readyEmail(k.ctx, k.ids.news);
    const graph = { start: 'welcome', steps: { welcome: { id: 'welcome', type: 'send_email', config: { emailId: welcome.emailId }, next: 'end' }, end: { id: 'end', type: 'exit', config: {} } } };

    // Building needs no confirm: create and save a draft graph that sends.
    const created = await run('create_automation', {
      name: 'Agent welcome', kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'form', kind: 'form.submitted', formId: form.Id }, { id: 'manual', kind: 'manual' }],
    });
    expect(created.status).toBeUndefined();
    const id = (created.result ?? created).Id as string;
    const saved = await run('save_automation_graph', { automationId: id, graph });
    expect(saved.status).toBeUndefined();
    expect((await get(k.ctx, 'Automation', id)).Status).toBe('Draft');

    // Activation waits; meanwhile a real form fill and the jobs start nothing and send nothing.
    const early = 'early.bird@contoso.example';
    await confirmed('activate_automation', { automationId: id }, async () => {
      await submitForm(db, hostedSubmit(form, { email: early, last: 'Bird', consent: true }));
      await jobs(at(MIN));
      expect(await runsOf(db, id)).toHaveLength(0);
      expect((await get(k.ctx, 'Automation', id)).Status).toBe('Draft');
    });
    expect((await get(k.ctx, 'Automation', id)).Status).toBe('Active');
    expect(sesTo(fake.accepted(), early)).toHaveLength(0);

    // Enrolment of a journey that sends always waits, whatever the count.
    const person = await contact(k.ctx, {}, 'prospect.example');
    await confirmed('enrol_in_automation', { automationId: id, subjectIds: [person.id] }, async () => {
      await jobs(at(2 * MIN));
      expect((await runsOf(db, id)).filter((r) => r.subject_id === person.id)).toHaveLength(0);
      expect(sesTo(fake.accepted(), person.email)).toHaveLength(0);
    });
    await jobs(at(3 * MIN));
    expect(sesTo(fake.accepted(), person.email)).toHaveLength(1);

    // Pause needs no confirm; resume waits, and while it waits a new form fill starts nothing.
    expect((await run('pause_automation', { automationId: id })).status).toBeUndefined();
    const paused = 'paused.person@contoso.example';
    await confirmed('resume_automation', { automationId: id }, async () => {
      await submitForm(db, hostedSubmit(form, { email: paused, last: 'Person', consent: true }));
      await jobs(at(4 * MIN));
      expect((await get(k.ctx, 'Automation', id)).Status).toBe('Paused');
      expect(sesTo(fake.accepted(), paused)).toHaveLength(0);
    });
    expect((await get(k.ctx, 'Automation', id)).Status).toBe('Active');

    // A live edit that sends waits too: the version does not move until the confirm.
    const v2 = { start: 'welcome', steps: { ...graph.steps, welcome: { ...graph.steps.welcome, next: 'more' }, more: { id: 'more', type: 'send_email', config: { emailId: followUp.emailId }, next: 'end' } } };
    await confirmed('save_automation_graph', { automationId: id, graph: v2, note: 'add a follow-up' }, async () => {
      expect((await get(k.ctx, 'Automation', id)).CurrentVersion).toBe(1);
    });
    expect((await get(k.ctx, 'Automation', id)).CurrentVersion).toBe(2);
    const journeySends = await rows<Row>(db, sql`select count(*)::int as n from "send" where "origin" = 'Journey'`);
    expect(journeySends[0]!.n).toBe(1); // only the confirmed enrolment sent
  });

  it('a set_asset_action that sends waits for a confirm and creates nothing before it', async () => {
    const form = await liveForm(k.ctx, k.ids.news);
    const { emailId } = await readyEmail(k.ctx, k.ids.news);
    const autos = async () => (await rows<Row>(k.w.handle.db, sql`select count(*)::int as n from "automation" where "kind" = 'AssetAction'`))[0]!.n;
    const before = await autos();
    const done = await confirmed('set_asset_action', { formId: form.Id, step: { type: 'send_email', config: { emailId } } });
    expect(await autos()).toBe(before + 1);
    const made = await rows<Row>(k.w.handle.db, sql`select "status" from "automation" where "kind" = 'AssetAction' order by "created_date" desc limit 1`);
    expect(made[0]!.status).toBe('Draft'); // a person still activates it
    expect(JSON.stringify(done)).toContain('AssetAction');
  });
});
