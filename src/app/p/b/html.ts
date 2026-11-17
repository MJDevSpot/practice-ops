/** Plain server-rendered HTML for the public booking pages (package 3.B2). Scripts only for time-zone detection and Turnstile. */
import { randomBytes } from 'node:crypto';
import { HONEYPOT_FIELD, renderToken } from '../../../integrations/turnstile';

/** Escapes text for HTML element content and double-quoted attributes. */
export const esc = (s: unknown) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const STYLE = `body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:640px;margin:32px auto;padding:0 16px;color:#1a1a1a;line-height:1.5}
h1{font-size:1.4rem}h2{font-size:1.05rem;margin:18px 0 6px}label{display:block;margin:12px 0 4px;font-weight:600}
input[type=text],input[type=email],textarea{font:inherit;width:100%;box-sizing:border-box;padding:8px;border:1px solid #bbb;border-radius:6px}
.slots{display:flex;flex-wrap:wrap;gap:6px}.slot{display:inline-flex;align-items:center;gap:4px;border:1px solid #bbb;border-radius:6px;padding:4px 8px;font-weight:400;margin:0}
button{font:inherit;margin-top:16px;padding:10px 18px;cursor:pointer;border:0;border-radius:6px;background:#0b57d0;color:#fff}
.msg{background:#f2f6f2;padding:10px 12px;border-radius:6px}.err{background:#fdecea;padding:10px 12px;border-radius:6px}.muted{color:#555}.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}a{color:#0b57d0}nav{display:flex;justify-content:space-between;margin:12px 0}`;

const TURNSTILE = 'https://challenges.cloudflare.com';

/** A complete page with security headers; never cached, never indexed, never framed. `script` runs under a per-response nonce. */
export function page(title: string, body: string, opts: { status?: number; script?: string; turnstile?: boolean } = {}): Response {
  const nonce = randomBytes(16).toString('base64');
  const script = opts.script ? `<script nonce="${nonce}">${opts.script}</script>` : '';
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${STYLE}</style>${script}</head><body>${body}</body></html>`;
  const scripts = [opts.script ? `'nonce-${nonce}'` : '', opts.turnstile ? TURNSTILE : ''].filter(Boolean).join(' ');
  const ts = opts.turnstile ? `; frame-src ${TURNSTILE}; connect-src ${TURNSTILE}` : '';
  return new Response(html, {
    status: opts.status ?? 200,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'strict-origin-when-cross-origin', 'x-robots-tag': 'noindex',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'${scripts ? `; script-src ${scripts}` : ''}${ts}`,
    },
  });
}

/** "Mon 2 Nov" and "15:00" for an instant in a zone. */
export function dayLabel(t: number, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(t));
}
export function timeLabel(t: number, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(t));
}

/** Redirects once to add the browser's own time zone when the URL has none. */
export const TZ_SCRIPT = `(function(){try{var u=new URL(location.href);if(u.searchParams.get('tz'))return;var z=Intl.DateTimeFormat().resolvedOptions().timeZone;if(z){u.searchParams.set('tz',z);location.replace(u.toString())}}catch(e){}})();`;

/** The slot picker: slots grouped by local day as radio buttons, then name, email and the page's questions. Without a Turnstile
 *  site key it carries the honeypot field and a signed render time (`now`, default the current time) instead. */
export function bookingForm(input: {
  slug: string; tz: string; slots: string[]; questions: { id: string; label: string; required?: boolean }[]; siteKey: string | null; visitorId: string | null; now?: Date;
}): string {
  const days = new Map<string, string[]>();
  for (const s of input.slots) {
    const label = dayLabel(Date.parse(s), input.tz);
    days.set(label, [...(days.get(label) ?? []), s]);
  }
  const groups = [...days.entries()].map(([day, list]) => `<h2>${esc(day)}</h2><div class="slots">${list.map((s) =>
    `<label class="slot"><input type="radio" name="startAt" value="${esc(s)}" required> ${esc(timeLabel(Date.parse(s), input.tz))}</label>`).join('')}</div>`).join('\n');
  const qs = input.questions.map((q) => `<label for="q_${esc(q.id)}">${esc(q.label)}</label><textarea id="q_${esc(q.id)}" name="${esc(q.id)}" maxlength="500"${q.required ? ' required' : ''}></textarea>`).join('\n');
  const ts = input.siteKey ? `<div class="cf-turnstile" data-sitekey="${esc(input.siteKey)}"></div><script src="${TURNSTILE}/turnstile/v0/api.js" async defer></script>`
    : `<div class="hp" aria-hidden="true"><label>Leave this empty<input type="text" name="${HONEYPOT_FIELD}" tabindex="-1" autocomplete="off"></label></div>
<input type="hidden" name="renderedAt" value="${esc(renderToken(input.now ?? new Date()))}">`;
  return `<form method="post" action="/p/b/${esc(encodeURIComponent(input.slug))}/book">
${groups}
<label for="b_name">Your name</label><input id="b_name" type="text" name="name" maxlength="200" required autocomplete="name">
<label for="b_email">Email</label><input id="b_email" type="email" name="email" maxlength="254" required autocomplete="email">
${qs}
<input type="hidden" name="timeZone" value="${esc(input.tz)}">
<input type="hidden" name="clientKey" value="${esc(randomBytes(16).toString('base64url'))}">
${input.visitorId ? `<input type="hidden" name="visitorId" value="${esc(input.visitorId)}">` : ''}
${ts}
<button type="submit">Book this time</button>
</form>`;
}
