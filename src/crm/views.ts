import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { dryRun, need, withTx, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { col } from '../platform/fields';
import {
  assertReadable, assertWritable, audit, canSee, create, get, loadRaw, obj, query, remove, update, visibleFields, type Filter, type FilterOp,
} from '../platform/records';
import { VIEW_OBJECTS, type ViewObject } from './objects';

/** Saved views, bulk edit and export (package 1.6). */

export interface ViewInput { id?: string; object: ViewObject; name: string; viewType: 'List' | 'Board'; filters?: Filter[]; columns?: string[]; sort?: { field: string; dir?: 'asc' | 'desc' }[]; groupBy?: string; visibility: 'Private' | 'Shared' }

const MAX_BULK = 500;
const MAX_EXPORT = 10_000;
const PAGE = 500;
const OPS: readonly string[] = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'isNull', 'notNull'];
const isCustom = (c: string) => c.startsWith('Custom.');

function viewObject(name: unknown) {
  if (typeof name !== 'string' || !(VIEW_OBJECTS as readonly string[]).includes(name)) {
    throw invalid(`Views can list ${VIEW_OBJECTS.join(', ')}; "${String(name)}" is not one of them.`);
  }
  return obj(name);
}

/** Checks the shape of the stored lists before they touch SQL; field names are checked by records.query. */
function shape(input: ViewInput): { filters: Filter[]; columns: string[]; sort: { field: string; dir?: 'asc' | 'desc' }[] } {
  const list = (v: unknown, what: string): unknown[] => {
    if (v == null) return [];
    if (!Array.isArray(v)) throw invalid(`The view's ${what} must be a list.`);
    return v;
  };
  const filters = list(input.filters, 'filters').map((f) => {
    const x = f as Filter | null;
    if (!x || typeof x !== 'object' || typeof x.field !== 'string' || !x.field) throw invalid('Each filter needs a field name.');
    if (x.op !== undefined && !OPS.includes(x.op)) throw invalid(`Unknown filter operator "${String(x.op)}".`, 'Use eq, ne, gt, gte, lt, lte, in, contains, isNull or notNull.');
    return { field: x.field, op: x.op as FilterOp | undefined, value: x.value };
  });
  const columns = list(input.columns, 'columns').map((c) => {
    if (typeof c !== 'string' || !c) throw invalid('Each column must be a field name.');
    return c;
  });
  const sort = list(input.sort, 'sort').map((s) => {
    const x = s as { field?: unknown; dir?: unknown } | null;
    if (!x || typeof x.field !== 'string' || !x.field) throw invalid('Each sort needs a field name.');
    if (x.dir !== undefined && x.dir !== 'asc' && x.dir !== 'desc') throw invalid('A sort direction is asc or desc.');
    return { field: x.field, dir: x.dir as 'asc' | 'desc' | undefined };
  });
  return { filters, columns, sort };
}

/** The query options a view stands for, as seen by this caller: columns they cannot see are dropped, not errors. */
function viewQuery(ctx: Ctx, view: Row, extra: { groupBy?: boolean } = {}) {
  const o = obj(view.ObjectName as string);
  const columns = Array.isArray(view.Columns) ? (view.Columns as string[]) : [];
  const shown = columns.filter((c) => !isCustom(c) && o.fields[c] && canSee(ctx, o.fields[c]!));
  const wantsCustom = columns.some(isCustom) && !!o.fields.Custom && canSee(ctx, o.fields.Custom);
  const fields = [...shown, ...(wantsCustom && !shown.includes('Custom') ? ['Custom'] : [])];
  if (extra.groupBy && view.GroupBy && fields.length && !fields.includes(view.GroupBy as string)) fields.push(view.GroupBy as string);
  return {
    o, columns,
    opts: {
      fields: columns.length && !fields.length ? ['Name'] : fields.length ? fields : undefined,
      where: (Array.isArray(view.Filters) ? view.Filters : []) as Filter[],
      orderBy: (Array.isArray(view.Sort) ? view.Sort : []) as { field: string; dir?: 'asc' | 'desc' }[],
    },
  };
}

/** A view the caller may use: their own, or a shared one, for an object they can read. Anything else is NOT_FOUND. */
async function visibleView(ctx: Ctx, id: string): Promise<Row> {
  need(ctx, 'crm.view');
  const r = await loadRaw(ctx, obj('SavedView'), String(id), { unscoped: true });
  if (!r || (r.OwnerId !== ctx.actor.userId && r.Visibility !== 'Shared')) throw notFound('view', String(id));
  assertReadable(ctx, obj(r.ObjectName as string));
  return r;
}

/**
 * Creates a view, or with `id` updates one. Filters, columns, sort and groupBy are checked against the object as the
 * caller sees it (`Custom.X` allowed); a Board needs a Picklist or StageId groupBy. Changing someone else's shared
 * view needs crm.configure.
 */
export async function saveView(ctx: Ctx, input: ViewInput): Promise<Row> {
  need(ctx, 'crm.view');
  const o = viewObject(input.object);
  assertReadable(ctx, o);
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) throw invalid('A view needs a name.');
  const { filters, columns, sort } = shape(input);
  const groupBy = input.groupBy || null;
  if (groupBy !== null) {
    const fd = Object.hasOwn(o.fields, groupBy) ? o.fields[groupBy] : undefined;
    if (!fd || !canSee(ctx, fd) || (fd.kind !== 'Picklist' && groupBy !== 'StageId')) {
      throw invalid(`${o.name} cannot be grouped by "${groupBy}".`, 'Group by a picklist field or StageId.');
    }
  } else if (input.viewType === 'Board') {
    throw invalid('A board view needs a field to group by.', 'Group by a picklist field or StageId.');
  }
  // Field names, operators and values are checked by running the view for one row, rolled back.
  await dryRun(ctx, (tx) => query(tx, o.name, {
    fields: columns.filter((c) => !isCustom(c)).length ? columns.filter((c) => !isCustom(c)) : undefined,
    where: filters,
    orderBy: [...sort, ...columns.filter(isCustom).map((field) => ({ field }))],
    limit: 1,
  }));
  const values: Row = {
    Name: name, ViewType: input.viewType, Filters: filters, Columns: columns, Sort: sort, GroupBy: groupBy, Visibility: input.visibility,
  };
  if (!input.id) return create(ctx, 'SavedView', { ...values, ObjectName: o.name }, { system: true });
  const existing = await visibleView(ctx, input.id);
  if (existing.ObjectName !== o.name) throw invalid('The object of a view cannot be changed.', 'Create a new view instead.');
  if (existing.OwnerId !== ctx.actor.userId) need(ctx, 'crm.configure', "change someone else's shared view");
  return update(ctx, 'SavedView', existing.Id as string, values, { system: true });
}

/**
 * Deletes a view. The owner may delete their own; a shared view of someone else needs crm.configure. Another user's
 * private view is NOT_FOUND, as everywhere else.
 */
export async function deleteView(ctx: Ctx, id: string): Promise<void> {
  const existing = await visibleView(ctx, id);
  if (existing.OwnerId !== ctx.actor.userId) need(ctx, 'crm.configure', "delete someone else's shared view");
  await remove(ctx, 'SavedView', existing.Id as string, { system: true });
}

/** The caller's own views plus shared ones for an object. */
export async function listViews(ctx: Ctx, object: ViewObject): Promise<Row[]> {
  need(ctx, 'crm.view');
  assertReadable(ctx, viewObject(object));
  const so = obj('SavedView');
  const found = await rows<{ id: string }>(ctx.db, sql`select "id" from ${sql.raw(`"${so.table}"`)}
    where not "is_deleted" and ${sql.raw(`"${col('ObjectName')}"`)} = ${object} and ("owner_id" = ${ctx.actor.userId} or "visibility" = 'Shared')
    order by ("owner_id" = ${ctx.actor.userId}) desc, "name", "id"`);
  const views: Row[] = [];
  for (const { id } of found) {
    const r = await loadRaw(ctx, so, id, { unscoped: true });
    if (r) views.push(r);
  }
  return views;
}

/** Runs a view as the caller (their scope and field visibility apply). */
export async function runView(ctx: Ctx, input: { view: string; limit?: number; cursor?: string }): Promise<{ rows: Row[]; next: string | null; groups?: { key: string; count: number }[] }> {
  const view = await visibleView(ctx, input.view);
  const { o, opts } = viewQuery(ctx, view, { groupBy: true });
  const page = await query(ctx, o.name, { ...opts, limit: input.limit, cursor: input.cursor });
  const out: { rows: Row[]; next: string | null; groups?: { key: string; count: number }[] } = { rows: page.records, next: page.nextCursor };
  if (view.ViewType === 'Board' && view.GroupBy) {
    const key = view.GroupBy as string;
    const counts = new Map<string, number>();
    let cursor: string | undefined;
    do {
      const p = await query(ctx, o.name, { fields: [key], where: opts.where, limit: PAGE, cursor });
      for (const r of p.records) counts.set(String(r[key] ?? ''), (counts.get(String(r[key] ?? '')) ?? 0) + 1);
      cursor = p.nextCursor ?? undefined;
    } while (cursor);
    out.groups = [...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, count]) => ({ key: k, count }));
  }
  return out;
}

type BulkResult = { changed: number; errors: { id: string; message: string }[] };
class BulkRollback extends Error {
  constructor(public result: BulkResult) { super('bulk update rolled back'); }
}

/**
 * Updates up to 500 rows through records.update in one transaction; any failure rolls back all. Errors are reported
 * per id with `changed: 0`. A dry run does exactly the same work and then rolls back, so its report is the real one.
 */
export async function bulkUpdate(ctx: Ctx, input: { object: ViewObject; ids: string[]; values: Row; dryRun: boolean }): Promise<BulkResult> {
  const o = viewObject(input.object);
  assertReadable(ctx, o);
  assertWritable(ctx, o, {});
  if (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.some((i) => typeof i !== 'string' || !i)) throw invalid('Give at least one record Id.');
  if (input.ids.length > MAX_BULK) throw invalid(`A bulk update takes at most ${MAX_BULK} records; you gave ${input.ids.length}.`, 'Split the list and run it in batches.');
  const entries = Object.entries(input.values ?? {}).filter(([, v]) => v !== undefined);
  if (!entries.length) throw invalid('Give at least one field to change.');
  for (const [k] of entries) {
    const fd = Object.hasOwn(o.fields, k) ? o.fields[k] : undefined;
    if (!fd) throw invalid(`${o.name} has no field "${k}".`, `Call describe_object for ${o.name}.`);
    if (fd.system && k !== 'OwnerId') throw invalid(`${o.name}.${k} is set by the system and cannot be changed in bulk.`);
  }
  const values: Row = Object.fromEntries(entries);
  const ids = [...new Set(input.ids)];

  const apply = async (tx: Ctx): Promise<BulkResult> => {
    let changed = 0;
    const errors: BulkResult['errors'] = [];
    for (const id of ids) {
      try {
        // Each row runs in a savepoint, so one rejected row leaves the transaction usable and the others are still checked.
        await withTx({ ...tx, inTx: false }, async (row) => {
          const before = await get(row, o.name, id);
          const after = await update(row, o.name, id, values);
          if (after.SystemModstamp !== before.SystemModstamp) changed++;
        });
      } catch (e) {
        errors.push({ id, message: e instanceof OpsError ? e.message : 'The update failed unexpectedly; nothing was changed.' });
      }
    }
    return errors.length ? { changed: 0, errors } : { changed, errors };
  };

  if (input.dryRun) return dryRun(ctx, apply);
  try {
    return await withTx({ ...ctx, inTx: false }, async (tx) => {
      const r = await apply(tx);
      if (r.errors.length) throw new BulkRollback(r);
      return r;
    });
  } catch (e) {
    if (e instanceof BulkRollback) return e.result;
    throw e;
  }
}

/** One CSV cell: numbers stay numbers, text that a spreadsheet would run as a formula gets a leading '. */
function cell(v: unknown): string {
  let s: string;
  if (v == null) return '';
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') s = String(v);
  else if (typeof v === 'string') s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  else s = JSON.stringify(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV of a view (at most 10,000 rows), formula-looking cells escaped. Needs crm.export; audited as Export. */
export async function exportView(ctx: Ctx, view: string): Promise<string> {
  need(ctx, 'crm.export');
  const v = await visibleView(ctx, view);
  const { o, columns, opts } = viewQuery(ctx, v);
  const headers = columns.length ? columns.filter((c) => isCustom(c) || (o.fields[c] && canSee(ctx, o.fields[c]!))) : visibleFields(ctx, o);
  const records: Row[] = [];
  let cursor: string | undefined;
  do {
    const p = await query(ctx, o.name, { ...opts, limit: PAGE, cursor });
    records.push(...p.records);
    if (records.length > MAX_EXPORT) {
      throw invalid(`This view has more than ${MAX_EXPORT.toLocaleString('en-US')} rows, which is the most one export can hold.`, 'Add a filter to narrow the view and export again.');
    }
    cursor = p.nextCursor ?? undefined;
  } while (cursor);
  const value = (r: Row, c: string): unknown => {
    if (!isCustom(c)) return r[c];
    const custom = r.Custom;
    return custom && typeof custom === 'object' ? (custom as Row)[c.slice('Custom.'.length)] : null;
  };
  const lines = [headers.map(cell), ...records.map((r) => headers.map((c) => cell(value(r, c))))];
  await audit(ctx, 'Export', obj('SavedView'), v.Id as string, v.Name as string, null, { ObjectName: o.name, Rows: records.length });
  return lines.map((l) => l.join(',') + '\r\n').join('');
}

