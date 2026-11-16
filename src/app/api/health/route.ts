import { sql } from 'drizzle-orm';
import { databasePolicy } from '@/db/policy';
import { database, unappliedMigrations } from '@/services';

export const dynamic = 'force-dynamic';

const noStore = { 'cache-control': 'no-store' };

/**
 * Uptime check: proves the function runs and the database answers. Reveals nothing else.
 * `?deep=1` also proves every migration the code ships is recorded as applied, and answers only
 * `{ ok, database, migrations }` booleans: no versions, names or error text.
 */
export async function GET(req: Request) {
  const policy = databasePolicy();
  const deep = new URL(req.url).searchParams.get('deep') === '1';
  if (deep) return deepCheck(policy.allowed);
  if (!policy.allowed) return Response.json({ ok: false, reason: policy.reason }, { status: 503 });
  try {
    const { db } = await database();
    await db.execute(sql`select 1`);
    return Response.json({ ok: true });
  } catch (e) {
    console.error('[health]', e);
    return Response.json({ ok: false }, { status: 503 });
  }
}

// The deep check is public, so its answer is remembered for a short while: a loop on it cannot keep the database busy.
const DEEP_TTL_MS = 20_000;
let lastDeep: { at: number; database: boolean; migrations: boolean } | null = null;

async function deepCheck(allowed: boolean): Promise<Response> {
  let databaseOk = false, migrations = false;
  if (allowed && lastDeep && Date.now() - lastDeep.at < DEEP_TTL_MS) {
    ({ database: databaseOk, migrations } = lastDeep);
  } else if (allowed) {
    try {
      const { db } = await database();
      await db.execute(sql`select 1`);
      databaseOk = true;
      migrations = (await unappliedMigrations(db)).length === 0;
    } catch (e) {
      console.error('[health deep]', e);
    }
    lastDeep = { at: Date.now(), database: databaseOk, migrations };
  }
  const ok = databaseOk && migrations;
  return Response.json({ ok, database: databaseOk, migrations }, { status: ok ? 200 : 503, headers: noStore });
}
