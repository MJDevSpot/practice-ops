/** Pure helpers for the segment rule builder: the editable tree, its conversion to and from SegmentRule, and error placement. */

export type UiNode = { key: string } & (
  | { k: 'all'; items: UiNode[] }
  | { k: 'any'; items: UiNode[] }
  | { k: 'not'; item: UiNode }
  | { k: 'field'; field: string; op: string; value: string }
  | { k: 'inList'; listId: string }
  | { k: 'engagement'; kind: string; days: string; emailId: string }
);

export interface RuleField { name: string; label: string; kind: string; options?: string[] }

export const OPS: { op: string; label: string }[] = [
  { op: 'eq', label: 'is' }, { op: 'ne', label: 'is not' }, { op: 'gt', label: 'is more than' }, { op: 'gte', label: 'is at least' },
  { op: 'lt', label: 'is less than' }, { op: 'lte', label: 'is at most' }, { op: 'in', label: 'is one of' }, { op: 'contains', label: 'contains' },
  { op: 'isNull', label: 'is empty' }, { op: 'notNull', label: 'is not empty' },
];
export const ENGAGEMENT: { kind: string; label: string }[] = [
  { kind: 'opened', label: 'opened an email' }, { kind: 'clicked', label: 'clicked a link' }, { kind: 'sent', label: 'was sent an email' }, { kind: 'none', label: 'had no email at all' },
];

let counter = 0;
export const nextKey = () => `n${++counter}`;
export const blankField = (): UiNode => ({ key: nextKey(), k: 'field', field: '', op: 'eq', value: '' });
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
    case 'inList': return { inList: n.listId };
    case 'engagement': return { engagement: { kind: n.kind, days: Number(n.days), ...(n.emailId.trim() ? { emailId: n.emailId.trim() } : {}) } };
    case 'field': {
      const f = fields.find((x) => x.name === n.field);
      if (n.op === 'isNull' || n.op === 'notNull') return { field: n.field, op: n.op };
      if (n.op === 'in') return { field: n.field, op: n.op, value: n.value.split(',').map((s) => s.trim()).filter(Boolean).map((s) => scalar(f, s)) };
      return { field: n.field, op: n.op, value: scalar(f, n.value) };
    }
  }
}

/** A saved rule tree back into editable form. Anything unrecognised becomes an empty condition. */
export function fromRule(r: unknown): UiNode {
  const o = (r && typeof r === 'object' ? r : {}) as Record<string, unknown>;
  if (Array.isArray(o.all)) return { key: nextKey(), k: 'all', items: o.all.map(fromRule) };
  if (Array.isArray(o.any)) return { key: nextKey(), k: 'any', items: o.any.map(fromRule) };
  if (o.not !== undefined) return { key: nextKey(), k: 'not', item: fromRule(o.not) };
  if (typeof o.inList === 'string') return { key: nextKey(), k: 'inList', listId: o.inList };
  if (o.engagement && typeof o.engagement === 'object') {
    const e = o.engagement as Record<string, unknown>;
    return { key: nextKey(), k: 'engagement', kind: String(e.kind ?? 'opened'), days: String(e.days ?? 30), emailId: String(e.emailId ?? '') };
  }
  if (typeof o.field === 'string') {
    const v = o.value;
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
