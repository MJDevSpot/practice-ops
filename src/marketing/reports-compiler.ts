/** Report spec validation and the query compiler (package 5.Q). Identifiers come only from the registry. */
import { sql, type SQL } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { need, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { col, type FieldDef, type ObjectDef } from '../platform/fields';
import { OBJECTS } from '../platform/objects';
import { assertReadable, canRead, canSee, coerceAs, param, rowScope } from '../platform/records';
import { REPORT_ALLOW, REPORT_OBJECTS, type DatePreset, type FilterOp, type ReportObject, type ReportResult, type ReportSpec } from './reports-types';

/** Most rows a list report returns; more sets `truncated`. */
export const MAX_ROWS = 10_000;
/** Most groups a summary report returns; more sets `truncated`. */
export const MAX_GROUPS = 500;

type Measure = NonNullable<ReportSpec['measures']>[number];
type Bucket = 'day' | 'week' | 'month' | 'quarter';
const KEYS = new Set(['v', 'object', 'columns', 'groupBy', 'measures', 'filters', 'dateRange', 'sort', 'limit']);
const OPS: readonly FilterOp[] = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'contains', 'isNull', 'notNull'];
const FNS: readonly Measure['fn'][] = ['count', 'sum', 'avg', 'min', 'max'];
const BUCKETS: readonly Bucket[] = ['day', 'week', 'month', 'quarter'];
const PRESETS: readonly DatePreset[] = ['last_7_days', 'last_30_days', 'last_90_days', 'this_quarter', 'last_quarter', 'this_year'];
const NUMERIC = new Set<FieldDef['kind']>(['Integer', 'Currency', 'Duration', 'Quantity']);
const DATES = new Set<FieldDef['kind']>(['Date', 'DateTime']);
const HIDDEN = 'This report uses a field you cannot see';

/** A spec string echoed in an error only when it is a plain name; anything else is described, never repeated. */
const named = (s: unknown) => (typeof s === 'string' && /^[A-Za-z][A-Za-z0-9_.]{0,80}$/.test(s) ? ` "${s}"` : '');
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown, what: string, max: number): unknown[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > max) throw invalid(`${what} must be a list of at most ${max}.`);
  return v;
};
const only = (v: Record<string, unknown>, keys: string[], what: string) => {
  for (const k of Object.keys(v)) if (!keys.includes(k)) throw invalid(`${what} has no setting${named(k)}.`, `Use ${keys.join(', ')}.`);
};
const isDay = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
  && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

// ── Field paths ────────────────────────────────────────────────────────────────────────────────────
/** A field of the report object, or one hop through a ref (`AccountId.Name`), resolved against REPORT_ALLOW. */
interface Path { path: string; field: string; fd: FieldDef; ref?: { field: string; fd: FieldDef; target: ReportObject } }

function resolvePath(object: ReportObject, path: unknown): Path {
  const bad = () => invalid(`${object} has no report field${named(path)}.`, 'Call describe_report_fields for the fields a report may use.');
  if (typeof path !== 'string' || path.length > 120) throw bad();
  const parts = path.split('.');
  const allow = REPORT_ALLOW[object];
  const o = OBJECTS[object]!;
  if (parts.length === 1) {
    if (!allow.fields.includes(path)) throw bad();
    return { path, field: path, fd: o.fields[path]! };
  }
  if (parts.length !== 2) throw bad();
  const [refField, field] = parts as [string, string];
  const target = Object.hasOwn(allow.refs, refField) ? allow.refs[refField] : undefined;
  if (!target || !REPORT_ALLOW[target].fields.includes(field)) throw bad();
  return { path, field, fd: OBJECTS[target]!.fields[field]!, ref: { field: refField, fd: o.fields[refField]!, target } };
}

const measureKey = (m: Measure) => (m.field ? `${m.fn}(${m.field})` : m.fn);
const isAggregate = (s: ReportSpec) => !!(s.groupBy?.length || s.measures?.length);

// ── Validation ─────────────────────────────────────────────────────────────────────────────────────
function checkValue(label: string, p: Path, op: FilterOp, v: unknown): unknown {
  if (op === 'isNull' || op === 'notNull') return undefined;
  if (op === 'contains') {
    if ((typeof v !== 'string' && typeof v !== 'number') || String(v).length > 500) throw invalid(`"contains" on ${label} needs text of up to 500 characters.`);
    return String(v);
  }
  if (op === 'in') {
    if (!Array.isArray(v) || v.length === 0 || v.length > 500) throw invalid(`"in" on ${label} needs a list of 1 to 500 values.`);
    return v.map((x) => coerceAs(label, p.field, p.fd, x));
  }
  return coerceAs(label, p.field, p.fd, v);
}

/** Parses and checks a spec against REPORT_ALLOW; throws VALIDATION naming the first problem. */
export function validateSpec(spec: unknown): ReportSpec {
  if (!isObj(spec)) throw invalid('A report spec must be an object.', 'Send { v: 1, object, ... }.');
  only(spec, [...KEYS], 'A report spec');
  if (spec.v !== 1) throw invalid('This report spec version is not supported.', 'Set v to 1.');
  if (typeof spec.object !== 'string' || !(REPORT_OBJECTS as readonly string[]).includes(spec.object)) {
    throw invalid(`There is no report object${named(spec.object)}.`, `Use one of: ${REPORT_OBJECTS.join(', ')}.`);
  }
  const object = spec.object as ReportObject;
  const out: ReportSpec = { v: 1, object };

  const columns = list(spec.columns, 'Report fields', 50).map((c) => resolvePath(object, c).path);
  if (columns.length) out.columns = columns;

  const groupBy = list(spec.groupBy, 'Groups', 3).map((g) => {
    if (!isObj(g)) throw invalid('Each group needs a field.');
    only(g, ['field', 'bucket'], 'A group');
    const p = resolvePath(object, g.field);
    if (g.bucket === undefined) return { field: p.path };
    if (!(BUCKETS as readonly unknown[]).includes(g.bucket)) throw invalid('Date buckets are day, week, month or quarter.');
    if (!DATES.has(p.fd.kind)) throw invalid(`Only a date field can be bucketed, and${named(p.path) || ' that'} is not one.`);
    return { field: p.path, bucket: g.bucket as Bucket };
  });
  if (groupBy.length) out.groupBy = groupBy;

  const measures = list(spec.measures, 'Measures', 10).map((m): Measure => {
    if (!isObj(m)) throw invalid('Each measure needs a function.');
    only(m, ['fn', 'field'], 'A measure');
    if (!(FNS as readonly unknown[]).includes(m.fn)) throw invalid('Measures use count, sum, avg, min or max.');
    const fn = m.fn as Measure['fn'];
    if (m.field === undefined) {
      if (fn !== 'count') throw invalid(`A ${fn} measure needs a field.`);
      return { fn };
    }
    const p = resolvePath(object, m.field);
    if ((fn === 'sum' || fn === 'avg') && !NUMERIC.has(p.fd.kind)) throw invalid(`${fn} needs a number field, and${named(p.path) || ' that'} is not one.`);
    if ((fn === 'min' || fn === 'max') && (p.fd.kind === 'Boolean')) throw invalid(`${fn} cannot use a true-or-false field.`);
    return { fn, field: p.path };
  });
  if (measures.length) out.measures = measures;
  if (columns.length && (groupBy.length || measures.length)) {
    throw invalid('A report either lists records (fields) or summarises them (groups and measures), not both.');
  }

  const filters = list(spec.filters, 'Filters', 20).map((f) => {
    if (!isObj(f)) throw invalid('Each filter needs a field and a comparison.');
    only(f, ['field', 'op', 'value'], 'A filter');
    const p = resolvePath(object, f.field);
    const op = (f.op ?? 'eq') as FilterOp;
    if (!OPS.includes(op)) throw invalid('Filters compare with eq, ne, gt, gte, lt, lte, in, contains, isNull or notNull.');
    const value = checkValue(`${object}.${p.path}`, p, op, f.value);
    return value === undefined ? { field: p.path, op } : { field: p.path, op, value };
  });
  if (filters.length) out.filters = filters;

  if (spec.dateRange !== undefined) {
    const d = spec.dateRange;
    if (!isObj(d)) throw invalid('A date range needs a field and a preset or dates.');
    only(d, ['field', 'from', 'to', 'preset'], 'A date range');
    const p = resolvePath(object, d.field);
    if (!DATES.has(p.fd.kind)) throw invalid(`A date range needs a date field, and${named(p.path) || ' that'} is not one.`);
    if (d.preset !== undefined) {
      if (!(PRESETS as readonly unknown[]).includes(d.preset)) throw invalid(`Date presets are ${PRESETS.join(', ')}.`);
      if (d.from !== undefined || d.to !== undefined) throw invalid('Give a date range a preset or dates, not both.');
      out.dateRange = { field: p.path, preset: d.preset as DatePreset };
    } else {
      if (d.from === undefined && d.to === undefined) throw invalid('A date range needs a preset, a from date or a to date.');
      if ((d.from !== undefined && !isDay(d.from)) || (d.to !== undefined && !isDay(d.to))) throw invalid('Date range dates are YYYY-MM-DD.');
      out.dateRange = { field: p.path, ...(d.from !== undefined ? { from: d.from as string } : {}), ...(d.to !== undefined ? { to: d.to as string } : {}) };
    }
  }

  const keys = new Set(measures.map(measureKey));
  const sort = list(spec.sort, 'Sort', 5).map((s) => {
    if (!isObj(s)) throw invalid('Each sort needs a field and a direction.');
    only(s, ['field', 'dir'], 'A sort');
    const dir = s.dir ?? 'asc';
    if (dir !== 'asc' && dir !== 'desc') throw invalid('Sort direction is asc or desc.');
    if (typeof s.field === 'string' && keys.has(s.field)) return { field: s.field, dir: dir as 'asc' | 'desc' };
    const p = resolvePath(object, s.field);
    if ((groupBy.length || measures.length) && !groupBy.some((g) => g.field === p.path)) {
      throw invalid('Sort a summary by one of its groups or measures.', 'Measures are named like count or sum(Amount).');
    }
    return { field: p.path, dir: dir as 'asc' | 'desc' };
  });
  if (sort.length) out.sort = sort;

  if (spec.limit !== undefined) {
    if (typeof spec.limit !== 'number' || !Number.isSafeInteger(spec.limit) || spec.limit < 1 || spec.limit > MAX_ROWS) {
      throw invalid(`The limit must be a whole number from 1 to ${MAX_ROWS.toLocaleString('en-US')}.`);
    }
    out.limit = spec.limit;
  }
  return out;
}

// ── Dates ──────────────────────────────────────────────────────────────────────────────────────────
function localDay(now: Date, tz: string): string {
  const fmt = (timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  try { return fmt(tz); } catch { return fmt('UTC'); }
}

/** Inclusive from/to dates for a preset, from `now` in the viewer's time zone (never the database clock). */
export function presetRange(preset: DatePreset, now: Date, tz: string): { from: string; to: string } {
  const [y, m, d] = localDay(now, tz).split('-').map(Number) as [number, number, number];
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const today = Date.UTC(y, m - 1, d);
  const q = Math.floor((m - 1) / 3) * 3;
  switch (preset) {
    case 'last_7_days': return { from: day(today - 6 * 86_400_000), to: day(today) };
    case 'last_30_days': return { from: day(today - 29 * 86_400_000), to: day(today) };
    case 'last_90_days': return { from: day(today - 89 * 86_400_000), to: day(today) };
    case 'this_quarter': return { from: day(Date.UTC(y, q, 1)), to: day(Date.UTC(y, q + 3, 0)) };
    case 'last_quarter': return { from: day(Date.UTC(y, q - 3, 1)), to: day(Date.UTC(y, q, 0)) };
    case 'this_year': return { from: `${y}-01-01`, to: `${y}-12-31` };
  }
}

// ── Compiler ───────────────────────────────────────────────────────────────────────────────────────
const quote = (name: string) => `"${name}"`;
const tableOf = (o: ObjectDef) => sql.raw(quote(o.table));
const liveOf = (o: ObjectDef): SQL[] => (o.ledger ? [] : [sql`not "is_deleted"`]);
const and = (conds: SQL[]) => sql.join(conds, sql` and `);

/** Formats a column expression for output: dates as YYYY-MM-DD, times as ISO UTC. */
function shown(e: SQL, kind: FieldDef['kind']): SQL {
  if (kind === 'Date') return sql`to_char(${e}, 'YYYY-MM-DD')`;
  if (kind === 'DateTime') return sql`to_char(${e} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  return e;
}

function filterSql(e: SQL, fd: FieldDef, f: NonNullable<ReportSpec['filters']>[number]): SQL {
  const p = (v: unknown) => param(fd, v);
  switch (f.op) {
    case 'isNull': return sql`${e} is null`;
    case 'notNull': return sql`${e} is not null`;
    case 'eq': return f.value == null ? sql`${e} is null` : sql`${e} = ${p(f.value)}`;
    case 'ne': return f.value == null ? sql`${e} is not null` : sql`${e} is distinct from ${p(f.value)}`;
    case 'gt': return sql`${e} > ${p(f.value)}`;
    case 'gte': return sql`${e} >= ${p(f.value)}`;
    case 'lt': return sql`${e} < ${p(f.value)}`;
    case 'lte': return sql`${e} <= ${p(f.value)}`;
    case 'contains': return sql`${e}::text ilike ${'%' + String(f.value).replace(/[%_\\]/g, '\\$&') + '%'}`;
    case 'in': return sql`${e} in (${sql.join((f.value as unknown[]).map(p), sql`, `)})`;
  }
}

const labelOf = (p: Path) => {
  const own = p.fd.label ?? p.field;
  return p.ref ? `${p.ref.fd.label ?? p.ref.field.replace(/Id$/, '')} ${own}` : own;
};

/** Runs a spec as the viewer: row scope per object, hidden fields dropped and named, groups ≤ 500, rows ≤ 10,000. */
export async function runSpec(ctx: Ctx, spec: ReportSpec, opts?: { now?: Date }): Promise<ReportResult> {
  need(ctx, 'reports.view', 'run reports');
  const s = validateSpec(spec);
  const o = OBJECTS[s.object]!;
  assertReadable(ctx, o);
  const tz = ctx.actor.timeZone || 'UTC';
  const hidden: string[] = [];

  // Joins are created only for fields the viewer can see; each joined object keeps its own row scope.
  const joins = new Map<string, { alias: string; target: ObjectDef; fk: string }>();
  const visible = (p: Path) => (p.ref
    ? canSee(ctx, p.ref.fd) && canRead(ctx, OBJECTS[p.ref.target]!) && canSee(ctx, p.fd)
    : canSee(ctx, p.fd));
  const expr = (p: Path): SQL => {
    if (!p.ref) return sql.raw(`m.${quote(col(p.field))}`);
    let j = joins.get(p.ref.field);
    if (!j) { j = { alias: `j${joins.size}`, target: OBJECTS[p.ref.target]!, fk: p.ref.field }; joins.set(p.ref.field, j); }
    return sql.raw(`${j.alias}.${quote(col(p.field))}`);
  };
  const seen = (path: string): { p: Path; e: SQL } => {
    const p = resolvePath(s.object, path);
    if (!visible(p)) throw invalid(`${HIDDEN}${named(p.path) ? ` (${p.path})` : ''}.`, 'Remove that field from the filters, groups, date range and sort.');
    return { p, e: expr(p) };
  };

  // Filters, date range, groups and sort refuse hidden fields; columns and measures drop them.
  const where: SQL[] = (s.filters ?? []).map((f) => { const { p, e } = seen(f.field); return filterSql(e, p.fd, f); });
  if (s.dateRange) {
    const { p, e } = seen(s.dateRange.field);
    const r = s.dateRange.preset ? presetRange(s.dateRange.preset, opts?.now ?? ctx.now, tz) : { from: s.dateRange.from, to: s.dateRange.to };
    const day = p.fd.kind === 'DateTime' ? sql`(${e} at time zone ${tz})::date` : e;
    if (r.from) where.push(sql`${day} >= ${r.from}::date`);
    if (r.to) where.push(sql`${day} <= ${r.to}::date`);
  }

  const aggregate = isAggregate(s);
  const select: SQL[] = [];
  const columns: ReportResult['columns'] = [];
  const numeric: boolean[] = [];
  const order: SQL[] = [];
  let groups = 0;
  if (!aggregate) {
    const wanted = s.columns ?? [REPORT_ALLOW[s.object].fields.includes('Name') ? 'Name' : 'Id'];
    for (const c of wanted) {
      const p = resolvePath(s.object, c);
      if (!visible(p)) { hidden.push(p.path); continue; }
      select.push(shown(expr(p), p.fd.kind));
      columns.push({ key: p.path, label: labelOf(p), type: p.fd.kind });
      numeric.push(NUMERIC.has(p.fd.kind));
    }
    for (const so of s.sort ?? []) order.push(sql`${seen(so.field).e} ${sql.raw(so.dir === 'desc' ? 'desc' : 'asc')}`);
    order.push(sql.raw('m."id" asc'));
  } else {
    for (const g of s.groupBy ?? []) {
      const { p, e } = seen(g.field);
      const bucket = g.bucket ? sql.raw(`'${g.bucket}'`) : null; // from the validated BUCKETS list only
      const ge = !bucket ? shown(e, p.fd.kind)
        : p.fd.kind === 'DateTime' ? sql`to_char(date_trunc(${bucket}, ${e} at time zone ${tz}), 'YYYY-MM-DD')` : sql`to_char(date_trunc(${bucket}, ${e}), 'YYYY-MM-DD')`;
      select.push(ge);
      columns.push({ key: g.bucket ? `${p.path}:${g.bucket}` : p.path, label: labelOf(p), type: g.bucket ? 'Date' : p.fd.kind });
      numeric.push(!g.bucket && NUMERIC.has(p.fd.kind));
      groups++;
    }
    const measures = s.measures?.length ? s.measures : [{ fn: 'count' as const }];
    const kept: string[] = [];
    for (const m of measures) {
      const key = measureKey(m);
      if (m.fn === 'count' && !m.field) {
        select.push(sql`count(*)`);
        columns.push({ key, label: 'Count', type: 'Integer' });
        numeric.push(true); kept.push(key); continue;
      }
      const p = resolvePath(s.object, m.field);
      if (!visible(p)) { hidden.push(key); continue; }
      const e = expr(p);
      const fn = sql.raw(m.fn); // from the validated FNS list only
      const agg = m.fn === 'min' || m.fn === 'max' ? shown(sql`${fn}(${e})`, p.fd.kind) : sql`${fn}(${e})`;
      select.push(agg);
      columns.push({ key, label: m.fn === 'count' ? `Count of ${labelOf(p)}` : `${m.fn[0]!.toUpperCase()}${m.fn.slice(1)} of ${labelOf(p)}`,
        type: m.fn === 'count' ? 'Integer' : m.fn === 'avg' ? 'Number' : p.fd.kind });
      numeric.push(m.fn === 'count' || m.fn === 'avg' || NUMERIC.has(p.fd.kind));
      kept.push(key);
    }
    for (const so of s.sort ?? []) {
      const gi = (s.groupBy ?? []).findIndex((g) => g.field === so.field);
      let ordinal: number;
      if (gi >= 0) ordinal = gi + 1;
      else {
        const mi = kept.indexOf(so.field);
        if (mi < 0) throw invalid(`${HIDDEN}.`, 'Remove the sort on a measure of a field you cannot see.');
        ordinal = groups + mi + 1;
      }
      order.push(sql.raw(`${ordinal} ${so.dir === 'desc' ? 'desc' : 'asc'}`));
    }
    for (let i = 1; i <= groups; i++) order.push(sql.raw(String(i)));
  }

  if (!select.length) return { columns: [], rows: [], hidden, truncated: false };
  const cap = aggregate ? MAX_GROUPS : MAX_ROWS;
  const limit = Math.min(s.limit ?? cap, cap);

  // Main rows come from a scoped subquery; each joined row is either inside the viewer's scope or the main row drops out.
  const mainConds = [...liveOf(o), ...rowScope(ctx, o)];
  const from = sql`(select * from ${tableOf(o)}${mainConds.length ? sql` where ${and(mainConds)}` : sql``}) m`;
  const joinSql: SQL[] = [];
  for (const j of joins.values()) {
    const a = sql.raw(j.alias);
    const on = [sql`${a}."id" = m.${sql.raw(quote(col(j.fk)))}`, ...(j.target.ledger ? [] : [sql`not ${a}."is_deleted"`])];
    joinSql.push(sql` left join ${tableOf(j.target)} ${a} on ${and(on)}`);
    const scope = rowScope(ctx, j.target);
    if (scope.length) where.push(sql`(${a}."id" is null or ${a}."id" in (select "id" from ${tableOf(j.target)} where ${and(scope)}))`);
  }
  const names = select.map((e, i) => sql`${e} as ${sql.raw(`"c${i}"`)}`);
  const q = sql`select ${sql.join(names, sql`, `)} from ${from}${sql.join(joinSql, sql``)}
    ${where.length ? sql`where ${and(where)}` : sql``}
    ${aggregate && groups ? sql`group by ${sql.raw(Array.from({ length: groups }, (_, i) => String(i + 1)).join(', '))}` : sql``}
    ${order.length ? sql`order by ${sql.join(order, sql`, `)}` : sql``}
    limit ${limit + 1}`;

  let found: Row[];
  try {
    found = await rows(ctx.db, q);
  } catch (e) {
    // Never pass a database message on: it can quote values. The code is enough to investigate.
    const c = (e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code;
    console.error(`[reports-compiler ${ctx.requestId}] report query failed`, c ?? 'unknown');
    throw new OpsError('INTERNAL', 'This report could not run.', 'Check its fields and filters, then try again.');
  }
  const truncated = found.length > limit;
  const out = (truncated ? found.slice(0, limit) : found).map((r) => select.map((_, i) => {
    const v = r[`c${i}`];
    return v != null && numeric[i] ? Number(v) : v ?? null;
  }));
  return { columns, rows: out, hidden, truncated };
}
