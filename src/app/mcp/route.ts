import { mcpCtx } from '@/auth/session';
import { handleMcp } from '@/mcp/server';
import { rateLimit } from '@/services';

export const dynamic = 'force-dynamic';

/** Calls one signed-in user may make to the staff MCP endpoint per minute, across all of their agents. */
const MCP_PER_MINUTE = 120;

export async function POST(req: Request): Promise<Response> {
  const ctx = await mcpCtx(req);
  if (ctx instanceof Response) return ctx;
  // The limiter protects the endpoint; it must not be able to take it down. If the limiter itself fails, let the
  // already-authenticated call through and log it.
  const r = await rateLimit.hit(ctx.db, `mcp:${ctx.actor.userId}`, MCP_PER_MINUTE, 60).catch((e) => { console.error('[mcp rate-limit]', e); return null; });
  if (r && !r.allowed) {
    const wait = Math.max(1, Math.ceil((r.resetAt.getTime() - Date.now()) / 1000));
    return Response.json({ jsonrpc: '2.0', error: { code: -32029, message: `Too many requests. Wait ${wait} seconds and try again.` }, id: null },
      { status: 429, headers: { 'Retry-After': String(wait) } });
  }
  return handleMcp(ctx, req);
}

// Stateless server: there is no stream to open and no session to end.
const notAllowed = () => Response.json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. POST JSON-RPC to this endpoint.' }, id: null }, { status: 405, headers: { Allow: 'POST' } });
export const GET = notAllowed;
export const DELETE = notAllowed;
