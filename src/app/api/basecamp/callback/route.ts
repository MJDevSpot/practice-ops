import { screenCtx } from '@/auth/session';
import { basecamp } from '@/services';

export const dynamic = 'force-dynamic';

/** Basecamp's OAuth redirect: stores the read-only sign-in for the signed-in user, then redirects to /settings. */
export function GET(req: Request) {
  return basecamp.callbackResponse(req, screenCtx);
}
