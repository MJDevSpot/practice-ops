/** Package 3.9: automation step actions. Set field, task, deal, notify, webhook, lists, sequence enrol and exit. */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { setAutomationWebhookTransport } from '../src/automation/steps';
import { enrolManually, setTickFault, tickAutomations } from '../src/automation/engine';
import type { AutomationGraph, Step } from '../src/automation/types';
import { activateAutomation, createAutomation } from '../src/automation/versions';
import { grantPermission, revokePermission } from '../src/domain/access';
import { addToList } from '../src/marketing/lists';
import { activateSequence, createSequence, enroll, saveStep } from '../src/marketing/sequences';
import type { Ctx } from '../src/platform/context';
import { OBJECTS } from '../src/platform/objects';
import * as ledger from '../src/platform/ledger';
import { tick as runJobs } from '../src/platform/jobs';
import { create, remove, update } from '../src/platform/records';
import { addUser, seedLegacyMarketingSequence, seedSendingMailbox, world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z');
const MIN = 60_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);
let w: World;
let o: Ctx;
let n = 0;
const tag = () => `t${++n}x${Math.random().toString(36).slice(2, 7)}`;

// ── Webhook transport seam: no network ──────────────────────────────────────────────────────────────
interface Call { url: string; method: string; body: string; headers: Headers; redirect?: string }
let calls: Call[];
let responses: (Response | Error)[];
let addresses: Record<string, string[]>;
let restore: () => void;
beforeEach(() => {
  calls = [];
  responses = [];
  addresses = {};
  restore = setAutomationWebhookTransport({
    fetch: async (url, init) => {
      calls.push({ url, method: String(init.method), body: String(init.body ?? ''), headers: new Headers(init.headers as HeadersInit), redirect: init.redirect });
      const next = responses.shift() ?? new Response('ok', { status: 200 });
      if (next instanceof Error) throw next;
      return next;
    },
    lookup: async (host) => addresses[host] ?? ['93.184.216.34'],
  });
});
afterEach(() => { restore(); setTickFault(null); });

beforeAll(async () => {
  w = await world();
  o = w.owner;
  await create(o, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, { system: true });
}, 60_000);

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────
const contact = async (extra: Row = {}) => create(o, 'Contact', { LastName: `C ${tag()}`, Email: `${tag()}@example.test`, ...extra });
function chain(...steps: (Omit<Step, 'id'> & { id?: string })[]): AutomationGraph {
  const ids = steps.map((s, i) => s.id ?? `s${i + 1}`);
  const out: Record<string, Step> = {};
  steps.forEach((s, i) => {
    const st: Step = { ...s, id: ids[i]!, config: s.config ?? {} };
    if (!st.next && i < steps.length - 1 && st.type !== 'exit') st.next = ids[i + 1];
    out[ids[i]!] = st;
  });
  return { start: ids[0]!, steps: out };
}
const exitStep = { id: 'end', type: 'exit' as const, config: {} };
async function live(graph: AutomationGraph, opts: { ctx?: Ctx; subjectType?: 'Contact' | 'Deal' | 'Account'; name?: string } = {}) {
  const ctx = opts.ctx ?? o;
  const a = await createAutomation(ctx, { name: opts.name ?? `Auto ${tag()}`, kind: 'Journey', subjectType: opts.subjectType ?? 'Contact', triggers: [{ id: 'm', kind: 'manual' }], graph });
  return activateAutomation(ctx, a.Id as string);
}
/** Enrols one subject and ticks until the run settles; returns the run row and its step log. */
async function runOnce(a: Row, subjectId: string, opts: { ctx?: Ctx; now?: Date } = {}) {
  const now = opts.now ?? NOW;
  await enrolManually(opts.ctx ?? o, { automationId: a.Id as string, subjectIds: [subjectId], now });
  await tickAutomations(o, { now });
  const [run] = await rows<Row>(o.db, sql`select * from "automation_run" where "automation_id" = ${a.Id} and "subject_id" = ${subjectId} order by "entry_number" desc limit 1`);
  const logs = await rows<Row>(o.db, sql`select "step_id", "outcome", "detail", "step_key", "record_id" from "automation_step_log" where "run_id" = ${run!.id} order by "occurred_at", "id"`);
  return { run: run!, logs };
}
const salesRep = async (extra: string[] = []) => {
  const { user, ctx } = await addUser(w, `Rep${tag()}`, 'Sales');
  for (const p of extra) await revokePermission(o, { user: user.Id as string, permission: p as never }).catch(() => undefined);
  return { user, ctx };
};
async function stageIds() {
  const [r] = await rows<{ pid: string; sid: string }>(o.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p
    join "pipeline_stage" s on s."pipeline_id" = p."id" where p."name" = 'Sales' and s."name" = 'Qualification' and not s."is_deleted"`);
  return { pipelineId: r!.pid, stageId: r!.sid };
}
const auditFor = (type: string, id: string) => rows<Row>(o.db, sql`select "action", "channel", "client_name", "after" from "audit_event"
  where "object_type" = ${type} and "record_id" = ${id} order by "event_date", "id"`);

// ── set_field ───────────────────────────────────────────────────────────────────────────────────
describe('set_field', () => {
  it('writes the subject as a system write, audited as "Automation <name>", rendering the Liquid value', async () => {
    const t = tag();
    const name = `Tagger ${t}`;
    const a = await live(chain({ type: 'set_field', config: { field: 'Title', value: 'Hello {{ subject.LastName | upcase }} {{ contact.LastName | size }}' } }, exitStep), { name });
    const c = await contact({ LastName: `Smith${t}` });
    const { run, logs } = await runOnce(a, c.Id as string);
    expect(run.status).toBe('Completed');
    expect(logs[0]).toMatchObject({ step_id: 's1', outcome: 'Done', record_id: c.Id });
    const [row] = await rows<Row>(o.db, sql`select "title" from "contact" where "id" = ${c.Id}`);
    expect(row!.title).toBe(`Hello SMITH${t.toUpperCase()} ${`Smith${t}`.length}`);
    const upd = (await auditFor('Contact', c.Id as string)).filter((x) => x.action === 'Update');
    expect(upd).toHaveLength(1);
    expect(upd[0]).toMatchObject({ channel: 'Job', client_name: `Automation ${name}` });
  });

  it('refuses computed, system and unknown fields when the graph is saved', async () => {
    for (const [type, field] of [['Deal', 'Status'], ['Deal', 'Probability'], ['Contact', 'FitScore'], ['Contact', 'NoSuchField']] as const) {
      const code = await createAutomation(o, { name: `Bad ${tag()}`, kind: 'Journey', subjectType: type, triggers: [{ id: 'm', kind: 'manual' }],
        graph: chain({ type: 'set_field', config: { field, value: 'x' } }, exitStep) }).then(() => 'OK', (e) => e.code);
      expect(code, `${type}.${field}`).toBe('VALIDATION');
    }
  });

  it('a strict-filter error fails the run plainly and writes nothing', async () => {
    const a = await live(chain({ type: 'set_field', config: { field: 'Title', value: '{{ contact.LastName | nosuchfilter }}' } }, exitStep));
    const c = await contact();
    const { run, logs } = await runOnce(a, c.Id as string);
    expect(run).toMatchObject({ status: 'Failed', exit_reason: 'Failed' });
    expect(String(run.last_error)).not.toMatch(/Error:|at .*\.ts/);
    expect(logs.at(-1)).toMatchObject({ step_id: 's1', outcome: 'Failed' });
    const [row] = await rows<Row>(o.db, sql`select "title" from "contact" where "id" = ${c.Id}`);
    expect(row!.title).toBeNull();
  });

  it('a plain number value keeps its type', async () => {
    const s = await stageIds();
    const deal = await create(o, 'Deal', { Name: `Num ${tag()}`, PipelineId: s.pipelineId, StageId: s.stageId, PrimaryContactId: (await contact()).Id });
    const a = await live(chain({ type: 'set_field', config: { field: 'Amount', value: 12345 } }, exitStep), { subjectType: 'Deal' });
    const { run } = await runOnce(a, deal.Id as string);
    expect(run.status).toBe('Completed');
    const [row] = await rows<Row>(o.db, sql`select "amount" from "deal" where "id" = ${deal.Id}`);
    expect(Number(row!.amount)).toBe(12345);
  });

  it('refuses a secret field at run time, even if it was settable when the graph was saved', async () => {
    const fd = OBJECTS.Contact!.fields.Department!;
    const a = await live(chain({ type: 'set_field', config: { field: 'Department', value: 'x' } }, exitStep));
    const c = await contact();
    fd.secret = true;
    try {
      const { run } = await runOnce(a, c.Id as string);
      expect(run).toMatchObject({ status: 'Failed', exit_reason: 'Failed' });
      expect(String(run.last_error)).toMatch(/Contact\.Department/);
    } finally {
      delete fd.secret;
    }
    const [row] = await rows<Row>(o.db, sql`select "department" from "contact" where "id" = ${c.Id}`);
    expect(row!.department).toBeNull();
  });

  it('refuses at run time a field that became computed or hidden to the activator (Deal Amount without revenue access)', async () => {
    const { user } = await salesRep();
    for (const p of ['automation.edit', 'automation.activate', 'crm.manageDeals']) await grantPermission(o, { user: user.Id as string, permission: p as never });
    const ctx = await w.as(user.Email as string);
    const s = await stageIds();
    const deal = await create(ctx, 'Deal', { Name: `Mine ${tag()}`, PipelineId: s.pipelineId, StageId: s.stageId, PrimaryContactId: (await contact()).Id });
    const a = await live(chain({ type: 'set_field', config: { field: 'Amount', value: 5000 } }, exitStep), { ctx, subjectType: 'Deal' });
    await revokePermission(o, { user: user.Id as string, permission: 'money.viewRevenue' }); // activation allowed it; run time does not
    const { run } = await runOnce(a, deal.Id as string);
    expect(run).toMatchObject({ status: 'Failed' });
    expect(String(run.last_error)).toMatch(/cannot see Deal.Amount/);
    const [row] = await rows<Row>(o.db, sql`select "amount" from "deal" where "id" = ${deal.Id}`);
    expect(row!.amount).toBeNull();
  });
});

// ── create_task ─────────────────────────────────────────────────────────────────────────────────
describe('create_task', () => {
  it('creates an open task linked to the subject (and its account) owned by the chosen role, with a due date', async () => {
    const { user: rep } = await salesRep();
    const acct = await create(o, 'Account', { Name: `Acme ${tag()}` });
    const c = await contact({ AccountId: acct.Id, OwnerId: rep.Id });
    const a = await live(chain({ type: 'create_task', config: { title: 'Call {{ contact.LastName }}', ownerRole: 'record_owner', dueInMinutes: 3 * 24 * 60 } }, exitStep));
    const { run, logs } = await runOnce(a, c.Id as string);
    expect(run.status).toBe('Completed');
    expect(logs[0]).toMatchObject({ outcome: 'Done' });
    const tasks = await rows<Row>(o.db, sql`select x.* from "activity" x join "activity_link" l on l."activity_id" = x."id"
      where l."target_type" = 'Contact' and l."target_id" = ${c.Id}`);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ type: 'Task', status: 'Open', owner_id: rep.Id, name: `Call ${String(c.LastName)}` });
    expect(String(tasks[0]!.due_date).slice(0, 10)).toBe('2026-11-15');
    const acctLinks = await rows<Row>(o.db, sql`select 1 from "activity_link" where "activity_id" = ${tasks[0]!.id} and "target_type" = 'Account' and "target_id" = ${acct.Id}`);
    expect(acctLinks).toHaveLength(1);
    expect(logs[0]!.record_id).toBe(tasks[0]!.id);
  });

  it('owner roles: automation_owner and a user id; an unknown user fails the run', async () => {
    const { user: rep } = await salesRep();
    const c1 = await contact();
    const a1 = await live(chain({ type: 'create_task', config: { title: 'Mine', ownerRole: 'automation_owner', dueInMinutes: 60 } }, exitStep));
    await runOnce(a1, c1.Id as string);
    const [t1] = await rows<Row>(o.db, sql`select x."owner_id" from "activity" x join "activity_link" l on l."activity_id" = x."id" where l."target_id" = ${c1.Id}`);
    expect(t1!.owner_id).toBe(o.actor.userId);
    const c2 = await contact();
    const a2 = await live(chain({ type: 'create_task', config: { title: 'Theirs', ownerRole: rep.Id, dueInMinutes: 60 } }, exitStep));
    await runOnce(a2, c2.Id as string);
    const [t2] = await rows<Row>(o.db, sql`select x."owner_id" from "activity" x join "activity_link" l on l."activity_id" = x."id" where l."target_id" = ${c2.Id}`);
    expect(t2!.owner_id).toBe(rep.Id);
    const c3 = await contact();
    const a3 = await live(chain({ type: 'create_task', config: { title: 'Nobody', ownerRole: 'usr_doesnotexist', dueInMinutes: 60 } }, exitStep));
    expect((await runOnce(a3, c3.Id as string)).run.status).toBe('Failed');
  });

  it('a replayed tick after a crash creates no second task', async () => {
    const c = await contact();
    const a = await live(chain({ id: 'k', type: 'create_task', config: { title: `Once ${tag()}`, ownerRole: 'automation_owner', dueInMinutes: 60 } }, { id: 'w', type: 'wait', config: { minutes: 10 } }, exitStep));
    await enrolManually(o, { automationId: a.Id as string, subjectIds: [c.Id], now: NOW });
    let crashes = 0;
    setTickFault((point, _r, stepId) => { if (point === 'afterLog' && stepId === 'k' && crashes === 0) { crashes++; throw new Error('simulated crash'); } });
    await expect(tickAutomations(o, { now: NOW })).rejects.toThrow('simulated crash');
    await tickAutomations(o, { now: at(11 * MIN) });
    await tickAutomations(o, { now: at(30 * MIN) });
    const tasks = await rows<Row>(o.db, sql`select x."id" from "activity" x join "activity_link" l on l."activity_id" = x."id" where l."target_id" = ${c.Id}`);
    expect(tasks).toHaveLength(1);
  });
});

// ── create_deal ─────────────────────────────────────────────────────────────────────────────────
describe('create_deal', () => {
  it('creates a deal at the stage linked to the contact and their account, once per run', async () => {
    const s = await stageIds();
    const acct = await create(o, 'Account', { Name: `Deal Co ${tag()}` });
    const c = await contact({ AccountId: acct.Id });
    const a = await live(chain({ id: 'd', type: 'create_deal', config: { pipelineId: s.pipelineId, stageId: s.stageId, name: 'Deal for {{ contact.LastName }}', amountCents: 250000 } },
      { id: 'w', type: 'wait', config: { minutes: 10 } }, exitStep));
    await enrolManually(o, { automationId: a.Id as string, subjectIds: [c.Id], now: NOW });
    let crashes = 0;
    setTickFault((point, _r, stepId) => { if (point === 'afterLog' && stepId === 'd' && crashes === 0) { crashes++; throw new Error('simulated crash'); } });
    await expect(tickAutomations(o, { now: NOW })).rejects.toThrow('simulated crash');
    await tickAutomations(o, { now: at(11 * MIN) });
    const deals = await rows<Row>(o.db, sql`select * from "deal" where "primary_contact_id" = ${c.Id}`);
    expect(deals).toHaveLength(1);
    expect(deals[0]).toMatchObject({ account_id: acct.Id, pipeline_id: s.pipelineId, stage_id: s.stageId, name: `Deal for ${String(c.LastName)}` });
    expect(Number(deals[0]!.amount)).toBe(250000);
    const [log] = await rows<Row>(o.db, sql`select "record_id", "outcome" from "automation_step_log" where "step_id" = 'd' and "run_id" in (select "id" from "automation_run" where "automation_id" = ${a.Id})`);
    expect(log).toMatchObject({ outcome: 'Done', record_id: deals[0]!.id });
  });

  it('a stage that is not in the pipeline fails the run plainly', async () => {
    const s = await stageIds();
    const a = await live(chain({ type: 'create_deal', config: { pipelineId: s.pipelineId, stageId: 'stg_nope', name: 'x' } }, exitStep));
    const { run } = await runOnce(a, (await contact()).Id as string);
    expect(run.status).toBe('Failed');
  });
});

// ── notify ──────────────────────────────────────────────────────────────────────────────────────
describe('notify', () => {
  it('notifies listed users and the record owner, once each, with the message', async () => {
    const { user: u1 } = await salesRep();
    const { user: u2 } = await salesRep();
    const c = await contact({ OwnerId: u2.Id });
    const msg = `Hot lead ${tag()}`;
    const a = await live(chain({ type: 'notify', config: { userIds: [u1.Id, u1.Id], message: msg } }, { type: 'notify', config: { ownerRole: 'record_owner', message: msg } }, exitStep));
    const { run } = await runOnce(a, c.Id as string);
    expect(run.status).toBe('Completed');
    const got = await rows<Row>(o.db, sql`select "user_id", "target_type", "target_id", "kind" from "notification" where "title" = ${msg} order by "user_id"`);
    expect(got.map((r) => r.user_id).sort()).toEqual([u1.Id, u2.Id].sort());
    expect(got[0]).toMatchObject({ target_type: 'Contact', target_id: c.Id, kind: 'System' });
  });

  it('notifies the activator too when named', async () => {
    const c = await contact();
    const msg = `Self ${tag()}`;
    const a = await live(chain({ type: 'notify', config: { userIds: [o.actor.userId], message: msg } }, exitStep));
    await runOnce(a, c.Id as string);
    expect(await rows(o.db, sql`select 1 from "notification" where "title" = ${msg} and "user_id" = ${o.actor.userId}`)).toHaveLength(1);
  });
});

// ── webhook ─────────────────────────────────────────────────────────────────────────────────────
const whLogs = (runId: unknown) => rows<Row>(o.db, sql`select "step_id", "outcome", "detail", "step_key" from "automation_step_log" where "run_id" = ${runId} and "step_key" like '%:wh' order by "occurred_at", "id"`);
const pass = async (times = 1) => { for (let i = 1; i <= times; i++) await runJobs(o.db, { now: at(i * 2 * 3_600_000) }); };

describe('webhook', () => {
  it('queues job auto.webhook, posts JSON over https, and stores the status and a capped body in the step log, never parsing it', async () => {
    const c = await contact();
    const body = JSON.stringify({ ok: true, pad: 'x'.repeat(2000) });
    responses.push(new Response(body, { status: 202, headers: { 'content-type': 'application/json' } }));
    const a = await live(chain({ type: 'webhook', config: { url: 'https://hooks.example.com/in/abc', bodyTemplate: '{"who":"{{ contact.LastName }}"}' } }, exitStep));
    const { run, logs } = await runOnce(a, c.Id as string);
    expect(run.status).toBe('Completed'); // the run does not wait for the call
    expect(logs[0]).toMatchObject({ step_id: 's1', outcome: 'Done' });
    expect(calls).toHaveLength(0);
    const [job] = await rows<Row>(o.db, sql`select "kind", "max_attempts" from "job" where "kind" = 'auto.webhook' and "payload"->>'runId' = ${run.id as string}`);
    expect(job).toMatchObject({ kind: 'auto.webhook', max_attempts: 3 });
    await pass();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: 'https://hooks.example.com/in/abc', method: 'POST', redirect: 'manual' });
    expect(JSON.parse(calls[0]!.body)).toEqual({ who: String(c.LastName) });
    const wl = await whLogs(run.id);
    expect(wl).toHaveLength(1);
    expect(wl[0]).toMatchObject({ step_id: 's1', outcome: 'Done' });
    expect(String(wl[0]!.detail)).toMatch(/^HTTP 202/);
    expect(String(wl[0]!.detail).length).toBeLessThanOrEqual(500);
    expect(String(wl[0]!.detail)).toContain('"ok":true');
    await pass(); // a second pass does nothing more
    expect(calls).toHaveLength(1);
  });

  it('refuses http, credentials, localhost, private, metadata and rebinding hosts without calling out', async () => {
    addresses['rebind.example.test'] = ['10.1.2.3'];
    addresses['mixed.example.test'] = ['93.184.216.34', '169.254.169.254'];
    for (const url of ['http://hooks.example.com/x', 'https://user:pw@hooks.example.com/x', 'https://localhost/x', 'https://127.0.0.1/x', 'https://10.0.0.5/x',
      'https://169.254.169.254/latest/meta-data/', 'https://[::1]/x', 'https://[::ffff:10.0.0.1]/x', 'https://metadata.google.internal/x', 'https://rebind.example.test/x',
      'https://mixed.example.test/x', 'https://2130706433/x', 'not a url']) {
      const a = await live(chain({ type: 'webhook', config: { url } }, exitStep));
      const { run } = await runOnce(a, (await contact()).Id as string);
      expect(run.status, url).toBe('Failed');
      expect(String(run.last_error), url).not.toMatch(/Error:|at .*\.ts/);
    }
    await pass(2);
    expect(calls).toHaveLength(0);
  });

  it('retries three times in all, then records the failure and the status in the step log', async () => {
    const c = await contact();
    responses.push(new Response('boom one', { status: 500 }), new Response('boom two', { status: 503 }), new Response('boom three', { status: 502 }), new Response('too many', { status: 500 }));
    const a = await live(chain({ type: 'webhook', config: { url: 'https://hooks.example.com/flaky' } }, exitStep));
    const { run } = await runOnce(a, c.Id as string);
    await pass(5);
    expect(calls).toHaveLength(3);
    const wl = await whLogs(run.id);
    expect(wl).toHaveLength(1);
    expect(wl[0]).toMatchObject({ outcome: 'Failed' });
    expect(String(wl[0]!.detail)).toMatch(/502/);
    expect(String(wl[0]!.detail)).toContain('boom three');
  });

  it('a network error or timeout is retried and then succeeds on the third try', async () => {
    const c = await contact();
    responses.push(new Error('connect ETIMEDOUT'), new Error('socket hang up'), new Response('fine', { status: 200 }));
    const a = await live(chain({ type: 'webhook', config: { url: 'https://hooks.example.com/slow' } }, exitStep));
    const { run } = await runOnce(a, c.Id as string);
    await pass(4);
    expect(calls).toHaveLength(3);
    expect(await whLogs(run.id)).toMatchObject([{ outcome: 'Done' }]);
    expect(calls.every((x) => x.headers.get('content-type') === 'application/json')).toBe(true);
  });

  it('a redirect is not followed and counts as a failed try', async () => {
    const c = await contact();
    for (let i = 0; i < 3; i++) responses.push(new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/' } }));
    const a = await live(chain({ type: 'webhook', config: { url: 'https://hooks.example.com/redir' } }, exitStep));
    const { run } = await runOnce(a, c.Id as string);
    await pass(4);
    expect(calls.map((x) => x.url)).toEqual(Array(3).fill('https://hooks.example.com/redir'));
    expect((await whLogs(run.id))[0]).toMatchObject({ outcome: 'Failed' });
  });

  it('a replayed tick enqueues one job only', async () => {
    const c = await contact();
    const a = await live(chain({ id: 'h', type: 'webhook', config: { url: 'https://hooks.example.com/once' } }, { id: 'w', type: 'wait', config: { minutes: 10 } }, exitStep));
    await enrolManually(o, { automationId: a.Id as string, subjectIds: [c.Id], now: NOW });
    let crashes = 0;
    setTickFault((point, _r, stepId) => { if (point === 'afterLog' && stepId === 'h' && crashes === 0) { crashes++; throw new Error('simulated crash'); } });
    await expect(tickAutomations(o, { now: NOW })).rejects.toThrow('simulated crash');
    await tickAutomations(o, { now: at(11 * MIN) });
    const [run] = await rows<Row>(o.db, sql`select "id" from "automation_run" where "automation_id" = ${a.Id}`);
    expect(await rows(o.db, sql`select 1 from "job" where "kind" = 'auto.webhook' and "payload"->>'runId' = ${run!.id as string}`)).toHaveLength(1);
  });
});

// ── lists ───────────────────────────────────────────────────────────────────────────────────────
describe('list_add / list_remove', () => {
  it('adds the contact to a static list and removes them again', async () => {
    const list = await create(o, 'List', { Name: `L ${tag()}` });
    const c = await contact();
    const a = await live(chain({ id: 'add', type: 'list_add', config: { listId: list.Id } }, exitStep));
    expect((await runOnce(a, c.Id as string)).run.status).toBe('Completed');
    expect(await rows(o.db, sql`select 1 from "list_member" where "list_id" = ${list.Id} and "contact_id" = ${c.Id} and "removed_at" is null`)).toHaveLength(1);
    const b = await live(chain({ id: 'rm', type: 'list_remove', config: { listId: list.Id } }, exitStep));
    expect((await runOnce(b, c.Id as string)).run.status).toBe('Completed');
    expect(await rows(o.db, sql`select 1 from "list_member" where "list_id" = ${list.Id} and "contact_id" = ${c.Id} and "removed_at" is null`)).toHaveLength(0);
    const [l] = await rows<Row>(o.db, sql`select "member_count" from "list" where "id" = ${list.Id}`);
    expect(Number(l!.member_count)).toBe(0);
  });

  it('an activator who lost marketing.edit fails the step plainly and the contact is not added', async () => {
    const { user } = await salesRep();
    for (const p of ['automation.edit', 'automation.activate', 'marketing.edit']) await grantPermission(o, { user: user.Id as string, permission: p as never });
    const ctx = await w.as(user.Email as string);
    const list = await create(o, 'List', { Name: `Lost ${tag()}` });
    const a = await live(chain({ type: 'list_add', config: { listId: list.Id } }, exitStep), { ctx });
    await revokePermission(o, { user: user.Id as string, permission: 'marketing.edit' });
    const c = await contact();
    const { run } = await runOnce(a, c.Id as string);
    expect(run.status).toBe('Failed');
    expect(String(run.last_error)).toMatch(/no longer has permission/i);
    expect(await rows(o.db, sql`select 1 from "list_member" where "list_id" = ${list.Id} and "contact_id" = ${c.Id}`)).toHaveLength(0);
  });

  it('a list deleted after activation fails the run plainly', async () => {
    const list = await create(o, 'List', { Name: `Gone ${tag()}` });
    const a = await live(chain({ type: 'list_add', config: { listId: list.Id } }, exitStep));
    await remove(o, 'List', list.Id as string, { system: true });
    const { run } = await runOnce(a, (await contact()).Id as string);
    expect(run.status).toBe('Failed');
    expect(String(run.last_error)).not.toMatch(/Error:|at .*\.ts/);
  });
});

// ── sequences ───────────────────────────────────────────────────────────────────────────────────
let mailbox: string | null = null;
/**
 * #42 (Q1): new enrolments go to sales sequences only, so these steps run on a Sales sequence sent from the activator's own
 * mailbox; 'Marketing' seeds a legacy marketing sequence (as a pre-Phase 7 database holds it) to check the step refuses it.
 */
async function sequence(kind: 'Sales' | 'Marketing' = 'Sales'): Promise<string> {
  if (kind === 'Sales') {
    mailbox ??= await seedSendingMailbox(o, `owner-steps-${tag()}@example.test`);
    const s = await createSequence(o, { name: `Seq ${tag()}`, kind: 'Sales' });
    await saveStep(o, s.Id as string, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 60, body: 'Hello {{ contact.FirstName }}', subject: 'Hello' });
    await activateSequence(o, s.Id as string);
    return s.Id as string;
  }
  const type = await create(o, 'SubscriptionType', { Name: `Seq news ${tag()}`, PublicLabel: 'News', DefaultState: 'Subscribed' }, { system: true });
  const email = await create(o, 'Email', { Name: `Nurture ${tag()}`, Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: type.Id, Subject: 'Welcome {{ contact.FirstName }}' }, { system: true });
  const v = await create(o, 'EmailVersion', {
    Name: `Nurture v1 ${tag()}`, EmailId: email.Id, VersionNumber: 1, Document: { version: 1, root: [], blocks: {} }, Subject: 'Welcome {{ contact.FirstName }}',
    Html: '<p>Hello {{ contact.FirstName }}</p><p><a href="{{ links.unsubscribe }}">Unsubscribe</a></p>', Text: 'Hello {{ contact.FirstName }}',
  }, { system: true });
  await update(o, 'Email', email.Id as string, { CurrentVersionId: v.Id, Status: 'Ready' }, { system: true });
  return (await seedLegacyMarketingSequence(o, { name: `Seq ${tag()}`, subscriptionTypeId: type.Id as string,
    steps: [{ stepNumber: 1, type: 'AutoEmail', delayMinutes: 60, emailId: email.Id as string }] })).sequenceId;
}
const enrolments = (seqId: string, contactId: string) => rows<Row>(o.db, sql`select "status", "exit_reason" from "enrollment" where "sequence_id" = ${seqId} and "contact_id" = ${contactId}`);

describe('sequence_enroll / sequence_exit', () => {
  it('refuses a legacy marketing sequence (#42): the run fails with the plain reason and nobody is enrolled', async () => {
    const seq = await sequence('Marketing');
    const c = await contact();
    const a = await live(chain({ type: 'sequence_enroll', config: { sequenceId: seq } }, exitStep));
    const { run, logs } = await runOnce(a, c.Id as string);
    expect(run.status).toBe('Failed');
    expect(logs[0]).toMatchObject({ outcome: 'Failed' });
    expect(String(run.last_error)).toMatch(/retired/i);
    expect(await enrolments(seq, c.Id as string)).toHaveLength(0);
  });

  it('enrols the contact, skips a repeat, and exits them from the sequence', async () => {
    const seq = await sequence();
    const c = await contact();
    const a = await live(chain({ type: 'sequence_enroll', config: { sequenceId: seq } }, { type: 'sequence_enroll', config: { sequenceId: seq } }, exitStep));
    const { run, logs } = await runOnce(a, c.Id as string);
    expect(run.status).toBe('Completed');
    expect(logs.map((l) => l.outcome)).toEqual(['Done', 'Skipped', 'Done']);
    expect(await enrolments(seq, c.Id as string)).toMatchObject([{ status: 'Active' }]);
    const b = await live(chain({ type: 'sequence_exit', config: { sequenceId: seq } }, { type: 'sequence_exit', config: { sequenceId: seq } }, exitStep));
    const r2 = await runOnce(b, c.Id as string);
    expect(r2.logs.map((l) => l.outcome)).toEqual(['Done', 'Skipped', 'Done']);
    expect(await enrolments(seq, c.Id as string)).toMatchObject([{ status: 'Exited' }]);
  });

  it('goes through the gate: a suppressed or unsendable contact is skipped, not enrolled, and the run continues', async () => {
    const seq = await sequence();
    const bad = await contact();
    await ledger.append(o, 'Suppression', [{ EmailAddress: String(bad.Email), Reason: 'HardBounce' }]);
    const noEmail = await contact({ Email: null });
    const a = await live(chain({ type: 'sequence_enroll', config: { sequenceId: seq } }, exitStep));
    for (const c of [bad, noEmail]) {
      const { run, logs } = await runOnce(a, c.Id as string);
      expect(run.status).toBe('Completed');
      expect(logs[0]).toMatchObject({ outcome: 'Skipped' });
      expect(String(logs[0]!.detail).length).toBeGreaterThan(5);
      expect((await enrolments(seq, c.Id as string)).filter((e) => e.status === 'Active' || e.status === 'Paused')).toHaveLength(0);
    }
  });

  it('an archived sequence fails the run', async () => {
    const seq = await sequence();
    const a = await live(chain({ type: 'sequence_enroll', config: { sequenceId: seq } }, exitStep));
    await update(o, 'Sequence', seq, { Status: 'Archived' }, { system: true });
    const { run } = await runOnce(a, (await contact()).Id as string);
    expect(run.status).toBe('Failed');
    expect(String(run.last_error)).toMatch(/archived/i);
  });

  it('a person already in the sequence by hand is skipped by the step', async () => {
    const seq = await sequence();
    const c = await contact();
    await enroll(o, { sequenceId: seq, contactIds: [c.Id as string] });
    await addToList(o, (await create(o, 'List', { Name: `x ${tag()}` })).Id as string, [c.Id as string]);
    const a = await live(chain({ type: 'sequence_enroll', config: { sequenceId: seq } }, exitStep));
    expect((await runOnce(a, c.Id as string)).logs[0]).toMatchObject({ outcome: 'Skipped' });
  });
});
