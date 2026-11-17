/** Pure helpers for the segment rule builder: the editable tree, its conversion to and from SegmentRule, and error placement. */

export type UiNode = { key: string } & (
  | { k: 'all'; items: UiNode[] }
  | { k: 'any'; items: UiNode[] }
  | { k: 'not'; item: UiNode }
  | { k: 'field'; field: string; op: string; value: string }
  | { k: 'inList'; listId: string }
  | { k: 'engagement'; kind: string; days: string; emailId: string }
  /** Website activity. `match` holds every matching key except `type` (pathPrefix, name, formId, linkId, emailId). */
  | { k: 'web'; type: string; match: Record<string, string>; minCount: string; days: string }
  | { k: 'score'; modelId: string; by: 'dimension' | 'label'; dimension: string; op: string; value: string; label: string }
  | { k: 'inSegment'; segmentId: string }
  | { k: 'subscription'; typeId: string }
  | { k: 'inJourney'; journeyId: string }
  | { k: 'inSequence'; sequenceId: string }
  /** A rule the builder cannot show (an unknown or hand-written shape): held verbatim, shown read-only, saved unchanged. */
  | { k: 'opaque'; rule: Record<string, unknown> }
);

export const OPAQUE_LABEL = 'Set through an agent; kept as is';

export interface RuleField { name: string; label: string; kind: string; options?: string[] }

export const OPS: { op: string; label: string }[] = [
  { op: 'eq', label: 'is' }, { op: 'ne', label: 'is not' }, { op: 'gt', label: 'is more than' }, { op: 'gte', label: 'is at least' },
  { op: 'lt', label: 'is less than' }, { op: 'lte', label: 'is at most' }, { op: 'in', label: 'is one of' }, { op: 'contains', label: 'contains' },
  { op: 'isNull', label: 'is empty' }, { op: 'notNull', label: 'is not empty' },
  { op: 'withinLast', label: 'is within the last' }, { op: 'olderThan', label: 'is older than' },
];
/** Operators that take `{ days }` and apply to date fields only. */
export const RELATIVE_OPS = ['withinLast', 'olderThan'];
export const isDateKind = (kind: string | undefined) => kind === 'Date' || kind === 'DateTime';
export const WEB_TYPES = ['PageView', 'FormView', 'FormSubmit', 'LinkClick', 'Download', 'EmailClick', 'Booking', 'Custom'];
/** The matching keys a web rule may carry besides its type. */
export const WEB_MATCH_KEYS = ['pathPrefix', 'name', 'formId', 'linkId', 'emailId'];
export const SCORE_DIMENSIONS = [{ value: 'fit', label: 'fit score' }, { value: 'engagement', label: 'engagement score' }];
export const ENGAGEMENT: { kind: string; label: string }[] = [
  { kind: 'opened', label: 'opened an email' }, { kind: 'clicked', label: 'clicked a link' }, { kind: 'sent', label: 'was sent an email' }, { kind: 'none', label: 'had no email at all' },
];

let counter = 0;
export const nextKey = () => `n${++counter}`;
export const blankField = (): UiNode => ({ key: nextKey(), k: 'field', field: '', op: 'eq', value: '' });
/** A new node of each kind the builder adds from its menu, with sensible blanks. */
export const NEW_NODES: Record<string, () => UiNode> = {
  inList: () => ({ key: nextKey(), k: 'inList', listId: '' }),
  engagement: () => ({ key: nextKey(), k: 'engagement', kind: 'opened', days: '30', emailId: '' }),
  web: () => ({ key: nextKey(), k: 'web', type: 'PageView', match: {}, minCount: '1', days: '30' }),
  score: () => ({ key: nextKey(), k: 'score', modelId: '', by: 'dimension', dimension: 'fit', op: 'gte', value: '50', label: '' }),
  inSegment: () => ({ key: nextKey(), k: 'inSegment', segmentId: '' }),
  subscription: () => ({ key: nextKey(), k: 'subscription', typeId: '' }),
  inJourney: () => ({ key: nextKey(), k: 'inJourney', journeyId: '' }),
  inSequence: () => ({ key: nextKey(), k: 'inSequence', sequenceId: '' }),
};
export const emptyTree = (): UiNode => ({ key: nextKey(), k: 'all', items: [blankField()] });

const NUMERIC = new Set(['Integer', 'Decimal', 'Currency', 'Number', 'Duration', 'Quantity', 'Percent']);

function scalar(f: RuleField | undefined, text: string): string | number | boolean {
  if (f?.kind === 'Boolean') return text === 'true';
  if (f && NUMERIC.has(f.kind) && text.trim() !== '' && Number.isFinite(Number(text))) return Number(text);
  return text;
}

/** The tree as the service expects it. Blank pieces are left blank so the server's error lands on that node. */
export function toRule(n: UiNode, fields: RuleField[]): Record<string, unknown> {
  switch (n.k) {
    case 'all': case 'any': return { [n.k]: n.items.map((c) => toRule(c, fields)) };
    case 'not': return { not: toRule(n.item, fields) };
    case 'opaque': return structuredClone(n.rule);
    case 'inList': return { inList: n.listId };
    case 'inSegment': return { inSegment: n.segmentId };
    case 'inJourney': return { inJourney: n.journeyId };
    case 'inSequence': return { inSequence: n.sequenceId };
    case 'subscription': return { subscription: { state: 'optedOut', ...(n.typeId ? { typeId: n.typeId } : {}) } };
    case 'web': {
      const match: Record<string, string> = { type: n.type };
      for (const k of WEB_MATCH_KEYS) if (n.match[k]?.trim()) match[k] = n.match[k]!.trim();
      return { web: { match, minCount: Number(n.minCount), days: Number(n.days) } };
    }
    case 'score': {
      const model = n.modelId ? { modelId: n.modelId } : {};
      if (n.by === 'label') return { score: { ...model, label: n.label } };
      return { score: { ...model, dimension: n.dimension, op: n.op, value: Number(n.value) } };
    }
    case 'engagement': return { engagement: { kind: n.kind, days: Number(n.days), ...(n.emailId.trim() ? { emailId: n.emailId.trim() } : {}) } };
    case 'field': {
      const f = fields.find((x) => x.name === n.field);
      if (n.op === 'isNull' || n.op === 'notNull') return { field: n.field, op: n.op };
      if (RELATIVE_OPS.includes(n.op)) return { field: n.field, op: n.op, value: { days: Number(n.value) } };
      if (n.op === 'in') return { field: n.field, op: n.op, value: n.value.split(',').map((s) => s.trim()).filter(Boolean).map((s) => scalar(f, s)) };
      return { field: n.field, op: n.op, value: scalar(f, n.value) };
    }
  }
}

const sameKeys = (o: Record<string, unknown>, allowed: string[]) => Object.keys(o).every((k) => allowed.includes(k));
const isPlainObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** True when the node is exactly one shape the builder can edit (and a blank node, which it shows as an empty condition). */
function isEditableShape(o: Record<string, unknown>): boolean {
  const keys = Object.keys(o);
  if (keys.length === 0) return true;
  if (Array.isArray(o.all)) return keys.length === 1;
  if (Array.isArray(o.any)) return keys.length === 1;
  if (o.not !== undefined) return keys.length === 1;
  if (typeof o.inList === 'string') return keys.length === 1;
  if (typeof o.inSegment === 'string') return keys.length === 1;
  if (typeof o.inJourney === 'string') return keys.length === 1;
  if (typeof o.inSequence === 'string') return keys.length === 1;
  if (isPlainObj(o.subscription)) {
    const sub = o.subscription;
    return keys.length === 1 && sameKeys(sub, ['state', 'typeId']) && sub.state === 'optedOut' && (sub.typeId === undefined || typeof sub.typeId === 'string');
  }
  if (isPlainObj(o.web)) {
    const w = o.web;
    const m = w.match;
    return keys.length === 1 && sameKeys(w, ['match', 'minCount', 'days']) && isPlainObj(m) && WEB_TYPES.includes(m.type as string)
      && sameKeys(m, ['type', ...WEB_MATCH_KEYS]) && WEB_MATCH_KEYS.every((k) => m[k] === undefined || typeof m[k] === 'string')
      && typeof w.minCount === 'number' && typeof w.days === 'number';
  }
  if (isPlainObj(o.score)) {
    const sc = o.score;
    if (keys.length !== 1 || (sc.modelId !== undefined && typeof sc.modelId !== 'string')) return false;
    if (sc.label !== undefined) return typeof sc.label === 'string' && sameKeys(sc, ['modelId', 'label']);
    return sameKeys(sc, ['modelId', 'dimension', 'op', 'value']) && typeof sc.dimension === 'string' && typeof sc.op === 'string' && typeof sc.value === 'number';
  }
  if (o.engagement && typeof o.engagement === 'object' && !Array.isArray(o.engagement)) {
    return keys.length === 1 && sameKeys(o.engagement as Record<string, unknown>, ['kind', 'days', 'emailId']);
  }
  if (typeof o.field === 'string') {
    if (!sameKeys(o, ['field', 'op', 'value'])) return false;
    if (RELATIVE_OPS.includes(o.op as string)) return isPlainObj(o.value) && sameKeys(o.value, ['days']) && typeof o.value.days === 'number';
    return true;
  }
  return false;
}

/** Shown read-only and saved unchanged: the builder cannot edit this node. */
export const isReadOnly = (n: UiNode): boolean => n.k === 'opaque';

/** A saved rule tree back into editable form. A non-object becomes an empty condition; any node that is not exactly one editable shape is kept as is. */
export function fromRule(r: unknown): UiNode {
  const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
  if (!isEditableShape(o)) return { key: nextKey(), k: 'opaque', rule: structuredClone(o) };
  if (Array.isArray(o.all)) return { key: nextKey(), k: 'all', items: o.all.map(fromRule) };
  if (Array.isArray(o.any)) return { key: nextKey(), k: 'any', items: o.any.map(fromRule) };
  if (o.not !== undefined) return { key: nextKey(), k: 'not', item: fromRule(o.not) };
  if (typeof o.inList === 'string') return { key: nextKey(), k: 'inList', listId: o.inList };
  if (typeof o.inSegment === 'string') return { key: nextKey(), k: 'inSegment', segmentId: o.inSegment };
  if (typeof o.inJourney === 'string') return { key: nextKey(), k: 'inJourney', journeyId: o.inJourney };
  if (typeof o.inSequence === 'string') return { key: nextKey(), k: 'inSequence', sequenceId: o.inSequence };
  if (isPlainObj(o.subscription)) return { key: nextKey(), k: 'subscription', typeId: String(o.subscription.typeId ?? '') };
  if (isPlainObj(o.web)) {
    const m = o.web.match as Record<string, unknown>;
    const match: Record<string, string> = {};
    for (const k of WEB_MATCH_KEYS) if (typeof m[k] === 'string') match[k] = m[k] as string;
    return { key: nextKey(), k: 'web', type: String(m.type), match, minCount: String(o.web.minCount), days: String(o.web.days) };
  }
  if (isPlainObj(o.score)) {
    const sc = o.score;
    return {
      key: nextKey(), k: 'score', modelId: String(sc.modelId ?? ''), by: sc.label !== undefined ? 'label' : 'dimension',
      dimension: String(sc.dimension ?? 'fit'), op: String(sc.op ?? 'gte'), value: sc.value === undefined ? '' : String(sc.value), label: String(sc.label ?? ''),
    };
  }
  if (o.engagement && typeof o.engagement === 'object') {
    const e = o.engagement as Record<string, unknown>;
    return { key: nextKey(), k: 'engagement', kind: String(e.kind ?? 'opened'), days: String(e.days ?? 30), emailId: String(e.emailId ?? '') };
  }
  if (typeof o.field === 'string') {
    const v = isPlainObj(o.value) && RELATIVE_OPS.includes(o.op as string) ? o.value.days : o.value;
    return { key: nextKey(), k: 'field', field: o.field, op: String(o.op ?? 'eq'), value: Array.isArray(v) ? v.join(', ') : v === undefined || v === null ? '' : String(v) };
  }
  return blankField();
}

/** The path the service uses for a node, built the same way: all[1].any[0]. */
export const childPath = (path: string, group: 'all' | 'any' | 'not', i?: number) => {
  const base = path ? `${path}.${group}` : group;
  return i === undefined ? base : `${base}[${i}]`;
};

const under = (p: string, n: string) => n === '' || p === n || p.startsWith(`${n}.`) || p.startsWith(`${n}[`);

/** Paths of every node in the tree, to decide which node an error belongs to. */
function childPaths(n: UiNode, path: string): string[] {
  if (n.k === 'all' || n.k === 'any') return n.items.map((_, i) => childPath(path, n.k as 'all' | 'any', i));
  if (n.k === 'not') return [childPath(path, 'not')];
  return [];
}

/** True when the error at `errorPath` belongs to this node itself rather than to one of its children. */
export function ownsError(n: UiNode, path: string, errorPath: string | null | undefined): boolean {
  if (errorPath === null || errorPath === undefined) return false;
  if (!under(errorPath, path)) return false;
  return !childPaths(n, path).some((c) => under(errorPath, c));
}
