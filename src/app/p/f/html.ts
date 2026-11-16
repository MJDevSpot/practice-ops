/** Plain server-rendered HTML for the public form pages (package 3.2). No app styles; scripts only for Turnstile. */
import { randomBytes } from 'node:crypto';
import type { Row } from '../../../db/client';
import { HONEYPOT_FIELD, renderToken } from '../../../integrations/turnstile';
import type { FormField } from '../../../marketing/p3-types';

/** Escapes text for HTML element content and double-quoted attributes. */
export const esc = (s: unknown) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const STYLE = `body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px;margin:32px auto;padding:0 16px;color:#1a1a1a;line-height:1.5}
h1{font-size:1.4rem}label{display:block;margin:12px 0 4px;font-weight:600}input,textarea,select{font:inherit;width:100%;box-sizing:border-box;padding:8px;border:1px solid #bbb;border-radius:6px}
textarea{min-height:120px}.check{display:flex;gap:8px;align-items:flex-start;font-weight:400}.check input{width:auto;margin-top:4px}
button{font:inherit;margin-top:16px;padding:10px 18px;cursor:pointer;border:0;border-radius:6px;background:#0b57d0;color:#fff}
.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}.msg{background:#f2f6f2;padding:10px 12px;border-radius:6px}.err{background:#fdecea;padding:10px 12px;border-radius:6px}a{color:#0b57d0}`;

const TURNSTILE = 'https://challenges.cloudflare.com';

/** A complete page with security headers; never cached, never indexed. `frameHosts` may embed it (the form's AllowedOrigins). */
export function page(title: string, body: string, opts: { status?: number; frameHosts?: string[]; turnstile?: boolean } = {}): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
  const ancestors = opts.frameHosts?.length ? `'self' ${opts.frameHosts.map((h) => `https://${h}`).join(' ')}` : "'none'";
  const ts = opts.turnstile ? `; script-src ${TURNSTILE}; frame-src ${TURNSTILE}; connect-src ${TURNSTILE}` : '';
  return new Response(html, {
    status: opts.status ?? 200,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'strict-origin-when-cross-origin', 'x-robots-tag': 'noindex',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors ${ancestors}${ts}`,
    },
  });
}

function fieldHtml(f: FormField, consentWording: string): string {
  const id = `f_${esc(f.id)}`;
  const name = esc(f.id);
  const req = f.required ? ' required' : '';
  const max = f.maxLength ? ` maxlength="${f.maxLength}"` : '';
  switch (f.type) {
    case 'hidden': return `<input type="hidden" name="${name}" value="">`;
    case 'textarea': return `<label for="${id}">${esc(f.label)}</label><textarea id="${id}" name="${name}"${req}${max}></textarea>`;
    case 'select': return `<label for="${id}">${esc(f.label)}</label><select id="${id}" name="${name}"${req}><option value=""></option>${
      (f.options ?? []).map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join('')}</select>`;
    case 'checkbox': return `<label class="check"><input type="checkbox" name="${name}" value="on"${req}> <span>${esc(f.label)}</span></label>`;
    case 'text_consent': return `<label class="check"><input type="checkbox" name="${name}" value="on"${req}> <span>${esc(f.label)}</span></label>`;
    case 'consent': return `<label class="check"><input type="checkbox" name="${name}" value="on"${req}> <span>${esc(consentWording || f.label)}</span></label>`;
    default: {
      const type = f.type === 'email' ? 'email' : f.type === 'phone' ? 'tel' : 'text';
      const auto = f.type === 'email' ? ' autocomplete="email"' : '';
      return `<label for="${id}">${esc(f.label)}</label><input id="${id}" type="${type}" name="${name}"${f.type === 'email' ? ' required' : req}${max}${auto}>`;
    }
  }
}

/** The hosted form: fields, a signed render time, a fresh client key (idempotent resubmits), the honeypot and Turnstile when on. */
export function formHtml(form: Row, fields: FormField[], opts: { now: Date; pageUrl: string; referrer: string; siteKey: string | null }): string {
  const consent = typeof form.ConsentWording === 'string' ? form.ConsentWording : '';
  const body = fields.map((f) => fieldHtml(f, consent)).join('\n');
  const ts = opts.siteKey ? `<div class="cf-turnstile" data-sitekey="${esc(opts.siteKey)}"></div><script src="${TURNSTILE}/turnstile/v0/api.js" async defer></script>` : '';
  return `<h1>${esc(form.Name)}</h1>
<form method="post" action="/p/f/s/${esc(encodeURIComponent(String(form.Key)))}">
${body}
<div class="hp" aria-hidden="true"><label>Leave this empty<input type="text" name="${HONEYPOT_FIELD}" tabindex="-1" autocomplete="off"></label></div>
<input type="hidden" name="renderedAt" value="${esc(renderToken(opts.now))}">
<input type="hidden" name="clientKey" value="${esc(randomBytes(16).toString('base64url'))}">
<input type="hidden" name="pageUrl" value="${esc(opts.pageUrl)}">
<input type="hidden" name="referrer" value="${esc(opts.referrer)}">
${ts}
<button type="submit">${esc(form.SubmitLabel || 'Submit')}</button>
</form>`;
}
