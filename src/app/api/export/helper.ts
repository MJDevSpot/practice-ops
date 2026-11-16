import { screenCtx } from '@/auth/session';
import { errorResponse } from '@/platform/collab/http';
import { database, OpsError, rateLimit } from '@/services';

type Ctx = Awaited<ReturnType<typeof screenCtx>>;

/** Runs one CSV export: signed-in caller, at most 30 exports a minute, text/csv download with no caching, standard error envelope. */
export async function csvRoute(route: string, run: (ctx: Ctx) => Promise<{ filename: string; csv: string }>): Promise<Response> {
  try {
    const ctx = await screenCtx();
    const { db } = await database();
    // Fail open: a broken limiter is logged, and the signed-in caller's export still runs.
    const r = await rateLimit.hit(db, `export:${ctx.actor.userId}`, 30, 60).catch((e) => { console.error('[export rate-limit]', e); return null; });
    if (r && !r.allowed) throw new OpsError('RATE_LIMITED', 'Too many exports in the last minute.', 'Wait a minute and try again.');
    const { filename, csv } = await run(ctx);
    return new Response(csv, {
      headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${filename}"`, 'cache-control': 'no-store' },
    });
  } catch (e) {
    return errorResponse(e, route);
  }
}

/** A required query parameter, or a plain-English VALIDATION error naming it. */
export function param(req: Request, name: string, example: string): string {
  const v = new URL(req.url).searchParams.get(name);
  if (!v) throw new OpsError('VALIDATION', `The ${name} is missing.`, `Add ?${name}=${example} to the address.`);
  return v;
}
