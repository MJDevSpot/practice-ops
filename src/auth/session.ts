import 'server-only';
import { auth, clerkClient } from '@clerk/nextjs/server';
import { cookies } from 'next/headers';
import { cache } from 'react';
import { access, ctxFor, database, OpsError, type Ctx } from '../services';

/**
 * Sign-in. Production signs people in through the shared Example Co Clerk instance. Outside production, with no Clerk
 * keys, the app runs as the seeded owner (or the user named in the ops_dev_user cookie, to try a limited user).
 * There is no unauthenticated production path: without Clerk keys every request is refused.
 */
export const CLERK_ENABLED = !!process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY && !!process.env.CLERK_SECRET_KEY;
export const DEV_AUTH = process.env.NODE_ENV !== 'production' && !CLERK_ENABLED;
const OWNER_EMAIL = process.env.OPS_OWNER_EMAIL ?? 'owner@example.test';

const notInvited = () =>
  new OpsError('UNAUTHENTICATED', 'You are signed in, but you have not been added to Practice Ops.', 'Ask a user who manages users to add you with this email address.');

/**
 * Maps a Clerk identity to a Practice Ops user. The first sign-in links the Clerk Id to the user whose email matches
 * a verified Clerk email; after that the Clerk Id alone identifies them, so a later email change cannot move access.
 */
async function identityForClerk(clerkUserId: string): Promise<{ userId: string }> {
  const { db } = await database();
  const known = await access.loadActor(db, { clerkUserId });
  if (known) return { userId: known.userId };
  const client = await clerkClient();
  const user = await client.users.getUser(clerkUserId);
  const verified = user.emailAddresses.filter((e) => e.verification?.status === 'verified').map((e) => e.emailAddress);
  for (const email of verified) {
    const linked = await access.linkClerkUser(db, email, clerkUserId);
    if (linked) return { userId: linked };
  }
  throw notInvited();
}

export const screenCtx = cache(async (): Promise<Ctx> => {
  if (CLERK_ENABLED) {
    const { userId } = await auth();
    if (!userId) throw new OpsError('UNAUTHENTICATED', 'Sign in to continue.');
    return ctxFor(await identityForClerk(userId), 'Screen');
  }
  if (!DEV_AUTH) throw new Error('Clerk sign-in is not configured. Practice Ops refuses to run unauthenticated in production.');
  const email = (await cookies()).get('ops_dev_user')?.value ?? OWNER_EMAIL;
  return ctxFor({ email }, 'Screen');
});

const rpcError = (status: number, message: string, headers: Record<string, string> = {}) =>
  Response.json({ jsonrpc: '2.0', error: { code: -32001, message }, id: null }, { status, headers });

/** MCP caller identity: a Clerk OAuth access token in production; localhost only in development. */
export async function mcpCtx(req: Request): Promise<Ctx | Response> {
  const header = (name: string) => req.headers.get(name);
  const clientName = (fallback?: string | null) => header('x-mcp-client-name')?.slice(0, 80) ?? fallback ?? header('user-agent')?.split(' ')[0]?.slice(0, 80) ?? 'unknown client';
  let ctx: Ctx;
  try {
    if (CLERK_ENABLED) {
      const token = await auth({ acceptsToken: 'oauth_token' });
      if (!token.isAuthenticated || !token.userId) {
        const origin = new URL(req.url).origin;
        return rpcError(401, 'Sign in to Practice Ops to connect an agent.', { 'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` });
      }
      ctx = await ctxFor(await identityForClerk(token.userId), 'MCP', clientName(token.clientId));
    } else {
      if (!DEV_AUTH) return rpcError(401, 'Sign-in is not configured on this deployment.', { 'WWW-Authenticate': 'Bearer' });
      const host = (header('host') ?? '').split(':')[0]!;
      if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) return rpcError(403, 'The development MCP endpoint answers on localhost only.');
      const expected = process.env.OPS_MCP_TOKEN;
      if (expected && header('authorization') !== `Bearer ${expected}`) return rpcError(401, 'Missing or wrong bearer token.', { 'WWW-Authenticate': 'Bearer' });
      ctx = await ctxFor({ email: header('x-ops-dev-user') ?? OWNER_EMAIL }, 'MCP', clientName());
    }
  } catch (e) {
    if (e instanceof OpsError && e.code === 'UNAUTHENTICATED') return rpcError(403, e.message);
    throw e;
  }
  if (!ctx.actor.grants.has('agent.connect')) return rpcError(403, 'This user does not hold "Connect an AI agent through the MCP".');
  return ctx;
}
