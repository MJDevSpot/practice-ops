/** The run engine: tick, manual enrolment, exit, explain, step registry (package 3.8). */
import { AsyncLocalStorage } from 'node:async_hooks';
import { sql, type SQL } from 'drizzle-orm';
import { registerTimelineSource, type TimelineItem } from '../crm/timeline';
import { rows, type Db, type Row } from '../db/client';
import { loadActor } from '../domain/access';
import { mailboxZone } from '../marketing/gate';
import { compileSegment } from '../marketing/segments';
import type { SegmentRule } from '../marketing/types';
import { has, need, withTx, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { col } from '../platform/fields';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { PERMISSIONS, type PermissionKey } from '../platform/permissions';
import { audit, canRead, get, loadRaw, obj, rowScope } from '../platform/records';
import { cancelQueuedSends, inWindow } from './exits';
import type { AutomationGraph, Step, StepType, TriggerSpec } from './types';

/** Executes one step for one run; returns the outcome and where to go next. */
export type StepHandler = (ctx: Ctx, run: Row, step: Step, now: Date) => Promise<{ outcome: string; next?: string; wakeAt?: Date; detail?: string; sendId?: string; recordId?: string }>;

const MIN = 60_000;
/** A claimed run is leased this long, so a concurrent tick skips it even after the claim's lock is released. */
const LEASE_MS = 10 * MIN;
/** Steps one run may take in one tick. */
const MAX_STEPS_PER_TICK = 25;
/** A step handler that throws an unexpected error is retried this many times before the run fails. */
const MAX_ATTEMPTS = 3;
/** Contact-only step types (they need a person: email, events, lists, sequences). */
export const CONTACT_ONLY_STEPS: ReadonlySet<StepType> = new Set(['send_email', 'send_text', 'wait_for_event', 'list_add', 'list_remove', 'sequence_enroll', 'sequence_exit']);
/** Errors that mean the step cannot succeed as configured: the run fails at once with the plain message. */
const FINAL_CODES = new Set(['PERMISSION_DENIED', 'VALIDATION', 'NOT_FOUND', 'UNSUPPORTED', 'CONFLICT']);

const iso = (d: Date) => d.toISOString();
const ts = (d: Date) => sql`${iso(d)}::timestamptz`;
/** A set of ids as one bound parameter. */
export const inList = (xs: Iterable<string>): SQL => sql`(select jsonb_array_elements_text(${JSON.stringify([...new Set(xs)])}::jsonb))`;
/** The same set as an array for `= ${anyOf(ids)}`: the planner uses an index (`= ANY`) instead of a semi-join that scans the table. */
export const anyOf = (xs: Iterable<string>): SQL => sql`any(array(select jsonb_array_elements_text(${JSON.stringify([...new Set(xs)])}::jsonb)))`;
const cap = (s: string, n = 500) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plain = (e: unknown) => cap(e instanceof Error ? e.message : String(e));

// ── Step registry and run scope ──────────────────────────────────────────────────────────────────────

const HANDLERS = new Map<StepType, StepHandler>();

/** Registers the handler for a step type at module load; a second registration replaces the first. */
export function registerStep(type: StepType, handler: StepHandler): void {
  HANDLERS.set(type, handler);
}

/** The run whose step is executing now (signals raised inside it carry causedByRunId and depth + 1). */
export interface RunScope { runId: string; automationId: string; depth: number }
const SCOPE = new AsyncLocalStorage<RunScope>();
/** The run currently executing a step in this async context, if any. */
export const currentRun = (): RunScope | undefined => SCOPE.getStore();

type FaultHook = (point: 'afterLog', runId: string, stepId: string) => void;
let fault: FaultHook | null = null;
/** Test seam: called after a step's log row is written and before the run row moves on; a throw simulates a crash there. */
export function setTickFault(fn: FaultHook | null): void {
  fault = fn;
}

// ── Shared loaders ───────────────────────────────────────────────────────────────────────────────────

/** Automations (optionally only Active, or only these ids) with the graph and number of their current version. */
export async function loadAutomations(db: Db, opts: { ids?: string[]; activeOnly?: boolean }): Promise<Row[]> {
  const conds: SQL[] = [sql`not a."is_deleted"`];
  if (opts.ids) conds.push(sql`a."id" = ${anyOf(opts.ids)}`);
  if (opts.activeOnly) conds.push(sql`a."status" = 'Active'`);
  return rows<Row>(db, sql`select a.*, v."graph", v."version_number" from "automation" a
    join "automation_version" v on v."automation_id" = a."id" and v."version_number" = a."current_version" and not v."is_deleted"
    where ${sql.join(conds, sql` and `)} order by a."id"`);
}

/** A context acting as the automation's activator with their current grants; null when they are no longer an active user. */
export async function activatorCtx(ctx: Ctx, a: Row, now: Date): Promise<Ctx | null> {
  if (!a.activated_by_id) return null;
  const actor = await loadActor(ctx.db, { userId: a.activated_by_id as string });
  if (!actor) return null;
  return { ...ctx, actor, now, channel: 'Job', clientName: cap(`Automation ${String(a.name ?? '')}`, 120) };
}

/** Permissions the activator needs to run a step on this subject type. */
export function stepNeeds(step: Pick<Step, 'type'>, subjectType: string): PermissionKey[] {
  const subj = OBJECTS[subjectType];
  const out: (PermissionKey | null | undefined)[] = [subj?.read];
  switch (step.type) {
    case 'set_field': out.push(subj?.write); break;
    case 'create_task': out.push(OBJECTS.Activity?.write); break;
    case 'create_deal': out.push(OBJECTS.Deal?.write); break;
    case 'list_add': case 'list_remove': case 'sequence_exit': out.push('marketing.edit'); break;
    case 'send_email': case 'send_text': case 'sequence_enroll': out.push('marketing.send'); break;
    default: break;
  }
  return [...new Set(out.filter((p): p is PermissionKey => !!p))];
}

/** Why the activator may not run this step now, in plain words; null when they may. */
function missingGrant(actx: Ctx | null, step: Step, subjectType: string): string | null {
  if (!actx) return 'The person who activated this automation is no longer an active user. Activate it again to continue.';
  const p = stepNeeds(step, subjectType).find((k) => !has(actx, k));
  return p ? `${actx.actor.name} no longer has permission to ${PERMISSIONS[p].label.toLowerCase()}, so step "${step.id}" did not run.` : null;
}

const idArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : []);

/** The automation's suppression lists and segments: the single fields and the Phase 7 arrays, read together. */
export function suppressionIds(a: Row): { lists: string[]; segments: string[] } {
  const lists = [...new Set([...(a.suppression_list_id ? [a.suppression_list_id as string] : []), ...idArray(a.suppression_list_ids)])];
  const segments = [...new Set([...(a.suppression_segment_id ? [a.suppression_segment_id as string] : []), ...idArray(a.suppression_segment_ids)])];
  return { lists, segments };
}

/** Contacts of `contactIds` that are members of any of the automation's suppression lists or segments. */
export async function suppressedSet(db: Db, a: Row, contactIds: string[]): Promise<Set<string>> {
  const { lists, segments } = suppressionIds(a);
  if (!contactIds.length || (!lists.length && !segments.length)) return new Set();
  const arms: SQL[] = [];
  if (lists.length) {
    arms.push(sql`select "contact_id" from "list_member" where "list_id" = ${anyOf(lists)} and "removed_at" is null and "contact_id" = ${anyOf(contactIds)}`);
  }
  if (segments.length) {
    arms.push(sql`select "contact_id" from "segment_member" where "segment_id" = ${anyOf(segments)} and "exited_at" is null and "contact_id" = ${anyOf(contactIds)}`);
  }
  const found = await rows<{ contact_id: string }>(db, sql.join(arms, sql` union `));
  return new Set(found.map((r) => r.contact_id));
}

/** Segments whose entry starts the automation (segment.entered triggers). */
function triggerSegments(a: Row): string[] {
  const ts = Array.isArray(a.triggers) ? (a.triggers as TriggerSpec[]) : [];
  return [...new Set(ts.filter((t) => t?.kind === 'segment.entered' && typeof t.segmentId === 'string').map((t) => t.segmentId!))];
}

/**
 * Contacts of `contactIds` that no longer match a segment-triggered automation with LeaveWhenNoLongerMatching: not a current
 * member of any segment its triggers name. Empty for every other automation.
 */
export async function noLongerMatchingSet(db: Db, a: Row, contactIds: string[]): Promise<Set<string>> {
  const segs = triggerSegments(a);
  if (a.leave_when_no_longer_matching !== true || !segs.length || !contactIds.length) return new Set();
  const members = new Set((await rows<{ contact_id: string }>(db, sql`select "contact_id" from "segment_member"
    where "segment_id" = ${anyOf(segs)} and "exited_at" is null and "contact_id" = ${anyOf(contactIds)}`)).map((r) => r.contact_id));
  return new Set(contactIds.filter((c) => !members.has(c)));
}

/** Contacts of `contactIds` that match the automation's Goal, compiled with the activator's field visibility. A goal that no longer compiles is ignored. */
export async function goalSet(ctx: Ctx, actx: Ctx | null, a: Row, contactIds: string[]): Promise<Set<string>> {
  if (!contactIds.length || !a.goal || typeof a.goal !== 'object') return new Set();
  let q: SQL;
  try {
    q = compileSegment(actx ?? ctx, a.goal as SegmentRule);
  } catch (e) {
    console.error(`[automation ${ctx.requestId}] goal of ${String(a.id)} is invalid`, plain(e));
    return new Set();
  }
  const found = await rows<{ id: string }>(ctx.db, sql`select "id" from (${q}) g where "id" = ${anyOf(contactIds)}`);
  return new Set(found.map((r) => r.id));
}

/** Recomputes the Active/Completed/Exited counters (computed bookkeeping columns, no audit). */
export async function refreshCounters(db: Db, automationIds: Iterable<string>): Promise<void> {
  const ids = [...new Set(automationIds)];
  if (!ids.length) return;
  await db.execute(sql`update "automation" a set
      "active" = (select count(*)::int from "automation_run" r where r."automation_id" = a."id" and r."status" in ('Active', 'Waiting')),
      "completed" = (select count(*)::int from "automation_run" r where r."automation_id" = a."id" and r."status" = 'Completed'),
      "exited" = (select count(*)::int from "automation_run" r where r."automation_id" = a."id" and r."status" in ('Exited', 'Failed'))
    where a."id" = ${anyOf(ids)}`);
}

/** Updates run rows, one statement per distinct patch. */
async function patchRuns(ctx: Ctx, patches: Map<string, Row>): Promise<void> {
  const groups = new Map<string, { patch: Row; ids: string[] }>();
  for (const [id, p] of patches) {
    const k = JSON.stringify(p);
    const g = groups.get(k) ?? { patch: p, ids: [] };
    g.ids.push(id);
    groups.set(k, g);
  }
  for (const g of groups.values()) await ledger.update(ctx, 'AutomationRun', g.ids, g.patch);
}

const exitPatch = (reason: string, now: Date, extra: Row = {}): Row => ({ Status: reason === 'Failed' ? 'Failed' : reason === 'Completed' ? 'Completed' : 'Exited',
  ExitReason: reason, ExitedAt: iso(now), WakeAt: null, WaitFor: null, ...extra });

// ── Entry ────────────────────────────────────────────────────────────────────────────────────────────

/** One subject a trigger (or a person) wants to start in an automation. */
export interface Candidate { subjectId: string; contactId?: string | null; triggerId?: string; signalId?: string }

/**
 * Applies the entry rules (once by default; re-entry only on a named trigger and never while live; suppression; goal) and
 * inserts Active runs at the current version's start step. Runs on ctx.db (joins the caller's transaction).
 */
export async function startRuns(ctx: Ctx, a: Row, cands: Candidate[], now: Date, actx?: Ctx | null): Promise<{ entered: string[]; skipped: { id: string; reason: string }[] }> {
  const skipped: { id: string; reason: string }[] = [];
  const seen = new Set<string>();
  const list = cands.filter((c) => (seen.has(c.subjectId) ? false : (seen.add(c.subjectId), true)));
  if (!list.length) return { entered: [], skipped };
  const prior = await rows<{ subject_id: string; mx: number; live: boolean }>(ctx.db, sql`select "subject_id", max("entry_number")::int as "mx",
      bool_or("status" in ('Active', 'Waiting')) as "live"
    from "automation_run" where "automation_id" = ${a.id} and "subject_id" = ${anyOf(list.map((c) => c.subjectId))} group by "subject_id"`);
  const byId = new Map(prior.map((p) => [p.subject_id, p]));
  const reEnter = a.entry_policy === 'ReEnter' ? new Set((Array.isArray(a.re_entry_trigger_ids) ? a.re_entry_trigger_ids : []) as string[]) : new Set<string>();
  const ok: (Candidate & { entry: number })[] = [];
  for (const c of list) {
    const p = byId.get(c.subjectId);
    if (p?.live) skipped.push({ id: c.subjectId, reason: 'Already in this automation.' });
    else if (p && !(c.triggerId && reEnter.has(c.triggerId))) skipped.push({ id: c.subjectId, reason: 'Already entered this automation once.' });
    else ok.push({ ...c, entry: (p?.mx ?? 0) + 1 });
  }
  const contactIds = ok.map((c) => c.contactId).filter((x): x is string => !!x);
  const supp = await suppressedSet(ctx.db, a, contactIds);
  const goal = await goalSet(ctx, actx === undefined ? await activatorCtx(ctx, a, now) : actx, a, contactIds);
  const go: Row[] = [];
  const entered: string[] = [];
  const start = (a.graph as AutomationGraph).start;
  for (const c of ok) {
    if (c.contactId && supp.has(c.contactId)) { skipped.push({ id: c.subjectId, reason: 'On the suppression list or segment.' }); continue; }
    if (c.contactId && goal.has(c.contactId)) { skipped.push({ id: c.subjectId, reason: 'Already meets the goal.' }); continue; }
    go.push({ AutomationId: a.id, SubjectType: a.subject_type, SubjectId: c.subjectId, ContactId: c.contactId ?? null, Status: 'Active',
      CurrentStepId: start, WakeAt: iso(now), EntryNumber: c.entry, TriggerSignalId: c.signalId ?? null, EnteredAt: iso(now), Attempts: 0 });
    entered.push(c.subjectId);
  }
  if (!go.length) return { entered, skipped };
  try {
    // A savepoint, so a concurrent start of the same subject (unique live run) does not abort the caller's transaction.
    await ctx.db.transaction((t) => ledger.append({ ...ctx, db: t as unknown as Db, inTx: true }, 'AutomationRun', go));
  } catch (e) {
    const c = (e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code;
    if (c !== '23505') throw e;
    entered.length = 0;
    for (const r of go) {
      try {
        await ctx.db.transaction((t) => ledger.append({ ...ctx, db: t as unknown as Db, inTx: true }, 'AutomationRun', [r]));
        entered.push(r.SubjectId as string);
      } catch {
        skipped.push({ id: r.SubjectId as string, reason: 'Already in this automation.' });
      }
    }
  }
  return { entered, skipped };
}

/** At most this many people are enrolled from one list or segment per call (R4: refused, never truncated). */
export const ENROL_FROM_AUDIENCE_MAX = 2000;

/**
 * The subject ids one enrolment call names: the ids given, plus the current members of `listId` or `segmentId` (contacts
 * not deleted; Contact automations only). A list or segment the caller cannot see is NOT_FOUND; one with more than 2,000
 * members is refused with a plain message. Duplicates count once. Used by enrolManually and by the tool to count people.
 */
export async function enrolTargets(ctx: Ctx, input: { automationId: string; subjectIds?: string[]; listId?: string; segmentId?: string }): Promise<string[]> {
  const given = (input.subjectIds ?? []).map(String).filter(Boolean);
  if (!input.listId && !input.segmentId) return [...new Set(given)];
  const auto = await get(ctx, 'Automation', input.automationId);
  if (auto.SubjectType !== 'Contact') throw invalid(`"${String(auto.Name)}" runs on ${String(auto.SubjectType).toLowerCase()}s, so people cannot be enrolled from a list or segment.`);
  const arms: { what: string; name: string; q: SQL }[] = [];
  if (input.listId) {
    const l = await get(ctx, 'List', input.listId);
    arms.push({ what: 'list', name: String(l.Name ?? ''), q: sql`select m."contact_id" as "id" from "list_member" m join "contact" c on c."id" = m."contact_id"
      where m."list_id" = ${l.Id} and m."removed_at" is null and not c."is_deleted"` });
  }
  if (input.segmentId) {
    const g = await get(ctx, 'Segment', input.segmentId);
    arms.push({ what: 'segment', name: String(g.Name ?? ''), q: sql`select m."contact_id" as "id" from "segment_member" m join "contact" c on c."id" = m."contact_id"
      where m."segment_id" = ${g.Id} and m."exited_at" is null and not c."is_deleted"` });
  }
  const out = new Set(given);
  for (const arm of arms) {
    const [n] = await rows<{ n: number }>(ctx.db, sql`select count(distinct "id")::int as "n" from (${arm.q}) x`);
    if ((n?.n ?? 0) > ENROL_FROM_AUDIENCE_MAX) {
      throw invalid(`The ${arm.what} "${arm.name}" has ${(n!.n).toLocaleString('en-US')} people; at most 2,000 can be enrolled at once.`,
        `Split the ${arm.what} into smaller ones, or start the journey from a segment trigger instead.`);
    }
    for (const r of await rows<{ id: string }>(ctx.db, arm.q)) out.add(r.id);
  }
  if (out.size > ENROL_FROM_AUDIENCE_MAX) throw invalid(`That is ${out.size.toLocaleString('en-US')} people; at most 2,000 can be enrolled at once.`, 'Enrol them in smaller groups.');
  return [...out];
}

/**
 * Starts runs for chosen subjects, or for the current members of a list or segment (at most 2,000 per call; human for
 * Journeys with send steps at the tool). Entry policy and suppression apply as for any entry; skipped subjects come back
 * with a reason.
 */
export async function enrolManually(ctx: Ctx, input: { automationId: string; subjectIds?: string[]; listId?: string; segmentId?: string; now?: Date }): Promise<{ entered: number; skipped: { id: string; reason: string }[] }> {
  need(ctx, 'automation.activate', 'enrol people in automations');
  const now = input.now ?? ctx.now;
  const auto = await get(ctx, 'Automation', input.automationId);
  if (auto.Status !== 'Active') throw invalid(`"${auto.Name}" is ${String(auto.Status).toLowerCase()}, so nobody can be enrolled.`, 'Activate or resume it first.');
  const [a] = await loadAutomations(ctx.db, { ids: [auto.Id as string] });
  const o = obj(a!.subject_type as string);
  if (!canRead(ctx, o)) throw notFound(o.label.toLowerCase(), (input.subjectIds ?? [])[0] ?? '');
  const ids = await enrolTargets(ctx, { automationId: auto.Id as string, subjectIds: input.subjectIds, listId: input.listId, segmentId: input.segmentId });
  const contactCol = o.name === 'Contact' ? sql`"id"` : o.name === 'Deal' ? sql`"primary_contact_id"` : sql`null::text`;
  const found = ids.length ? await rows<{ id: string; contact_id: string | null }>(ctx.db, sql`select "id", ${contactCol} as "contact_id"
    from ${sql.raw(`"${o.table}"`)} where ${sql.join([sql`not "is_deleted"`, sql`"id" = ${anyOf(ids)}`, ...rowScope(ctx, o)], sql` and `)}`) : [];
  const have = new Map(found.map((r) => [r.id, r.contact_id]));
  const skipped = ids.filter((id) => !have.has(id)).map((id) => ({ id, reason: `No ${o.label.toLowerCase()} you can see has this Id.` }));
  const res = await withTx({ ...ctx, now }, async (tx) => {
    const r = await startRuns(tx, a!, ids.filter((id) => have.has(id)).map((id) => ({ subjectId: id, contactId: have.get(id) ?? null, triggerId: 'manual' })), now);
    await refreshCounters(tx.db, [a!.id as string]);
    await audit(tx, 'Enrol', obj('Automation'), a!.id as string, a!.name as string, null, { Entered: r.entered.length, Skipped: r.skipped.length + skipped.length });
    return r;
  });
  return { entered: res.entered.length, skipped: [...skipped, ...res.skipped] };
}

// ── Tick ─────────────────────────────────────────────────────────────────────────────────────────────

interface RunState {
  run: Row;
  a: Row;
  /** Status the run was claimed in (Waiting means it woke on time). */
  claimed: string;
  step: string;
  waitFor: Row | null;
  steps: number;
  done: boolean;
  patch: Row | null;
}
interface StepResult { outcome: string; next?: string; wakeAt?: Date; waitFor?: Row | null; detail?: string; sendId?: string; recordId?: string; final?: string }

const WAKE_RE = /(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)/;
const key = (r: Row, step: string, visit: number) => `${String(r.id)}:${String(r.entry_number)}:${step}:${visit}`;

/** The run row as handlers see it: registry field names plus the automation's name and the version being executed. */
function runRow(st: RunState): Row {
  const r = st.run;
  return { Id: r.id, AutomationId: r.automation_id, SubjectType: r.subject_type, SubjectId: r.subject_id, ContactId: r.contact_id, Status: r.status,
    CurrentStepId: st.step, WakeAt: r.wake_at, WaitFor: st.waitFor, EntryNumber: r.entry_number, TriggerSignalId: r.trigger_signal_id,
    EnteredAt: r.entered_at, Attempts: r.attempts, AutomationName: st.a.name, VersionNumber: st.a.version_number };
}

/** When a wait step wakes the run. */
async function waitUntil(ctx: Ctx, st: RunState, step: Step, now: Date): Promise<Date> {
  const c = step.config ?? {};
  if (typeof c.untilField === 'string') {
    const o = OBJECTS[st.run.subject_type as string];
    const fd = o?.fields[c.untilField];
    if (o && fd && (fd.kind === 'Date' || fd.kind === 'DateTime')) {
      const [r] = await rows<{ v: string | null }>(ctx.db, sql`select to_char(${sql.raw(`"${col(c.untilField)}"`)} at time zone 'UTC',
        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "v" from ${sql.raw(`"${o.table}"`)} where "id" = ${st.run.subject_id}`);
      if (r?.v) return new Date(Math.max(now.getTime(), Date.parse(r.v) + Number(c.offsetMinutes ?? 0) * MIN));
    }
    return now;
  }
  return new Date(now.getTime() + Math.max(0, Number(c.minutes ?? 0)) * MIN);
}

/** Moves the in-memory run past a step result. */
function apply(st: RunState, step: Step, res: StepResult, now: Date): 'waiting' | 'ended' | 'moved' {
  if (res.final) {
    st.done = true;
    st.patch = exitPatch(res.final, now, { CurrentStepId: step.id, ...(res.final === 'Failed' ? { LastError: cap(res.detail ?? 'The step failed.') } : {}) });
    return 'ended';
  }
  if (res.outcome === 'Waiting') {
    st.done = true;
    st.patch = { Status: 'Waiting', CurrentStepId: step.id, WakeAt: iso(res.wakeAt ?? now), WaitFor: res.waitFor ?? null, Attempts: 0 };
    return 'waiting';
  }
  st.waitFor = null;
  const next = res.next ?? (res.outcome === 'Yes' ? step.yes : res.outcome === 'No' || res.outcome === 'TimedOut' ? step.no : step.next);
  if (step.type === 'exit' || !next) {
    st.done = true;
    st.patch = exitPatch('Completed', now, { CurrentStepId: step.id });
    return 'ended';
  }
  st.step = next;
  st.steps++;
  return 'moved';
}

/** Result from an existing log row (crash replay): the step is not run again. */
function replay(step: Step, log: Row, visit: number): StepResult {
  const outcome = String(log.outcome);
  if (outcome === 'Failed') return { outcome, final: 'Failed', detail: String(log.detail ?? 'The step failed.') };
  if (outcome === 'Waiting' && visit === 1) {
    const m = WAKE_RE.exec(String(log.detail ?? ''));
    const wakeAt = m ? new Date(m[1]!) : new Date();
    return { outcome, wakeAt, waitFor: step.type === 'wait_for_event' ? { match: step.config.match, stepId: step.id, timeoutAt: iso(wakeAt) } : null };
  }
  return { outcome };
}

/** Claims due runs with FOR UPDATE SKIP LOCKED and executes steps through the step registry until a wait. */
export async function tickAutomations(ctx: Ctx, opts?: { now?: Date; limit?: number }): Promise<{ advanced: number; completed: number; exited: number; failed: number }> {
  const now = opts?.now ?? ctx.now;
  const tctx: Ctx = { ...ctx, now };
  const limit = Math.max(1, Math.min(opts?.limit ?? 500, 2000));
  const result = { advanced: 0, completed: 0, exited: 0, failed: 0 };
  const touched = new Set<string>();
  result.exited += await goalSweep(tctx, touched);

  const claimed = await withTx(tctx, async (tx) => {
    const due = await rows<{ id: string }>(tx.db, sql`select r."id" from "automation_run" r join "automation" a on a."id" = r."automation_id"
      where r."status" in ('Active', 'Waiting') and a."status" = 'Active' and not a."is_deleted" and r."wake_at" <= ${ts(now)}
      order by r."wake_at", r."id" limit ${limit} for update of r skip locked`);
    const ids = due.map((r) => r.id);
    if (ids.length) await ledger.update(tx, 'AutomationRun', ids, { WakeAt: iso(new Date(now.getTime() + LEASE_MS)) });
    return ids;
  });
  if (!claimed.length) {
    await refreshCounters(tctx.db, touched);
    return result;
  }
  const runs = await rows<Row>(tctx.db, sql`select r.*, coalesce(s."depth", 0)::int as "signal_depth" from "automation_run" r
    left join "automation_signal" s on s."id" = r."trigger_signal_id" where r."id" = ${anyOf(claimed)} order by r."wake_at", r."id"`);
  const autos = new Map((await loadAutomations(tctx.db, { ids: [...new Set(runs.map((r) => r.automation_id as string))] })).map((a) => [a.id as string, a]));
  const actxs = new Map<string, Ctx | null>();
  for (const a of autos.values()) actxs.set(a.id as string, await activatorCtx(tctx, a, now));
  const states: RunState[] = runs.filter((r) => autos.has(r.automation_id)).map((r) => ({
    run: r, a: autos.get(r.automation_id)!, claimed: r.status as string, step: r.current_step_id as string,
    waitFor: (r.wait_for as Row | null) ?? null, steps: 0, done: false, patch: null,
  }));
  for (const s of states) touched.add(s.a.id as string);
  /** Runs leaving with NoLongerMatching: their Queued sends are cancelled with the final patch. */
  const leaving: string[] = [];
  let orgZone: string | null | undefined;
  const zoneFor = async (contactId: unknown): Promise<string> => {
    if (orgZone === undefined) {
      const [m] = await rows<{ tz: string | null }>(tctx.db, sql`select "default_time_zone" as "tz" from "marketing_settings" where "name" = 'default' and not "is_deleted" limit 1`);
      orgZone = m?.tz ?? null;
    }
    const [c] = typeof contactId === 'string' ? await rows<{ tz: string | null }>(tctx.db, sql`select "time_zone" as "tz" from "contact" where "id" = ${contactId}`) : [];
    return mailboxZone(c?.tz, orgZone);
  };

  for (let round = 0; round < MAX_STEPS_PER_TICK; round++) {
    const live = states.filter((s) => !s.done);
    if (!live.length) break;
    // Log times rise by a millisecond per round so the step log reads in order.
    const at = new Date(now.getTime() + round);
    // Suppression and leave-when-no-longer-matching before each step; goal after each step (and before the first).
    const byAuto = new Map<string, RunState[]>();
    for (const s of live) byAuto.set(s.a.id as string, [...(byAuto.get(s.a.id as string) ?? []), s]);
    for (const [autId, list] of byAuto) {
      const a = autos.get(autId)!;
      const cids = list.map((s) => s.run.contact_id as string | null).filter((x): x is string => !!x);
      const supp = await suppressedSet(tctx.db, a, cids);
      const gone = await noLongerMatchingSet(tctx.db, a, cids.filter((c) => !supp.has(c)));
      const goal = await goalSet(tctx, actxs.get(autId) ?? null, a, cids.filter((c) => !supp.has(c) && !gone.has(c)));
      for (const s of list) {
        const c = s.run.contact_id as string | null;
        if (c && supp.has(c)) { s.done = true; s.patch = exitPatch('Suppressed', now, { CurrentStepId: s.step }); }
        else if (c && gone.has(c)) { s.done = true; s.patch = exitPatch('NoLongerMatching', now, { CurrentStepId: s.step }); leaving.push(s.run.id as string); }
        else if (c && goal.has(c)) { s.done = true; s.patch = exitPatch('Goal', now, { CurrentStepId: s.step }); }
      }
    }
    const todo = live.filter((s) => !s.done);
    if (!todo.length) break;

    const keys = todo.flatMap((s) => [key(s.run, s.step, 1), key(s.run, s.step, 2)]);
    const logged = new Map((await rows<Row>(tctx.db, sql`select "step_key", "outcome", "detail" from "automation_step_log" where "step_key" = ${anyOf(keys)}`))
      .map((l) => [l.step_key as string, l]));
    const newLogs: { st: RunState; step: Step; visit: number; res: StepResult }[] = [];
    const results = new Map<RunState, { step: Step; res: StepResult }>();
    const branches = new Map<string, { st: RunState; step: Step }[]>();
    const custom: { st: RunState; step: Step }[] = [];

    for (const st of todo) {
      const graph = st.a.graph as AutomationGraph;
      const step = graph.steps?.[st.step];
      if (!step) {
        st.done = true;
        st.patch = exitPatch('StepRemoved', now, { CurrentStepId: st.step });
        continue;
      }
      const l1 = logged.get(key(st.run, step.id, 1));
      const l2 = logged.get(key(st.run, step.id, 2));
      if (l2) { results.set(st, { step, res: replay(step, l2, 2) }); continue; }
      const waits = step.type === 'wait' || step.type === 'wait_for_event';
      const resumed = waits && st.steps === 0 && (st.claimed === 'Waiting' || (step.type === 'wait_for_event' && st.waitFor?.matched === true && st.waitFor.stepId === step.id));
      if (l1 && !resumed) { results.set(st, { step, res: replay(step, l1, 1) }); continue; }
      const blocked = missingGrant(actxs.get(st.a.id as string) ?? null, step, st.run.subject_type as string);
      const visit = waits && (l1 || resumed) ? 2 : 1;
      if (blocked) { newLogs.push({ st, step, visit, res: { outcome: 'Failed', final: 'Failed', detail: blocked } }); continue; }
      // Window and pause dates (#42, R5: before the gate): a send step outside them waits, unlogged, so it runs once when it opens.
      if ((step.type === 'send_email' || step.type === 'send_text') && (st.a.window != null || st.a.pause_dates != null)) {
        const open = inWindow(st.a, now, await zoneFor(st.run.contact_id));
        if (!open.ok) {
          st.done = true;
          st.patch = { Status: 'Waiting', CurrentStepId: step.id, WakeAt: iso(open.retryAt), WaitFor: null, Attempts: 0 };
          continue;
        }
      }
      if (HANDLERS.has(step.type)) { custom.push({ st, step }); continue; }
      if (step.type === 'exit') newLogs.push({ st, step, visit: 1, res: { outcome: 'Done' } });
      else if (step.type === 'wait') {
        if (visit === 2) newLogs.push({ st, step, visit, res: { outcome: 'Done' } });
        else {
          const wakeAt = await waitUntil(tctx, st, step, now);
          newLogs.push({ st, step, visit, res: { outcome: 'Waiting', wakeAt, detail: `Waiting until ${iso(wakeAt)}` } });
        }
      } else if (step.type === 'wait_for_event') {
        if (visit === 2) {
          const yes = st.waitFor?.matched === true && st.waitFor.stepId === step.id;
          newLogs.push({ st, step, visit, res: yes ? { outcome: 'Yes', detail: 'The event arrived.' } : { outcome: 'TimedOut', detail: 'No matching event before the timeout.' } });
        } else {
          const wakeAt = new Date(now.getTime() + Math.max(1, Number(step.config.timeoutMinutes ?? 0)) * MIN);
          newLogs.push({ st, step, visit, res: { outcome: 'Waiting', wakeAt, waitFor: { match: step.config.match, stepId: step.id, timeoutAt: iso(wakeAt) },
            detail: `Waiting for the event until ${iso(wakeAt)}` } });
        }
      } else if (step.type === 'branch') {
        const k = `${String(st.a.id)}\u0000${step.id}`;
        branches.set(k, [...(branches.get(k) ?? []), { st, step }]);
      } else {
        newLogs.push({ st, step, visit: 1, res: { outcome: 'Failed', final: 'Failed', detail: `Step type ${step.type} is not available yet, so step "${step.id}" did not run.` } });
      }
    }

    // Branches: one query per (automation, step), restricted to these subjects.
    for (const list of branches.values()) {
      const { st: first, step } = list[0]!;
      const actx = actxs.get(first.a.id as string) ?? null;
      let hits: Set<string> | null = null;
      try {
        const q = compileSegment(actx ?? tctx, step.config.rule as SegmentRule);
        const ids = list.map((x) => x.st.run.contact_id as string | null).filter((x): x is string => !!x);
        hits = new Set(ids.length ? (await rows<{ id: string }>(tctx.db, sql`select "id" from (${q}) b where "id" = ${anyOf(ids)}`)).map((r) => r.id) : []);
      } catch (e) {
        for (const x of list) newLogs.push({ st: x.st, step, visit: 1, res: { outcome: 'Failed', final: 'Failed', detail: `Step "${step.id}" could not check its rule: ${plain(e)}` } });
      }
      if (hits) for (const x of list) newLogs.push({ st: x.st, step, visit: 1, res: { outcome: hits.has(x.st.run.contact_id as string) ? 'Yes' : 'No' } });
    }

    // Built-in steps: their log rows in one append, then the crash point, then the in-memory move.
    if (newLogs.length) {
      await ledger.append(tctx, 'AutomationStepLog', newLogs.map((x) => logRow(x.st, x.step, x.visit, x.res, at)));
      for (const x of newLogs) fault?.('afterLog', x.st.run.id as string, x.step.id);
      for (const x of newLogs) results.set(x.st, { step: x.step, res: x.res });
    }

    // Registered handlers: the step's own writes and its log row commit together.
    for (const { st, step } of custom) {
      const actx = actxs.get(st.a.id as string)!;
      let res: StepResult;
      try {
        res = await withTx({ ...actx, now, inTx: false }, async (tx) => {
          const out = await SCOPE.run({ runId: st.run.id as string, automationId: st.a.id as string, depth: Number(st.run.signal_depth ?? 0) },
            () => HANDLERS.get(step.type)!(tx, runRow(st), step, now));
          const r: StepResult = { outcome: out.outcome, next: out.next, wakeAt: out.wakeAt, detail: out.detail, sendId: out.sendId, recordId: out.recordId };
          if (r.outcome === 'Failed') r.final = 'Failed';
          await ledger.append(tx, 'AutomationStepLog', [logRow(st, step, 1, r, at)]);
          return r;
        });
      } catch (e) {
        const attempts = Number(st.run.attempts ?? 0) + 1;
        const final = e instanceof OpsError && FINAL_CODES.has(e.code);
        if (!final && attempts < MAX_ATTEMPTS) {
          // Left leased: tried again on a later tick.
          console.error(`[automation ${ctx.requestId}] run ${String(st.run.id)} step ${step.id} failed`, plain(e));
          st.done = true;
          st.patch = { Attempts: attempts, LastError: plain(e), CurrentStepId: st.step };
          continue;
        }
        res = { outcome: 'Failed', final: 'Failed', detail: `Step "${step.id}" failed: ${plain(e)}` };
        await ledger.append(tctx, 'AutomationStepLog', [logRow(st, step, 1, res, at)]);
      }
      fault?.('afterLog', st.run.id as string, step.id);
      results.set(st, { step, res });
    }

    for (const [st, { step, res }] of results) {
      const moved = apply(st, step, res, now);
      if (moved === 'moved') result.advanced++;
    }
  }
  // Runs still moving after the per-tick cap continue on the next tick.
  for (const s of states) if (!s.done) s.patch = { Status: 'Active', CurrentStepId: s.step, WakeAt: iso(now), WaitFor: null };

  const patches = new Map<string, Row>();
  for (const s of states) if (s.patch) patches.set(s.run.id as string, s.patch);
  await withTx(tctx, async (tx) => {
    // A run that ended while this tick held it (a journey exit, a person) keeps its end: its patch is dropped.
    const ids = [...patches.keys()];
    const still = new Set(ids.length ? (await rows<{ id: string }>(tx.db, sql`select "id" from "automation_run" where "id" = ${anyOf(ids)}
      and "status" in ('Active', 'Waiting') order by "id" for update`)).map((r) => r.id) : []);
    for (const id of ids) if (!still.has(id)) patches.delete(id);
    await patchRuns(tx, patches);
    await cancelQueuedSends(tx, leaving.filter((id) => patches.has(id)));
  });
  for (const p of patches.values()) {
    if (p.Status === 'Completed') result.completed++;
    else if (p.Status === 'Exited') result.exited++;
    else if (p.Status === 'Failed') result.failed++;
  }
  await refreshCounters(tctx.db, touched);
  return result;
}

function logRow(st: RunState, step: Step, visit: number, res: StepResult, at: Date): Row {
  return { RunId: st.run.id, AutomationId: st.a.id, StepId: step.id, VersionNumber: st.a.version_number, Outcome: res.outcome,
    Detail: res.detail ? cap(res.detail) : null, SendId: res.sendId ?? null, RecordId: res.recordId ?? null, OccurredAt: iso(at),
    StepKey: key(st.run, step.id, visit) };
}

/** Waiting runs of Active automations with a Goal: those whose contact now matches it exit with Goal (every tick, due or not). */
async function goalSweep(ctx: Ctx, touched: Set<string>): Promise<number> {
  const autos = await rows<Row>(ctx.db, sql`select "id", "name", "goal", "activated_by_id" from "automation"
    where "status" = 'Active' and not "is_deleted" and "goal" is not null and jsonb_typeof("goal") = 'object'`);
  let n = 0;
  for (const a of autos) {
    let q: SQL;
    try {
      q = compileSegment((await activatorCtx(ctx, a, ctx.now)) ?? ctx, a.goal as SegmentRule);
    } catch {
      continue;
    }
    const hit = await rows<{ id: string }>(ctx.db, sql`select "id" from "automation_run" where "automation_id" = ${a.id} and "status" = 'Waiting'
      and "contact_id" in (${q})`);
    if (!hit.length) continue;
    n += await ledger.update(ctx, 'AutomationRun', hit.map((r) => r.id), exitPatch('Goal', ctx.now));
    touched.add(a.id as string);
  }
  return n;
}

// ── Exit and explain ─────────────────────────────────────────────────────────────────────────────────

/** Exits an Active or Waiting run with the reason (automation.edit). */
export async function exitRun(ctx: Ctx, runId: string, reason: string): Promise<void> {
  need(ctx, 'automation.edit', 'exit automation runs');
  await withTx(ctx, async (tx) => {
    const [r] = await rows<Row>(tx.db, sql`select * from "automation_run" where "id" = ${runId} for update`);
    if (!r) throw notFound('automation run', runId);
    const a = await get(tx, 'Automation', r.automation_id as string);
    if (r.status !== 'Active' && r.status !== 'Waiting') throw invalid(`This run already ended (${String(r.status).toLowerCase()}).`);
    const why = cap(String(reason ?? '').trim() || 'Exited by a person.');
    await ledger.update(tx, 'AutomationRun', [runId], exitPatch('Manual', tx.now, { LastError: why }));
    await refreshCounters(tx.db, [a.Id as string]);
    await audit(tx, 'ExitRun', obj('Automation'), a.Id as string, a.Name as string, null, { RunId: runId, SubjectId: r.subject_id, Reason: why });
  });
}

/** A run's status and its step log in order, in plain words. NOT_FOUND when the caller cannot see the run's subject (deleted subjects included). */
export async function explainRun(ctx: Ctx, runId: string): Promise<{ status: string; steps: { stepId: string; outcome: string; detail: string; at: string }[] }> {
  need(ctx, 'automation.view', 'view automation runs');
  const [r] = await rows<Row>(ctx.db, sql`select * from "automation_run" where "id" = ${runId}`);
  if (!r) throw notFound('automation run', runId);
  const subject = OBJECTS[String(r.subject_type)];
  if (!subject || !canRead(ctx, subject) || !(await loadRaw(ctx, subject, String(r.subject_id), { deleted: true }))) throw notFound('automation run', runId);
  const logs = await rows<Row>(ctx.db, sql`select "step_id", "outcome", "detail", "version_number",
      to_char("occurred_at" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "at"
    from "automation_step_log" where "run_id" = ${runId} order by "occurred_at", "id"`);
  const words: Record<string, string> = { Done: 'Done.', Yes: 'Matched: took the yes path.', No: 'Did not match: took the no path.', Waiting: 'Waiting.',
    TimedOut: 'Timed out: took the no path.', Blocked: 'Blocked.', Skipped: 'Skipped.', Failed: 'Failed.' };
  const status = r.status === 'Exited' || r.status === 'Failed' ? `${String(r.status)} (${String(r.exit_reason ?? '')})` : String(r.status);
  return {
    status: r.status === 'Completed' || r.status === 'Active' || r.status === 'Waiting' ? String(r.status) : status,
    steps: logs.map((l) => ({ stepId: String(l.step_id), outcome: String(l.outcome), at: String(l.at),
      detail: `${l.detail ? String(l.detail) : words[String(l.outcome)] ?? String(l.outcome)} (version ${String(l.version_number)})` })),
  };
}

// ── Timeline source ──────────────────────────────────────────────────────────────────────────────────

const ISO = (c: string) => `to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** Entered, exited, and step outcomes that touched the record (wrote a record, sent, or were blocked). */
registerTimelineSource('automation', async (ctx, input): Promise<TimelineItem[]> => {
  if (!has(ctx, 'automation.view') || !canRead(ctx, OBJECTS[input.type]!)) return [];
  const who = input.type === 'Contact' ? sql`r."contact_id" = ${input.id}` : sql`r."subject_type" = ${input.type} and r."subject_id" = ${input.id}`;
  const found = await rows<Row>(ctx.db, sql`select * from (
      select 'automation-entered' as "kind", r."id" || ':in' as "id", ${sql.raw(ISO('r."entered_at"'))} as "at", r."id" as "RunId", a."id" as "AutomationId",
        a."name" as "AutomationName", r."status" as "Status", null::text as "StepId", null::text as "Outcome", null::text as "Detail", r."exit_reason" as "ExitReason"
      from "automation_run" r join "automation" a on a."id" = r."automation_id" where ${who}
      union all
      select 'automation-exited', r."id" || ':out', ${sql.raw(ISO('r."exited_at"'))}, r."id", a."id", a."name", r."status", r."current_step_id", null, r."last_error", r."exit_reason"
      from "automation_run" r join "automation" a on a."id" = r."automation_id" where ${who} and r."exited_at" is not null
      union all
      select 'automation-step', l."id", ${sql.raw(ISO('l."occurred_at"'))}, r."id", a."id", a."name", r."status", l."step_id", l."outcome", l."detail", null
      from "automation_step_log" l join "automation_run" r on r."id" = l."run_id" join "automation" a on a."id" = r."automation_id"
      where ${who} and (l."record_id" is not null or l."send_id" is not null or l."outcome" = 'Blocked')
    ) x ${input.before ? sql`where ("at", "id" collate "C") < (${input.before.at}, ${input.before.id})` : sql``}
    order by "at" desc, "id" collate "C" desc limit ${input.limit}`);
  return found.map(({ kind, id, at, ...record }) => ({ kind: String(kind), id: String(id), at: String(at), record }));
});
