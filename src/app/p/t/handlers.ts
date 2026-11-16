/** Tracking script and collect endpoint (package 3.3). Wrapped by publicRoute in s.js/route.ts and c/route.ts. */
import { trackingSettingsRow } from '../../../marketing/setup';
import { allowedOrigin, collect, trackingScript } from '../../../marketing/tracking';
import { systemCtx } from '../../../platform/jobs';
import { OpsError } from '../../../platform/errors';
import type { PublicHandler } from '../../../public/route';

const BODY_MAX = 64 * 1024;
const OFF = 'window.ops=function(){};';

/** GET /p/t/s.js: the script, cached a day at the edge (a no-op script, cached briefly, while tracking is off). */
export const scriptGet: PublicHandler = async (req, h) => {
  const s = await trackingSettingsRow(await systemCtx(h.db));
  const body = s.Enabled ? trackingScript(s, new URL('/p/t/c', req.url).toString()) : OFF;
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': s.Enabled ? 'public, max-age=86400, stale-while-revalidate=604800' : 'public, max-age=300',
      'x-content-type-options': 'nosniff',
    },
  });
};

const cors = (origin: string | null): Record<string, string> => (origin
  ? { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400', vary: 'Origin' }
  : { vary: 'Origin' });

/** OPTIONS /p/t/c: CORS preflight, allowed only for AllowedHosts. */
export const collectOptions: PublicHandler = async (req, h) =>
  new Response(null, { status: 204, headers: cors(await allowedOrigin(h.db, req.headers.get('origin'))) });

/** POST /p/t/c: records the script's events; CORS headers only for AllowedHosts. */
export const collectPost: PublicHandler = async (req, h) => {
  const origin = req.headers.get('origin') ?? '';
  const text = await req.text();
  if (text.length > BODY_MAX) throw new OpsError('VALIDATION', 'The tracking payload is too large.');
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new OpsError('VALIDATION', 'The tracking payload is not valid.');
  }
  const out = await collect(h.db, body, { userAgent: req.headers.get('user-agent') ?? '', ip: h.ip, origin, now: h.now });
  return Response.json({ ok: true, data: out }, { headers: { ...cors(await allowedOrigin(h.db, origin)), 'cache-control': 'no-store' } });
};
