/**
 * Package 3.M: Phase 3 MCP tools. Every tool is listed with the contract's kind; each body calls one service; sends and
 * activations wait for a person's confirm and change nothing until it comes; humanWhen thresholds are exact; descriptions
 * name units and what to call first; permission denials propagate. No network.
 */
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { activateAutomation, createAutomation } from '../src/automation/versions';
import { P3_TOOLS } from '../src/mcp/p3-tools';
import { TOOLS, runTool } from '../src/mcp/tools';
import { settingsRow } from '../src/marketing/setup';
import { createForm } from '../src/marketing/forms';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, get, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const SYS = { system: true } as const;
const EXPECTED: Record<string, string[]> = {
  read: ['list_forms', 'get_form', 'form_submissions', 'describe_tracking', 'web_activity', 'list_tracked_links', 'list_scoring_models', 'contact_score',
    'list_automations', 'get_automation', 'automation_runs', 'explain_automation_run', 'list_booking_pages', 'booking_slots'],
  write: ['create_form', 'update_form', 'publish_form', 'create_tracked_link', 'save_score_rule', 'reset_scores', 'create_automation',
    'update_automation_settings', 'pause_automation', 'exit_automation_run', 'save_booking_page', 'save_automation_graph', 'set_asset_action', 'enrol_in_automation'],
  human: ['activate_automation', 'resume_automation'],
};
const HUMAN_WHEN = ['save_automation_graph', 'set_asset_action', 'enrol_in_automation'];

let w: World;
let ctx: Ctx;
let n = 0;
const tag = () => `t${++n}x${Math.random().toString(36).slice(2, 7)}`;
const word = () => tag().replace(/\W/g, '');
const mcp = (c: Ctx = ctx): Ctx => ({ ...c, channel: 'MCP' as const });
const tool = (name: string) => {
  const t = P3_TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`no p3 tool ${name}`);
  return t;
};
const run = (name: string, args: Record<string, unknown> = {}, as: Ctx = ctx): Promise<any> => runTool(mcp(as), tool(name), args);
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
const count = async (table: string, where = sql`true`) =>
  Number((await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as n from ${sql.raw(`"${table}"`)} where ${where}`))[0]!.n);
async function confirmed(name: string, args: Record<string, unknown>, unchanged: () => Promise<unknown>) {
  const before = JSON.stringify(await unchanged());
  const prepared = await run(name, args);
  expect(prepared.status, name).toBe('confirmation_required');
  expect(JSON.stringify(await unchanged()), `${name} changed something before the confirm`).toBe(before);
  const done = await run(name, { ...args, confirmation_token: prepared.confirmation_token });
  expect(done.status, name).toBe('done');
  return done;
}

const exit = { id: 'z', type: 'exit', config: {} };
const listGraph = (listId: string) => ({ start: 'a', steps: { a: { id: 'a', type: 'list_add', config: { listId }, next: 'z' }, z: exit } });
const sendGraph = (emailId: string) => ({ start: 's', steps: { s: { id: 's', type: 'send_email', config: { emailId }, next: 'z' }, z: exit } });
const hookGraph = () => ({ start: 'h', steps: { h: { id: 'h', type: 'webhook', config: { url: 'https://hooks.example.test/in' }, next: 'z' }, z: exit } });
const contact = async () => (await create(ctx, 'Contact', { LastName: `C ${tag()}`, Email: `${tag()}@example.test` }, SYS)).Id as string;
const list = async () => (await create(ctx, 'List', { Name: `L ${tag()}`, Kind: 'Static' }, SYS)).Id as string;
const automation = async (graph: unknown, activate = false) => {
  const a = await createAutomation(ctx, { name: `A ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 't1', kind: 'manual' }], graph: graph as never });
  return (activate ? await activateAutomation(ctx, a.Id as string) : a).Id as string;
};
const body = (r: any): Row => (r?.result ?? r) as Row;
let emailId = '';

beforeAll(async () => {
  w = await world();
  ctx = w.owner;
  const type = await create(ctx, 'SubscriptionType', { Name: `News ${tag()}`, PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS);
  emailId = (await create(ctx, 'Email', { Name: `E ${tag()}`, Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: type.Id, Subject: 'Hello' }, SYS)).Id as string;
}, 60_000);

describe('the tool list', () => {
  it('lists every contract tool once with its kind and spreads them into TOOLS', () => {
    const names = P3_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const [kind, ns] of Object.entries(EXPECTED)) for (const name of ns) expect(P3_TOOLS.find((t) => t.name === name)?.kind, name).toBe(kind);
    expect([...names].sort()).toEqual(Object.values(EXPECTED).flat().sort());
    for (const name of names) expect(TOOLS.find((t) => t.name === name), name).toBeDefined();
  });

  it('exactly three write tools carry humanWhen, and every human or humanWhen tool has prepare', () => {
    expect(P3_TOOLS.filter((t) => t.humanWhen).map((t) => t.name).sort()).toEqual([...HUMAN_WHEN].sort());
    for (const t of P3_TOOLS) if (t.kind === 'human' || t.humanWhen) expect(t.prepare, t.name).toBeTypeOf('function');
  });

  it('descriptions name units, say what to call first, and say a person must confirm for sends', () => {
    for (const t of P3_TOOLS) expect(t.description.length, t.name).toBeGreaterThan(40);
    for (const name of ['activate_automation', 'resume_automation', 'save_automation_graph', 'set_asset_action', 'enrol_in_automation']) {
      expect(tool(name).description.toLowerCase(), name).toContain('confirm');
    }
    expect(tool('activate_automation').description).toMatch(/SENDS/);
    expect(tool('activate_automation').description).toMatch(/save_automation_graph|create_automation/);
    expect(tool('enrol_in_automation').description).toMatch(/AgentSendThreshold|describe_marketing/);
    expect(tool('save_score_rule').description.toLowerCase()).toContain('days');
    expect(tool('save_score_rule').description.toLowerCase()).toContain('points');
    expect(tool('booking_slots').description.toLowerCase()).toContain('minutes');
    expect(tool('save_booking_page').description.toLowerCase()).toContain('minutes');
    expect(tool('describe_tracking').description.toLowerCase()).toContain('days');
    expect(tool('contact_score').description).toMatch(/list_scoring_models|search/);
    for (const name of ['get_form', 'publish_form', 'form_submissions']) expect(tool(name).description, name).toMatch(/list_forms|create_form/);
    for (const name of ['get_automation', 'pause_automation', 'automation_runs']) expect(tool(name).description, name).toMatch(/list_automations|create_automation/);
    expect(tool('explain_automation_run').description).toContain('automation_runs');
    expect(tool('exit_automation_run').description).toContain('automation_runs');
  });

  it('caps every string argument: a very long string is refused before any service runs', () => {
    for (const t of P3_TOOLS) {
      const shape = t.input as Record<string, z.ZodTypeAny>;
      for (const [k, v] of Object.entries(shape)) {
        const inner = v instanceof z.ZodOptional ? v.unwrap() : v;
        if (inner instanceof z.ZodString) expect(inner.safeParse('x'.repeat(100_000)).success, `${t.name}.${k}`).toBe(false);
      }
    }
  });

  it('no tool takes a secret, a password or an IP address', () => {
    for (const t of P3_TOOLS) for (const k of Object.keys(t.input)) expect(k.toLowerCase(), `${t.name}.${k}`).not.toMatch(/secret|password|^ip$|ipaddress/);
  });
});

describe('forms and tracking', () => {
  it('create_form, update_form, publish_form, list_forms and get_form work on real rows', async () => {
    const created = await run('create_form', { name: 'Newsletter signup' });
    const id = body(created).Id as string;
    expect(typeof id).toBe('string');
    await run('update_form', { formId: id, submitLabel: 'Join', successMessage: 'Thanks, check your inbox.' });
    expect((await get(ctx, 'Form', id)).SubmitLabel).toBe('Join');
    await run('publish_form', { formId: id });
    expect((await get(ctx, 'Form', id)).Status).toBe('Live');
    expect(JSON.stringify(await run('list_forms', { status: 'Live' }))).toContain(id);
    expect(JSON.stringify(await run('get_form', { formId: id }))).toContain('Newsletter signup');
  });

  it('publishing a form with a consent field and no wording is refused by the service', async () => {
    const f = await createForm(ctx, { name: `Consent ${tag()}`, fields: [
      { id: 'email', type: 'email', label: 'Email', maps: 'Email', required: true } as never,
      { id: 'ok', type: 'consent', label: 'Agree', required: false } as never] });
    expect(await code(run('publish_form', { formId: f.Id as string }))).toBe('VALIDATION');
  });

  it('form_submissions returns the submissions of one form, capped, without visitor hashes', async () => {
    const f = await createForm(ctx, { name: `Subs ${tag()}` });
    const c = await contact();
    await ledger.append(ctx, 'FormSubmission', [{ FormId: f.Id, ContactId: c, Values: { email: 'x@example.test' }, Channel: 'Hosted', Status: 'Accepted',
      SubmittedAt: ctx.now.toISOString(), DedupeKey: `d:${tag()}` }]);
    const out = await run('form_submissions', { formId: f.Id as string, limit: 5 });
    expect(JSON.stringify(out)).toContain('Accepted');
    expect(JSON.stringify(out)).not.toMatch(/ClientHash|"Ip"/);
  });

  it('create_tracked_link and list_tracked_links; describe_tracking returns settings without secrets', async () => {
    const link = body(await run('create_tracked_link', { name: 'Pricing link', kind: 'Link', targetUrl: 'https://example.com/pricing', utm: { utm_source: 'agent' } }));
    expect(String(link.Code)).toHaveLength(8);
    expect(JSON.stringify(await run('list_tracked_links', {}))).toContain(String(link.Code));
    const t = await run('describe_tracking', {});
    expect(JSON.stringify(t)).toMatch(/RetentionDays/);
    expect(JSON.stringify(t)).not.toMatch(/secret|signing|\b\d{1,3}(\.\d{1,3}){3}\b/i);
  });

  it("web_activity reads a contact's visits and refuses without permission", async () => {
    const c = await contact();
    expect(await run('web_activity', { contactId: c, limit: 10 })).toEqual([]);
    const { ctx: nobody } = await addUser(w, `Wanda${word()}`, 'Contributor');
    expect(await code(run('web_activity', { contactId: c }, nobody))).toBe('PERMISSION_DENIED');
  });
});

describe('scoring', () => {
  it('save_score_rule, list_scoring_models, contact_score and reset_scores run their services', async () => {
    const model = await create(ctx, 'ScoringModel', { Name: `Model ${tag()}`, IsDefault: false }, SYS);
    const rule = body(await run('save_score_rule', { modelId: model.Id as string, name: 'Visited pricing', dimension: 'Engagement', rule: { type: 'PageView', pathPrefix: '/pricing' }, points: 10, decayDays: 30 }));
    expect(Number(rule.Points)).toBe(10);
    expect(JSON.stringify(await run('list_scoring_models', {}))).toContain(String(model.Id));
    const c = await contact();
    expect(JSON.stringify(await run('contact_score', { contactId: c, modelId: model.Id as string, limit: 10 }))).toContain('history');
    expect(JSON.stringify(await run('reset_scores', { contactIds: [c], modelId: model.Id as string, reason: 'Left the company' }))).toContain('1');
    expect((await run('contact_score', { contactId: c, modelId: model.Id as string })).history.some((e: Row) => e.Kind === 'Reset')).toBe(true);
  });

  it('scoring writes are refused without marketing.edit', async () => {
    const { ctx: nobody } = await addUser(w, `Sven${word()}`, 'Contributor');
    expect(await code(run('reset_scores', { contactIds: ['x'], reason: 'test' }, nobody))).toBe('PERMISSION_DENIED');
  });
});

describe('automations', () => {
  it('create_automation, update_automation_settings, pause_automation, list_automations, get_automation', async () => {
    const created = body(await run('create_automation', { name: 'Welcome journey', kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 't1', kind: 'manual' }] }));
    const id = created.Id as string;
    expect(created.Status).toBe('Draft');
    await run('update_automation_settings', { automationId: id, entryPolicy: 'ReEnter', reEntryTriggerIds: ['t1'] });
    expect((await get(ctx, 'Automation', id)).EntryPolicy).toBe('ReEnter');
    expect(JSON.stringify(await run('list_automations', { kind: 'Journey' }))).toContain(id);
    const got = await run('get_automation', { automationId: id });
    expect(JSON.stringify(got)).toContain('Welcome journey');
    expect(JSON.stringify(got)).toContain('graph');
    expect(await code(run('pause_automation', { automationId: id }))).toBe('VALIDATION'); // Draft, not active
  });

  it('save_automation_graph runs without a confirm on a Draft, and on an Active automation unless the graph sends or calls out', async () => {
    const l = await list();
    const draft = await automation(listGraph(l));
    expect((await run('save_automation_graph', { automationId: draft, graph: sendGraph(emailId) })).status).toBeUndefined();
    const active = await automation(listGraph(l), true);
    expect((await run('save_automation_graph', { automationId: active, graph: listGraph(l), note: 'tidy' })).status).toBeUndefined();
    expect(Number((await get(ctx, 'Automation', active)).CurrentVersion)).toBe(2);
  });

  it('save_automation_graph on an Active automation waits for a confirm when the graph has send_email or webhook', async () => {
    const active = await automation(listGraph(await list()), true);
    const version = async () => Number((await get(ctx, 'Automation', active)).CurrentVersion);
    await confirmed('save_automation_graph', { automationId: active, graph: sendGraph(emailId) }, version);
    expect(await version()).toBe(2);
    await confirmed('save_automation_graph', { automationId: active, graph: hookGraph() }, version);
    expect(await version()).toBe(3);
  });

  it('activate_automation and resume_automation refuse without confirm and do nothing until confirmed', async () => {
    const id = await automation(sendGraph(emailId));
    const status = async () => (await get(ctx, 'Automation', id)).Status;
    const prepared = await run('activate_automation', { automationId: id });
    expect(prepared.status).toBe('confirmation_required');
    expect(JSON.stringify(prepared.summary)).toMatch(/send_email/);
    expect(await status()).toBe('Draft');
    expect(await code(run('activate_automation', { automationId: id, confirmation_token: 'nope' }))).toBe('CONFIRMATION_INVALID');
    expect(await status()).toBe('Draft');
    await run('activate_automation', { automationId: id, confirmation_token: prepared.confirmation_token });
    expect(await status()).toBe('Active');
    await run('pause_automation', { automationId: id });
    expect(await status()).toBe('Paused');
    await confirmed('resume_automation', { automationId: id }, status);
    expect(await status()).toBe('Active');
  });

  it('enrol_in_automation: no confirm for a non-sending graph at or below AgentSendThreshold, confirm above it or when the graph sends', async () => {
    const s = await settingsRow(ctx);
    await update(ctx, 'MarketingSettings', s.Id as string, { AgentSendThreshold: 2 }, SYS);
    const plain = await automation(listGraph(await list()), true);
    const runs = (a: string) => count('automation_run', sql`"automation_id" = ${a}`);
    const [a, b, c, d] = [await contact(), await contact(), await contact(), await contact()];
    const small = await run('enrol_in_automation', { automationId: plain, subjectIds: [a, b] });
    expect(small.status).toBeUndefined();
    expect(small.result.entered).toBe(2);
    expect(await runs(plain)).toBe(2);
    await confirmed('enrol_in_automation', { automationId: plain, subjectIds: [c, d, await contact()] }, () => runs(plain));
    expect(await runs(plain)).toBe(5);
    const sends = await automation(sendGraph(emailId), true);
    await confirmed('enrol_in_automation', { automationId: sends, subjectIds: [await contact()] }, () => runs(sends));
    expect(await runs(sends)).toBe(1);
    await update(ctx, 'MarketingSettings', s.Id as string, { AgentSendThreshold: 0 }, SYS);
  });

  it('exit_automation_run, automation_runs and explain_automation_run work on a real run', async () => {
    const id = await automation({ start: 'w', steps: { w: { id: 'w', type: 'wait', config: { minutes: 600 }, next: 'z' }, z: exit } }, true);
    await confirmed('enrol_in_automation', { automationId: id, subjectIds: [await contact()] }, async () => 0); // above a threshold of 0
    const found = await run('automation_runs', { automationId: id });
    const runId = ((found.records ?? found) as Row[])[0]!.Id as string;
    expect(typeof runId).toBe('string');
    expect(JSON.stringify(await run('explain_automation_run', { runId }))).toContain('status');
    await run('exit_automation_run', { runId, reason: 'Asked to stop' });
    expect(await count('automation_run', sql`"id" = ${runId} and "status" = 'Exited'`)).toBe(1);
  });

  it('automation tools propagate PERMISSION_DENIED', async () => {
    const { ctx: nobody } = await addUser(w, `Nia${word()}`, 'Contributor');
    const id = await automation(listGraph(await list()));
    expect(await code(run('list_automations', {}, nobody))).toBe('PERMISSION_DENIED');
    expect(await code(run('get_automation', { automationId: id }, nobody))).toBe('PERMISSION_DENIED');
    expect(await code(run('create_automation', { name: 'x', kind: 'Rule', subjectType: 'Contact', triggers: [{ id: 't', kind: 'manual' }] }, nobody))).toBe('PERMISSION_DENIED');
    expect(await code(run('pause_automation', { automationId: id }, nobody))).toBe('PERMISSION_DENIED');
    expect(await code(run('explain_automation_run', { runId: 'aur_x' }, nobody))).toBe('PERMISSION_DENIED');
  });
});

describe('asset actions', () => {
  it('set_asset_action runs without a confirm for a non-sending step', async () => {
    const f = await createForm(ctx, { name: `Asset ${tag()}` });
    const out = await run('set_asset_action', { formId: f.Id as string, step: { type: 'list_add', config: { listId: await list() } } });
    expect(out.status).toBeUndefined();
    expect(JSON.stringify(out)).toContain('AssetAction');
  });

  it('set_asset_action waits for a confirm when the step sends or calls a webhook, and creates nothing before it', async () => {
    const f = await createForm(ctx, { name: `Asset ${tag()}` });
    const autos = () => count('automation', sql`"kind" = 'AssetAction'`);
    const mail = await confirmed('set_asset_action', { formId: f.Id as string, step: { type: 'send_email', config: { emailId } } }, autos);
    expect(JSON.stringify(mail)).toContain('draft');
    await confirmed('set_asset_action', { formId: f.Id as string, step: { type: 'webhook', config: { url: 'https://hooks.example.test/in' } } }, autos);
    const seq = await create(ctx, 'Sequence', { Name: `S ${tag()}`, Kind: 'Sales' }, SYS);
    await confirmed('set_asset_action', { formId: f.Id as string, step: { type: 'sequence_enroll', config: { sequenceId: seq.Id } } }, autos);
  });

  it('naming no asset is a validation error from the service', async () => {
    expect(await code(run('set_asset_action', { step: { type: 'exit', config: {} } }))).toBe('VALIDATION');
  });
});

describe('booking', () => {
  it('list_booking_pages is empty; booking_slots on an unknown page is not found; save_booking_page checks the calendar and the permission', async () => {
    expect(JSON.stringify(await run('list_booking_pages', {}))).toContain('[]');
    expect(await code(run('booking_slots', { slug: 'nobody-here', from: '2026-11-16', to: '2026-11-20', timeZone: 'Europe/London' }))).toBe('NOT_FOUND');
    expect(await code(run('save_booking_page', { name: 'Intro call', slug: 'intro-call', mailboxConnectionId: 'mbc_missing', durationMinutes: 30 }))).toBe('VALIDATION');
    const { ctx: nobody } = await addUser(w, `Bo${word()}`, 'Contributor');
    expect(await code(run('save_booking_page', { name: 'Intro call', slug: 'intro-two', mailboxConnectionId: 'mbc_missing' }, nobody))).toBe('PERMISSION_DENIED');
  });
});
