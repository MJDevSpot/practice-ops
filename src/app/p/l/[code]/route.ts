import { followLink } from '../../../../marketing/links';
import { publicRoute } from '../../../../public/route';

export const dynamic = 'force-dynamic';
// One bucket per client for the whole route (not per code); 1,200 a minute leaves room for shared mail and link-scanner proxies.

const cookieOf = (req: Request, name: string): string | undefined => {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim().slice(0, 64);
  }
  return undefined;
};

/** Tracked link: 302 to the stored target (or the asset) and records the click; an unknown code is a 404. */
export const GET = publicRoute(async (req, h) => {
  const seg = new URL(req.url).pathname.split('/').filter(Boolean).pop() ?? '';
  let code = '';
  try { code = decodeURIComponent(seg); } catch { /* empty code is a 404 */ }
  const { location } = await followLink(h.db, code, {
    cookieVisitorId: cookieOf(req, 'fo_vid'), userAgent: (req.headers.get('user-agent') ?? '').slice(0, 300), ip: h.ip, now: h.now,
  });
  return new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store' } });
}, { limit: 1200, bucket: 'p/l/*:GET' });
