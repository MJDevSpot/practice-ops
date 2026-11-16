/** Amazon SNS endpoint for SES event publishing (package 2.W). Wrapped by publicRoute in route.ts. */
import { ingestSesWebhook } from '../../../../marketing/events';
import { invalid } from '../../../../platform/errors';
import type { PublicHandler } from '../../../../public/route';

const MAX_BYTES = 300_000;

/** POST: verifies the SNS signature, confirms subscriptions, records SES events once. Seams for tests only. */
export function sesPost(opts: { fetchCert?: (url: string) => Promise<string>; fetch?: typeof fetch } = {}): PublicHandler {
  return async (req, h) => {
    if (Number(req.headers.get('content-length') ?? 0) > MAX_BYTES) throw invalid('The notification body is too large.');
    const body = await req.text();
    return ingestSesWebhook(h.db, body, { ...opts, now: h.now });
  };
}
