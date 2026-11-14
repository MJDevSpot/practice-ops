/**
 * Full-text search (package 0.5): Postgres `simple` configuration, prefix matching, no extensions.
 * Objects opt in with `searchable` in the registry; migration 0101_platform_search holds one GIN expression index per
 * object, built from searchExpr(o), so the index and the query always use the identical expression.
 */
import { sql } from 'drizzle-orm';
import { rows } from '../db/client';
import type { Ctx } from './context';
import { col, type ObjectDef } from './fields';
import { assertReadable, obj, rowScope } from './records';
import { OBJECT_LIST } from './objects';

export interface SearchHit { object: string; Id: string; Name: string; rank: number }

/** The tsvector SQL for an object, e.g. to_tsvector('simple', coalesce("name",'') || ' ' || coalesce("description",'')). */
export function searchExpr(o: ObjectDef): string {
  const parts = (o.searchable ?? []).map((f) => `coalesce("${col(f)}",'')`);
  return `to_tsvector('simple', ${parts.join(" || ' ' || ")})`;
}

/** Turns user text into a safe prefix tsquery string ("acme corp" → "acme:* & corp:*"), or null when nothing is left. */
export function toPrefixQuery(q: string): string | null {
  const words = q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return words.length ? words.map((w) => `${w}:*`).join(' & ') : null;
}

/**
 * Searches every searchable object the caller can read (or only `objects`), applying the same row scope as query.
 * Objects the caller cannot read are skipped silently. Deleted rows are excluded. Results ordered by rank, then Name.
 * limit: default 20, max 100.
 */
export async function search(ctx: Ctx, q: string, opts?: { objects?: string[]; limit?: number }): Promise<{ query: string; results: SearchHit[] }> {
  const query = toPrefixQuery(q);
  if (!query) return { query: '', results: [] };
  const limit = Math.min(Math.max(Math.floor(opts?.limit ?? 20), 1), 100);
  const targets = opts?.objects ? opts.objects.map((n) => obj(n)) : OBJECT_LIST.filter((o) => !o.internal);
  const hits: SearchHit[] = [];
  for (const o of targets) {
    if (!o.searchable?.length) continue;
    try { assertReadable(ctx, o); } catch { continue; }
    const expr = sql.raw(searchExpr(o));
    const tsq = sql`to_tsquery('simple', ${query})`;
    const conds = [sql`${expr} @@ ${tsq}`, sql`not "is_deleted"`, ...rowScope(ctx, o)];
    const found = await rows<{ id: string; name: string | null; rank: number | string }>(ctx.db, sql`
      select "id", "${sql.raw(col('Name'))}" as "name", ts_rank(${expr}, ${tsq}) as "rank"
      from ${sql.raw(`"${o.table}"`)} where ${sql.join(conds, sql` and `)}
      order by "rank" desc, "name" asc limit ${limit}`);
    for (const r of found) hits.push({ object: o.name, Id: r.id, Name: r.name ?? '', rank: Number(r.rank) });
  }
  hits.sort((a, b) => b.rank - a.rank || a.Name.localeCompare(b.Name));
  return { query, results: hits.slice(0, limit) };
}
