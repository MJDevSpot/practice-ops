import { screenCtx } from '@/auth/session';
import { callbackResponse } from '@/integrations/mailbox';

export const dynamic = 'force-dynamic';

/** Google's OAuth redirect: finishes the connection for the signed-in user, then redirects to /settings. */
export function GET(req: Request) {
  return callbackResponse(req, screenCtx);
}
