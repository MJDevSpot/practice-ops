import { sql, type SQL } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { dryRun, need, withTx, type Ctx } from '../platform/context';
import type { CustomFieldDef } from '../platform/custom-fields';
import { invalid, OpsError } from '../platform/errors';
import { col, type FieldDef, type ObjectDef } from '../platform/fields';
import { looksLikeId, newId } from '../platform/ids';
import { OBJECT_LIST } from '../platform/objects';
import * as rec from '../platform/records';
import { normalizeDomain } from './hooks';

/** CSV import, duplicate detection and merge (package 1.3). */

export interface DuplicateCandidate { id: string; name: string; reason: 'email' | 'domain' | 'name+company'; score: number }
export interface ImportReport {
  object: string; dryRun: boolean; rows: number; created: number; updated: number; skipped: number; matchedExisting: number;
  errors: { row: number; field?: string; message: string }[];
  duplicates: { row: number; matchId: string; reason: DuplicateCandidate['reason'] | 'importKey' }[];
  ids: { created: string[]; updated: string[] };
}

const ident = (name: string) => sql.raw(`"${name}"`);
const sys = { system: true } as const;

// ── CSV ────────────────────────────────────────────────────────────────────────────────────────────

/** Parses RFC 4180 CSV (quotes, embedded newlines and commas, doubled quotes, BOM, CRLF) into rows of cells. No dependency. */
export function parseCsv(text: string): string[][] {
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const out: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let atStart = true; // at the start of a field: a quote here opens a quoted field
  let pending = false; // the current row has content not yet pushed
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) {
      if (ch !== '"') field += ch;
      else if (s[i + 1] === '"') { field += '"'; i++; }
      else quoted = false;
      continue;
    }
    if (ch === '"' && atStart) { quoted = true; atStart = false; pending = true; continue; }
    if (ch === ',') { row.push(field); field = ''; atStart = true; pending = true; continue; }
    if (ch === '\r' || ch === '\n') {
      row.push(field); out.push(row);
      row = []; field = ''; atStart = true; pending = false;
      if (ch === '\r' && s[i + 1] === '\n') i++;
      continue;
    }
    field += ch; atStart = false; pending = true;
  }
  if (quoted) throw invalid('The CSV has a quoted field that is never closed.', 'Check the file for a stray double quote.');
  if (pending) { row.push(field); out.push(row); }
  return out;
}

// ── Name matching ──────────────────────────────────────────────────────────────────────────────────

const SUFFIXES = new Set(['inc', 'incorporated', 'llc', 'pllc', 'llp', 'lp', 'ltd', 'limited', 'co', 'corp', 'corporation', 'company', 'plc', 'gmbh', 'pc', 'pty', 'ag', 'bv', 'sa']);
const FUZZY_THRESHOLD = 0.88;
const CANDIDATE_LIMIT = 500;

/** Lower-cased words without accents or punctuation, without a leading "the" or trailing company suffixes. */
function normalizeName(v: unknown): string {
  if (typeof v !== 'string') return '';
  const raw = v.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  // Runs of single letters ("l l c" from L.L.C.) become one word.
  const words: string[] = [];
  let letters = false; // the last word is a run of single letters
  for (const w of raw.split(' ').filter(Boolean)) {
    const single = w.length === 1 && w >= 'a' && w <= 'z';
    if (single && letters) words[words.length - 1] += w;
    else { words.push(w); letters = single; }
  }
  while (words.length > 1 && SUFFIXES.has(words[words.length - 1]!)) words.pop();
  if (words.length > 1 && words[0] === 'the') words.shift();
  return words.join(' ');
}

function jaro(a: string, b: string): number {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const range = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const am = new Array<boolean>(a.length).fill(false);
  const bm = new Array<boolean>(b.length).fill(false);
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - range); j <= Math.min(b.length - 1, i + range); j++) {
      if (!bm[j] && a[i] === b[j]) { am[i] = bm[j] = true; m++; break; }
    }
  }
  if (!m) return 0;
  let k = 0;
  let t = 0;
  for (let i = 0; i < a.length; i++) {
    if (!am[i]) continue;
    while (!bm[k]) k++;
    if (a[i] !== b[k]) t++;
    k++;
  }
  return (m / a.length + m / b.length + (m - t / 2) / m) / 3;
}

/** Jaro-Winkler similarity in [0, 1]. */
function jaroWinkler(a: string, b: string): number {
  const j = jaro(a, b);
  let p = 0;
  while (p < 4 && p < a.length && p < b.length && a[p] === b[p]) p++;
  return j + p * 0.1 * (1 - j);
}

/** A prefix tsquery (every word's first three letters) that the GIN search index answers. Null when no usable word. */
function prefixQuery(name: string): string | null {
  const words = name.split(' ').filter((w) => w.length >= 2);
  const use = words.length ? words : name.split(' ').filter(Boolean);
  return use.length ? use.map((w) => `${w.slice(0, 3)}:*`).join(' & ') : null;
}

// The exact expressions of ix_contact_search and ix_account_search, so the planner can use those indexes.
const CONTACT_TSV = sql.raw(`to_tsvector('simple', coalesce("name",'') || ' ' || coalesce("email",'') || ' ' || coalesce("title",'') || ' ' || coalesce("description",''))`);
const ACCOUNT_TSV = sql.raw(`to_tsvector('simple', coalesce("name",'') || ' ' || coalesce("website",'') || ' ' || coalesce("domain",'') || ' ' || coalesce("description",''))`);

const emailDomain = (email: unknown): string | null =>
  typeof email === 'string' && email.includes('@') ? email.trim().toLowerCase().split('@').pop() || null : null;

/** Likely duplicates of `values` among live rows, best first. Exact rules: email (Contact), domain (Account). */
export async function findDuplicates(ctx: Ctx, input: { object: 'Contact' | 'Account'; values: Row; excludeId?: string }): Promise<DuplicateCandidate[]> {
  const o = rec.obj(input.object);
  rec.assertReadable(ctx, o);
  const v = input.values;
  const where = (cond: SQL) => sql.join([sql`not "is_deleted"`, ...rec.rowScope(ctx, o), ...(input.excludeId ? [sql`"id" <> ${input.excludeId}`] : []), cond], sql` and `);
  const found = new Map<string, DuplicateCandidate>();
  const add = (c: DuplicateCandidate) => {
    const prev = found.get(c.id);
    if (!prev || c.score > prev.score) found.set(c.id, c);
  };
  const fuzzy = (name: string, candidates: { id: string; name: string }[], accept: (r: Row) => boolean = () => true) => {
    for (const r of candidates) {
      if (!accept(r)) continue;
      const score = Math.round(jaroWinkler(name, normalizeName(r.name)) * 1000) / 1000;
      if (score >= FUZZY_THRESHOLD) add({ id: r.id, name: r.name, reason: 'name+company', score });
    }
  };

  if (o.name === 'Contact') {
    const email = typeof v.Email === 'string' ? v.Email.trim().toLowerCase() : '';
    if (email) {
      for (const r of await rows<{ id: string; name: string }>(ctx.db, sql`select "id", "name" from "contact" where ${where(sql`lower("email") = ${email}`)} limit 50`)) {
        add({ id: r.id, name: r.name, reason: 'email', score: 1 });
      }
    }
    const name = normalizeName(typeof v.Name === 'string' && v.Name ? v.Name : [v.FirstName, v.LastName].filter((x) => typeof x === 'string' && x).join(' '));
    const accountId = typeof v.AccountId === 'string' && v.AccountId ? v.AccountId : null;
    const domain = emailDomain(email);
    const q = name ? prefixQuery(name) : null;
    // Same account (ix_contact_account_id) or a name prefix match (ix_contact_search); the company rule is applied below.
    const arms = [...(accountId ? [sql`"account_id" = ${accountId}`] : []), ...(q ? [sql`${CONTACT_TSV} @@ to_tsquery('simple', ${q})`] : [])];
    if (name && arms.length) {
      const cands = await rows<{ id: string; name: string; email: string | null; account_id: string | null }>(ctx.db,
        sql`select "id", "name", "email", "account_id" from "contact" where ${where(sql`(${sql.join(arms, sql` or `)})`)} limit ${CANDIDATE_LIMIT}`);
      fuzzy(name, cands, (r) => (!!accountId && r.account_id === accountId) || (!!domain && emailDomain(r.email) === domain));
    }
  } else {
    const domain = normalizeDomain(v.Domain) ?? normalizeDomain(v.Website);
    if (domain) {
      for (const r of await rows<{ id: string; name: string }>(ctx.db, sql`select "id", "name" from "account" where ${where(sql`lower("domain") = ${domain}`)} limit 50`)) {
        add({ id: r.id, name: r.name, reason: 'domain', score: 1 });
      }
    }
    const name = normalizeName(v.Name);
    const q = name ? prefixQuery(name) : null;
    if (q) {
      fuzzy(name, await rows<{ id: string; name: string }>(ctx.db,
        sql`select "id", "name" from "account" where ${where(sql`${ACCOUNT_TSV} @@ to_tsquery('simple', ${q})`)} limit ${CANDIDATE_LIMIT}`));
    }
  }
  const exact = (c: DuplicateCandidate) => (c.reason === 'name+company' ? 0 : 1);
  return [...found.values()].sort((a, b) => b.score - a.score || exact(b) - exact(a) || a.name.localeCompare(b.name));
}

// ── ImportKey ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Resolves an ImportKey to a live row the import may update, following MergedIntoId from soft-deleted rows to the
 * survivor (amendment F). Null when nothing matches.
 */
export async function resolveImportKey(ctx: Ctx, object: 'Account' | 'Contact' | 'Deal' | 'Activity', key: string): Promise<Row | null> {
  const o = rec.obj(object);
  rec.assertReadable(ctx, o);
  const k = key.trim();
  if (!k) return null;
  const merged = !!o.fields.MergedIntoId;
  // A live row wins; otherwise the most recently deleted row, preferring one that was merged away.
  const [hit] = await rows<{ id: string }>(ctx.db, sql`select "id" from ${ident(o.table)} where "import_key" = ${k}
    order by "is_deleted" asc${merged ? sql`, ("merged_into_id" is not null) desc` : sql``}, "deleted_date" desc nulls first, "id" limit 1`);
  const seen = new Set<string>();
  let id: string | null = hit?.id ?? null;
  while (id && !seen.has(id)) {
    seen.add(id);
    const r = await rec.loadRaw(ctx, o, id, { deleted: true, unscoped: true });
    if (!r) return null;
    if (!r.IsDeleted) return rec.get(ctx, o.name, id).catch((e) => { if (e instanceof OpsError && e.code === 'NOT_FOUND') return null; throw e; });
    id = merged ? (r.MergedIntoId as string | null) : null;
  }
  return null;
}

// ── Import ─────────────────────────────────────────────────────────────────────────────────────────

const MAX_ROWS = 2000;
const MAX_BYTES = 2 * 1024 * 1024;

interface Column { index: number; target: string; fd: FieldDef; custom: string | null }

/** Checks the mapping against the header and the caller's writable fields; every problem is reported at once. */
async function planColumns(ctx: Ctx, o: ObjectDef, header: string[], mapping: Record<string, string>): Promise<Column[]> {
  if (!mapping || typeof mapping !== 'object') throw invalid('A column mapping is required.');
  const desc = await rec.describeObject(ctx, o.name);
  const writable = new Set(desc.fields.filter((f) => !f.readOnly && f.name !== 'Custom').map((f) => f.name));
  const defs = desc.customFields as CustomFieldDef[];
  const problems: string[] = [];
  const columns: Column[] = [];
  const targets = new Set<string>();
  for (const [column, rawTarget] of Object.entries(mapping)) {
    const target = typeof rawTarget === 'string' ? rawTarget.trim() : '';
    if (!target) continue; // an unmapped column
    const index = header.indexOf(column.trim());
    if (index < 0) problems.push(`column "${column}" is not in the file`);
    if (targets.has(target)) problems.push(`${target} is mapped from more than one column`);
    targets.add(target);
    let fd: FieldDef | undefined;
    let custom: string | null = null;
    if (target.startsWith('Custom.') && desc.fields.some((f) => f.name === 'Custom')) {
      const d = defs.find((x) => x.apiName === target.slice('Custom.'.length));
      if (d) { fd = { kind: d.kind, values: d.kind === 'Picklist' ? d.options ?? [] : undefined }; custom = d.apiName; }
    } else if (writable.has(target)) {
      fd = o.fields[target];
    }
    if (!fd) problems.push(`"${target}" is not a ${o.label.toLowerCase()} field you can import into`);
    else if (index >= 0) columns.push({ index, target, fd, custom });
  }
  if (!problems.length && !columns.length) problems.push('no column is mapped to a field');
  if (problems.length) {
    throw invalid(`The column mapping is not valid: ${problems.join('; ')}.`,
      `Map each column to a writable ${o.name} field or Custom.<ApiName>. Call describe_object for ${o.name}.`, { problems });
  }
  return columns;
}

const fieldError = (target: string, message: string) => invalid(message, undefined, { field: target });

/** A number written by a person: optional $, thousands commas, parentheses for negatives. `scale` decimal places. */
function parseNumber(target: string, s: string, scale: number): number {
  let t = s.replace(/[\s,$]/g, '');
  let neg = false;
  if (/^\(.*\)$/.test(t)) { neg = true; t = t.slice(1, -1); }
  const m = /^([+-])?(\d+)(?:\.(\d*))?$/.exec(t);
  if (!m || (m[3] ?? '').replace(/0+$/, '').length > scale) {
    throw fieldError(target, scale ? `${target} must be a number with at most ${scale} decimal places, not "${s}".` : `${target} must be a whole number, not "${s}".`);
  }
  if (m[1] === '-') neg = !neg;
  const n = Number(m[2]! + (m[3] ?? '').padEnd(scale, '0').slice(0, scale));
  if (!Number.isSafeInteger(n)) throw fieldError(target, `${target} is too large.`);
  return neg ? -n || 0 : n;
}

/**
 * One cell as a value for its field. Cells are data and are never evaluated: text fields keep a leading = + - @ as
 * text. Numbers are read as people write them: Currency in dollars (stored as cents), Quantity in units (stored as
 * hundredths). Lookups take an Id or a name. Undefined for a blank cell (left unchanged).
 */
async function cellValue(ctx: Ctx, c: Column, raw: string): Promise<unknown> {
  const s = raw.trim();
  if (s === '') return undefined;
  switch (c.fd.kind) {
    case 'Integer': case 'Duration': return parseNumber(c.target, s, 0);
    case 'Currency': case 'Quantity': return parseNumber(c.target, s, 2);
    case 'Boolean': {
      const b = s.toLowerCase();
      if (['true', 'yes', 'y', '1'].includes(b)) return true;
      if (['false', 'no', 'n', '0'].includes(b)) return false;
      throw fieldError(c.target, `${c.target} must be true or false, not "${s}".`);
    }
    case 'Date': {
      const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
      return us ? `${us[3]}-${us[1]!.padStart(2, '0')}-${us[2]!.padStart(2, '0')}` : s;
    }
    case 'Json':
      try { return JSON.parse(s); } catch { throw fieldError(c.target, `${c.target} must be JSON.`); }
    case 'IdList': return s.split(/[\s;,]+/).filter(Boolean);
    case 'Lookup': {
      if (looksLikeId(s)) return s;
      try {
        return (await rec.resolve(ctx, c.fd.ref!, s)).Id;
      } catch (e) {
        if (e instanceof OpsError) throw new OpsError(e.code, `${c.target}: ${e.message}`, e.hint, { ...e.details, field: c.target });
        throw e;
      }
    }
    default: return s;
  }
}

/** Runs fn in a savepoint, so a row that fails leaves the rest of the import's transaction usable. */
const savepoint = <T>(ctx: Ctx, fn: (sp: Ctx) => Promise<T>): Promise<T> =>
  ctx.db.transaction((sp) => fn({ ...ctx, db: sp as unknown as Db, inTx: true }));

type Outcome = { kind: 'created' | 'updated' | 'skipped'; id?: string; matched: boolean; dup?: ImportReport['duplicates'][number] };

/** Imports up to 2,000 rows (2 MB) in one transaction. Dry run returns the same report and writes nothing. Needs crm.import. */
export async function importCsv(ctx: Ctx, input: { object: 'Contact' | 'Account' | 'Deal'; csv: string; mapping: Record<string, string>; onDuplicate: 'skip' | 'update' | 'create'; dryRun: boolean }): Promise<ImportReport> {
  need(ctx, 'crm.import');
  const o = rec.obj(input.object);
  if (!['Contact', 'Account', 'Deal'].includes(o.name)) {
    throw invalid(`${o.plural} cannot be imported from a CSV file.`, 'Import Contact, Account or Deal. Activities are not imported in this release.');
  }
  if (o.write) need(ctx, o.write, `change ${o.plural.toLowerCase()}`);
  if (!['skip', 'update', 'create'].includes(input.onDuplicate)) throw invalid('onDuplicate must be skip, update or create.');
  if (typeof input.csv !== 'string' || Buffer.byteLength(input.csv, 'utf8') > MAX_BYTES) {
    throw invalid('The file is larger than 2 MB.', 'Split it into smaller files and import each.');
  }
  const table = parseCsv(input.csv);
  const header = (table[0] ?? []).map((h) => h.trim());
  if (!header.some(Boolean)) throw invalid('The file has no header row.', 'The first row must name the columns.');
  const data = table.slice(1).map((cells, i) => ({ row: i + 2, cells })).filter((r) => r.cells.some((c) => c.trim() !== ''));
  if (data.length > MAX_ROWS) throw invalid(`The file has ${data.length} rows; an import takes at most ${MAX_ROWS}.`, 'Split it into smaller files and import each.');
  const columns = await planColumns(ctx, o, header, input.mapping);
  const object = o.name as 'Contact' | 'Account' | 'Deal';

  const one = async (tx: Ctx, cells: string[], row: number): Promise<Outcome> => {
    const values: Row = {};
    const custom: Row = {};
    for (const c of columns) {
      const v = await cellValue(tx, c, cells[c.index] ?? '');
      if (v === undefined) continue;
      if (c.custom) custom[c.custom] = v;
      else values[c.target] = v;
    }
    if (Object.keys(custom).length) values.Custom = custom;

    let match: { id: string; reason: ImportReport['duplicates'][number]['reason'] } | null = null;
    if (typeof values.ImportKey === 'string' && values.ImportKey.trim()) {
      const hit = await resolveImportKey(tx, object, values.ImportKey);
      if (hit) match = { id: hit.Id as string, reason: 'importKey' };
    }
    if (!match && (object === 'Contact' || object === 'Account')) {
      const [best] = await findDuplicates(tx, { object, values });
      if (best) match = { id: best.id, reason: best.reason };
    }
    if (!match) return { kind: 'created', id: (await rec.create(tx, object, values)).Id as string, matched: false };
    const dup = { row, matchId: match.id, reason: match.reason };
    const byKey = match.reason === 'importKey';
    // An ImportKey names the record itself, so it is never created twice; other duplicates may be created on request.
    if (input.onDuplicate === 'create' && !byKey) return { kind: 'created', id: (await rec.create(tx, object, values)).Id as string, matched: false, dup };
    // A fuzzy name match is only a hint, so it never overwrites a record: it is skipped and reported. Email, domain and ImportKey matches may update.
    if (input.onDuplicate === 'skip' || match.reason === 'name+company') return { kind: 'skipped', matched: byKey, dup };
    const prev = await rec.get(tx, object, match.id);
    const patch: Row = { ...values };
    if (prev.ImportKey != null) delete patch.ImportKey; // a survivor keeps its own key; the victim's still resolves to it
    for (const [k, fd] of Object.entries(o.fields)) if (fd.immutable && k in patch && patch[k] === prev[k]) delete patch[k];
    await rec.update(tx, object, match.id, patch);
    return { kind: 'updated', id: match.id, matched: true, dup };
  };

  const run = async (tx: Ctx): Promise<ImportReport> => {
    const report: ImportReport = {
      object, dryRun: input.dryRun, rows: data.length, created: 0, updated: 0, skipped: 0, matchedExisting: 0,
      errors: [], duplicates: [], ids: { created: [], updated: [] },
    };
    for (const r of data) {
      let out: Outcome;
      try {
        out = await savepoint(tx, (sp) => one(sp, r.cells, r.row));
      } catch (e) {
        if (!(e instanceof OpsError)) throw e;
        report.errors.push({ row: r.row, field: errorField(e, o, columns), message: e.message });
        continue;
      }
      if (out.dup) report.duplicates.push(out.dup);
      if (out.matched) report.matchedExisting++;
      if (out.kind === 'created') { report.created++; report.ids.created.push(out.id!); }
      else if (out.kind === 'updated') { report.updated++; report.ids.updated.push(out.id!); }
      else report.skipped++;
    }
    await rec.audit(tx, 'Import', o, newId('imp', tx.now.getTime()), `CSV import of ${o.plural.toLowerCase()}`, null, {
      rows: report.rows, created: report.created, updated: report.updated, skipped: report.skipped,
      matchedExisting: report.matchedExisting, errors: report.errors.length, onDuplicate: input.onDuplicate,
    });
    return report;
  };
  return input.dryRun ? dryRun(ctx, run) : withTx(ctx, run);
}

/** The mapped field a row error is about, written as the mapping names it (`Custom.X` for custom fields). */
function errorField(e: OpsError, o: ObjectDef, columns: Column[]): string | undefined {
  const d = e.details ?? {};
  const f = typeof d.field === 'string' ? d.field : Array.isArray(d.missing) && typeof d.missing[0] === 'string' ? d.missing[0] : undefined;
  if (!f) return undefined;
  if (!o.fields[f] && columns.some((c) => c.custom === f)) return `Custom.${f}`;
  return f;
}

// ── Merge ──────────────────────────────────────────────────────────────────────────────────────────

interface Reference { object: ObjectDef; field: string; target: boolean }

/**
 * Every registry place a row can point at `name`: Lookup fields (computed ones last, so hooks that derive them see
 * their sources moved first) and TargetType/TargetId pairs. MergedIntoId is skipped: only deleted rows carry it.
 * Custom fields cannot hold a lookup (CUSTOM_FIELD_KINDS has no Lookup kind), so they never point at a record.
 */
function referencesTo(name: string): Reference[] {
  const plain: Reference[] = [];
  const derived: Reference[] = [];
  const targets: Reference[] = [];
  for (const o of OBJECT_LIST) {
    if (o.ledger || o.internal || o.appendOnly) continue;
    for (const [field, fd] of Object.entries(o.fields)) {
      if (fd.kind !== 'Lookup' || fd.ref !== name || fd.system || field === 'MergedIntoId') continue;
      (fd.computed ? derived : plain).push({ object: o, field, target: false });
    }
    const tt = o.fields.TargetType;
    if (tt && o.fields.TargetId && (!tt.values || tt.values.includes(name))) targets.push({ object: o, field: 'TargetId', target: true });
  }
  return [...plain, ...targets, ...derived];
}

/** True when moving `child` to the survivor would break one of its object's unique keys (a live row already has it). */
async function collides(ctx: Ctx, o: ObjectDef, field: string, child: Row, survivorId: string): Promise<boolean> {
  for (const u of o.uniques ?? []) {
    if (!u.includes(field)) continue;
    if (u.some((f) => f !== field && child[f] == null)) continue; // a null never collides
    const conds = u.map((f) => sql`${ident(col(f))} = ${rec.param(o.fields[f]!, f === field ? survivorId : child[f])}`);
    const [hit] = await rows(ctx.db, sql`select 1 from ${ident(o.table)} where ${sql.join(conds, sql` and `)} and not "is_deleted" and "id" <> ${child.Id} limit 1`);
    if (hit) return true;
  }
  return false;
}

/** The writable fields `take` may name: visible, not computed, not secret, plus Custom.X for active definitions. */
async function takePatch(ctx: Ctx, o: ObjectDef, take: Record<string, string>, victim: Row): Promise<Row> {
  const desc = await rec.describeObject(ctx, o.name);
  const writable = new Set(desc.fields.filter((f) => !f.readOnly && f.name !== 'Custom').map((f) => f.name));
  const defs = desc.customFields as CustomFieldDef[];
  const patch: Row = {};
  const custom: Row = {};
  const bad: string[] = [];
  for (const [k, side] of Object.entries(take)) {
    const isCustom = k.startsWith('Custom.') && defs.some((d) => d.apiName === k.slice('Custom.'.length));
    if ((!isCustom && !writable.has(k)) || (side !== 'survivor' && side !== 'victim')) { bad.push(k); continue; }
    if (side === 'survivor') continue;
    if (isCustom) custom[k.slice('Custom.'.length)] = (victim.Custom as Row | null)?.[k.slice('Custom.'.length)] ?? null;
    else patch[k] = victim[k] ?? null;
  }
  if (bad.length) {
    throw invalid(`These cannot be taken in a merge: ${bad.join(', ')}.`, `Name writable ${o.name} fields (or Custom.<ApiName>) with "survivor" or "victim".`, { fields: bad });
  }
  if (Object.keys(custom).length) patch.Custom = custom;
  return patch;
}

/**
 * Merges victim into survivor: re-points every child through the record service (hooks, guards and close locks run;
 * a refused child rolls everything back), copies `take` fields, sets the victim's MergedIntoId and soft-deletes it,
 * one Merge audit row. Needs crm.merge.
 */
export async function mergeRecords(ctx: Ctx, input: { object: 'Contact' | 'Account'; survivor: string; victim: string; take?: Record<string, 'survivor' | 'victim'> }): Promise<{ survivor: Row; repointed: Record<string, number> }> {
  need(ctx, 'crm.merge');
  const o = rec.obj(input.object);
  if (o.name !== 'Contact' && o.name !== 'Account') throw invalid('Only contacts and accounts can be merged.');
  if (o.write) need(ctx, o.write, `change ${o.plural.toLowerCase()}`);
  if (!input.survivor || !input.victim || input.survivor === input.victim) {
    throw invalid('A merge needs two different records.', 'Pick the record to keep and the duplicate to merge into it.');
  }
  return withTx(ctx, async (tx) => {
    // Both live and readable by the caller, or NOT_FOUND.
    const survivor = await rec.get(tx, o.name, input.survivor);
    const victim = await rec.get(tx, o.name, input.victim);
    const patch = await takePatch(tx, o, input.take ?? {}, victim);
    const s = survivor.Id as string;
    const v = victim.Id as string;
    const repointed: Record<string, number> = {};
    const bump = (k: string) => { repointed[k] = (repointed[k] ?? 0) + 1; };

    for (const ref of referencesTo(o.name)) {
      const t = ref.object;
      const where = ref.target ? sql`"target_type" = ${o.name} and "target_id" = ${v}` : sql`${ident(col(ref.field))} = ${v}`;
      const ids = await rows<{ id: string }>(tx.db, sql`select "id" from ${ident(t.table)} where ${where} and not "is_deleted" and "id" <> ${v} order by "id"`);
      const key = ref.target ? t.name : `${t.name}.${ref.field}`;
      for (const { id } of ids) {
        const child = (await rec.loadRaw(tx, t, id, { unscoped: true }))!;
        try {
          if (!ref.target && t.name === o.name && id === s) {
            await rec.update(tx, t.name, id, { [ref.field]: null }, sys); // the survivor would point at itself
            bump(key);
          } else if (await collides(tx, t, ref.field, child, s)) {
            await rec.remove(tx, t.name, id, sys); // the survivor already has this link
            bump(`${key} (duplicate removed)`);
          } else {
            await rec.update(tx, t.name, id, { [ref.field]: s }, sys);
            bump(key);
          }
        } catch (e) {
          if (!(e instanceof OpsError)) throw e;
          throw new OpsError(e.code, `The merge was stopped and nothing changed: ${t.label.toLowerCase()} "${String(child.Name)}" (${id}) could not be moved. ${e.message}`,
            e.hint, { ...e.details, child: { object: t.name, id, name: child.Name } });
        }
      }
    }

    await rec.update(tx, o.name, v, { MergedIntoId: s }, sys);
    await rec.remove(tx, o.name, v, sys);
    if (Object.keys(patch).length) await rec.update(tx, o.name, s, patch, sys);
    await rec.audit(tx, 'Merge', o, s, survivor.Name as string, { VictimId: v, VictimName: victim.Name },
      { SurvivorId: s, VictimId: v, Repointed: repointed, Taken: Object.keys(input.take ?? {}).filter((k) => input.take![k] === 'victim') });
    return { survivor: await rec.get(tx, o.name, s), repointed };
  });
}
