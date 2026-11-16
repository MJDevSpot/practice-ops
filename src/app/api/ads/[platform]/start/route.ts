import { screenCtx } from '@/auth/session';
import { startResponse } from '@/marketing/ads';

export const dynamic = 'force-dynamic';

/** Sends the signed-in user (needs ads.connect) to the ad platform's consent screen (302), or a JSON error. */
export async function GET(req: Request, { params }: { params: Promise<{ platform: string }> }) {
  const { platform } = await params;
  return startResponse(req, platform, screenCtx);
}
