import { database } from '@/services';
import { cronAuthError, tick } from '@/platform/jobs';

export const dynamic = 'force-dynamic';
// One tick runs jobs for up to 20 s (budgetMs) plus a mailbox run of up to 12 s; 60 s leaves headroom.
export const maxDuration = 60;

/** Cron entry point: runs one job-queue pass. Requires `Authorization: Bearer <CRON_SECRET>`. */
export async function GET(req: Request) {
  const denied = cronAuthError(req);
  if (denied) return denied;
  try {
    const { db } = await database();
    const data = await tick(db, { limit: 50, budgetMs: 20000 });
    return Response.json({ ok: true, data });
  } catch (e) {
    console.error('[cron/tick]', e);
    return Response.json({ ok: false, error: { code: 'INTERNAL', message: 'The job pass failed. Check the server log.', hint: 'Retry on the next tick.' } }, { status: 500 });
  }
}
