/** Package 3.8: the automation engine core. Triggers, entry rules, suppression, goal, loop guard, versions, tick, crash replay, scale. */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Db, type Row } from '../src/db/client';
import { logActivity } from '../src/crm/activity';
import { timeline } from '../src/crm/timeline';
import { grantPermission, revokePermission } from '../src/domain/access';
import { enrolManually, explainRun, exitRun, registerStep, setTickFault, tickAutomations } from '../src/automation/engine';
import { emitSignal, matchSignals, scanDates } from '../src/automation/signals';
import type { AutomationGraph, Step, TriggerSpec } from '../src/automation/types';
import {
  activateAutomation, archiveAutomation, createAutomation, pauseAutomation, prepareActivation, resumeAutomation, saveGraph,
  updateAutomationSettings, validateGraph,
} from '../src/automation/versions';
import { addToList } from '../src/marketing/lists';
import { applyEvent, saveScoreRule } from '../src/marketing/scoring';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z');
const MIN = 60_000;
const D = 24 * 60 * MIN;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
let w: World;
let o: Ctx;
let n = 0;
const tag = () => `t${++n}x${Math.random().toString(36).slice(2, 7)}`;

/** Fake step handlers standing in for 3.9: set_field writes the subject as a system write and counts calls. */
const calls: { runId: string; stepId: string; value: unknown }[] = [];
beforeAll(async () => {
  w = await world();
  o = w.owner;
  registerStep('set_field', async (ctx, run, step) => {
    calls.push({ runId: run.Id as string, stepId: step.id, value: step.config.value });
    await update(ctx, run.SubjectType as string, run.SubjectId as string, { [step.config.field as string]: step.config.value }, { system: true });
    return { outcome: 'Done', recordId: run.SubjectId as string };
  });
}, 60_000);
afterEach(() => setTickFault(null));

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────────
const contact = async (extra: Row = {}) => create(o, 'Contact', { LastName: `C ${tag()}`, Email: `${tag()}@example.test`, ...extra });
/** A linear graph: each step's next is the following step. */
function chain(...steps: (Omit<Step, 'id'> & { id?: string })[]): AutomationGraph {
  const ids = steps.map((s, i) => s.id ?? `s${i + 1}`);
  const out: Record<string, Step> = {};
  steps.forEach((s, i) => {
    const st: Step = { ...s, id: ids[i]!, config: s.config ?? {} };
    if (!st.next && i < steps.length - 1 && st.type !== 'branch' && st.type !== 'wait_for_event' && st.type !== 'exit') st.next = ids[i + 1];
    out[ids[i]!] = st;
  });
  return { start: ids[0]!, steps: out };
}
const exitStep = { id: 'end', type: 'exit' as const, config: {} };
async function live(input: { triggers: TriggerSpec[]; graph: AutomationGraph; subjectType?: 'Contact' | 'Deal' | 'Account'; settings?: Parameters<typeof updateAutomationSettings>[2]; ctx?: Ctx }) {
  const ctx = input.ctx ?? o;
  const a = await createAutomation(ctx, { name: `Auto ${tag()}`, kind: 'Journey', subjectType: input.subjectType ?? 'Contact', triggers: input.triggers, graph: input.graph });
  if (input.settings) await updateAutomationSettings(ctx, a.Id as string, input.settings);
  return activateAutomation(ctx, a.Id as string);
}
const runsOf = (autId: string) => rows<Row>(o.db, sql`select * from "automation_run" where "automation_id" = ${autId} order by "entry_number", "id"`);
const logsOf = (runId: string) => rows<Row>(o.db, sql`select "step_id", "outcome", "version_number", "step_key", "detail" from "automation_step_log"
  where "run_id" = ${runId} order by "occurred_at", "id"`);
const signal = (kind: TriggerSpec['kind'], contactId: string, payload: Row, extra: Partial<Parameters<typeof emitSignal>[1]> = {}) =>
  emitSignal(o, { kind, subjectType: 'Contact', subjectId: contactId, contactId, payload, dedupeKey: `test:${tag()}`, at: NOW, ...extra });

/** A db whose execute and transaction calls are counted (transactions hand out counted handles too). */
function counting(db: Db, box: { n: number }): Db {
  return new Proxy(db, {
    get(t, p) {
      if (p === 'execute') return (q: unknown) => { box.n++; return (t.execute as (x: unknown) => unknown)(q); };
      if (p === 'transaction') return (fn: (tx: Db) => unknown, cfg?: unknown) => (t.transaction as (f: unknown, c?: unknown) => unknown)((tx: Db) => fn(counting(tx, box)), cfg);
      const v = Reflect.get(t, p) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  }) as Db;
}

// ── Graph validation ────────────────────────────────────────────────────────────────────────────────
describe('validateGraph', () => {
  it('accepts a clean DAG and refuses cycles, dangling ids, unreachable steps and steps not allowed for the subject', async () => {
    const ok = chain({ type: 'wait', config: { minutes: 5 } }, exitStep);
    expect(validateGraph(ok, 'Contact').start).toBe('s1');
    const cyc: AutomationGraph = { start: 'a', steps: { a: { id: 'a', type: 'wait', config: { minutes: 1 }, next: 'b' }, b: { id: 'b', type: 'wait', config: { minutes: 1 }, next: 'a' } } };
    const bad = (g: unknown, s = 'Contact') => { try { validateGraph(g, s); return 'OK'; } catch (e) { return `${(e as { code?: string }).code}:${(e as Error).message}`; } };
    expect(bad(cyc)).toMatch(/^VALIDATION:.*"(a|b)"/);
    expect(bad({ start: 'a', steps: { a: { id: 'a', type: 'wait', config: { minutes: 1 }, next: 'ghost' } } })).toMatch(/^VALIDATION:.*"a"/);
    expect(bad({ start: 'a', steps: { a: { id: 'a', type: 'exit', config: {} }, b: { id: 'b', type: 'exit', config: {} } } })).toMatch(/^VALIDATION:.*"b"/);
    expect(bad({ start: 'nope', steps: { a: { id: 'a', type: 'exit', config: {} } } })).toMatch(/^VALIDATION/);
    expect(bad({ start: 'm', steps: { m: { id: 'm', type: 'send_email', config: { emailId: 'eml_1' }, next: 'e' }, e: { id: 'e', type: 'exit', config: {} } } }, 'Deal')).toMatch(/^VALIDATION:.*"m"/);
    expect(bad({ start: 'q', steps: { q: { id: 'q', type: 'wait_for_event', config: { match: { type: 'PageView' }, timeoutMinutes: 60 }, yes: 'e', no: 'e' }, e: { id: 'e', type: 'exit', config: {} } } }, 'Account')).toMatch(/^VALIDATION:.*"q"/);
    expect(bad({ start: 'b', steps: { b: { id: 'b', type: 'branch', config: { rule: { field: 'Title', op: 'eq', value: 'x' } }, yes: 'e' }, e: { id: 'e', type: 'exit', config: {} } } })).toMatch(/^VALIDATION:.*"b"/);
    expect(bad({ start: 'x', steps: { x: { id: 'x', type: 'teleport', config: {} } } })).toMatch(/^VALIDATION:.*"x"/);
    expect(bad('not a graph')).toMatch(/^VALIDATION/);
    // createAutomation and saveGraph refuse the same graphs.
    expect(await code(createAutomation(o, { name: `Bad ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 't', kind: 'manual' }], graph: cyc }))).toBe('VALIDATION');
  });
});

// ── Triggers ────────────────────────────────────────────────────────────────────────────────────────
describe('each trigger kind starts a run', () => {
  it('record.created on Contact and Activity (subject: the activity\'s contact)', async () => {
    const a = await live({ triggers: [{ id: 'c', kind: 'record.created', object: 'Contact' }], graph: chain(exitStep) });
    const act = await live({ triggers: [{ id: 'act', kind: 'record.created', object: 'Activity' }], graph: chain(exitStep) });
    const c = await contact();
    await logActivity(o, { type: 'Call', subject: `Call ${tag()}`, links: [{ type: 'Contact', ref: c.Id as string }] });
    const res = await matchSignals(o, { now: NOW });
    expect(res.started).toBeGreaterThanOrEqual(2);
    expect((await runsOf(a.Id as string)).map((r) => r.subject_id)).toContain(c.Id);
    const ar = await runsOf(act.Id as string);
    expect(ar.map((r) => [r.subject_type, r.subject_id])).toEqual([['Contact', c.Id]]);
    await archiveAutomation(o, a.Id as string);
    await archiveAutomation(o, act.Id as string);
  });

  it('record.changed only when the named field changes, honouring to', async () => {
    const t = tag();
    const a = await live({ triggers: [{ id: 'ch', kind: 'record.changed', object: 'Contact', field: 'Title', to: `Boss ${t}` }], graph: chain(exitStep) });
    const c = await contact();
    await update(o, 'Contact', c.Id as string, { Department: 'Ops' });
    await update(o, 'Contact', c.Id as string, { Title: 'Intern' });
    await matchSignals(o, { now: NOW });
    expect(await runsOf(a.Id as string)).toHaveLength(0);
    await update(o, 'Contact', c.Id as string, { Title: `Boss ${t}` });
    await matchSignals(o, { now: NOW });
    expect((await runsOf(a.Id as string)).map((r) => r.subject_id)).toEqual([c.Id]);
  });

  it('record.changed on ScoreLabel to Hot starts a run when scoring moves the label (3.7 signal)', async () => {
    const t = tag();
    const [m] = await rows<{ id: string }>(o.db, sql`select "id" from "scoring_model" where "is_default" and not "is_deleted"`);
    await update(o, 'ScoringModel', m!.id, { Thresholds: [{ label: 'Hot', fitMin: 0, engagementMin: 50 }] }, { system: true });
    await saveScoreRule(o, { modelId: m!.id, name: `Hot ${t}`, dimension: 'Engagement', rule: { type: 'Custom', name: `hot-${t}` }, points: 30 });
    const a = await live({ triggers: [{ id: 'hot', kind: 'record.changed', object: 'Contact', field: 'ScoreLabel', to: 'Hot' }], graph: chain(exitStep) });
    const c = await contact();
    await applyEvent(o, { contactId: c.Id as string, match: { type: 'Custom', name: `hot-${t}`, sourceKey: `${t}:1` }, at: NOW });
    await matchSignals(o, { now: NOW });
    expect(await runsOf(a.Id as string)).toHaveLength(0); // 30 points: not Hot yet
    await applyEvent(o, { contactId: c.Id as string, match: { type: 'Custom', name: `hot-${t}`, sourceKey: `${t}:2` }, at: NOW });
    await matchSignals(o, { now: NOW });
    expect((await runsOf(a.Id as string)).map((r) => r.subject_id)).toEqual([c.Id]);
    await archiveAutomation(o, a.Id as string);
  });

  it('segment.entered, segment.exited, form.submitted and event.received match their filters', async () => {
    const t = tag();
    const seg = await live({ triggers: [{ id: 's', kind: 'segment.entered', segmentId: `seg_${t}` }], graph: chain(exitStep) });
    const segx = await live({ triggers: [{ id: 's', kind: 'segment.exited', segmentId: `seg_${t}` }], graph: chain(exitStep) });
    const form = await live({ triggers: [{ id: 'f', kind: 'form.submitted', formId: `frm_${t}` }], graph: chain(exitStep) });
    const ev = await live({ triggers: [{ id: 'e', kind: 'event.received', match: { type: 'PageView', pathPrefix: `/pricing-${t}` } }], graph: chain(exitStep) });
    const [c1, c2, c3, c4, c5] = await Promise.all([contact(), contact(), contact(), contact(), contact()]);
    await signal('segment.entered', c1.Id, { segmentId: `seg_${t}` });
    await signal('segment.entered', c5.Id, { segmentId: 'seg_other' });
    await signal('segment.exited', c2.Id, { segmentId: `seg_${t}` });
    await signal('form.submitted', c3.Id, { formId: `frm_${t}` });
    await signal('event.received', c4.Id, { type: 'PageView', path: `/pricing-${t}/team` });
    await signal('event.received', c5.Id, { type: 'PageView', path: '/blog' });
    await matchSignals(o, { now: NOW });
    expect((await runsOf(seg.Id as string)).map((r) => r.subject_id)).toEqual([c1.Id]);
    expect((await runsOf(segx.Id as string)).map((r) => r.subject_id)).toEqual([c2.Id]);
    expect((await runsOf(form.Id as string)).map((r) => r.subject_id)).toEqual([c3.Id]);
    expect((await runsOf(ev.Id as string)).map((r) => r.subject_id)).toEqual([c4.Id]);
    const [left] = await rows<Row>(o.db, sql`select "status" from "automation_signal" where "subject_id" = ${c5.Id} and "kind" = 'event.received'`);
    expect(left!.status).toBe('Ignored');
  });

  it('event.received from email opens in the Phase 2 MessageEvent ledger; bot and machine opens never count', async () => {
    const a = await live({ triggers: [{ id: 'o', kind: 'event.received', match: { type: 'EmailOpen' } }], graph: chain(exitStep) });
    const [c, bot] = await Promise.all([contact(), contact()]);
    const ev = (contactId: string, extra: Row = {}) => ({ SendId: `snd_${tag()}`, ContactId: contactId, Type: 'Opened', Source: 'Ses',
      ProviderEventId: `0100018f${tag()}-a1b2c3d4-e5f6-7890-abcd-ef1234567890-000000`, OccurredAt: at(-5 * MIN).toISOString(), ...extra });
    await ledger.append(o, 'MessageEvent', [ev(c.Id as string), ev(bot.Id as string, { IsMachineOpen: true })]);
    await matchSignals(o, { now: NOW });
    await matchSignals(o, { now: at(MIN) }); // a second pass does not emit again
    expect((await runsOf(a.Id as string)).map((r) => r.subject_id)).toEqual([c.Id]);
    await archiveAutomation(o, a.Id as string);
  });

  it('date.reached: the daily scan emits once per subject per day at the minute of day', async () => {
    const a = await live({ triggers: [{ id: 'd', kind: 'date.reached', date: { field: 'FirstSeenAt', offsetDays: 3, atMinute: 8 * 60 } }], graph: chain(exitStep) });
    const due = await contact();
    const notDue = await contact();
    // NOW is 09:00 in Chicago on 12 Nov; first seen 9 Nov (Chicago) + 3 days = today.
    await update(o, 'Contact', due.Id as string, { FirstSeenAt: '2026-11-09T18:00:00Z' }, { system: true });
    await update(o, 'Contact', notDue.Id as string, { FirstSeenAt: '2026-11-10T18:00:00Z' }, { system: true });
    expect((await scanDates(o, at(-2 * 60 * MIN))).emitted).toBe(0); // 07:00 local: before atMinute
    expect((await scanDates(o, NOW)).emitted).toBe(1);
    expect((await scanDates(o, at(60 * MIN))).emitted).toBe(0);
    await matchSignals(o, { now: NOW });
    expect((await runsOf(a.Id as string)).map((r) => r.subject_id)).toEqual([due.Id]);
  });

  it('manual: enrolManually starts runs and reports skipped subjects with a reason', async () => {
    const a = await live({ triggers: [{ id: 'm', kind: 'manual' }], graph: chain({ type: 'wait', config: { minutes: 30 } }, exitStep) });
    const [c1, c2] = await Promise.all([contact(), contact()]);
    const r1 = await enrolManually(o, { automationId: a.Id as string, subjectIds: [c1.Id, c2.Id, 'con_doesnotexist000000'], now: NOW });
    expect(r1.entered).toBe(2);
    expect(r1.skipped.map((s) => s.id)).toEqual(['con_doesnotexist000000']);
    const r2 = await enrolManually(o, { automationId: a.Id as string, subjectIds: [c1.Id], now: NOW });
    expect(r2.entered).toBe(0);
    expect(r2.skipped[0]!.reason).toMatch(/already/i);
    const { ctx: viewer } = await addUser(w, `Vic${tag()}`, 'Sales');
    expect(await code(enrolManually(viewer, { automationId: a.Id as string, subjectIds: [c1.Id] }))).toBe('PERMISSION_DENIED');
  });
});

// ── Entry rules ─────────────────────────────────────────────────────────────────────────────────────
describe('entry, suppression and goal', () => {
  it('enters once by default; re-entry only on named triggers and never while a run is live', async () => {
    const t = tag();
    const once = await live({ triggers: [{ id: 'f', kind: 'form.submitted', formId: `frm_${t}` }], graph: chain(exitStep) });
    const again = await live({
      triggers: [{ id: 'f', kind: 'form.submitted', formId: `frm_${t}` }, { id: 'g', kind: 'form.submitted', formId: `frm_g${t}` }],
      graph: chain({ type: 'wait', config: { minutes: 10 } }, exitStep), settings: { entryPolicy: 'ReEnter', reEntryTriggerIds: ['g'] },
    });
    const c = await contact();
    await signal('form.submitted', c.Id, { formId: `frm_${t}` });
    await matchSignals(o, { now: NOW });
    await tickAutomations(o, { now: NOW });
    expect((await runsOf(once.Id as string))[0]!.status).toBe('Completed');
    await signal('form.submitted', c.Id, { formId: `frm_${t}` });
    await signal('form.submitted', c.Id, { formId: `frm_g${t}` }); // while `again` is still waiting: never a second live run
    await matchSignals(o, { now: at(MIN) });
    expect(await runsOf(once.Id as string)).toHaveLength(1);
    expect(await runsOf(again.Id as string)).toHaveLength(1);
    await tickAutomations(o, { now: at(11 * MIN) });
    expect((await runsOf(again.Id as string))[0]!.status).toBe('Completed');
    await signal('form.submitted', c.Id, { formId: `frm_${t}` }); // not a re-entry trigger
    await matchSignals(o, { now: at(12 * MIN) });
    expect(await runsOf(again.Id as string)).toHaveLength(1);
    await signal('form.submitted', c.Id, { formId: `frm_g${t}` });
    await matchSignals(o, { now: at(13 * MIN) });
    const rs = await runsOf(again.Id as string);
    expect(rs.map((r) => r.entry_number)).toEqual([1, 2]);
  });

  it('suppression list and segment skip at entry and exit a live run before its next step', async () => {
    const t = tag();
    const list = await create(o, 'List', { Name: `Supp ${t}` });
    const segm = await create(o, 'Segment', { Name: `Supp seg ${t}`, Rules: { field: 'Title', op: 'eq', value: `never-${t}` } });
    const a = await live({
      triggers: [{ id: 'f', kind: 'form.submitted', formId: `frm_${t}` }],
      graph: chain({ type: 'wait', config: { minutes: 10 } }, { type: 'set_field', config: { field: 'Department', value: `Dept ${t}` } }, exitStep),
      settings: { suppressionListId: list.Id as string, suppressionSegmentId: segm.Id as string },
    });
    const [inList, inSeg, later, ok] = await Promise.all([contact(), contact(), contact(), contact()]);
    await addToList(o, list.Id as string, [inList.Id as string]);
    await ledger.append(o, 'SegmentMember', [{ SegmentId: segm.Id, ContactId: inSeg.Id, EnteredAt: NOW.toISOString() }]);
    for (const c of [inList, inSeg, later, ok]) await signal('form.submitted', c.Id, { formId: `frm_${t}` });
    await matchSignals(o, { now: NOW });
    expect((await runsOf(a.Id as string)).map((r) => r.subject_id).sort()).toEqual([later.Id, ok.Id].sort());
    await tickAutomations(o, { now: NOW });
    await addToList(o, list.Id as string, [later.Id as string]);
    await tickAutomations(o, { now: at(11 * MIN) });
    const rs = await runsOf(a.Id as string);
    const byId = new Map(rs.map((r) => [r.subject_id, r]));
    expect(byId.get(later.Id)).toMatchObject({ status: 'Exited', exit_reason: 'Suppressed' });
    expect(byId.get(ok.Id)).toMatchObject({ status: 'Completed' });
    expect(calls.filter((x) => x.value === `Dept ${t}`)).toHaveLength(1);
  });

  it('goal: matching contacts are skipped at entry and waiting runs exit with Goal on the next tick', async () => {
    const t = tag();
    const a = await live({
      triggers: [{ id: 'f', kind: 'form.submitted', formId: `frm_${t}` }],
      graph: chain({ type: 'wait', config: { minutes: 600 } }, exitStep),
      settings: { goal: { field: 'Title', op: 'eq', value: `Customer ${t}` } },
    });
    const [won, open] = await Promise.all([contact({ Title: `Customer ${t}` }), contact()]);
    await signal('form.submitted', won.Id, { formId: `frm_${t}` });
    await signal('form.submitted', open.Id, { formId: `frm_${t}` });
    await matchSignals(o, { now: NOW });
    expect((await runsOf(a.Id as string)).map((r) => r.subject_id)).toEqual([open.Id]);
    await tickAutomations(o, { now: NOW });
    expect((await runsOf(a.Id as string))[0]!.status).toBe('Waiting');
    await update(o, 'Contact', open.Id as string, { Title: `Customer ${t}` });
    await tickAutomations(o, { now: at(MIN) }); // not due yet, but a waiting run is checked against the goal
    expect((await runsOf(a.Id as string))[0]).toMatchObject({ status: 'Exited', exit_reason: 'Goal' });
  });
});

// ── Loop guard ──────────────────────────────────────────────────────────────────────────────────────
describe('loop guard', () => {
  it('a run\'s own set_field never re-triggers its automation; other automations see depth + 1; depth above 3 is ignored', async () => {
    const t = tag();
    await matchSignals(o, { now: NOW }); // drain signals left by earlier tests
    const self = await live({
      triggers: [{ id: 'ch', kind: 'record.changed', object: 'Contact', field: 'Title' }],
      graph: chain({ type: 'set_field', config: { field: 'Title', value: `Looped ${t}` } }, exitStep),
      settings: { entryPolicy: 'ReEnter', reEntryTriggerIds: ['ch'] },
    });
    const other = await live({ triggers: [{ id: 'ch', kind: 'record.changed', object: 'Contact', field: 'Title', to: `Looped ${t}` }], graph: chain(exitStep) });
    const c = await contact();
    await update(o, 'Contact', c.Id as string, { Title: `Start ${t}` });
    await matchSignals(o, { now: NOW });
    await tickAutomations(o, { now: NOW });
    await matchSignals(o, { now: at(MIN) });
    await tickAutomations(o, { now: at(MIN) });
    await matchSignals(o, { now: at(2 * MIN) });
    expect((await runsOf(self.Id as string)).filter((r) => r.subject_id === c.Id)).toHaveLength(1);
    expect((await runsOf(other.Id as string)).map((r) => r.subject_id)).toEqual([c.Id]);
    const [sig] = await rows<Row>(o.db, sql`select "depth", "caused_by_run_id" from "automation_signal"
      where "subject_id" = ${c.Id} and "kind" = 'record.changed' and "payload"->'changes'->'Title'->>'to' = ${`Looped ${t}`}`);
    expect(sig).toMatchObject({ depth: 1 });
    expect(sig!.caused_by_run_id).toBe((await runsOf(self.Id as string)).find((r) => r.subject_id === c.Id)!.id);

    const deep = await live({ triggers: [{ id: 'f', kind: 'form.submitted', formId: `frm_${t}` }], graph: chain(exitStep) });
    await signal('form.submitted', c.Id, { formId: `frm_${t}` }, { depth: 4, causedByRunId: 'aur_elsewhere' });
    await matchSignals(o, { now: at(3 * MIN) });
    expect(await runsOf(deep.Id as string)).toHaveLength(0);
    await archiveAutomation(o, self.Id as string);
    await archiveAutomation(o, other.Id as string);
  });

  it('caps visitor-supplied payload values and stores them as data', async () => {
    const c = await contact();
    const key = `cap:${tag()}`;
    await emitSignal(o, { kind: 'event.received', subjectType: 'Contact', subjectId: c.Id, contactId: c.Id, dedupeKey: key, at: NOW,
      payload: { type: 'Custom', name: 'x'.repeat(5000), props: { note: "'); drop table contact; --".repeat(200) } } });
    await emitSignal(o, { kind: 'event.received', subjectType: 'Contact', subjectId: c.Id, contactId: c.Id, dedupeKey: key, at: NOW, payload: {} });
    const got = await rows<Row>(o.db, sql`select "payload" from "automation_signal" where "dedupe_key" = ${key}`);
    expect(got).toHaveLength(1);
    expect(JSON.stringify(got[0]!.payload).length).toBeLessThanOrEqual(2048);
  });
});

// ── Steps, versions, lifecycle ──────────────────────────────────────────────────────────────────────
describe('steps and live edits', () => {
  it('branch uses the segment rule for this subject only; wait_for_event wakes to yes or times out to no', async () => {
    const t = tag();
    const graph: AutomationGraph = { start: 'b', steps: {
      b: { id: 'b', type: 'branch', config: { rule: { field: 'Title', op: 'eq', value: `VIP ${t}` } }, yes: 'q', no: 'end' },
      q: { id: 'q', type: 'wait_for_event', config: { match: { type: 'PageView', pathPrefix: `/pricing-${t}` }, timeoutMinutes: 60 }, yes: 'hot', no: 'end' },
      hot: { id: 'hot', type: 'set_field', config: { field: 'Department', value: `Hot ${t}` }, next: 'end' },
      end: { id: 'end', type: 'exit', config: {} },
    } };
    const a = await live({ triggers: [{ id: 'm', kind: 'manual' }], graph });
    const [vip1, vip2, plain] = await Promise.all([contact({ Title: `VIP ${t}` }), contact({ Title: `VIP ${t}` }), contact()]);
    await enrolManually(o, { automationId: a.Id as string, subjectIds: [vip1.Id, vip2.Id, plain.Id], now: NOW });
    await tickAutomations(o, { now: NOW });
    let rs = new Map((await runsOf(a.Id as string)).map((r) => [r.subject_id, r]));
    expect(rs.get(plain.Id)).toMatchObject({ status: 'Completed' });
    expect(rs.get(vip1.Id)).toMatchObject({ status: 'Waiting', current_step_id: 'q' });
    await signal('event.received', vip1.Id, { type: 'PageView', path: `/pricing-${t}` });
    expect((await matchSignals(o, { now: at(5 * MIN) })).woken).toBe(1);
    await tickAutomations(o, { now: at(5 * MIN) });
    await tickAutomations(o, { now: at(61 * MIN) });
    rs = new Map((await runsOf(a.Id as string)).map((r) => [r.subject_id, r]));
    expect(rs.get(vip1.Id)!.status).toBe('Completed');
    expect((await logsOf(rs.get(vip1.Id)!.id)).map((l) => `${l.step_id}:${l.outcome}`)).toEqual(['b:Yes', 'q:Waiting', 'q:Yes', 'hot:Done', 'end:Done']);
    expect((await logsOf(rs.get(vip2.Id)!.id)).map((l) => `${l.step_id}:${l.outcome}`)).toEqual(['b:Yes', 'q:Waiting', 'q:TimedOut', 'end:Done']);
    expect((await logsOf(rs.get(plain.Id)!.id)).map((l) => `${l.step_id}:${l.outcome}`)).toEqual(['b:No', 'end:Done']);
    const ex = await explainRun(o, rs.get(vip1.Id)!.id as string);
    expect(ex.status).toBe('Completed');
    expect(ex.steps.map((s) => s.stepId)).toEqual(['b', 'q', 'q', 'hot', 'end']);
  });

  it('edit while Active: waiting runs keep WakeAt, later steps use the new version, a removed current step exits StepRemoved', async () => {
    const t = tag();
    const v1 = chain({ id: 'w', type: 'wait', config: { minutes: 60 } }, { id: 'f', type: 'set_field', config: { field: 'Department', value: `v1 ${t}` } }, exitStep);
    const a = await live({ triggers: [{ id: 'm', kind: 'manual' }], graph: v1 });
    const b = await live({ triggers: [{ id: 'm', kind: 'manual' }], graph: v1 });
    const [c, d] = await Promise.all([contact(), contact()]);
    await enrolManually(o, { automationId: a.Id as string, subjectIds: [c.Id], now: NOW });
    await enrolManually(o, { automationId: b.Id as string, subjectIds: [d.Id], now: NOW });
    await tickAutomations(o, { now: NOW });
    const [before] = await runsOf(a.Id as string);
    expect(before!.status).toBe('Waiting');
    const saved = await saveGraph(o, a.Id as string, chain({ id: 'w', type: 'wait', config: { minutes: 5 } }, { id: 'f2', type: 'set_field', config: { field: 'Department', value: `v2 ${t}` } }, exitStep), 'shorter');
    expect(saved.CurrentVersion).toBe(2);
    await saveGraph(o, b.Id as string, chain({ id: 'other', type: 'wait', config: { minutes: 5 } }, exitStep));
    const [after] = await runsOf(a.Id as string);
    expect(new Date(after!.wake_at).getTime()).toBe(new Date(before!.wake_at).getTime());
    await tickAutomations(o, { now: at(30 * MIN) });
    expect((await runsOf(a.Id as string))[0]!.status).toBe('Waiting');
    await tickAutomations(o, { now: at(61 * MIN) });
    const [done] = await runsOf(a.Id as string);
    expect(done!.status).toBe('Completed');
    const logs = await logsOf(done!.id);
    expect(logs.map((l) => `${l.step_id}:${l.version_number}`)).toEqual(['w:1', 'w:2', 'f2:2', 'end:2']);
    expect(calls.filter((x) => x.runId === done!.id).map((x) => x.value)).toEqual([`v2 ${t}`]);
    expect((await runsOf(b.Id as string))[0]).toMatchObject({ status: 'Exited', exit_reason: 'StepRemoved' });
  });

  it('a crash after a step\'s log insert never re-runs it (replay the tick)', async () => {
    const t = tag();
    const a = await live({ triggers: [{ id: 'm', kind: 'manual' }], graph: chain({ id: 'f', type: 'set_field', config: { field: 'Department', value: `crash ${t}` } }, { id: 'w', type: 'wait', config: { minutes: 10 } }, exitStep) });
    const c = await contact();
    await enrolManually(o, { automationId: a.Id as string, subjectIds: [c.Id], now: NOW });
    let crashes = 0;
    setTickFault((point, _runId, stepId) => { if (point === 'afterLog' && stepId === 'f' && crashes === 0) { crashes++; throw new Error('simulated crash'); } });
    await expect(tickAutomations(o, { now: NOW })).rejects.toThrow('simulated crash');
    const [mid] = await runsOf(a.Id as string);
    expect(mid!.current_step_id).toBe('f');
    expect((await logsOf(mid!.id)).map((l) => l.step_id)).toEqual(['f']);
    await tickAutomations(o, { now: at(MIN) }); // still leased: nothing happens
    expect(calls.filter((x) => x.value === `crash ${t}`)).toHaveLength(1);
    await tickAutomations(o, { now: at(11 * MIN) }); // lease expired: replay moves on from the logged step
    expect(calls.filter((x) => x.value === `crash ${t}`)).toHaveLength(1);
    const [r] = await runsOf(a.Id as string);
    expect(r).toMatchObject({ status: 'Waiting', current_step_id: 'w' });
    await tickAutomations(o, { now: at(30 * MIN) });
    const logs = await logsOf(r!.id);
    expect(logs.map((l) => `${l.step_id}:${l.outcome}`)).toEqual(['f:Done', 'w:Waiting', 'w:Done', 'end:Done']);
    expect(new Set(logs.map((l) => l.step_key)).size).toBe(logs.length);
  });

  it('pause holds runs and new entries; resume continues; archive exits every run; exitRun is manual', async () => {
    const t = tag();
    const a = await live({ triggers: [{ id: 'f', kind: 'form.submitted', formId: `frm_${t}` }, { id: 'm', kind: 'manual' }], graph: chain({ type: 'wait', config: { minutes: 5 } }, exitStep) });
    const [c1, c2, c3] = await Promise.all([contact(), contact(), contact()]);
    await enrolManually(o, { automationId: a.Id as string, subjectIds: [c1.Id, c3.Id], now: NOW });
    await tickAutomations(o, { now: NOW });
    await pauseAutomation(o, a.Id as string);
    await signal('form.submitted', c2.Id, { formId: `frm_${t}` });
    await matchSignals(o, { now: at(MIN) });
    expect(await runsOf(a.Id as string)).toHaveLength(2);
    await tickAutomations(o, { now: at(10 * MIN) });
    expect((await runsOf(a.Id as string)).every((r) => r.status === 'Waiting')).toBe(true);
    await resumeAutomation(o, a.Id as string);
    const r3 = (await runsOf(a.Id as string)).find((r) => r.subject_id === c3.Id)!;
    await exitRun(o, r3.id as string, 'Asked to stop');
    await tickAutomations(o, { now: at(11 * MIN) });
    const byId = new Map((await runsOf(a.Id as string)).map((r) => [r.subject_id, r]));
    expect(byId.get(c1.Id)!.status).toBe('Completed');
    expect(byId.get(c3.Id)).toMatchObject({ status: 'Exited', exit_reason: 'Manual' });
    const b = await live({ triggers: [{ id: 'm', kind: 'manual' }], graph: chain({ type: 'wait', config: { minutes: 500 } }, exitStep) });
    await enrolManually(o, { automationId: b.Id as string, subjectIds: [c2.Id], now: NOW });
    const arch = await archiveAutomation(o, b.Id as string);
    expect(arch.Status).toBe('Archived');
    expect((await runsOf(b.Id as string))[0]).toMatchObject({ status: 'Exited', exit_reason: 'Archived' });
    expect(await code(activateAutomation(o, b.Id as string))).toBe('VALIDATION');
  });

  it('prepareActivation summarises deterministically; activation needs automation.activate and access to what the graph names', async () => {
    const t = tag();
    const draft = await createAutomation(o, { name: `Prep ${t}`, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 'm', kind: 'manual' }],
      graph: chain({ type: 'set_field', config: { field: 'Department', value: 'x' } }, exitStep) });
    const p1 = await prepareActivation(o, draft.Id as string);
    expect(p1).toEqual(await prepareActivation(o, draft.Id as string));
    expect(p1.sends).toBe(false);
    expect(p1.summary).toMatch(/manual/);
    const { ctx: sales } = await addUser(w, `Sal${tag()}`, 'Sales');
    expect(await code(activateAutomation(sales, draft.Id as string))).toBe('PERMISSION_DENIED');
    const { user, ctx: mkt0 } = await addUser(w, `Mia${tag()}`, 'Marketing');
    expect(await code(activateAutomation(mkt0, draft.Id as string))).toBe('PERMISSION_DENIED'); // cannot edit contacts
    await grantPermission(o, { user: user.Id as string, permission: 'crm.manage' });
    const mkt = await w.as(user.Email as string);
    expect((await activateAutomation(mkt, draft.Id as string))).toMatchObject({ Status: 'Active', ActivatedById: user.Id });
  });

  it('revoked activator permission fails the step plainly', async () => {
    const t = tag();
    const { user } = await addUser(w, `Rae${tag()}`, 'Marketing');
    await grantPermission(o, { user: user.Id as string, permission: 'crm.manage' });
    const rae = await w.as(user.Email as string);
    const a = await live({ ctx: rae, triggers: [{ id: 'm', kind: 'manual' }], graph: chain({ type: 'wait', config: { minutes: 5 } }, { type: 'set_field', config: { field: 'Department', value: `revoked ${t}` } }, exitStep) });
    const c = await contact();
    await enrolManually(rae, { automationId: a.Id as string, subjectIds: [c.Id], now: NOW });
    await tickAutomations(o, { now: NOW });
    await revokePermission(o, { user: user.Id as string, permission: 'crm.manage' });
    await tickAutomations(o, { now: at(6 * MIN) });
    const [r] = await runsOf(a.Id as string);
    expect(r).toMatchObject({ status: 'Failed', exit_reason: 'Failed' });
    expect(r!.last_error).toMatch(/no longer/i);
    expect(r!.last_error).not.toMatch(/Error:|at .*\.ts/);
    expect(calls.filter((x) => x.value === `revoked ${t}`)).toHaveLength(0);
    expect((await logsOf(r!.id)).at(-1)).toMatchObject({ step_id: 's2', outcome: 'Failed' });
  });

  it('the automation timeline source shows entry and exit on the contact', async () => {
    const a = await live({ triggers: [{ id: 'm', kind: 'manual' }], graph: chain(exitStep) });
    const c = await contact();
    await enrolManually(o, { automationId: a.Id as string, subjectIds: [c.Id], now: NOW });
    await tickAutomations(o, { now: NOW });
    const items = (await timeline(o, { type: 'Contact', id: c.Id as string })).items.filter((i) => i.kind.startsWith('automation'));
    expect(items.map((i) => i.kind).sort()).toEqual(['automation-entered', 'automation-exited']);
    const { ctx: contributor } = await addUser(w, `Con${tag()}`, 'Contributor');
    const hidden = await timeline(contributor, { type: 'Contact', id: c.Id as string }).catch(() => ({ items: [] }));
    expect(hidden.items.filter((i) => i.kind.startsWith('automation'))).toHaveLength(0);
  });
});

// ── Scale ───────────────────────────────────────────────────────────────────────────────────────────
describe('scale', () => {
  it('10,000 runs advance with a fixed number of queries per batch, with a crash mid-tick replayed once', async () => {
    const t = tag();
    const N = 10_000;
    const stamp = NOW.toISOString();
    await o.db.execute(sql`insert into "contact" ("id", "name", "last_name", "title", "created_date", "last_modified_date", "system_modstamp", "is_deleted", "owner_id", "created_by_id", "last_modified_by_id")
      select 'con_scale' || ${t} || lpad(g::text, 6, '0'), 'Scale ' || g, 'Scale ' || g, case when g % 2 = 0 then ${`Even ${t}`} else 'Odd' end,
        ${stamp}::timestamptz, ${stamp}::timestamptz, ${stamp}::timestamptz, false, ${o.actor.userId}, ${o.actor.userId}, ${o.actor.userId}
      from generate_series(1, ${N}) g`);
    const graph: AutomationGraph = { start: 'b', steps: {
      b: { id: 'b', type: 'branch', config: { rule: { field: 'Title', op: 'eq', value: `Even ${t}` } }, yes: 'w', no: 'end' },
      w: { id: 'w', type: 'wait', config: { minutes: 5 } , next: 'end' },
      end: { id: 'end', type: 'exit', config: {} },
    } };
    const a = await live({ triggers: [{ id: 'm', kind: 'manual' }], graph });
    const ids = (await rows<{ id: string }>(o.db, sql`select "id" from "contact" where "id" like ${`con_scale${t}%`} order by "id"`)).map((r) => r.id);
    expect((await enrolManually(o, { automationId: a.Id as string, subjectIds: ids, now: NOW })).entered).toBe(N);

    const perBatch: number[] = [];
    const runTick = async (now: Date, limit: number) => {
      const box = { n: 0 };
      const res = await tickAutomations({ ...o, db: counting(o.db, box) }, { now, limit });
      perBatch.push(box.n);
      return res;
    };
    // A crash after the logs of one batch were written; that batch is replayed after the lease.
    let crashed = false;
    setTickFault((point) => { if (point === 'afterLog' && !crashed) { crashed = true; throw new Error('simulated crash'); } });
    await expect(tickAutomations(o, { now: NOW, limit: 2000 })).rejects.toThrow('simulated crash');
    setTickFault(null);
    for (let i = 0; i < 6; i++) await runTick(NOW, 2000);
    for (let i = 0; i < 2; i++) await runTick(at(11 * MIN), 2000); // waiting runs that woke at +5 come first
    for (let i = 0; i < 2; i++) await runTick(at(12 * MIN), 2000); // the crashed batch, replayed after its lease
    for (let i = 0; i < 2; i++) await runTick(at(25 * MIN), 2000);
    const counts = await rows<{ status: string; n: number }>(o.db, sql`select "status", count(*)::int as n from "automation_run" where "automation_id" = ${a.Id} group by 1`);
    expect(counts).toEqual([{ status: 'Completed', n: N }]);
    const [{ dup }] = (await rows<{ dup: number }>(o.db, sql`select count(*)::int as dup from (select "run_id", "step_id", count(*) from "automation_step_log"
      where "automation_id" = ${a.Id} and "step_id" <> 'w' group by 1, 2 having count(*) > 1) x`)) as [{ dup: number }];
    expect(dup).toBe(0);
    const [{ logs }] = (await rows<{ logs: number }>(o.db, sql`select count(*)::int as logs from "automation_step_log" where "automation_id" = ${a.Id}`)) as [{ logs: number }];
    expect(logs).toBe(N / 2 * 2 + N / 2 * 4); // odd: b, end; even: b, w (waiting), w (done), end
    // Full batches of 2,000 runs cost the same bounded number of queries, independent of the batch size.
    const full = perBatch.filter((x) => x > 0);
    expect(Math.max(...full)).toBeLessThanOrEqual(80);
    const small = { n: 0 };
    const b = await live({ triggers: [{ id: 'm', kind: 'manual' }], graph });
    await enrolManually(o, { automationId: b.Id as string, subjectIds: ids.slice(0, 20), now: at(30 * MIN) });
    await tickAutomations({ ...o, db: counting(o.db, small) }, { now: at(30 * MIN), limit: 2000 });
    expect(Math.max(...full)).toBeLessThanOrEqual(small.n + 20); // only the 500-row chunking of large writes adds statements
  }, 240_000);
});
