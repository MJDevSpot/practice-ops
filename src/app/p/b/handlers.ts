/** Public booking routes (package 3.B2): page with slot picker, book, manage and cancel. Wrapped by publicRoute. */
import { botVerifier, HONEYPOT_FIELD, honeypotCheck } from '../../../integrations/turnstile';
import { book, bookingForManage, cancelBooking, formatInZone, isTimeZone, publicPage, slots } from '../../../marketing/booking';
import { OpsError } from '../../../platform/errors';
import { hit } from '../../../public/ratelimit';
import type { PublicHandler } from '../../../public/route';
import { keyedHash } from '../../../public/tokens';
import { bookingForm, dayLabel, esc, page, timeLabel, TZ_SCRIPT } from './html';

const BODY_MAX = 32 * 1024;
const DAYS_SHOWN = 7;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VISITOR_RE = /^[A-Za-z0-9_-]{22}$/;
const RESERVED = new Set(['startAt', 'timeZone', 'name', 'email', 'clientKey', 'visitorId', 'botToken', 'cf-turnstile-response', 'answers', 'renderedAt', HONEYPOT_FIELD]);
/** Booking attempts per client (keyed IP hash) per minute, across every booking page. */
const CLIENT_LIMIT = 5;
const STATUS: Record<string, number> = { VALIDATION: 400, NOT_FOUND: 404, CONFLICT: 409, RATE_LIMITED: 429, UNAVAILABLE: 503, UNAUTHENTICATED: 401, PERMISSION_DENIED: 403 };

/** Path segments after /p/b/, decoded ('' for a malformed one). */
function segments(req: Request): string[] {
  const parts = new URL(req.url).pathname.split('/').filter(Boolean);
  const at = parts.indexOf('b');
  return parts.slice(at + 1).map((s) => { try { return decodeURIComponent(s); } catch { return ''; } });
}

/** The fo_vid tracking cookie, when the site's script set one on this host. */
function visitorCookie(req: Request): string | null {
  const m = /(?:^|;\s*)fo_vid=([^;]+)/.exec(req.headers.get('cookie') ?? '');
  return m && VISITOR_RE.test(m[1]!) ? m[1]! : null;
}

const siteKey = (): string | null => {
  const k = process.env.TURNSTILE_SITE_KEY?.trim();
  return k && botVerifier() ? k : null;
};

const notFoundPage = () => page('Booking page not found', '<h1>Booking page not found</h1><p>Check the link and try again.</p>', { status: 404 });

/** GET /p/b/<slug>?tz=<zone>&from=<date>: a week of free slots in the visitor's zone (the browser's zone is added once by script). */
export const pageGet: PublicHandler = async (req, h) => {
  const url = new URL(req.url);
  const slug = segments(req)[0] ?? '';
  let info: Awaited<ReturnType<typeof publicPage>>;
  try {
    info = await publicPage(h.db, slug);
  } catch (e) {
    if (e instanceof OpsError && e.code === 'NOT_FOUND') return notFoundPage();
    throw e;
  }
  const asked = url.searchParams.get('tz');
  const tz = isTimeZone(asked) ? asked : info.timeZone;
  const fromParam = url.searchParams.get('from');
  const today = formatInZone(h.now.getTime(), tz).slice(0, 10);
  const from = fromParam && DATE_RE.test(fromParam) ? fromParam : today;
  const fromDay = new Date(`${from}T00:00:00Z`);
  const shift = (days: number) => new Date(fromDay.getTime() + days * 86_400_000).toISOString().slice(0, 10);
  const to = shift(DAYS_SHOWN - 1);
  const r = await slots(h.db, slug, { from, to, timeZone: tz, now: h.now });
  const head = `<h1>${esc(info.name)}</h1><p class="muted">${esc(info.durationMinutes)} minutes · ${esc(info.location === 'Meet' ? 'Google Meet' : info.locationDetail ?? info.location)}</p>`;
  if (r.reason) return page(info.name, `${head}<p class="err">${esc(r.reason)}</p>`, { script: asked ? undefined : TZ_SCRIPT });
  const base = `/p/b/${encodeURIComponent(info.slug)}?tz=${encodeURIComponent(tz)}`;
  const nav = `<nav>${from > today ? `<a href="${esc(`${base}&from=${shift(-DAYS_SHOWN)}`)}">Earlier</a>` : '<span></span>'}<a href="${esc(`${base}&from=${shift(DAYS_SHOWN)}`)}">Later</a></nav>`;
  const zone = `<p class="muted">Times are shown in ${esc(tz)}.</p>`;
  const body = r.slots.length
    ? bookingForm({ slug: info.slug, tz, slots: r.slots, questions: info.questions, siteKey: siteKey(), visitorId: visitorCookie(req), now: h.now })
    : '<p class="msg">No times are free this week. Try later dates.</p>';
  return page(info.name, `${head}${zone}${nav}${body}`, { script: asked ? undefined : TZ_SCRIPT, turnstile: !!siteKey() && r.slots.length > 0 });
};

async function readBody(req: Request): Promise<{ json: boolean; fields: Record<string, unknown> }> {
  const ct = req.headers.get('content-type') ?? '';
  const text = await req.text();
  if (text.length > BODY_MAX) throw new OpsError('VALIDATION', 'This booking is too large.', 'Shorten your answers and try again.');
  if (ct.includes('application/json')) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new OpsError('VALIDATION', 'The booking is not valid.', 'Reload the page and try again.'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new OpsError('VALIDATION', 'The booking is not valid.', 'Reload the page and try again.');
    return { json: true, fields: parsed as Record<string, unknown> };
  }
  const out: Record<string, unknown> = {};
  new URLSearchParams(text).forEach((v, k) => { out[k] = v; });
  return { json: false, fields: out };
}
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** POST /p/b/<slug>/book: JSON or a form post; replies with the confirmation (and manage link) or the reason it failed. At most five
 *  attempts a minute per client; without Turnstile, a filled honeypot or a post under 2 s after render (signed time) books nothing. */
export const bookPost: PublicHandler = async (req, h) => {
  const slug = segments(req)[0] ?? '';
  let json = (req.headers.get('content-type') ?? '').includes('json');
  const headers = { 'cache-control': 'no-store' };
  try {
    const body = await readBody(req);
    json = body.json;
    const b = body.fields;
    const byClient = await hit(h.db, `book:ip:${keyedHash(h.ip)}`, CLIENT_LIMIT, 60, h.now);
    if (!byClient.allowed) throw new OpsError('RATE_LIMITED', 'Too many booking attempts.', 'Wait a minute and try again.');
    if (!botVerifier() && !honeypotCheck(b, str(b.renderedAt), h.now).ok) {
      throw new OpsError('VALIDATION', 'We could not confirm this booking came from a person.', 'Reload the page and try again.');
    }
    const answers: Record<string, string> = {};
    const source = json ? (b.answers && typeof b.answers === 'object' && !Array.isArray(b.answers) ? b.answers as Record<string, unknown> : {}) : b;
    for (const [k, v] of Object.entries(source)) if (!RESERVED.has(k) && typeof v === 'string') answers[k] = v;
    const timeZone = isTimeZone(b.timeZone) ? b.timeZone : 'UTC';
    const out = await book(h.db, slug, {
      startAt: str(b.startAt), timeZone, name: str(b.name), email: str(b.email), answers, visitorId: str(b.visitorId) || visitorCookie(req) || undefined,
      botToken: str(b.botToken) || str(b['cf-turnstile-response']) || undefined, clientKey: str(b.clientKey), ip: h.ip, now: h.now,
    });
    const manageUrl = `/p/b/m/${encodeURIComponent(out.manageToken)}`;
    if (json) return Response.json({ ok: true, data: { bookingId: out.bookingId, manageUrl } }, { headers });
    const view = await bookingForManage(h.db, out.manageToken, h.now);
    const t = Date.parse(view.startAt);
    return page('Booked', `<h1>You are booked</h1><p class="msg">${esc(view.pageName)} on ${esc(dayLabel(t, timeZone))} at ${esc(timeLabel(t, timeZone))} (${esc(timeZone)}).
A calendar invitation is on its way to your inbox.</p><p>Need to cancel? <a href="${esc(manageUrl)}">Manage this booking</a>.</p>`);
  } catch (e) {
    if (!(e instanceof OpsError) || e.code === 'INTERNAL') throw e;
    if (json) return Response.json({ ok: false, error: { code: e.code, message: e.message, hint: e.hint } }, { status: STATUS[e.code] ?? 400, headers });
    if (e.code === 'NOT_FOUND') return notFoundPage();
    return page('Not booked', `<h1>Your booking was not made</h1><p class="err">${esc(e.message)}</p><p>${esc(e.hint ?? '')}</p>
<p><a href="/p/b/${esc(encodeURIComponent(slug))}">Back to the available times</a></p>`, { status: STATUS[e.code] ?? 400 });
  }
};

const badLink = () => page('Link not valid', '<h1>This link is not valid or has expired</h1><p>Use the link in your confirmation email.</p>', { status: 400 });

/** GET /p/b/m/<token>: the booking and a Cancel button; changes nothing (mail scanners fetch links with GET). */
export const manageGet: PublicHandler = async (req, h) => {
  const token = segments(req)[1] ?? '';
  let view: Awaited<ReturnType<typeof bookingForManage>>;
  try {
    view = await bookingForManage(h.db, token, h.now);
  } catch (e) {
    if (e instanceof OpsError && (e.code === 'UNAUTHENTICATED' || e.code === 'NOT_FOUND')) return badLink();
    throw e;
  }
  const t = Date.parse(view.startAt);
  const when = `${esc(dayLabel(t, view.timeZone))} at ${esc(timeLabel(t, view.timeZone))} (${esc(view.timeZone)})`;
  if (view.status === 'Cancelled') return page('Booking cancelled', `<h1>${esc(view.pageName)}</h1><p class="msg">This booking for ${when} is cancelled.</p>`);
  return page('Your booking', `<h1>${esc(view.pageName)}</h1><p>${when}</p>
<form method="post" action="/p/b/m/${esc(encodeURIComponent(token))}"><button type="submit">Cancel this booking</button></form>`);
};

/** POST /p/b/m/<token>: cancels once; a second post says it is already cancelled. */
export const managePost: PublicHandler = async (req, h) => {
  const token = segments(req)[1] ?? '';
  let r: { cancelled: boolean };
  try {
    r = await cancelBooking(h.db, token, h.now);
  } catch (e) {
    if (e instanceof OpsError && (e.code === 'UNAUTHENTICATED' || e.code === 'NOT_FOUND')) return badLink();
    throw e;
  }
  return page('Booking cancelled', r.cancelled
    ? '<h1>Your booking is cancelled</h1><p class="msg">We have removed it from the calendar and let the host know.</p>'
    : '<h1>Nothing to cancel</h1><p class="msg">This booking was already cancelled.</p>');
};
