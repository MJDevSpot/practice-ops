import { createHash } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { has, need, scopeOf, withTx, type Ctx } from './context';
import { denied, invalid, notFound, OpsError } from './errors';
import { col, type FieldDef, type ObjectDef } from './fields';
import { looksLikeId, newId } from './ids';
import { COLLAB_TARGETS, objectByName, OBJECT_LIST, OBJECTS } from './objects';
import { PERMISSIONS } from './permissions';
import type { CustomFieldDef } from './custom-fields';

// ── Hooks: object-specific rules run inside every write, whichever door it came through ──────────────
export interface Hooks {
  /** Runs before validation. May fill computed fields on `next`. `prev` is null on create. */
  beforeSave?(ctx: Ctx, next: Row, prev: Row | null): Promise<void>;
  afterSave?(ctx: Ctx, row: Row, prev: Row | null): Promise<void>;
  beforeDelete?(ctx: Ctx, row: Row): Promise<void>;
}
const HOOKS = new Map<string, Hooks>();
export const registerHooks = (object: string, h: Hooks) => HOOKS.set(object, h);

// ── Write listeners: cross-cutting subscribers (webhooks, search, notifications) ─────────────────────
export interface WriteEvent {
  action: 'Create' | 'Update' | 'Delete' | 'Undelete';
  object: string;
  id: string;
  /** Full stored row before the write, every field including hidden ones; null on Create and Undelete. */
  before: Row | null;
  /** Full stored row after the write; null on Delete. */
  after: Row | null;
}
export type WriteListener = (ctx: Ctx, e: WriteEvent) => Promise<void>;
const LISTENERS: WriteListener[] = [];
async function emit(ctx: Ctx, o: ObjectDef, e: Omit<WriteEvent, 'object'>): Promise<void> {
  if (o.internal || o.ledger) return;
  const ev: WriteEvent = { ...e, object: o.name, before: e.before && { ...e.before }, after: e.after && { ...e.after } };
  for (const fn of [...LISTENERS]) await fn(ctx, ev);
}
/**
 * Called inside the write transaction, after audit, for every non-internal, non-ledger write through the record
 * verbs. A listener that throws rolls the write back. Returns an unsubscribe function (tests).
 */
export function registerWriteListener(fn: WriteListener): () => void {
  LISTENERS.push(fn);
  return () => { const i = LISTENERS.indexOf(fn); if (i >= 0) LISTENERS.splice(i, 1); };
}

export interface WriteOpts {
  /** The caller is a task-shaped service that has done its own permission checks and may set computed fields. */
  system?: boolean;
  /** Audit action override, e.g. Approve. */
  action?: string;
}

// ── SQL helpers ────────────────────────────────────────────────────────────────────────────────────
const NUMERIC = new Set(['Integer', 'Currency', 'Duration', 'Quantity']);
const ident = (name: string) => sql.raw(`"${name}"`);
/** Ledger tables have no is_deleted column: every row is live. */
const live = (o: ObjectDef): SQL[] => (o.ledger ? [] : [sql`not "is_deleted"`]);
/** Canonical JSON (object keys sorted) so jsonb round-trips do not look like changes. */
const canon = (v: unknown) => JSON.stringify(v ?? null, (_k, x) =>
  x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x);

function selectExpr(name: string, fd: FieldDef): string {
  const c = `"${col(name)}"`;
  if (fd.kind === 'Date') return `to_char(${c}, 'YYYY-MM-DD') as "${name}"`;
  if (fd.kind === 'DateTime') return `to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "${name}"`;
  return `${c} as "${name}"`;
}

export function param(fd: FieldDef, v: unknown): SQL {
  if (v == null) return sql`null`;
  if (fd.kind === 'Json' || fd.kind === 'IdList') return sql`${JSON.stringify(v)}::jsonb`;
  if (fd.kind === 'Date') return sql`${v}::date`;
  if (fd.kind === 'DateTime') return sql`${v}::timestamptz`;
  return sql`${v}`;
}

function hydrate(o: ObjectDef, r: Row): Row {
  for (const k of Object.keys(r)) {
    const fd = o.fields[k];
    if (fd && NUMERIC.has(fd.kind) && r[k] != null) r[k] = Number(r[k]);
  }
  return r;
}

// ── Object and field access ────────────────────────────────────────────────────────────────────────
export function obj(name: string): ObjectDef {
  const o = objectByName(name);
  if (!o || o.internal) {
    throw new OpsError('NOT_FOUND', `There is no object named "${name}".`, 'Call describe_objects to list the objects.');
  }
  return o;
}

export const canSee = (ctx: Ctx, fd: FieldDef) => !fd.secret && (!fd.readPerm || has(ctx, fd.readPerm));
export const visibleFields = (ctx: Ctx, o: ObjectDef) => Object.keys(o.fields).filter((k) => canSee(ctx, o.fields[k]!));

/** True when the caller may read some rows of this object (row scope still applies). */
export const canRead = (ctx: Ctx, o: ObjectDef) => !o.read || has(ctx, o.read) || !!(o.ownerScope?.viewAll && has(ctx, o.ownerScope.viewAll));

export function assertReadable(ctx: Ctx, o: ObjectDef): void {
  if (o.ownerScope?.viewAll && has(ctx, o.ownerScope.viewAll)) return;
  if (o.read) need(ctx, o.read, `view ${o.plural.toLowerCase()}`);
}

const assignedProjects = (ctx: Ctx) =>
  sql`(select "project_id" from "project_team_member" where "user_id" = ${ctx.actor.userId} and not "is_deleted")`;

/**
 * Row-level conditions for this caller: own rows only (or shared ones), or assigned projects only, as their grants say. For
 * `targetScope` objects, only rows whose target the caller can read and see; for `scopeVia` objects, only rows whose
 * referenced records the caller can read and see. Built from registry names and bound values only.
 */
export function rowScope(ctx: Ctx, o: ObjectDef): SQL[] {
  const conds: SQL[] = [];
  const pf = o.projectField ? ident(col(o.projectField)) : null;
  if (o.ownerScope) {
    const mine = sql`${ident(col(o.ownerScope.field))} = ${ctx.actor.userId}`;
    const own = o.ownerScope.sharedField ? sql`(${mine} or ${ident(col(o.ownerScope.sharedField))} = true)` : mine;
    const all = o.ownerScope.viewAll ? scopeOf(ctx, o.ownerScope.viewAll) : undefined;
    if (!all) conds.push(own);
    else if (all === 'Assigned' && pf) conds.push(sql`(${own} or ${pf} in ${assignedProjects(ctx)})`);
  } else if (pf && o.read && scopeOf(ctx, o.read) === 'Assigned') {
    conds.push(sql`${pf} in ${assignedProjects(ctx)}`);
  }
  for (const via of o.scopeVia ?? []) {
    const t = OBJECTS[via.object];
    if (!t || t.internal || !canRead(ctx, t)) { conds.push(sql`false`); continue; }
    // A caller with no row limit on the target sees every row it points at; otherwise the target row must be in scope.
    const inner = rowScope(ctx, t);
    if (inner.length) conds.push(sql`${ident(col(via.field))} in (select "id" from ${ident(t.table)} where ${sql.join([...live(t), ...inner], sql` and `)})`);
  }
  if (o.targetScope) {
    const arms = COLLAB_TARGETS.flatMap((name) => {
      const t = OBJECTS[name];
      if (!t || t.targetScope || t.internal || !canRead(ctx, t)) return [];
      const inner = [...live(t), ...rowScope(ctx, t)];
      const where = inner.length ? sql` where ${sql.join(inner, sql` and `)}` : sql``;
      return [sql`("target_type" = ${t.name} and "target_id" in (select "id" from ${ident(t.table)}${where}))`];
    });
    conds.push(arms.length ? sql`(${sql.join(arms, sql` or `)})` : sql`false`);
  }
  return conds;
}

/**
 * Owner scope on writes. A row whose owner field is not the caller needs `ownerScope.editAll` (at scope Assigned,
 * the row's project must be assigned to the caller). Without `editAll` declared, nobody may. Skipped for system callers.
 */
export async function assertOwnerMayWrite(ctx: Ctx, o: ObjectDef, row: Row, opts: WriteOpts): Promise<void> {
  const os = o.ownerScope;
  if (opts.system || !os || row[os.field] === ctx.actor.userId) return;
  const scope = os.editAll ? scopeOf(ctx, os.editAll) : undefined;
  if (scope === 'All') return;
  const pid = o.projectField ? row[o.projectField] : null;
  if (scope === 'Assigned' && pid != null) {
    const [hit] = await rows(ctx.db, sql`select 1 from "project_team_member" where "user_id" = ${ctx.actor.userId} and "project_id" = ${pid} and not "is_deleted" limit 1`);
    if (hit) return;
  }
  if (os.editAll) throw denied(`change another person's ${o.plural.toLowerCase()}`, PERMISSIONS[os.editAll].label);
  throw new OpsError('PERMISSION_DENIED', `Only the person a ${o.label.toLowerCase()} belongs to can change it.`);
}

// ── Custom fields: definitions live in custom-fields.ts, loaded lazily so the two modules never form a cycle ────
const customDefs = async (ctx: Ctx, o: ObjectDef): Promise<CustomFieldDef[]> =>
  o.customFields ? (await import('./custom-fields')).customFieldsFor(ctx, o.name) : [];

/** Stored `Custom` values narrowed to the active definitions. Values of inactive definitions stay stored, unshown. */
function shown(o: ObjectDef, defs: CustomFieldDef[], r: Row): Row {
  if (!o.customFields || !('Custom' in r)) return r;
  const v = r.Custom;
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const names = new Set(defs.map((d) => d.apiName));
    r.Custom = Object.fromEntries(Object.entries(v).filter(([k]) => names.has(k)));
  }
  return r;
}

/** Replaces `input.Custom` (a patch keyed by ApiName) with the validated, merged object to store. null: no change. */
async function mergeCustom(o: ObjectDef, defs: CustomFieldDef[], input: Row, prev: Row | null): Promise<Row> {
  if (!o.customFields || !('Custom' in input)) return input;
  const { Custom: patch, ...rest } = input;
  if (patch == null) return rest;
  return { ...rest, Custom: (await import('./custom-fields')).mergeCustomValues(defs, prev?.Custom ?? null, patch) };
}

/** `Custom.<ApiName>` as a typed SQL expression. The ApiName is a bound parameter, never part of the SQL text. */
function customExpr(d: CustomFieldDef): SQL {
  const json = sql`("custom" -> ${d.apiName}::text)`;
  const text = sql`("custom" ->> ${d.apiName}::text)`;
  switch (d.kind) {
    case 'Integer': case 'Currency': return sql`(case when jsonb_typeof(${json}) = 'number' then ${text}::bigint end)`;
    case 'Date': return sql`(case when ${text} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then ${text}::date end)`;
    case 'Boolean': return sql`(case when jsonb_typeof(${json}) = 'boolean' then ${text}::boolean end)`;
    default: return text;
  }
}

// ── Describe ───────────────────────────────────────────────────────────────────────────────────────
export function describeObjects(ctx: Ctx) {
  return OBJECT_LIST.filter((o) => !o.internal).map((o) => ({
    name: o.name, label: o.label, plural: o.plural, group: o.group, idPrefix: `${o.prefix}_`,
    readable: canRead(ctx, o),
    writable: o.genericWrite !== false && (!o.write || has(ctx, o.write)),
  }));
}

export async function describeObject(ctx: Ctx, name: string) {
  const o = obj(name);
  const dynamic = await rows(ctx.db, sql`select "name" as "Name", "field_name" as "FieldName", "status_group" as "StatusGroup"
    from "picklist_value" where "object_name" = ${o.name} and "is_active" and not "is_deleted" and "project_id" is null order by "sort_order"`);
  return {
    name: o.name, label: o.label, plural: o.plural, group: o.group, idPrefix: `${o.prefix}_`,
    writableThroughRecordVerbs: o.genericWrite !== false, appendOnly: !!o.appendOnly, ledger: !!o.ledger,
    fields: visibleFields(ctx, o).map((n) => {
      const fd = o.fields[n]!;
      return {
        name: n, type: fd.kind, label: fd.label, required: !!fd.required, readOnly: !!fd.computed, createOnly: !!fd.immutable,
        referenceTo: fd.ref, help: fd.help,
        units: fd.kind === 'Currency' ? 'integer cents (USD)' : fd.kind === 'Duration' ? 'integer minutes' : fd.kind === 'Quantity' ? 'integer hundredths' : undefined,
        picklistValues: fd.kind === 'Picklist' ? fd.values ?? dynamic.filter((d) => d.FieldName === n).map((d) => d.Name) : undefined,
      };
    }),
    customFields: await customDefs(ctx, o),
  };
}

// ── Query ──────────────────────────────────────────────────────────────────────────────────────────
export type FilterOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'contains' | 'isNull' | 'notNull';
export interface Filter { field: string; op?: FilterOp; value?: unknown }
export interface QueryOpts {
  fields?: string[];
  where?: Filter[];
  orderBy?: { field: string; dir?: 'asc' | 'desc' }[];
  limit?: number;
  cursor?: string;
  includeDeleted?: boolean;
}

const noField = (o: ObjectDef, name: string, use: string) =>
  invalid(`${o.name} has no field "${name}" you can ${use}.`, `Call describe_object for ${o.name}.`);

function fieldFor(ctx: Ctx, o: ObjectDef, name: string, use: string): FieldDef {
  const fd = Object.hasOwn(o.fields, name) ? o.fields[name] : undefined;
  // A hidden field is indistinguishable from a missing one, so filters and sorts cannot probe hidden values.
  if (!fd || !canSee(ctx, fd)) throw noField(o, name, use);
  return fd;
}

/** A filterable, sortable column: a registry field, or `Custom.<ApiName>` of an active definition. */
function operand(ctx: Ctx, o: ObjectDef, defs: CustomFieldDef[], name: string, use: string): { c: SQL; fd: FieldDef; custom: boolean } {
  if (o.customFields && name.startsWith('Custom.')) {
    const d = defs.find((x) => x.apiName === name.slice('Custom.'.length));
    // Unknown and inactive ApiNames get the same answer as a missing field.
    if (!d || !canSee(ctx, o.fields.Custom!)) throw noField(o, name, use);
    return { c: customExpr(d), fd: { kind: d.kind, values: d.kind === 'Picklist' ? d.options ?? [] : undefined }, custom: true };
  }
  return { c: ident(col(name)), fd: fieldFor(ctx, o, name, use), custom: false };
}

function filterSql(ctx: Ctx, o: ObjectDef, defs: CustomFieldDef[], flt: Filter): SQL {
  const { c, fd, custom } = operand(ctx, o, defs, flt.field, 'filter on');
  const op = flt.op ?? 'eq';
  // Custom values are typed only by their definition, so a filter value is checked as that kind before it is bound.
  const p = (v: unknown) => param(fd, custom ? coerceAs(`${o.name}.${flt.field}`, flt.field, fd, v) : v);
  switch (op) {
    case 'isNull': return sql`${c} is null`;
    case 'notNull': return sql`${c} is not null`;
    case 'eq': return flt.value == null ? sql`${c} is null` : sql`${c} = ${p(flt.value)}`;
    case 'ne': return flt.value == null ? sql`${c} is not null` : sql`${c} is distinct from ${p(flt.value)}`;
    case 'gt': return sql`${c} > ${p(flt.value)}`;
    case 'gte': return sql`${c} >= ${p(flt.value)}`;
    case 'lt': return sql`${c} < ${p(flt.value)}`;
    case 'lte': return sql`${c} <= ${p(flt.value)}`;
    case 'contains': return sql`${c}::text ilike ${'%' + String(flt.value).replace(/[%_\\]/g, '\\$&') + '%'}`;
    case 'in': {
      if (!Array.isArray(flt.value) || flt.value.length === 0) throw invalid(`"in" on ${flt.field} needs a non-empty list.`);
      return sql`${c} in (${sql.join(flt.value.map(p), sql`, `)})`;
    }
    default: throw invalid(`Unknown filter operator "${String(op)}".`, 'Use eq, ne, gt, gte, lt, lte, in, contains, isNull or notNull.');
  }
}

export async function query(ctx: Ctx, objectName: string, opts: QueryOpts = {}) {
  const o = obj(objectName);
  assertReadable(ctx, o);
  const defs = await customDefs(ctx, o);
  const visible = visibleFields(ctx, o);
  const fields = opts.fields?.length ? ['Id', ...opts.fields.filter((n) => n !== 'Id')] : visible;
  for (const n of fields) fieldFor(ctx, o, n, 'read');
  const conds = [...rowScope(ctx, o), ...(opts.where ?? []).map((w) => filterSql(ctx, o, defs, w))];
  if (!opts.includeDeleted) conds.push(...live(o)); // ledger rows are never deleted: includeDeleted changes nothing
  const order = (opts.orderBy?.length ? opts.orderBy : [{ field: 'CreatedDate', dir: 'desc' as const }]).map((s) =>
    sql`${operand(ctx, o, defs, s.field, 'sort by').c} ${sql.raw(s.dir === 'desc' ? 'desc' : 'asc')}`);
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const offset = opts.cursor ? Number(Buffer.from(opts.cursor, 'base64url').toString()) || 0 : 0;
  const q = sql`select ${sql.raw(fields.map((n) => selectExpr(n, o.fields[n]!)).join(', '))} from ${ident(o.table)}
    ${conds.length ? sql`where ${sql.join(conds, sql` and `)}` : sql``}
    order by ${sql.join([...order, sql`"id" asc`], sql`, `)} limit ${limit + 1} offset ${offset}`;
  const found = (await rows(ctx.db, q)).map((r) => shown(o, defs, hydrate(o, r)));
  const more = found.length > limit;
  const records = more ? found.slice(0, limit) : found;
  if (o.name === 'AuditEvent') records.forEach((r) => redactAudit(ctx, r));
  return { object: o.name, records, nextCursor: more ? Buffer.from(String(offset + limit)).toString('base64url') : null };
}

/** Audit detail obeys the same field permissions as the record it describes. */
function redactAudit(ctx: Ctx, r: Row): void {
  const target = OBJECTS[r.ObjectType as string];
  for (const side of ['Before', 'After']) {
    const v = r[side];
    if (!v || typeof v !== 'object' || !target) continue;
    for (const k of Object.keys(v)) if (!target.fields[k] || !canSee(ctx, target.fields[k]!)) delete v[k];
  }
}

/** Loads one row with every column, applying row scope. For service-layer use; never returned raw to a caller. */
export async function loadRaw(ctx: Ctx, o: ObjectDef, id: string, opts: { deleted?: boolean; unscoped?: boolean } = {}): Promise<Row | null> {
  const conds = [sql`"id" = ${id}`, ...(opts.unscoped ? [] : rowScope(ctx, o))];
  if (!opts.deleted) conds.push(...live(o));
  const cols = Object.keys(o.fields).map((n) => selectExpr(n, o.fields[n]!)).join(', ');
  const [r] = await rows(ctx.db, sql`select ${sql.raw(cols)} from ${ident(o.table)} where ${sql.join(conds, sql` and `)} limit 1`);
  return r ? hydrate(o, r) : null;
}

const strip = (ctx: Ctx, o: ObjectDef, r: Row): Row =>
  Object.fromEntries(Object.entries(r).filter(([k]) => o.fields[k] && canSee(ctx, o.fields[k]!)));

export async function get(ctx: Ctx, objectName: string, id: string): Promise<Row> {
  const o = obj(objectName);
  assertReadable(ctx, o);
  const r = await loadRaw(ctx, o, id);
  if (!r) throw notFound(o.label.toLowerCase(), id);
  return shown(o, await customDefs(ctx, o), strip(ctx, o, r));
}

/** Names work, not just Ids. Two matches return the candidates; the service never guesses. */
export async function resolve(ctx: Ctx, objectName: string, ref: string, extra: Filter[] = []): Promise<Row> {
  const o = obj(objectName);
  const text = ref.trim();
  if (looksLikeId(text)) return get(ctx, objectName, text);
  const numberField = o.autoNumber?.field;
  for (const where of [
    ...(numberField ? [[{ field: numberField, value: text.toUpperCase() }]] : []),
    [{ field: 'Name', op: 'contains' as const, value: text }],
  ]) {
    const { records } = await query(ctx, objectName, { where: [...where, ...extra], limit: 12, orderBy: [{ field: 'Name' }] });
    const exact = records.filter((r) => String(r.Name).toLowerCase() === text.toLowerCase());
    const hit = exact.length === 1 ? exact : records;
    if (hit.length === 1) return hit[0]!;
    if (hit.length > 1) {
      throw new OpsError('AMBIGUOUS', `"${ref}" matches ${hit.length} ${o.plural.toLowerCase()}.`, 'Use one of the candidate Ids.',
        { candidates: hit.map((r) => ({ Id: r.Id, Name: r.Name })) });
    }
  }
  throw notFound(o.label.toLowerCase(), ref);
}

// ── Validation ─────────────────────────────────────────────────────────────────────────────────────
export function coerce(o: ObjectDef, name: string, fd: FieldDef, v: unknown): unknown {
  return coerceAs(`${o.name}.${name}`, name, fd, v);
}

/** `coerce` for a value that is not a registry field (custom field values): `label` names it in the error. */
export function coerceAs(label: string, name: string, fd: FieldDef, v: unknown): unknown {
  if (v === undefined || v === null || v === '') return null;
  const bad = (expect: string) => invalid(`${label} must be ${expect}.`, undefined, { field: name, received: v });
  switch (fd.kind) {
    case 'Boolean': if (typeof v !== 'boolean') throw bad('true or false'); return v;
    case 'Integer': case 'Currency': case 'Duration': case 'Quantity':
      if (typeof v !== 'number' || !Number.isSafeInteger(v)) {
        throw bad(fd.kind === 'Currency' ? 'a whole number of cents' : fd.kind === 'Duration' ? 'a whole number of minutes' : fd.kind === 'Quantity' ? 'a whole number of hundredths' : 'a whole number');
      }
      return v;
    case 'Date': {
      if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw bad('a date as YYYY-MM-DD');
      return v;
    }
    case 'DateTime': {
      const t = v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : NaN;
      if (Number.isNaN(t)) throw bad('an ISO 8601 date and time');
      return new Date(t).toISOString();
    }
    case 'Json': return v;
    case 'IdList': if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw bad('a list of Ids'); return v;
    default: {
      if (typeof v !== 'string') throw bad('text');
      const s = v.trim();
      if (s.length > (fd.maxLength ?? (fd.kind === 'LongText' ? 20000 : 500))) throw bad('shorter');
      if (fd.kind === 'Email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw bad('an email address');
      if (fd.kind === 'Url' && !/^https?:\/\/\S+$/i.test(s)) throw bad('a web address starting with http:// or https://');
      if (fd.kind === 'Picklist' && fd.values && !fd.values.includes(s)) throw bad(`one of: ${fd.values.join(', ')}`);
      return s || null;
    }
  }
}

async function checkReferences(ctx: Ctx, o: ObjectDef, next: Row, changed: string[]): Promise<void> {
  for (const name of changed) {
    const fd = o.fields[name]!;
    const v = next[name];
    if (v == null) continue;
    if (fd.kind === 'Lookup' && fd.ref) {
      const t = OBJECTS[fd.ref]!;
      const [hit] = await rows(ctx.db, sql`select 1 from ${ident(t.table)} where ${sql.join([sql`"id" = ${v}`, ...live(t)], sql` and `)}`);
      if (!hit) throw invalid(`${o.name}.${name} points at a ${t.label.toLowerCase()} that does not exist: ${v}.`);
    }
    if (fd.kind === 'Picklist' && !fd.values) {
      const [hit] = await rows(ctx.db, sql`select 1 from "picklist_value" where "object_name" = ${o.name} and "field_name" = ${name}
        and "name" = ${v} and "is_active" and not "is_deleted" and ("project_id" is null or "project_id" = ${next.ProjectId ?? null})`);
      if (!hit) {
        const options = await rows(ctx.db, sql`select "name" from "picklist_value" where "object_name" = ${o.name} and "field_name" = ${name} and "is_active" and not "is_deleted" order by "sort_order"`);
        throw invalid(`"${v}" is not a ${o.label.toLowerCase()} ${name.toLowerCase()}.`, `Use one of: ${options.map((r) => r.name).join(', ')}. The list is edited in Settings.`);
      }
    }
  }
}

function conflict(e: unknown, o: ObjectDef): never {
  const err = e as { code?: string; cause?: { code?: string; message?: string; constraint?: string }; message?: string; constraint?: string };
  const code = err.code ?? err.cause?.code;
  const msg = err.cause?.message ?? err.message ?? '';
  if (code === '23505') {
    throw new OpsError('CONFLICT', `A ${o.label.toLowerCase()} with those values already exists.`, 'Change the duplicate value, or update the existing record.',
      { constraint: err.constraint ?? err.cause?.constraint });
  }
  if (code === 'P0002') throw new OpsError('PERIOD_CLOSED', 'This record is locked by a closed period.', 'Log an adjusting entry in the open period, or reopen the period.');
  if (code === 'P0001' || code === 'P0003') throw new OpsError('UNSUPPORTED', msg);
  if (code === '23514' || code === '23503' || code === '23502') throw invalid(`The database rejected this ${o.label.toLowerCase()}: ${msg}`);
  throw e;
}

// ── Audit ──────────────────────────────────────────────────────────────────────────────────────────
export async function audit(ctx: Ctx, action: string, o: ObjectDef, id: string, name: string | null, before: Row | null, after: Row | null, full: Row[] = []): Promise<void> {
  if (o.internal) return; // bookkeeping rows, not business changes
  // Content an object marks as never-audited (mailbox-derived text) is left out, judged on every full row given.
  const omit = new Set(o.auditOmit ? full.flatMap((r) => o.auditOmit!(r) ?? []) : []);
  if (omit.has('Name')) name = null;
  const clean = (r: Row | null) => r && Object.fromEntries(Object.entries(r).filter(([k]) => !o.fields[k]?.secret && !o.fields[k]?.system && !omit.has(k)));
  const now = ctx.now.toISOString();
  await ctx.db.execute(sql`insert into "audit_event"
    ("id","name","owner_id","created_date","created_by_id","last_modified_date","last_modified_by_id","system_modstamp","is_deleted",
     "actor_user_id","channel","client_name","action","object_type","record_id","record_name","before","after","event_date","request_id")
    values (${newId('aud')}, ${`${action} ${o.name}`}, ${ctx.actor.userId}, ${now}::timestamptz, ${ctx.actor.userId}, ${now}::timestamptz, ${ctx.actor.userId}, ${now}::timestamptz, false,
     ${ctx.actor.userId}, ${ctx.channel}, ${ctx.clientName ?? null}, ${action}, ${o.name}, ${id}, ${name},
     ${before ? JSON.stringify(clean(before)) : null}::jsonb, ${after ? JSON.stringify(clean(after)) : null}::jsonb, ${now}::timestamptz, ${ctx.requestId})`);
}

// ── Writes ─────────────────────────────────────────────────────────────────────────────────────────
/** The registry entry a write targets: internal objects are reachable here (system callers only, via assertWritable). */
const target = (name: string): ObjectDef => (Object.hasOwn(OBJECTS, name) ? OBJECTS[name]! : obj(name));

export function assertWritable(ctx: Ctx, o: ObjectDef, opts: WriteOpts, verb?: 'create' | 'edit' | 'both'): void {
  // Ledger rows are written only by ledger.append, whoever is asking.
  if (o.ledger) throw new OpsError('UNSUPPORTED', `${o.plural} are append-only and cannot be written through the record verbs.`, 'Use ledger.append.');
  if (opts.system) return;
  // Internal objects are plumbing: never reachable by a non-system caller, whatever genericWrite says.
  if (o.internal) throw new OpsError('UNSUPPORTED', `${o.plural} are internal and cannot be changed through the record verbs.`);
  if (o.genericWrite === false || o.appendOnly) {
    throw new OpsError('UNSUPPORTED', `${o.plural} cannot be changed through the record verbs.`, 'Use the task-shaped tool for this object.');
  }
  if (o.write) need(ctx, o.write, `change ${o.plural.toLowerCase()}`);
  if (o.verbs && verb) {
    if (verb !== 'edit') need(ctx, o.verbs.create, `create ${o.plural.toLowerCase()}`);
    if (verb !== 'create') need(ctx, o.verbs.edit, `edit ${o.plural.toLowerCase()}`);
  }
}

/** Whether the caller may create (or edit) records of this object: its write permission plus the verb's, where it has one. */
export function canWrite(ctx: Ctx, objectName: string, verb: 'create' | 'edit'): boolean {
  const o = OBJECTS[objectName];
  if (!o || o.ledger || o.internal || o.genericWrite === false || o.appendOnly) return false;
  return (!o.write || has(ctx, o.write)) && (!o.verbs || has(ctx, o.verbs[verb]));
}

function accept(o: ObjectDef, input: Row, opts: WriteOpts, creating: boolean): Row {
  const out: Row = {};
  for (const [name, v] of Object.entries(input)) {
    if (v === undefined) continue;
    const fd = Object.hasOwn(o.fields, name) ? o.fields[name] : undefined;
    if (!fd) throw invalid(`${o.name} has no field "${name}".`, `Call describe_object for ${o.name}.`);
    if (!opts.system && (fd.computed || fd.secret)) throw invalid(`${o.name}.${name} is set by the system and cannot be written.`);
    if (!opts.system && fd.immutable && !creating) throw invalid(`${o.name}.${name} cannot be changed after the record is created.`);
    out[name] = coerce(o, name, fd, v);
  }
  return out;
}

function assertRequired(o: ObjectDef, next: Row): void {
  const missing = Object.entries(o.fields).filter(([n, fd]) => fd.required && next[n] == null).map(([n]) => n);
  if (missing.length) throw invalid(`${o.label} is missing ${missing.join(', ')}.`, 'Supply the required fields and try again.', { missing });
}

export async function create(ctx: Ctx, objectName: string, input: Row, opts: WriteOpts = {}): Promise<Row> {
  const o = target(objectName);
  assertWritable(ctx, o, opts, 'create');
  return withTx(ctx, async (tx) => {
    const defs = await customDefs(tx, o);
    const next = accept(o, await mergeCustom(o, defs, input, null), opts, true);
    for (const [n, fd] of Object.entries(o.fields)) if (next[n] === undefined) next[n] = fd.default ?? null;
    const now = tx.now.toISOString();
    Object.assign(next, {
      Id: newId(o.prefix), OwnerId: next.OwnerId ?? tx.actor.userId, CreatedDate: now, CreatedById: tx.actor.userId,
      LastModifiedDate: now, LastModifiedById: tx.actor.userId, SystemModstamp: now, IsDeleted: false, DeletedDate: null,
    });
    if (!o.ownerScope || next[o.ownerScope.field] != null) await assertOwnerMayWrite(tx, o, next, opts); // a null owner may be filled by the hook
    await HOOKS.get(o.name)?.beforeSave?.(tx, next, null);
    await assertOwnerMayWrite(tx, o, next, opts); // strict: a null owner or someone else's needs editAll
    if (o.autoNumber && next[o.autoNumber.field] == null) {
      const [seq] = await rows<{ n: string }>(tx.db, sql`select nextval(${`seq_${o.table}`}) as n`);
      next[o.autoNumber.field] = o.autoNumber.prefix + String(seq!.n).padStart(o.autoNumber.pad, '0');
    }
    next.Name ??= o.autoNumber ? next[o.autoNumber.field] : null;
    if (next.Name == null) throw invalid(`${o.label} needs a Name.`);
    assertRequired(o, next);
    await checkReferences(tx, o, next, Object.keys(o.fields));
    const names = Object.keys(o.fields);
    try {
      await tx.db.execute(sql`insert into ${ident(o.table)} (${sql.raw(names.map((n) => `"${col(n)}"`).join(', '))})
        values (${sql.join(names.map((n) => param(o.fields[n]!, next[n])), sql`, `)})`);
    } catch (e) { conflict(e, o); }
    await audit(tx, opts.action ?? 'Create', o, next.Id, next.Name, null, next, [next]);
    await HOOKS.get(o.name)?.afterSave?.(tx, next, null);
    await emit(tx, o, { action: 'Create', id: next.Id, before: null, after: next });
    return shown(o, defs, strip(tx, o, next));
  });
}

export async function update(ctx: Ctx, objectName: string, id: string, input: Row, opts: WriteOpts & { ifModstamp?: string } = {}): Promise<Row> {
  const o = target(objectName);
  assertWritable(ctx, o, opts, 'edit');
  return withTx(ctx, async (tx) => {
    const prev = await loadRaw(tx, o, id, { unscoped: opts.system });
    if (!prev) throw notFound(o.label.toLowerCase(), id);
    await assertOwnerMayWrite(tx, o, prev, opts);
    if (opts.ifModstamp && opts.ifModstamp !== prev.SystemModstamp) {
      throw new OpsError('CONFLICT', `This ${o.label.toLowerCase()} changed since you loaded it.`, 'Reload the record and apply your change again.');
    }
    const defs = await customDefs(tx, o);
    const patch = accept(o, await mergeCustom(o, defs, input, prev), opts, false);
    const next: Row = { ...prev, ...patch };
    // Handing a row to someone else counts as changing someone else's row.
    await assertOwnerMayWrite(tx, o, next, opts);
    await HOOKS.get(o.name)?.beforeSave?.(tx, next, prev);
    await assertOwnerMayWrite(tx, o, next, opts);
    const changed = Object.keys(o.fields).filter((n) => !o.fields[n]!.system && canon(next[n]) !== canon(prev[n]));
    if (next.Name !== prev.Name) changed.push('Name');
    if (next.OwnerId !== prev.OwnerId) changed.push('OwnerId');
    if (changed.length === 0) return shown(o, defs, strip(tx, o, prev));
    assertRequired(o, next);
    await checkReferences(tx, o, next, changed);
    // SystemModstamp strictly increases, so an ifModstamp token can never match twice (even within one millisecond).
    const prevStamp = Date.parse(prev.SystemModstamp);
    const now = new Date(Number.isNaN(prevStamp) ? tx.now.getTime() : Math.max(tx.now.getTime(), prevStamp + 1)).toISOString();
    Object.assign(next, { LastModifiedDate: now, LastModifiedById: tx.actor.userId, SystemModstamp: now });
    const sets = [...changed, 'LastModifiedDate', 'LastModifiedById', 'SystemModstamp'].map((n) => sql`${ident(col(n))} = ${param(o.fields[n]!, next[n])}`);
    try {
      await tx.db.execute(sql`update ${ident(o.table)} set ${sql.join(sets, sql`, `)} where "id" = ${id}`);
    } catch (e) { conflict(e, o); }
    const pickChanged = (r: Row) => Object.fromEntries(changed.map((n) => [n, r[n] ?? null]));
    await audit(tx, opts.action ?? 'Update', o, id, next.Name, pickChanged(prev), pickChanged(next), [prev, next]);
    await HOOKS.get(o.name)?.afterSave?.(tx, next, prev);
    await emit(tx, o, { action: 'Update', id, before: prev, after: next });
    return shown(o, defs, strip(tx, o, next));
  });
}

/** Insert or update on a natural key, so a sync or a retried call never creates a duplicate. */
export async function upsert(ctx: Ctx, objectName: string, keyFields: string[], input: Row, opts: WriteOpts = {}) {
  const o = target(objectName);
  assertWritable(ctx, o, opts, 'both');
  if (!keyFields.length || keyFields.some((k) => input[k] == null)) throw invalid('Upsert needs a value for every key field.', undefined, { keyFields });
  return withTx(ctx, async (tx) => {
    const conds = keyFields.map((k) => {
      const fd = Object.hasOwn(o.fields, k) ? o.fields[k] : undefined;
      // Key fields obey field visibility, and only rows the caller can see are matched, so a key cannot probe hidden data.
      if (!fd || (!opts.system && !canSee(tx, fd))) throw noField(o, k, 'match on');
      return sql`${ident(col(k))} = ${param(fd, input[k])}`;
    });
    const where = [...conds, ...(opts.system ? [] : rowScope(tx, o)), ...live(o)];
    const hits = await rows<{ id: string }>(tx.db, sql`select "id" from ${ident(o.table)} where ${sql.join(where, sql` and `)} limit 2`);
    if (hits.length > 1) throw new OpsError('AMBIGUOUS', `More than one ${o.label.toLowerCase()} matches that key.`, 'Use a key that identifies one record.');
    if (hits[0]) {
      const rest = Object.fromEntries(Object.entries(input).filter(([k]) => !o.fields[k]?.immutable || opts.system));
      return { created: false, record: await update(tx, o.name, hits[0].id, rest, opts) };
    }
    return { created: true, record: await create(tx, o.name, input, opts) };
  });
}

export async function remove(ctx: Ctx, objectName: string, id: string, opts: WriteOpts = {}): Promise<Row> {
  const o = target(objectName);
  assertWritable(ctx, o, opts, 'edit');
  return withTx(ctx, async (tx) => {
    const prev = await loadRaw(tx, o, id, { unscoped: opts.system });
    if (!prev) throw notFound(o.label.toLowerCase(), id);
    await assertOwnerMayWrite(tx, o, prev, opts);
    await HOOKS.get(o.name)?.beforeDelete?.(tx, prev);
    // A record that other live records point at stays: delete or move the children first. Ledger and internal rows
    // are history and bookkeeping, not children.
    for (const other of OBJECT_LIST) {
      if (other.ledger || other.internal || other.name === 'AuditEvent') continue;
      for (const [n, fd] of Object.entries(other.fields)) {
        if (fd.kind !== 'Lookup' || fd.ref !== o.name || fd.system) continue;
        const [hit] = await rows(tx.db, sql`select "id" from ${ident(other.table)} where ${ident(col(n))} = ${id} and not "is_deleted" limit 1`);
        if (hit) throw new OpsError('CONFLICT', `This ${o.label.toLowerCase()} is still used by a ${other.label.toLowerCase()}.`, `Delete or move its ${other.plural.toLowerCase()} first.`, { blockedBy: other.name, example: hit.id });
      }
    }
    const now = tx.now.toISOString();
    try {
      await tx.db.execute(sql`update ${ident(o.table)} set "is_deleted" = true, "deleted_date" = ${now}::timestamptz, "system_modstamp" = ${now}::timestamptz,
        "last_modified_date" = ${now}::timestamptz, "last_modified_by_id" = ${tx.actor.userId} where "id" = ${id}`);
    } catch (e) { conflict(e, o); }
    await audit(tx, 'Delete', o, id, prev.Name, { IsDeleted: false }, { IsDeleted: true }, [prev]);
    await emit(tx, o, { action: 'Delete', id, before: prev, after: null });
    return { Id: id, Name: prev.Name, IsDeleted: true, restorableUntil: new Date(tx.now.getTime() + 30 * 864e5).toISOString() };
  });
}

export async function undelete(ctx: Ctx, objectName: string, id: string, opts: WriteOpts = {}): Promise<Row> {
  const o = target(objectName);
  assertWritable(ctx, o, opts, 'edit');
  return withTx(ctx, async (tx) => {
    const prev = await loadRaw(tx, o, id, { deleted: true, unscoped: opts.system });
    if (!prev?.IsDeleted) throw notFound(`deleted ${o.label.toLowerCase()}`, id);
    await assertOwnerMayWrite(tx, o, prev, opts);
    if (tx.now.getTime() - Date.parse(prev.DeletedDate) > 30 * 864e5) {
      throw new OpsError('UNSUPPORTED', 'This record was deleted more than 30 days ago and can no longer be restored.');
    }
    const now = tx.now.toISOString();
    try {
      await tx.db.execute(sql`update ${ident(o.table)} set "is_deleted" = false, "deleted_date" = null, "system_modstamp" = ${now}::timestamptz where "id" = ${id}`);
    } catch (e) { conflict(e, o); }
    await audit(tx, 'Undelete', o, id, prev.Name, { IsDeleted: true }, { IsDeleted: false }, [prev]);
    const after = { ...prev, IsDeleted: false, DeletedDate: null, SystemModstamp: now };
    await emit(tx, o, { action: 'Undelete', id, before: null, after });
    return shown(o, await customDefs(tx, o), strip(tx, o, after));
  });
}

export const hashOf = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export { denied };
