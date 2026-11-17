/** Prints column names and indexes of the tables the load test seeds (schema only, no rows). */
import { sql } from 'drizzle-orm';
import '../../src/services';
import { migrate, openPglite, rows } from '../../src/db/client';

const tables = process.argv.slice(2);
const h = await openPglite();
await migrate(h);
for (const t of tables) {
  const cols = await rows<{ c: string; t: string; n: string; d: string | null }>(h.db, sql`select column_name c, data_type t, is_nullable n, column_default d from information_schema.columns where table_name = ${t} order by ordinal_position`);
  console.log(`== ${t}: ${cols.map((c) => `${c.c}:${c.t}${c.n === 'NO' ? '!' : ''}${c.d ? '=' + c.d.slice(0, 30) : ''}`).join(', ')}`);
  const ix = await rows<{ d: string }>(h.db, sql`select indexdef d from pg_indexes where tablename = ${t}`);
  for (const i of ix) console.log(`   ${i.d}`);
  const tr = await rows<{ d: string }>(h.db, sql`select tgname d from pg_trigger where tgrelid = ${t}::regclass and not tgisinternal`);
  if (tr.length) console.log(`   triggers: ${tr.map((x) => x.d).join(', ')}`);
}
await h.close();
