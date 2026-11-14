import { sql } from 'drizzle-orm';
import { databasePolicy } from '@/db/policy';
import { database } from '@/services';

export const dynamic = 'force-dynamic';

/** Uptime check: proves the function runs and the database answers. Reveals nothing else. */
export async function GET() {
  const policy = databasePolicy();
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
