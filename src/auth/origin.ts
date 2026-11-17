/** Cross-site refusal for cookie-authenticated route handlers (package 6.SF1, SR-12). Server actions get Next's own Origin check. */
import { OpsError } from '../platform/errors';

const originOf = (url: string | undefined): string | null => {
  try { return url ? new URL(url).origin : null; } catch { return null; }
};

/**
 * Throws PERMISSION_DENIED unless the browser marks the request as this app's own: the Origin header equals the request's
 * origin or OPS_BASE_URL's; with no Origin header, Sec-Fetch-Site must not say cross-site or same-site (a sibling
 * subdomain). With `json`, also refuses a body that is not application/json, which a plain HTML form cannot send.
 */
export function assertSameOrigin(req: Request, opts: { json?: boolean } = {}): void {
  const origin = req.headers.get('origin');
  const allowed = [originOf(req.url), originOf(process.env.OPS_BASE_URL)].filter((o): o is string => !!o);
  const site = req.headers.get('sec-fetch-site');
  const ok = origin ? allowed.includes(origin) : site !== 'cross-site' && site !== 'same-site';
  if (!ok) throw new OpsError('PERMISSION_DENIED', 'This request did not come from Practice Ops.', 'Open Practice Ops and try again from there.');
  if (opts.json && !/^application\/json\b/i.test((req.headers.get('content-type') ?? '').trim())) {
    throw new OpsError('VALIDATION', 'Send the import as JSON (content-type application/json).', 'Use the import screen in Practice Ops.');
  }
}
