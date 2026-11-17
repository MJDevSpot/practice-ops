/**
 * The ledger lane (package 0.2): high-volume, append-only facts such as webhook deliveries and, later, email events.
 * Ledger objects (`ledger: true`) carry only Id and CreatedDate as system fields. They are never written through
 * the record verbs, are not audited per row and fire no write listeners. Reads go through records.query/get.
 */
import { sql } from 'drizzle-orm';
import type { Row } from '../db/client';
import { withTx, type Ctx } from './context';
import { invalid, OpsError } from './errors';
import { col } from './fields';
import { newId } from './ids';
import { OBJECTS } from './objects';
import { coerce, param } from './records';

/** Rows per INSERT statement. */
export const LEDGER_CHUNK = 500;

/**
 * Appends rows to a ledger object in chunked multi-row INSERTs on ctx.db (so it joins the caller's transaction).
 * Validates each value with records.coerce and the required flags; assigns Id (object prefix) and CreatedDate (ctx.now).
 * Callers are services that have done their own permission checks; nothing here checks grants.
 * Throws VALIDATION for an unknown field, a missing required field or a bad value; UNSUPPORTED for a non-ledger object.
 * Returns the new Ids in input order.
 */
export async function append(ctx: Ctx, objectName: string, rows: Row[]): Promise<string[]> {
  const o = OBJECTS[objectName];
  if (!o || !o.ledger) {
    throw new OpsError('UNSUPPORTED', `${objectName} is not a ledger object.`, 'Use the record verbs for ordinary objects.');
  }
  if (rows.length === 0) return [];
  const names = Object.keys(o.fields).filter((n) => n !== 'Id' && n !== 'CreatedDate');
  const now = ctx.now.toISOString();

  // Validate every row before writing anything.
  const prepared = rows.map((input) => {
    for (const k of Object.keys(input)) {
      if (input[k] === undefined) continue;
      if (!o.fields[k] || k === 'Id' || k === 'CreatedDate') {
        throw invalid(`${o.name} has no writable field "${k}".`, `Call describe_object for ${o.name}.`);
      }
    }
    const values: Row = {};
    for (const n of names) values[n] = coerce(o, n, o.fields[n]!, input[n]);
    const missing = names.filter((n) => o.fields[n]!.required && values[n] == null);
    if (missing.length) throw invalid(`${o.label} is missing ${missing.join(', ')}.`, 'Supply the required fields and try again.', { missing });
    values.Id = newId(o.prefix);
    values.CreatedDate = now;
    return values;
  });

  const all = ['Id', 'CreatedDate', ...names];
  const colList = sql.raw(all.map((n) => `"${col(n)}"`).join(', '));
  return withTx(ctx, async (tx) => {
    for (let i = 0; i < prepared.length; i += LEDGER_CHUNK) {
      const chunk = prepared.slice(i, i + LEDGER_CHUNK);
      const tuples = chunk.map((v) => sql`(${sql.join(all.map((n) => param(o.fields[n]!, v[n])), sql`, `)})`);
      try {
        await tx.db.execute(sql`insert into ${sql.raw(`"${o.table}"`)} (${colList}) values ${sql.join(tuples, sql`, `)}`);
      } catch (e) {
        const err = e as { code?: string; cause?: { code?: string; message?: string }; message?: string };
        const code = err.code ?? err.cause?.code;
        if (code === '23503' || code === '23502' || code === '23514') {
          throw invalid(`The database rejected these ${o.plural.toLowerCase()}: ${err.cause?.message ?? err.message ?? ''}`);
        }
        throw e;
      }
    }
    return prepared.map((v) => v.Id as string);
  });
}

function mutableLedger(objectName: string) {
  const o = OBJECTS[objectName];
  if (!o || !o.ledger) throw new OpsError('UNSUPPORTED', `${objectName} is not a ledger object.`, 'Use the record verbs for ordinary objects.');
  if (o.appendOnly) throw new OpsError('UNSUPPORTED', `${o.label} rows are append-only and cannot be changed.`, 'Append a new row instead.');
  return o;
}

function patchValues(o: NonNullable<(typeof OBJECTS)[string]>, patch: Row): [string, unknown][] {
  const out: [string, unknown][] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (!o.fields[k] || k === 'Id' || k === 'CreatedDate') throw invalid(`${o.name} has no writable field "${k}".`, `Call describe_object for ${o.name}.`);
    const value = coerce(o, k, o.fields[k]!, v);
    if (o.fields[k]!.required && value == null) throw invalid(`${o.label} needs ${k}.`);
    out.push([k, value]);
  }
  return out;
}

/**
 * Updates ledger rows by Id (Phase 2). Only for ledger objects that are not `appendOnly`; refuses registry objects.
 * Values are validated with records.coerce. No per-row audit, no write listeners; callers have checked permissions and
 * write any summary audit themselves. Runs on ctx.db, so it joins the caller's transaction. Returns rows changed.
 */
export async function update(ctx: Ctx, objectName: string, ids: string[], patch: Row): Promise<number> {
  const o = mutableLedger(objectName);
  const sets = patchValues(o, patch);
  if (ids.length === 0 || sets.length === 0) return 0;
  const assign = sql.join(sets.map(([k, v]) => sql`${sql.raw(`"${col(k)}"`)} = ${param(o.fields[k]!, v)}`), sql`, `);
  let n = 0;
  for (let i = 0; i < ids.length; i += LEDGER_CHUNK) {
    const chunk = ids.slice(i, i + LEDGER_CHUNK);
    const res = (await ctx.db.execute(sql`update ${sql.raw(`"${o.table}"`)} set ${assign} where "id" in (${sql.join(chunk.map((id) => sql`${id}`), sql`, `)})`)) as unknown as { rowCount?: number; affectedRows?: number };
    n += res.rowCount ?? res.affectedRows ?? 0;
  }
  return n;
}

/** Ledger objects whose rows a service may delete (a fixed allow-list; Phase 7: a member added to a campaign by hand). */
export const REMOVABLE_LEDGERS: ReadonlySet<string> = new Set(['CampaignMember']);

/**
 * Deletes ledger rows by Id, for the objects in REMOVABLE_LEDGERS only. The caller checks permission, re-checks in its
 * transaction that each row may go, and writes one audit event on the parent record. Returns the number deleted.
 */
export async function remove(ctx: Ctx, objectName: string, ids: string[]): Promise<number> {
  const o = mutableLedger(objectName);
  if (!REMOVABLE_LEDGERS.has(objectName)) throw new OpsError('UNSUPPORTED', `${o.label} rows cannot be deleted.`, 'Update the row instead.');
  let n = 0;
  for (let i = 0; i < ids.length; i += LEDGER_CHUNK) {
    const chunk = ids.slice(i, i + LEDGER_CHUNK);
    const res = (await ctx.db.execute(sql`delete from ${sql.raw(`"${o.table}"`)} where "id" in (${sql.join(chunk.map((id) => sql`${id}`), sql`, `)})`)) as unknown as { rowCount?: number; affectedRows?: number };
    n += res.rowCount ?? res.affectedRows ?? 0;
  }
  return n;
}

/**
 * Partial unique indexes an upsert may target, by object (a fixed allow-list, never caller text). The conflict target and
 * its predicate must match the index in the migration exactly, or Postgres rejects `on conflict`.
 */
export const PARTIAL_CONFLICTS: Record<string, { key: string[]; target: string; where: string }> = {
  Suppression: { key: ['EmailAddress'], target: 'lower("email_address")', where: '"lifted_at" is null' },
  SegmentMember: { key: ['SegmentId', 'ContactId'], target: '"segment_id", "contact_id"', where: '"exited_at" is null' },
  Enrollment: { key: ['ContactId', 'Kind'], target: '"contact_id", "kind"', where: `"status" in ('Active', 'Paused')` },
};

/**
 * Inserts ledger rows, or on a conflict over `conflictKey` (which must match a unique index, e.g. ['SendingDomainId',
 * 'Day']) updates the `updateFields` of the existing row (none: leave it, as "insert if absent"). Same rules as `update`.
 * `opts.partial`: target the object's partial unique index from PARTIAL_CONFLICTS (conflictKey must equal its key).
 * Returns the Ids of inserted or updated rows, in input order where a row was written.
 */
export async function upsert(ctx: Ctx, objectName: string, rows: Row[], conflictKey: string[], updateFields: string[] = [], opts: { partial?: boolean } = {}): Promise<string[]> {
  const o = mutableLedger(objectName);
  const partial = opts.partial ? PARTIAL_CONFLICTS[o.name] : undefined;
  if (opts.partial && (!partial || partial.key.join() !== conflictKey.join())) {
    throw new OpsError('UNSUPPORTED', `${o.label} has no partial unique index on ${conflictKey.join(', ')}.`, 'Use a key listed in ledger.PARTIAL_CONFLICTS.');
  }
  if (rows.length === 0) return [];
  for (const k of [...conflictKey, ...updateFields]) if (!o.fields[k]) throw invalid(`${o.name} has no field "${k}".`);
  const names = Object.keys(o.fields).filter((n) => n !== 'Id' && n !== 'CreatedDate');
  const now = ctx.now.toISOString();
  const prepared = rows.map((input) => {
    patchValues(o, input);
    const values: Row = {};
    for (const n of names) values[n] = coerce(o, n, o.fields[n]!, input[n]);
    const missing = names.filter((n) => o.fields[n]!.required && values[n] == null);
    if (missing.length) throw invalid(`${o.label} is missing ${missing.join(', ')}.`, 'Supply the required fields and try again.', { missing });
    values.Id = newId(o.prefix);
    values.CreatedDate = now;
    return values;
  });
  const all = ['Id', 'CreatedDate', ...names];
  const colList = sql.raw(all.map((n) => `"${col(n)}"`).join(', '));
  const target = sql.raw(partial ? `${partial.target}) where (${partial.where}` : conflictKey.map((k) => `"${col(k)}"`).join(', '));
  const action = updateFields.length
    ? sql`do update set ${sql.raw(updateFields.map((k) => `"${col(k)}" = excluded."${col(k)}"`).join(', '))}`
    : sql`do nothing`;
  return withTx(ctx, async (tx) => {
    const ids: string[] = [];
    for (let i = 0; i < prepared.length; i += LEDGER_CHUNK) {
      const chunk = prepared.slice(i, i + LEDGER_CHUNK);
      const tuples = chunk.map((v) => sql`(${sql.join(all.map((n) => param(o.fields[n]!, v[n])), sql`, `)})`);
      const res = (await tx.db.execute(sql`insert into ${sql.raw(`"${o.table}"`)} (${colList}) values ${sql.join(tuples, sql`, `)} on conflict (${target}) ${action} returning "id"`)) as unknown as { rows: { id: string }[] };
      ids.push(...res.rows.map((r) => r.id));
    }
    return ids;
  });
}
