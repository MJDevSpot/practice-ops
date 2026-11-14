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
