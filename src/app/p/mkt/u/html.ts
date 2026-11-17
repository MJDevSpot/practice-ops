/** Server-rendered HTML for the public unsubscribe and preference pages (package 2.2), styled with the brand kit (Phase 7 A.3). No app styles, no scripts. */
import { sql } from 'drizzle-orm';
import { rows, type Db } from '../../../../db/client';
import { OpsError } from '../../../../platform/errors';

/** Escapes text for HTML element content and double-quoted attributes. */
export const esc = (s: unknown) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** The brand kit as the public pages use it. Every style value is already checked, so it is safe inside a style block. */
export interface Brand {
  company: string; address: string; logoId: string | null; logoHost: string | null; primary: string; text: string; background: string;
  heading: string; body: string; buttonBg: string; buttonText: string; radius: string;
}

const SYSTEM_FONT = 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
const FALLBACK: Brand = {
  company: '', address: '', logoId: null, logoHost: null, primary: '#1a56db', text: '#1f2933', background: '#ffffff',
  heading: SYSTEM_FONT, body: SYSTEM_FONT, buttonBg: '#1a56db', buttonText: '#ffffff', radius: '6px',
};

const obj = (v: unknown): Record<string, unknown> => {
  let x = v;
  if (typeof x === 'string') { try { x = JSON.parse(x); } catch { return {}; } }
  return x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
};
/** A colour: hex, rgb() or hsl() with digits, or a plain name. Anything else falls back, so a kit value never leaves the style block. */
const colour = (v: unknown, d: string): string => (typeof v === 'string' && /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\([\d\s.,%]{1,40}\)|[a-z]{3,20})$/i.test(v.trim()) ? v.trim() : d);
const family = (v: unknown, d: string): string => (typeof v === 'string' && /^[\w ,-]{1,80}$/.test(v.trim()) ? v.trim() : d);
const radius = (v: unknown, d: string): string => {
  if (typeof v === 'number' && v >= 0 && v <= 40) return `${Math.round(v)}px`;
  if (typeof v === 'string' && /^\d{1,2}(px)?$/.test(v.trim())) return `${parseInt(v, 10)}px`;
  return d;
};

/** The one host a logo redirect can land on: https only, a plain host name, never the app's own private store. Null means the logo is served from this origin. */
export const publicHost = (v: string | null): string | null => {
  try {
    const u = new URL(v ?? '');
    return u.protocol === 'https:' && /^[a-z0-9.-]{3,100}$/.test(u.hostname) && u.hostname !== 'blob.ops.internal' ? u.hostname : null;
  } catch { return null; }
};

/** Reads the Example Co brand kit for the public pages. Never throws: a missing or unreadable kit gives the plain default look. */
export async function loadBrand(db: Db): Promise<Brand> {
  try {
    const [r] = await rows<{ logo_blob_url: string | null; company_name: string | null; postal_address: string | null; logo_asset_id: string | null; colors: unknown; fonts: unknown; button_style: unknown }>(db,
      sql`select k."company_name", k."postal_address", k."logo_asset_id", k."colors", k."fonts", k."button_style", a."blob_url" as "logo_blob_url" from "brand_kit" k
        left join "marketing_asset" a on a."id" = k."logo_asset_id" and not a."is_deleted" where k."name" = 'Example Co' and not k."is_deleted" limit 1`);
    if (!r) return FALLBACK;
    const c = obj(r.colors), f = obj(r.fonts), b = obj(r.button_style);
    const primary = colour(c.primary, FALLBACK.primary);
    const body = family(f.body, FALLBACK.body);
    return {
      company: (r.company_name ?? '').slice(0, 120), address: (r.postal_address ?? '').slice(0, 300),
      logoHost: publicHost(r.logo_blob_url),
      logoId: typeof r.logo_asset_id === 'string' && /^[\w-]{1,64}$/.test(r.logo_asset_id) ? r.logo_asset_id : null,
      primary, text: colour(c.text, FALLBACK.text), background: colour(c.background, FALLBACK.background),
      body, heading: family(f.heading, body), buttonBg: colour(b.background, primary), buttonText: colour(b.color, FALLBACK.buttonText), radius: radius(b.radius, FALLBACK.radius),
    };
  } catch {
    return FALLBACK;
  }
}

const style = (k: Brand) => `*{box-sizing:border-box}body{margin:0;background:${k.background};color:${k.text};font-family:${k.body};line-height:1.55;font-size:16px}
main{max-width:560px;margin:0 auto;padding:24px 16px 40px}header{display:flex;align-items:center;gap:12px;margin-bottom:20px;padding-bottom:12px;border-bottom:1px solid color-mix(in srgb,${k.text} 20%,transparent)}
header img{max-height:40px;max-width:160px;width:auto;height:auto}header .co{font-family:${k.heading};font-weight:700;font-size:1.05rem}
h1{font-family:${k.heading};font-size:1.45rem;line-height:1.25;margin:0 0 12px}form{margin:12px 0}
label{display:flex;align-items:center;gap:10px;min-height:44px;margin:4px 0}input[type=checkbox]{width:22px;height:22px;accent-color:${k.primary}}
button{font:inherit;font-weight:600;min-height:44px;padding:8px 16px;cursor:pointer;background:${k.buttonBg};color:${k.buttonText};border:0;border-radius:${k.radius};max-width:100%}
a{color:${k.primary};text-underline-offset:2px}a:focus-visible,button:focus-visible,input:focus-visible{outline:3px solid ${k.primary};outline-offset:2px}
.note{opacity:.8;font-size:.9rem}.msg{background:color-mix(in srgb,${k.primary} 10%,transparent);border-left:4px solid ${k.primary};padding:10px 12px;border-radius:4px}
footer{margin-top:32px;padding-top:12px;border-top:1px solid color-mix(in srgb,${k.text} 20%,transparent);font-size:.85rem;opacity:.8}
@media(max-width:480px){button{width:100%}}`;

function chrome(body: string, k: Brand): string {
  const logo = k.logoId ? `<img src="/p/mkt/a/${esc(encodeURIComponent(k.logoId))}" alt="${esc(k.company || 'Logo')}">` : '';
  const head = logo || k.company ? `<header>${logo}${k.company ? `<span class="co">${esc(k.company)}</span>` : ''}</header>` : '';
  const foot = k.company || k.address ? `<footer>${esc(k.company)}${k.company && k.address ? '<br>' : ''}${esc(k.address)}</footer>` : '';
  return `<main>${head}${body}${foot}</main>`;
}

/** A complete page in the brand kit's colours, fonts and logo, with security headers; never cached, never indexed. */
export function page(title: string, body: string, status = 200, brand: Brand = FALLBACK): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${style(brand)}</style></head><body>${chrome(body, brand)}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'${brand.logoHost ? ` https://${brand.logoHost}` : ''}; form-action 'self'; frame-ancestors 'none'`,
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
export function linkError(e: unknown, brand: Brand = FALLBACK): Response {
  if (e instanceof OpsError && (e.code === 'UNAUTHENTICATED' || e.code === 'PERMISSION_DENIED' || e.code === 'NOT_FOUND')) {
    return page('Link not valid', '<h1>This link is not valid or has expired</h1><p>Use the unsubscribe link in a more recent email from Example Co.</p>', 400, brand);
  }
  throw e;
}
