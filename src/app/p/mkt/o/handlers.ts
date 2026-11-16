/** Own open pixel (package 2.W). Wrapped by publicRoute in [token]/route.ts. */
import { recordOwnEvent } from '../../../../marketing/events';
import { OpsError } from '../../../../platform/errors';
import type { PublicHandler } from '../../../../public/route';

/** A 1x1 transparent GIF (43 bytes). */
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const HEADERS = {
  'content-type': 'image/gif', 'content-length': String(GIF.length), 'cache-control': 'no-store, no-cache, must-revalidate, max-age=0, private',
  pragma: 'no-cache', expires: '0',
};
const IGNORED = new Set(['PERMISSION_DENIED', 'NOT_FOUND', 'VALIDATION']);
const tokenFrom = (req: Request) => {
  try {
    return decodeURIComponent(new URL(req.url).pathname.split('/').filter(Boolean).pop() ?? '');
  } catch {
    return '';
  }
};

function pixel(method: 'GET' | 'HEAD'): PublicHandler {
  return async (req, h) => {
    try {
      await recordOwnEvent(h.db, { kind: 'open', token: tokenFrom(req), userAgent: (req.headers.get('user-agent') ?? '').slice(0, 512), ip: h.ip, now: h.now, method });
    } catch (e) {
      // The image is always served: a bad token or a recording failure must not show a broken image or reveal anything.
      if (!(e instanceof OpsError && IGNORED.has(e.code))) console.error('[mkt.open]', e instanceof OpsError ? e.code : 'error');
    }
    return new Response(method === 'HEAD' ? null : new Uint8Array(GIF), { status: 200, headers: HEADERS });
  };
}

/** GET: the pixel; records Opened when the token is valid. */
export const openGet = pixel('GET');
/** HEAD: headers only; recorded as a bot fetch. */
export const openHead = pixel('HEAD');
