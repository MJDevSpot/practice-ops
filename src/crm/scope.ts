/**
 * Parent scope for CRM child objects (advisor ruling 2). DealContact, DealLineItem and Quote hang off a Deal,
 * QuoteLineItem off a Quote (and so a Deal), ActivityLink off an Activity. Records has no parent scope, so every
 * CRM service reads and writes these children only through this module, which guarantees:
 * - the parent is readable by the caller (row scope included), or NOT_FOUND, and for writes also writable
 *   (the parent's write permission and its owner rule);
 * - rows returned from the system read carry only fields the caller may see (revenue fields above all; secrets never);
 * - a write that names a field the caller cannot see, or a computed or secret field, is refused;
 * - the caller stays the audit actor (writes go through the record verbs as `ctx` with `{ system: true }`).
 */
import { sql } from 'drizzle-orm';
import { rows } from '../db/client';
import { need, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { col, type ObjectDef } from '../platform/fields';
import { OBJECTS } from '../platform/objects';
import * as rec from '../platform/records';

type Row = Record<string, unknown>;

/** Each parent-scoped child, its parent object and the field pointing at it. */
export const PARENT_OF = {
  DealContact: { parent: 'Deal', field: 'DealId' },
  DealLineItem: { parent: 'Deal', field: 'DealId' },
  Quote: { parent: 'Deal', field: 'DealId' },
  QuoteLineItem: { parent: 'Quote', field: 'QuoteId' },
  ActivityLink: { parent: 'Activity', field: 'ActivityId' },
} as const;
export type ChildObject = keyof typeof PARENT_OF;
type ParentObject = 'Deal' | 'Activity' | 'Quote';

const def = (name: string): ObjectDef => OBJECTS[name]!;

/** Fields of `o` the caller may see; secrets never. Use on every row that came from a system or raw read. */
export function redact(ctx: Ctx, objectName: string, row: Row): Row {
  const o = def(objectName);
  return Object.fromEntries(Object.entries(row).filter(([k]) => k === 'Id' || (o.fields[k] ? rec.canSee(ctx, o.fields[k]!) : false)));
}

/**
 * Loads a parent row (Deal, Activity, or a Quote through its Deal) as the caller. `read` needs the parent readable
 * and inside the caller's row scope; `write` also needs the parent's write permission and its owner rule.
 * Returns the full raw parent row: never return it to a caller without `redact`.
 */
export async function loadParent(ctx: Ctx, parent: ParentObject, id: string, mode: 'read' | 'write'): Promise<Row> {
  if (parent === 'Quote') {
    const q = await rec.loadRaw(ctx, def('Quote'), id, { unscoped: true });
    if (!q) throw notFound('quote', id);
    await loadParent(ctx, 'Deal', q.DealId as string, mode).catch((e) => { throw e instanceof OpsError && e.code === 'NOT_FOUND' ? notFound('quote', id) : e; });
    return q;
  }
  const o = def(parent);
  if (!rec.canRead(ctx, o)) throw notFound(o.label.toLowerCase(), id);
  const row = await rec.loadRaw(ctx, o, id);
  if (!row) throw notFound(o.label.toLowerCase(), id);
  if (mode === 'write') {
    if (o.write) need(ctx, o.write, `change ${o.plural.toLowerCase()}`);
    await rec.assertOwnerMayWrite(ctx, o, row, {});
  }
  return row;
}

/** Live children of one parent the caller can read, redacted, ordered by LineNumber then CreatedDate. */
export async function childRows(ctx: Ctx, child: ChildObject, parentId: string): Promise<Row[]> {
  const { parent, field } = PARENT_OF[child];
  await loadParent(ctx, parent, parentId, 'read');
  const o = def(child);
  const order = o.fields.LineNumber ? sql`"line_number" asc, "created_date" asc` : sql`"created_date" asc`;
  const found = await rows<{ id: string }>(ctx.db, sql`select "id" from ${sql.raw(`"${o.table}"`)} where ${sql.raw(`"${col(field)}"`)} = ${parentId} and not "is_deleted" order by ${order}`);
  const out: Row[] = [];
  for (const r of found) out.push(redact(ctx, child, (await rec.loadRaw(ctx, o, r.id, { unscoped: true }))!));
  return out;
}

/** Refuses caller-supplied values the caller may not write: unknown, hidden, secret or computed fields. */
function checkValues(ctx: Ctx, o: ObjectDef, values: Row, creating: boolean): void {
  for (const k of Object.keys(values)) {
    const fd = o.fields[k];
    if (!fd) throw invalid(`${o.name} has no field "${k}".`, `Call describe_object for ${o.name}.`);
    if (fd.secret || fd.computed) throw invalid(`${o.name}.${k} is set by the system and cannot be written.`);
    if (!creating && fd.immutable) throw invalid(`${o.name}.${k} cannot be changed after the record is created.`);
    if (fd.readPerm && !rec.canSee(ctx, fd)) {
      throw new OpsError('PERMISSION_DENIED', `You cannot set ${o.name}.${k}.`, `It needs the "${fd.readPerm}" permission.`);
    }
  }
}

/**
 * Creates, updates or removes a child row after checking its parent is writable by the caller. `values` come from
 * the caller and are checked; `computed` comes from the service (totals, line numbers) and is written as given.
 * Hooks, validation and audit run as for any record write; the audit actor is the caller. Returns the redacted row.
 */
export async function writeChild(ctx: Ctx, child: ChildObject, input:
  | { op: 'create'; values: Row; computed?: Row }
  | { op: 'update'; id: string; values: Row; computed?: Row }
  | { op: 'remove'; id: string }): Promise<Row> {
  const o = def(child);
  const { parent, field } = PARENT_OF[child];
  let parentId: string;
  if (input.op === 'create') {
    checkValues(ctx, o, input.values, true);
    parentId = input.values[field] as string;
    if (!parentId) throw invalid(`${o.label} is missing ${field}.`, undefined, { missing: [field] });
  } else {
    const prev = await rec.loadRaw(ctx, o, input.id, { unscoped: true });
    if (!prev) throw notFound(o.label.toLowerCase(), input.id);
    parentId = prev[field] as string;
    if (input.op === 'update') checkValues(ctx, o, input.values, false);
  }
  await loadParent(ctx, parent, parentId, 'write').catch((e) => {
    throw e instanceof OpsError && e.code === 'NOT_FOUND' && input.op !== 'create' ? notFound(o.label.toLowerCase(), input.id) : e;
  });
  const opts = { system: true } as const;
  const row = input.op === 'create' ? await rec.create(ctx, child, { ...input.values, ...input.computed }, opts)
    : input.op === 'update' ? await rec.update(ctx, child, input.id, { ...input.values, ...input.computed }, opts)
    : await rec.remove(ctx, child, input.id, opts);
  return redact(ctx, child, row);
}
