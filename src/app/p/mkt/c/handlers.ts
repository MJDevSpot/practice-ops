/** Own click redirect (package 2.W). Wrapped by publicRoute in [token]/route.ts. */
import { recordOwnEvent } from '../../../../marketing/events';
import { withContactLinkToken } from '../../../../marketing/identity';
import { readToken } from '../../../../marketing/tokens';
import { OpsError } from '../../../../platform/errors';
import type { PublicHandler } from '../../../../public/route';

const NOT_FOUND_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Link not available</title></head>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222">
<h1>This link is not available</h1><p>It may have expired or been copied incorrectly. Open the original email and try the link again.</p></body></html>`;
const MISS = new Set(['PERMISSION_DENIED', 'NOT_FOUND', 'VALIDATION']);
const tokenFrom = (req: Request) => {
  try {
    return decodeURIComponent(new URL(req.url).pathname.split('/').filter(Boolean).pop() ?? '');
  } catch {
    return '';
  }
};

function click(method: 'GET' | 'HEAD'): PublicHandler {
  return async (req, h) => {
    try {
      const token = tokenFrom(req);
      const r = await recordOwnEvent(h.db, { kind: 'click', token, userAgent: (req.headers.get('user-agent') ?? '').slice(0, 512), ip: h.ip, now: h.now, method });
      if (!r.redirect) throw new OpsError('NOT_FOUND', 'Link not found.');
      // Package 3.3: on tracked sites the link carries fo_ct so the script can identify the visitor.
      const location = await withContactLinkToken(h.db, r.redirect, readToken('mkt.click', token, h.now).sendId);
      return new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store, private' } });
    } catch (e) {
      // Never an open redirect: anything we cannot resolve to a stored link is a plain 404 page.
      if (e instanceof OpsError && MISS.has(e.code)) {
        return new Response(method === 'HEAD' ? null : NOT_FOUND_PAGE, { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
      }
      throw e;
    }
  };
}

/** GET: 302 to EmailVersion.Links[index] with utm values; records Clicked. */
export const clickGet = click('GET');
/** HEAD: same answer; recorded as a bot fetch. */
export const clickHead = click('HEAD');
