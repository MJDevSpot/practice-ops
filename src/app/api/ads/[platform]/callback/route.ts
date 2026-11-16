import { screenCtx } from '@/auth/session';
import { callbackResponse } from '@/marketing/ads';

export const dynamic = 'force-dynamic';

/** The ad platform's OAuth redirect: connects the account (or parks several for a choice), then redirects to the Ads screen. */
export async function GET(req: Request, { params }: { params: Promise<{ platform: string }> }) {
  const { platform } = await params;
  return callbackResponse(req, platform, screenCtx);
}
