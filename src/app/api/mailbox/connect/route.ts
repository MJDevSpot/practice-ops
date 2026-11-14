import { screenCtx } from '@/auth/session';
import { connectResponse } from '@/integrations/mailbox';

export const dynamic = 'force-dynamic';

/** Sends the signed-in user to Google's consent screen (302), or 503 when the mailbox feature is not configured. */
export function GET(req: Request) {
  return connectResponse(req, screenCtx);
}
