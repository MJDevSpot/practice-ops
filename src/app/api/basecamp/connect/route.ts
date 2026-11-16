import { screenCtx } from '@/auth/session';
import { basecamp } from '@/services';

export const dynamic = 'force-dynamic';

/** Sends the signed-in user to Basecamp's consent page (302), or 503 when Basecamp sync is not configured. */
export function GET(req: Request) {
  return basecamp.connectResponse(req, screenCtx);
}
