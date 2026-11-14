import { mcpCtx } from '@/auth/session';
import { handleMcp } from '@/mcp/server';

export const dynamic = 'force-dynamic';

export async function POST(req: Request): Promise<Response> {
  const ctx = await mcpCtx(req);
  return ctx instanceof Response ? ctx : handleMcp(ctx, req);
}

// Stateless server: there is no stream to open and no session to end.
const notAllowed = () => Response.json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. POST JSON-RPC to this endpoint.' }, id: null }, { status: 405, headers: { Allow: 'POST' } });
export const GET = notAllowed;
export const DELETE = notAllowed;
