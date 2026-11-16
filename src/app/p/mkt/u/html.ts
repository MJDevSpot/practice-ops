/** Plain server-rendered HTML for the public unsubscribe and preference pages (package 2.2). No app styles, no scripts. */
import { OpsError } from '../../../../platform/errors';

/** Escapes text for HTML element content and double-quoted attributes. */
export const esc = (s: unknown) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const STYLE = `body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;margin:40px auto;padding:0 16px;color:#1a1a1a;line-height:1.5}
h1{font-size:1.4rem}form{margin:12px 0}button{font:inherit;padding:8px 14px;cursor:pointer}label{display:block;margin:6px 0}
.note{color:#555;font-size:.9rem}.msg{background:#f2f6f2;padding:10px 12px;border-radius:6px}a{color:#0b57d0}`;

/** A complete page with security headers; never cached, never indexed. */
export function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    },
  });
}

/** The token is the last path segment (route handlers wrapped by publicRoute receive only the request). */
export function tokenFrom(req: Request): string {
  const seg = new URL(req.url).pathname.split('/').filter(Boolean).pop() ?? '';
  try {
    return decodeURIComponent(seg);
  } catch {
    return '';
  }
}

/** Form fields from a urlencoded or multipart body (RFC 8058 allows either). */
export async function formOf(req: Request): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ct = req.headers.get('content-type') ?? '';
  if (ct.includes('multipart/form-data')) {
    const fd = await req.formData();
    fd.forEach((v, k) => { if (typeof v === 'string') out.set(k, v); });
    return out;
  }
  const text = (await req.text()).slice(0, 16_384);
  new URLSearchParams(text).forEach((v, k) => out.set(k, v));
  return out;
}

export const prefHref = (token: string) => `/p/mkt/pref/${encodeURIComponent(token)}`;
export const unsubHref = (token: string) => `/p/mkt/u/${encodeURIComponent(token)}`;

/** A bad or expired link renders a plain page; anything else propagates to publicRoute's envelope. */
export function linkError(e: unknown): Response {
  if (e instanceof OpsError && (e.code === 'UNAUTHENTICATED' || e.code === 'PERMISSION_DENIED' || e.code === 'NOT_FOUND')) {
    return page('Link not valid', '<h1>This link is not valid or has expired</h1><p>Use the unsubscribe link in a more recent email from Example Co.</p>', 400);
  }
  throw e;
}
