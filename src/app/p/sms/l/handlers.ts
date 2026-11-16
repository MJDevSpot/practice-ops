/** Text short-link redirect (package 4.4). Wrapped by publicRoute in [key]/route.ts. */
import { followTextLink } from '../../../../marketing/sms-content';
import { OpsError } from '../../../../platform/errors';
import type { PublicHandler } from '../../../../public/route';

const NOT_FOUND_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Link not available</title></head>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#222">
<h1>This link is not available</h1><p>It may have expired or been copied incorrectly. Open the original text and try the link again.</p></body></html>`;
const MISS = new Set(['PERMISSION_DENIED', 'NOT_FOUND', 'VALIDATION']);

const cookieOf = (req: Request, name: string): string | undefined => {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim().slice(0, 64);
  }
  return undefined;
};

/** GET: 302 to the stored TrackedLink target with its UTMs; records the click. Anything unresolvable is a plain 404 page. */
export const linkGet: PublicHandler = async (req, h) => {
  try {
    let key = '';
    try {
      key = decodeURIComponent(new URL(req.url).pathname.split('/').filter(Boolean).pop() ?? '');
    } catch { /* an undecodable key is a 404 */ }
    const { location } = await followTextLink(h.db, key, {
      cookieVisitorId: cookieOf(req, 'fo_vid'), userAgent: (req.headers.get('user-agent') ?? '').slice(0, 300), now: h.now,
    });
    return new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store, private' } });
  } catch (e) {
    if (e instanceof OpsError && MISS.has(e.code)) {
      return new Response(NOT_FOUND_PAGE, { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    }
    throw e;
  }
};
