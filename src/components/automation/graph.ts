import { STEP_TYPES, type AutomationGraph, type Step, type StepType } from '../../automation/types';

/** Pure graph edits for the builder. Every edit returns a new graph; the server's validateGraph has the final word on save. */

export const STEP_LABELS: Record<StepType, string> = {
  wait: 'Wait', wait_for_event: 'Wait for an event', branch: 'Branch on a rule', send_email: 'Send an email', set_field: 'Set a field',
  create_task: 'Create a task', create_deal: 'Create a deal', notify: 'Notify people', webhook: 'Call a webhook', list_add: 'Add to a list',
  list_remove: 'Remove from a list', sequence_enroll: 'Enrol in a sequence', sequence_exit: 'Exit a sequence', exit: 'End', send_text: 'Send a text',
};
export const TWO_WAY: ReadonlySet<StepType> = new Set(['branch', 'wait_for_event']);
/** Steps that only work when the subject is a Contact (mirrors the engine). */
export const CONTACT_ONLY: ReadonlySet<StepType> = new Set(['send_email', 'send_text', 'wait_for_event', 'list_add', 'list_remove', 'sequence_enroll', 'sequence_exit']);

/** The step types offered for a subject type, in menu order. */
export const stepTypesFor = (subjectType: string): StepType[] => STEP_TYPES.filter((t) => subjectType === 'Contact' || !CONTACT_ONLY.has(t));

/** A starting config that validates once the person has picked what it needs; fields that need a pick start empty. */
export function defaultConfig(type: StepType): Record<string, unknown> {
  switch (type) {
    case 'wait': return { minutes: 1440 };
    case 'wait_for_event': return { match: { type: 'EmailClick' }, timeoutMinutes: 10080 };
    case 'branch': return { rule: { field: 'Email', op: 'notNull' } };
    case 'create_task': return { title: '', ownerRole: 'record_owner', dueInMinutes: 1440 };
    case 'notify': return { ownerRole: 'record_owner', message: '' };
    case 'webhook': return { url: 'https://' };
    default: return {};
  }
}

/** Where a new step can go: after the start of the flow, or on one outgoing edge of a step. */
export type Slot = { from: null } | { from: string; edge: 'next' | 'yes' | 'no' };

const targets = (s: Step): string[] => [s.next, s.yes, s.no].filter((x): x is string => !!x);

/** Drops every step that cannot be reached from `start`. */
export function prune(g: AutomationGraph): AutomationGraph {
  const seen = new Set<string>();
  const walk = (id: string) => { if (seen.has(id) || !g.steps[id]) return; seen.add(id); targets(g.steps[id]!).forEach(walk); };
  walk(g.start);
  return { start: g.start, steps: Object.fromEntries(Object.entries(g.steps).filter(([id]) => seen.has(id))) };
}

/** A step id that is not used yet, such as `wait_2`. */
export function freshId(g: AutomationGraph, type: StepType): string {
  for (let i = 1; ; i += 1) { const id = `${type}_${i}`; if (!g.steps[id]) return id; }
}

/** Puts a new step of `type` in `slot`; what used to follow continues after it (both arms of a branch rejoin there). */
export function insertStep(g: AutomationGraph, slot: Slot, type: StepType): { graph: AutomationGraph; id: string } {
  const id = freshId(g, type);
  const old = slot.from === null ? g.start : g.steps[slot.from]?.[slot.edge];
  const steps = { ...g.steps };
  const step: Step = { id, type, config: defaultConfig(type) };
  if (type !== 'exit' && old) {
    if (TWO_WAY.has(type)) { step.yes = old; step.no = old; } else step.next = old;
  }
  steps[id] = step;
  let start = g.start;
  if (slot.from === null) start = id;
  else steps[slot.from] = { ...steps[slot.from]!, [slot.edge]: id };
  return { graph: prune({ start, steps }), id };
}

/** Removes a step; whatever it led to (the yes arm of a branch) takes its place. The end step cannot be removed. */
export function deleteStep(g: AutomationGraph, id: string): AutomationGraph {
  const s = g.steps[id];
  if (!s || s.type === 'exit') return g;
  const successor = TWO_WAY.has(s.type) ? s.yes! : s.next!;
  const steps: Record<string, Step> = {};
  for (const [k, v] of Object.entries(g.steps)) {
    if (k === id) continue;
    const c: Step = { ...v };
    for (const e of ['next', 'yes', 'no'] as const) if (c[e] === id) c[e] = successor;
    steps[k] = c;
  }
  return prune({ start: g.start === id ? successor : g.start, steps });
}

/** Replaces one step's config, or its yes/no targets. */
export function patchStep(g: AutomationGraph, id: string, patch: Partial<Pick<Step, 'config' | 'yes' | 'no' | 'next'>>): AutomationGraph {
  return { start: g.start, steps: { ...g.steps, [id]: { ...g.steps[id]!, ...patch } } };
}

/** A plain sentence describing what a step does, for the card in the flow. */
export function describeStep(s: Step, names: (kind: 'emails' | 'texts' | 'lists' | 'sequences' | 'segments', id: unknown) => string): string {
  const c = s.config ?? {};
  switch (s.type) {
    case 'wait': return typeof c.untilField === 'string' ? `Until ${c.untilField}${Number(c.offsetMinutes) ? ` ${Number(c.offsetMinutes) > 0 ? '+' : ''}${c.offsetMinutes} min` : ''}` : `${String(c.minutes ?? '?')} minutes`;
    case 'wait_for_event': return `${String((c.match as { type?: string } | undefined)?.type ?? 'event')}, up to ${String(c.timeoutMinutes ?? '?')} minutes`;
    case 'branch': return 'Does the rule match?';
    case 'send_email': return names('emails', c.emailId);
    case 'send_text': return names('texts', c.templateId);
    case 'set_field': return `${String(c.field ?? '?')} = ${String(c.value ?? '')}`;
    case 'create_task': return String(c.title || 'Untitled task');
    case 'create_deal': return String(c.name || 'Unnamed deal');
    case 'notify': return String(c.message || 'No message yet');
    case 'webhook': return String(c.url ?? '');
    case 'list_add': case 'list_remove': return names('lists', c.listId);
    case 'sequence_enroll': case 'sequence_exit': return names('sequences', c.sequenceId);
    default: return '';
  }
}
