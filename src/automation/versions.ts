/** Automations and their graph versions: create, save, settings, activation lifecycle (package 3.8). */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { compileSegment, validateRules } from '../marketing/segments';
import type { SegmentRule } from '../marketing/types';
import { need, withTx, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { canSee, create, get, update } from '../platform/records';
import { CONTACT_ONLY_STEPS, inList, refreshCounters, stepNeeds } from './engine';
import type { SequenceExitRules } from '../marketing/sequences';
import { STEP_TYPES, TRIGGER_KINDS, type AutomationGraph, type JourneyExits, type JourneyWindow, type PauseRange, type Step, type StepType, type TriggerSpec } from './types';

const SYS = { system: true } as const;
const MAX_STEPS = 100;
const MAX_TRIGGERS = 20;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const SUBJECTS = ['Contact', 'Deal', 'Account'] as const;
const TRIGGER_OBJECTS = ['Contact', 'Account', 'Deal', 'Activity'] as const;
const SENDING: ReadonlySet<StepType> = new Set(['send_email', 'send_text', 'sequence_enroll']);
const CONTAINS_MAX = 160;

/** An EventMatch's `contains` (TextReply only, at most 160 characters); null when it is fine, else what is wrong. */
function badContains(m: Record<string, unknown>): string | null {
  if (m.contains === undefined) return null;
  if (m.type !== 'TextReply') return 'uses contains, which only applies to a TextReply.';
  if (typeof m.contains !== 'string' || !m.contains.trim() || m.contains.length > CONTAINS_MAX) return `needs contains of 1 to ${CONTAINS_MAX} characters.`;
  return null;
}

const bad = (stepId: string, message: string) => invalid(`Step "${stepId}" ${message}`, 'Fix the step and save the graph again.', { stepId });

/** Returns a clean graph: a DAG, every step reachable, every next/yes/no names a step, steps allowed for the subject type. INVALID with the step id. */
export function validateGraph(graph: unknown, subjectType: string): AutomationGraph {
  if (!isPlain(graph) || !isPlain(graph.steps) || typeof graph.start !== 'string') {
    throw invalid('The graph must be { start, steps } with steps keyed by id.', 'Send an AutomationGraph.');
  }
  const ids = Object.keys(graph.steps);
  if (!ids.length) throw invalid('The graph has no steps.', 'Add at least an exit step.');
  if (ids.length > MAX_STEPS) throw invalid(`A graph may have at most ${MAX_STEPS} steps.`);
  if (!Object.hasOwn(graph.steps, graph.start)) throw invalid(`The start step "${graph.start}" is not in the graph.`, 'Set start to an existing step id.');
  const steps: Record<string, Step> = {};
  for (const id of ids) {
    const s = graph.steps[id];
    if (!ID_RE.test(id)) throw bad(id, 'needs an id of letters, digits, dashes or underscores (at most 64).');
    if (!isPlain(s)) throw bad(id, 'is not an object.');
    if (s.id !== undefined && s.id !== id) throw bad(id, `has id "${String(s.id)}" but is stored under "${id}".`);
    const type = s.type as StepType;
    if (!(STEP_TYPES as readonly string[]).includes(type)) throw bad(id, `has an unknown type "${String(s.type)}".`);
    if (s.config !== undefined && !isPlain(s.config)) throw bad(id, 'has a config that is not an object.');
    if (CONTACT_ONLY_STEPS.has(type) && subjectType !== 'Contact') throw bad(id, `(${type}) is only allowed when the subject is a Contact.`);
    const step: Step = { id, type, config: { ...((s.config as Record<string, unknown>) ?? {}) } };
    const twoWay = type === 'branch' || type === 'wait_for_event';
    for (const k of ['next', 'yes', 'no'] as const) {
      if (s[k] === undefined || s[k] === null || s[k] === '') continue;
      if (typeof s[k] !== 'string' || !Object.hasOwn(graph.steps, s[k] as string)) throw bad(id, `points ${k} to "${String(s[k])}", which is not a step.`);
      step[k] = s[k] as string;
    }
    if (twoWay && (!step.yes || !step.no)) throw bad(id, `(${type}) needs both a yes and a no step.`);
    if (twoWay && step.next) throw bad(id, `(${type}) uses yes and no, not next.`);
    if (!twoWay && (step.yes || step.no)) throw bad(id, `(${type}) uses next, not yes and no.`);
    if (type === 'exit' && step.next) throw bad(id, 'is an exit and cannot have a next step.');
    checkConfig(step, subjectType);
    steps[id] = step;
  }
  // Cycles (DFS colours) and reachability from start.
  const state = new Map<string, 1 | 2>();
  const visit = (id: string) => {
    state.set(id, 1);
    const s = steps[id]!;
    for (const n of [s.next, s.yes, s.no]) {
      if (!n) continue;
      if (state.get(n) === 1) throw bad(n, `is part of a loop (from "${id}"); graphs cannot loop back.`);
      if (!state.has(n)) visit(n);
    }
    state.set(id, 2);
  };
  visit(graph.start);
  const lost = ids.find((id) => !state.has(id));
  if (lost) throw bad(lost, 'cannot be reached from the start step.');
  return { start: graph.start, steps };
}

function checkConfig(step: Step, subjectType: string): void {
  const c = step.config;
  const o = OBJECTS[subjectType];
  switch (step.type) {
    case 'wait': {
      if (typeof c.untilField === 'string') {
        const fd = o?.fields[c.untilField];
        if (!fd || (fd.kind !== 'Date' && fd.kind !== 'DateTime')) throw bad(step.id, `waits for "${c.untilField}", which is not a date field of ${subjectType}.`);
        if (c.offsetMinutes !== undefined && !Number.isInteger(c.offsetMinutes)) throw bad(step.id, 'needs a whole number of offset minutes.');
      } else if (!Number.isInteger(c.minutes) || (c.minutes as number) < 1 || (c.minutes as number) > 525_600) {
        throw bad(step.id, 'needs minutes (1 to 525,600) or an untilField.');
      }
      break;
    }
    case 'wait_for_event': {
      if (!isPlain(c.match) || typeof c.match.type !== 'string') throw bad(step.id, 'needs a match with an event type.');
      const why = badContains(c.match);
      if (why) throw bad(step.id, why);
      if (!Number.isInteger(c.timeoutMinutes) || (c.timeoutMinutes as number) < 1) throw bad(step.id, 'needs timeoutMinutes of at least 1.');
      break;
    }
    case 'branch': {
      try {
        c.rule = validateRules(c.rule);
      } catch (e) {
        throw bad(step.id, `has a rule that is not valid: ${e instanceof Error ? e.message : String(e)}`);
      }
      break;
    }
    case 'send_text': {
      if (typeof c.templateId !== 'string' || !ID_RE.test(c.templateId)) throw bad(step.id, 'needs an approved text template (templateId).');
      break;
    }
    case 'set_field': {
      const fd = typeof c.field === 'string' ? o?.fields[c.field] : undefined;
      if (!fd) throw bad(step.id, `sets "${String(c.field)}", which is not a field of ${subjectType}.`);
      if (fd.computed || fd.secret || fd.system || fd.immutable) throw bad(step.id, `cannot set ${String(c.field)}: it is set by the system.`);
      break;
    }
    default: break;
  }
}

function validateTriggers(triggers: unknown, subjectType: string): TriggerSpec[] {
  if (!Array.isArray(triggers) || !triggers.length) throw invalid('An automation needs at least one trigger.', 'Add a trigger such as manual or form.submitted.');
  if (triggers.length > MAX_TRIGGERS) throw invalid(`An automation may have at most ${MAX_TRIGGERS} triggers.`);
  const seen = new Set<string>();
  return triggers.map((t, i) => {
    if (!isPlain(t)) throw invalid(`Trigger ${i + 1} is not an object.`);
    const id = String(t.id ?? '');
    const where = `Trigger "${id || i + 1}"`;
    if (!ID_RE.test(id) || seen.has(id)) throw invalid(`${where} needs a unique id.`, 'Give each trigger a short unique id.');
    seen.add(id);
    const kind = t.kind as TriggerSpec['kind'];
    if (!(TRIGGER_KINDS as readonly string[]).includes(kind)) throw invalid(`${where} has an unknown kind "${String(t.kind)}".`, `Use one of ${TRIGGER_KINDS.join(', ')}.`);
    const out = { ...t, id, kind } as TriggerSpec;
    if (kind === 'record.created' || kind === 'record.changed') {
      if (!(TRIGGER_OBJECTS as readonly string[]).includes(String(t.object))) throw invalid(`${where} needs object Contact, Account, Deal or Activity.`);
      if (kind === 'record.changed') {
        if (t.object === 'Activity') throw invalid(`${where}: activities only trigger when created.`);
        const fd = typeof t.field === 'string' ? OBJECTS[t.object as string]?.fields[t.field] : undefined;
        if (!fd || fd.secret) throw invalid(`${where} watches "${String(t.field)}", which is not a field of ${String(t.object)}.`);
      }
    }
    if ((kind === 'segment.entered' || kind === 'segment.exited') && typeof t.segmentId !== 'string') throw invalid(`${where} needs a segmentId.`);
    if (kind === 'form.submitted' && typeof t.formId !== 'string') throw invalid(`${where} needs a formId.`);
    if (kind === 'event.received' && (!isPlain(t.match) || typeof t.match.type !== 'string')) throw invalid(`${where} needs a match with an event type.`);
    if (kind === 'event.received') {
      const why = badContains(t.match as Record<string, unknown>);
      if (why) throw invalid(`${where} ${why}`);
    }
    if (kind === 'date.reached') {
      const d = t.date;
      const fd = isPlain(d) && typeof d.field === 'string' ? OBJECTS[subjectType]?.fields[d.field] : undefined;
      if (!isPlain(d) || !fd || (fd.kind !== 'Date' && fd.kind !== 'DateTime')) throw invalid(`${where} needs a date field of ${subjectType}.`);
      if (!Number.isInteger(d.offsetDays) || !Number.isInteger(d.atMinute) || (d.atMinute as number) < 0 || (d.atMinute as number) > 1439) {
        throw invalid(`${where} needs whole offsetDays and an atMinute from 0 to 1439.`);
      }
    }
    if (['segment.entered', 'segment.exited', 'form.submitted', 'event.received'].includes(kind) && subjectType !== 'Contact') {
      throw invalid(`${where} (${kind}) starts runs for contacts, so the subject must be Contact.`);
    }
    return out;
  });
}

/** Refuses (VALIDATION, or NOT_FOUND for one the caller cannot see) a send_text step whose template is missing or not Ready. */
async function checkTextTemplates(ctx: Ctx, graph: AutomationGraph): Promise<void> {
  for (const step of Object.values(graph.steps)) {
    if (step.type !== 'send_text') continue;
    const t = await get(ctx, 'TextTemplate', step.config.templateId as string);
    if (t.Status !== 'Ready') {
      throw invalid(`Step "${step.id}" sends the text template "${String(t.Name ?? t.Id)}", which is not approved (Ready).`, 'Approve the template, or pick an approved one.', { stepId: step.id });
    }
  }
}

const DEFAULT_GRAPH: AutomationGraph = { start: 'end', steps: { end: { id: 'end', type: 'exit', config: {} } } };

async function loadVersion(ctx: Ctx, a: Row): Promise<Row> {
  const [v] = await rows<Row>(ctx.db, sql`select "id", "graph", "version_number" from "automation_version"
    where "automation_id" = ${a.Id} and "version_number" = ${a.CurrentVersion} and not "is_deleted"`);
  if (!v) throw new OpsError('INTERNAL', `Automation "${String(a.Name)}" has no current version.`);
  return v;
}

/** Creates a Draft automation (automation.edit) and its first version. */
export async function createAutomation(ctx: Ctx, input: { name: string; kind: 'Rule' | 'Journey' | 'AssetAction'; subjectType: 'Contact' | 'Deal' | 'Account'; triggers: TriggerSpec[]; graph?: AutomationGraph }): Promise<Row> {
  need(ctx, 'automation.edit', 'create automations');
  if (!(SUBJECTS as readonly string[]).includes(input.subjectType)) throw invalid('The subject must be Contact, Deal or Account.');
  const name = String(input.name ?? '').trim();
  if (!name) throw invalid('An automation needs a name.');
  const triggers = validateTriggers(input.triggers, input.subjectType);
  const graph = validateGraph(input.graph ?? DEFAULT_GRAPH, input.subjectType);
  await checkTextTemplates(ctx, graph);
  return withTx(ctx, async (tx) => {
    const a = await create(tx, 'Automation', { Name: name, Kind: input.kind, SubjectType: input.subjectType, Status: 'Draft', Triggers: triggers,
      EntryPolicy: 'Once', CurrentVersion: 1, OwnerId: tx.actor.userId,
      // P8.5 (Q3): a new journey counts only replies to its own messages; journeys from before Phase 8 stay blank (AnyInbound).
      ...(input.kind === 'Journey' ? { ReplyMatch: 'Thread' } : {}) }, SYS);
    await create(tx, 'AutomationVersion', { Name: `${name} v1`, AutomationId: a.Id, VersionNumber: 1, Graph: graph }, SYS);
    return a;
  });
}

/** Saves the graph; on an Active automation writes a new AutomationVersion that runs use from their current step on. */
export async function saveGraph(ctx: Ctx, id: string, graph: AutomationGraph, note?: string): Promise<Row> {
  need(ctx, 'automation.edit', 'edit automations');
  return withTx(ctx, async (tx) => {
    const a = await get(tx, 'Automation', id);
    if (a.Status === 'Archived') throw invalid(`"${String(a.Name)}" is archived and cannot be edited.`);
    const clean = validateGraph(graph, a.SubjectType as string);
    await checkTextTemplates(tx, clean);
    const v = await loadVersion(tx, a);
    if (a.Status === 'Draft') {
      await update(tx, 'AutomationVersion', v.id as string, { Graph: clean, ...(note !== undefined ? { Note: note } : {}) }, SYS);
      return get(tx, 'Automation', id);
    }
    const n = Number(a.CurrentVersion) + 1;
    await create(tx, 'AutomationVersion', { Name: `${String(a.Name)} v${n}`, AutomationId: a.Id, VersionNumber: n, Graph: clean, Note: note ?? null }, SYS);
    return update(tx, 'Automation', id, { CurrentVersion: n }, SYS);
  });
}

const DATE_RE = /^\d{4}-\d\d-\d\d$/;
const EXIT_KEYS = ['reply', 'meeting', 'dealCreated', 'companyWide'] as const;
const MAX_SUPPRESSIONS = 20;
const MAX_PAUSES = 50;

/** A clean JourneyExits; each switch must be true or false (missing is false). */
function checkExits(v: unknown): JourneyExits {
  if (!isPlain(v)) throw invalid('Exits is { reply, meeting, dealCreated, companyWide }, each true or false.');
  const unknown = Object.keys(v).filter((k) => !(EXIT_KEYS as readonly string[]).includes(k));
  if (unknown.length) throw invalid(`Exits has unknown settings: ${unknown.join(', ')}.`, 'Use reply, meeting, dealCreated and companyWide.');
  for (const k of EXIT_KEYS) if (v[k] !== undefined && typeof v[k] !== 'boolean') throw invalid(`The ${k} exit must be true or false.`);
  return { reply: v.reply === true, meeting: v.meeting === true, dealCreated: v.dealCreated === true, companyWide: v.companyWide === true };
}

/** A clean send window: ISO weekdays 1 (Monday) to 7 (Sunday), minutes after midnight in the contact's time zone. */
function checkWindow(v: unknown): JourneyWindow {
  if (!isPlain(v) || !Array.isArray(v.days)) throw invalid('The send window is { days, startMinute, endMinute }.', 'Days are 1 (Monday) to 7 (Sunday); minutes are after midnight.');
  const days = [...new Set(v.days)];
  if (!days.length || days.some((d) => !Number.isInteger(d) || (d as number) < 1 || (d as number) > 7)) {
    throw invalid('Send window days are whole numbers from 1 (Monday) to 7 (Sunday), at least one.');
  }
  for (const k of ['startMinute', 'endMinute'] as const) {
    const m = v[k];
    if (!Number.isInteger(m) || (m as number) < 0 || (m as number) > 1440) throw invalid(`The send window ${k === 'startMinute' ? 'start' : 'end'} is minutes after midnight, 0 to 1440.`);
  }
  return { days: (days as number[]).sort((a, b) => a - b), startMinute: v.startMinute as number, endMinute: v.endMinute as number };
}

/** Clean pause ranges: real dates (YYYY-MM-DD), from on or before to, at most 50. */
function checkPauses(v: unknown): PauseRange[] {
  if (!Array.isArray(v) || v.length > MAX_PAUSES) throw invalid(`Pause dates are a list of { from, to } dates, at most ${MAX_PAUSES}.`);
  const real = (d: unknown) => typeof d === 'string' && DATE_RE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
  return v.map((p) => {
    if (!isPlain(p) || !real(p.from) || !real(p.to)) throw invalid('Each pause is { from, to } with dates written YYYY-MM-DD.');
    if ((p.from as string) > (p.to as string)) throw invalid(`The pause from ${String(p.from)} ends before it starts.`, 'Put the earlier date in from.');
    return { from: p.from as string, to: p.to as string };
  });
}

/** Ids of lists or segments the caller can see (NOT_FOUND otherwise), at most 20. */
async function visibleIds(ctx: Ctx, object: 'List' | 'Segment', v: unknown): Promise<string[]> {
  if (!Array.isArray(v) || v.length > MAX_SUPPRESSIONS || v.some((x) => typeof x !== 'string' || !x)) {
    throw invalid(`Suppression ${object === 'List' ? 'lists' : 'segments'} are a list of ids, at most ${MAX_SUPPRESSIONS}.`);
  }
  const out: string[] = [];
  for (const x of new Set(v as string[])) out.push((await get(ctx, object, x)).Id as string);
  return out;
}

/** Journey settings a patch may change (Phase 7 adds exits, timing, leaving and wider suppression; omitted keys stay). */
export interface AutomationSettingsPatch {
  triggers?: TriggerSpec[]; entryPolicy?: string; reEntryTriggerIds?: string[]; suppressionListId?: string | null; suppressionSegmentId?: string | null; goal?: unknown;
  exits?: JourneyExits | null; exitRules?: SequenceExitRules | null; window?: JourneyWindow | null; pauseDates?: PauseRange[] | null;
  leaveWhenNoLongerMatching?: boolean; suppressionListIds?: string[] | null; suppressionSegmentIds?: string[] | null;
  /** P8.5: Thread counts only replies to this journey's messages; AnyInbound any email or text from the person. */
  replyMatch?: 'Thread' | 'AnyInbound';
}

/**
 * Changes triggers, entry policy, suppression (one list and segment, plus more through suppressionListIds and
 * suppressionSegmentIds), goal, and the journey exits (reply channel from exitRules.onReply, the Phase 6 shape), send
 * window, pause dates, leave-when-no-longer-matching and which replies count (replyMatch, P8.5) (automation.edit). null clears a setting; missing means today's
 * behaviour. Activates nothing.
 */
export async function updateAutomationSettings(ctx: Ctx, id: string, patch: AutomationSettingsPatch): Promise<Row> {
  need(ctx, 'automation.edit', 'edit automations');
  return withTx(ctx, async (tx) => {
    const a = await get(tx, 'Automation', id);
    if (a.Status === 'Archived') throw invalid(`"${String(a.Name)}" is archived and cannot be edited.`);
    const out: Row = {};
    const triggers = patch.triggers !== undefined ? validateTriggers(patch.triggers, a.SubjectType as string) : (a.Triggers as TriggerSpec[]);
    if (patch.triggers !== undefined) out.Triggers = triggers;
    if (patch.entryPolicy !== undefined) {
      if (patch.entryPolicy !== 'Once' && patch.entryPolicy !== 'ReEnter') throw invalid('Entry policy is Once or ReEnter.');
      out.EntryPolicy = patch.entryPolicy;
    }
    if (patch.reEntryTriggerIds !== undefined) {
      const ids = new Set(triggers.map((t) => t.id));
      const unknown = (patch.reEntryTriggerIds ?? []).filter((x) => !ids.has(x));
      if (unknown.length) throw invalid(`Re-entry names triggers that do not exist: ${unknown.join(', ')}.`);
      out.ReEntryTriggerIds = [...new Set(patch.reEntryTriggerIds)];
    }
    if (patch.suppressionListId !== undefined) out.SuppressionListId = patch.suppressionListId ? (await get(tx, 'List', patch.suppressionListId)).Id : null;
    if (patch.suppressionSegmentId !== undefined) out.SuppressionSegmentId = patch.suppressionSegmentId ? (await get(tx, 'Segment', patch.suppressionSegmentId)).Id : null;
    if (patch.goal !== undefined) {
      if (patch.goal !== null && a.SubjectType !== 'Contact') throw invalid('A goal is a contact rule, so it needs a Contact subject.');
      out.Goal = patch.goal === null ? null : validateRules(patch.goal);
      if (out.Goal) compileSegment(tx, out.Goal as SegmentRule); // refuses fields the editor cannot see
    }
    if (patch.exits !== undefined) out.Exits = patch.exits === null ? null : checkExits(patch.exits);
    if (patch.exitRules !== undefined) {
      const onReply = isPlain(patch.exitRules) ? patch.exitRules.onReply : undefined;
      if (patch.exitRules !== null && !['email', 'text', 'any'].includes(onReply as string)) throw invalid('Exit on reply must be email, text or any.', 'Choose which replies take a person out.');
      out.ExitRules = patch.exitRules === null ? null : { onReply };
    }
    if (patch.replyMatch !== undefined) {
      if (patch.replyMatch !== 'Thread' && patch.replyMatch !== 'AnyInbound') throw invalid('Which replies count is Thread (replies to this journey\'s messages) or AnyInbound (any email or text from the person).');
      out.ReplyMatch = patch.replyMatch;
    }
    if (patch.window !== undefined) out.Window = patch.window === null ? null : checkWindow(patch.window);
    if (patch.pauseDates !== undefined) out.PauseDates = patch.pauseDates === null || !patch.pauseDates.length ? null : checkPauses(patch.pauseDates);
    if (patch.leaveWhenNoLongerMatching !== undefined) {
      if (typeof patch.leaveWhenNoLongerMatching !== 'boolean') throw invalid('Leave when no longer matching is true or false.');
      out.LeaveWhenNoLongerMatching = patch.leaveWhenNoLongerMatching;
    }
    if (patch.suppressionListIds !== undefined) out.SuppressionListIds = patch.suppressionListIds === null ? null : await visibleIds(tx, 'List', patch.suppressionListIds);
    if (patch.suppressionSegmentIds !== undefined) out.SuppressionSegmentIds = patch.suppressionSegmentIds === null ? null : await visibleIds(tx, 'Segment', patch.suppressionSegmentIds);
    return update(tx, 'Automation', id, out, SYS);
  });
}

/** Refuses (PERMISSION_DENIED / NOT_FOUND / VALIDATION) unless `ctx` may run every step and see everything the graph names. */
async function checkAccess(ctx: Ctx, a: Row, graph: AutomationGraph): Promise<void> {
  const subjectType = a.SubjectType as string;
  const o = OBJECTS[subjectType]!;
  for (const step of Object.values(graph.steps)) {
    for (const p of stepNeeds(step, subjectType)) need(ctx, p, `run step "${step.id}" (${step.type})`);
    const c = step.config ?? {};
    if (step.type === 'set_field' && !canSee(ctx, o.fields[c.field as string]!)) throw invalid(`Step "${step.id}" sets a field you cannot see.`);
    if (step.type === 'branch') compileSegment(ctx, c.rule as SegmentRule);
    if (typeof c.listId === 'string') await get(ctx, 'List', c.listId);
    if (typeof c.segmentId === 'string') await get(ctx, 'Segment', c.segmentId);
    if (typeof c.emailId === 'string') await get(ctx, 'Email', c.emailId);
    if (step.type === 'send_text') await checkTextTemplates(ctx, { start: step.id, steps: { [step.id]: step } });
    if (typeof c.sequenceId === 'string') await get(ctx, 'Sequence', c.sequenceId);
  }
  if (a.SuppressionListId) await get(ctx, 'List', a.SuppressionListId as string);
  if (a.SuppressionSegmentId) await get(ctx, 'Segment', a.SuppressionSegmentId as string);
  if (a.Goal) compileSegment(ctx, a.Goal as SegmentRule);
}

/** Deterministic summary for confirm: triggers, steps that send or call out, estimated entrants now (segment size), suppression, goal. */
export async function prepareActivation(ctx: Ctx, id: string): Promise<{ summary: string; sends: boolean; estimatedEntrants: number }> {
  need(ctx, 'automation.view', 'view automations');
  const a = await get(ctx, 'Automation', id);
  const graph = (await loadVersion(ctx, a)).graph as AutomationGraph;
  const steps = Object.values(graph.steps).sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const sending = steps.filter((s) => SENDING.has(s.type));
  const callouts = steps.filter((s) => s.type === 'webhook');
  const triggers = (a.Triggers as TriggerSpec[]) ?? [];
  const segIds = triggers.filter((t) => t.kind === 'segment.entered' && t.segmentId).map((t) => t.segmentId!);
  const [{ n }] = (segIds.length ? await rows<{ n: number }>(ctx.db, sql`select coalesce(sum("member_count"), 0)::int as "n" from "segment"
    where "id" in ${inList(segIds)} and not "is_deleted"`) : [{ n: 0 }]) as [{ n: number }];
  const describe = (t: TriggerSpec) => [t.kind, t.object, t.field, t.segmentId, t.formId, t.match?.type, t.match?.pathPrefix, t.date?.field].filter(Boolean).join(' ');
  const lines = [
    `Activate ${String(a.Kind).toLowerCase()} "${String(a.Name)}" on ${String(a.SubjectType)} (version ${String(a.CurrentVersion)}, ${steps.length} steps).`,
    `Triggers: ${triggers.map(describe).join('; ')}.`,
    `Entry: ${a.EntryPolicy === 'ReEnter' ? `re-entry on ${((a.ReEntryTriggerIds as string[]) ?? []).join(', ') || 'no triggers'}` : 'once per subject'}.`,
    `Sends: ${sending.length ? sending.map((s) => `${s.id} (${s.type})`).join(', ') : 'none'}.`,
    `Calls out: ${callouts.length ? callouts.map((s) => s.id).join(', ') : 'none'}.`,
    `Estimated entrants now: ${n}.`,
    `Suppression: ${[a.SuppressionListId && `list ${String(a.SuppressionListId)}`, a.SuppressionSegmentId && `segment ${String(a.SuppressionSegmentId)}`].filter(Boolean).join(', ') || 'none'}.`,
    `Goal: ${a.Goal ? JSON.stringify(a.Goal) : 'none'}.`,
  ];
  return { summary: lines.join('\n'), sends: sending.length > 0, estimatedEntrants: n };
}

/** Human (automation.activate): checks the activator can see everything the graph names, records ActivatedById, Status Active. */
export async function activateAutomation(ctx: Ctx, id: string): Promise<Row> {
  need(ctx, 'automation.activate', 'activate automations');
  return withTx(ctx, async (tx) => {
    const a = await get(tx, 'Automation', id);
    if (a.Status !== 'Draft' && a.Status !== 'Paused') throw invalid(`"${String(a.Name)}" is ${String(a.Status).toLowerCase()} and cannot be activated.`, a.Status === 'Archived' ? 'Create a new automation.' : undefined);
    await checkAccess(tx, a, (await loadVersion(tx, a)).graph as AutomationGraph);
    return update(tx, 'Automation', id, { Status: 'Active', ActivatedById: tx.actor.userId, ActivatedAt: tx.now.toISOString() }, { ...SYS, action: 'Activate' });
  });
}

/** Paused: no new entries and runs do not advance. */
export async function pauseAutomation(ctx: Ctx, id: string): Promise<Row> {
  need(ctx, 'automation.edit', 'pause automations');
  const a = await get(ctx, 'Automation', id);
  if (a.Status !== 'Active') throw invalid(`"${String(a.Name)}" is ${String(a.Status).toLowerCase()}, not active.`);
  return update(ctx, 'Automation', id, { Status: 'Paused' }, { ...SYS, action: 'Pause' });
}

/** Human (automation.activate): back to Active; waiting runs keep their WakeAt. */
export async function resumeAutomation(ctx: Ctx, id: string): Promise<Row> {
  need(ctx, 'automation.activate', 'resume automations');
  return withTx(ctx, async (tx) => {
    const a = await get(tx, 'Automation', id);
    if (a.Status !== 'Paused') throw invalid(`"${String(a.Name)}" is ${String(a.Status).toLowerCase()}, not paused.`);
    await checkAccess(tx, a, (await loadVersion(tx, a)).graph as AutomationGraph);
    return update(tx, 'Automation', id, { Status: 'Active', ActivatedById: tx.actor.userId, ActivatedAt: tx.now.toISOString() }, { ...SYS, action: 'Resume' });
  });
}

/** Archived: exits every run with reason Archived. */
export async function archiveAutomation(ctx: Ctx, id: string): Promise<Row> {
  need(ctx, 'automation.edit', 'archive automations');
  return withTx(ctx, async (tx) => {
    const a = await get(tx, 'Automation', id);
    if (a.Status === 'Archived') return a;
    const live = await rows<{ id: string }>(tx.db, sql`select "id" from "automation_run" where "automation_id" = ${a.Id} and "status" in ('Active', 'Waiting') for update`);
    await ledger.update(tx, 'AutomationRun', live.map((r) => r.id), { Status: 'Exited', ExitReason: 'Archived', ExitedAt: tx.now.toISOString(), WakeAt: null, WaitFor: null });
    const row = await update(tx, 'Automation', id, { Status: 'Archived' }, { ...SYS, action: 'Archive' });
    await refreshCounters(tx.db, [a.Id as string]);
    return { ...row, ...(await get(tx, 'Automation', id)) };
  });
}
