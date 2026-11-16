/** Public form routes (package 3.2): hosted page, submit, signed intake, embed script, double opt-in confirm. Wrapped by publicRoute. */
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../../../db/client';
import { botVerifier, renderToken } from '../../../integrations/turnstile';
import { confirmDoubleOptIn } from '../../../marketing/doi';
import { formForRender } from '../../../marketing/forms';
import type { FormField } from '../../../marketing/p3-types';
import { allowedHosts, submitForm, submitIntake } from '../../../marketing/submit';
import { unsubscribeToken } from '../../../marketing/tokens';
import { OpsError } from '../../../platform/errors';
import type { PublicHandler } from '../../../public/route';
import { verifyToken } from '../../../public/tokens';
import { esc, formHtml, page } from './html';

const BODY_MAX = 64 * 1024;
const RESERVED = new Set(['renderedAt', 'clientKey', 'pageUrl', 'referrer', 'visitorId', 'cf-turnstile-response', 'botToken']);

/** The last path segment, decoded ('' when malformed). */
function lastSegment(req: Request): string {
  const seg = new URL(req.url).pathname.split('/').filter(Boolean).pop() ?? '';
  try {
    return decodeURIComponent(seg);
  } catch {
    return '';
  }
}

const hostOf = (s: string | null): string | null => {
  if (!s) return null;
  try { return new URL(s).hostname.toLowerCase(); } catch { return null; }
};

/** CORS headers for `origin` only when its host is in the form's AllowedOrigins. */
function cors(form: Row | null, origin: string | null): Record<string, string> {
  const host = hostOf(origin);
  if (!form || !origin || !host || !/^https?:\/\//i.test(origin) || !allowedHosts(form).includes(host)) return { vary: 'Origin' };
  return { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type',
    'access-control-max-age': '86400', vary: 'Origin' };
}

async function formOrNull(db: Db, key: string): Promise<Row | null> {
  try {
    return (await formForRender(db, key)).form;
  } catch {
    return null;
  }
}

function envelope(e: unknown, headers: Record<string, string>): Response {
  if (e instanceof OpsError && e.code !== 'INTERNAL') {
    const status: Record<string, number> = { VALIDATION: 400, NOT_FOUND: 404, PERMISSION_DENIED: 403, RATE_LIMITED: 429, UNAVAILABLE: 503, UNAUTHENTICATED: 401 };
    return Response.json({ ok: false, error: { code: e.code, message: e.message, hint: e.hint } }, { status: status[e.code] ?? 400, headers });
  }
  throw e;
}

const siteKey = (form: Row): string | null => {
  const k = process.env.TURNSTILE_SITE_KEY?.trim();
  return k && form.UseTurnstile !== false && botVerifier() ? k : null;
};

const missing = (e: unknown): Response => {
  if (e instanceof OpsError && e.code === 'UNAVAILABLE') return page('Form unavailable', `<h1>This form is no longer available</h1><p>${esc(e.hint ?? '')}</p>`, { status: 410 });
  if (e instanceof OpsError && e.code === 'NOT_FOUND') return page('Form not found', '<h1>Form not found</h1><p>Check the link and try again.</p>', { status: 404 });
  throw e;
};

/** GET /p/f/<key>: the hosted form page; `?format=json` is the render model for embed.js (CORS for AllowedOrigins only). */
export const formPageGet: PublicHandler = async (req, h) => {
  const url = new URL(req.url);
  const json = url.searchParams.get('format') === 'json';
  const origin = req.headers.get('origin');
  let model: { form: Row; fields: FormField[] };
  try {
    const vid = url.searchParams.get('vid') ?? undefined;
    model = await formForRender(h.db, lastSegment(req), { visitorId: vid && vid.length <= 64 ? vid : undefined });
  } catch (e) {
    return json ? envelope(e, { vary: 'Origin' }) : missing(e);
  }
  const { form, fields } = model;
  if (json) {
    return Response.json({ ok: true, data: {
      name: form.Name, fields, submitLabel: form.SubmitLabel || 'Submit', consentWording: form.ConsentWording ?? null, renderedAt: renderToken(h.now),
      turnstileSiteKey: siteKey(form),
    } }, { headers: { ...cors(form, origin), 'cache-control': 'no-store' } });
  }
  const html = formHtml(form, fields, { now: h.now, pageUrl: url.toString(), referrer: req.headers.get('referer') ?? '', siteKey: siteKey(form) });
  return page(String(form.Name ?? 'Form'), html, { frameHosts: allowedHosts(form), turnstile: !!siteKey(form) });
};

/** OPTIONS /p/f/s/<key>: CORS preflight, allowed only for the form's AllowedOrigins. */
export const submitOptions: PublicHandler = async (req, h) =>
  new Response(null, { status: 204, headers: cors(await formOrNull(h.db, lastSegment(req)), req.headers.get('origin')) });

/** Same preflight for the JSON render model. */
export const formPageOptions: PublicHandler = submitOptions;

async function readBody(req: Request): Promise<{ json: boolean; fields: Record<string, unknown> }> {
  const ct = req.headers.get('content-type') ?? '';
  if (ct.includes('multipart/form-data')) {
    const out: Record<string, unknown> = {};
    (await req.formData()).forEach((v, k) => { if (typeof v === 'string') out[k] = v; });
    return { json: false, fields: out };
  }
  const text = await req.text();
  if (text.length > BODY_MAX) throw new OpsError('VALIDATION', 'This submission is too large.', 'Shorten your answers and submit again.');
  if (ct.includes('application/json') || ct.includes('text/plain')) {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { throw new OpsError('VALIDATION', 'The submission is not valid.', 'Reload the page and try again.'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new OpsError('VALIDATION', 'The submission is not valid.', 'Reload the page and try again.');
    return { json: true, fields: parsed as Record<string, unknown> };
  }
  const out: Record<string, unknown> = {};
  new URLSearchParams(text).forEach((v, k) => { out[k] = v; });
  return { json: false, fields: out };
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** POST /p/f/s/<key>: JSON from embed.js (CORS for AllowedOrigins), or a urlencoded post from the hosted page (HTML reply). */
export const submitPost: PublicHandler = async (req, h) => {
  const key = lastSegment(req);
  const origin = req.headers.get('origin');
  const form = await formOrNull(h.db, key);
  const headers = { ...cors(form, origin), 'cache-control': 'no-store' };
  let json = (req.headers.get('content-type') ?? '').includes('json');
  try {
    const body = await readBody(req);
    json = body.json;
    const b = body.fields;
    const values = json
      ? (b.values && typeof b.values === 'object' && !Array.isArray(b.values) ? b.values as Record<string, unknown> : {})
      : Object.fromEntries(Object.entries(b).filter(([k]) => !RESERVED.has(k)));
    const out = await submitForm(h.db, {
      key, values, visitorId: str(b.visitorId), pageUrl: str(b.pageUrl), referrer: str(b.referrer), renderedAt: str(b.renderedAt) ?? '',
      botToken: str(b.botToken) ?? str(b['cf-turnstile-response']), clientKey: str(b.clientKey) ?? '', ip: h.ip, origin: origin ?? '', now: h.now,
    });
    // Spam gets the same reply as a real submission, so a bot learns nothing.
    const shown = { status: out.status === 'Spam' ? 'Accepted' : out.status, redirect: out.redirect, message: out.message };
    if (json) return Response.json({ ok: true, data: shown }, { headers });
    if (out.redirect) return new Response(null, { status: 303, headers: { location: out.redirect, 'cache-control': 'no-store' } });
    const msg = out.status === 'PendingConfirm'
      ? 'Check your inbox: we have sent you an email to confirm your subscription.'
      : out.message ?? 'Thank you. Your form was submitted.';
    return page('Thank you', `<h1>Thank you</h1><p class="msg">${esc(msg)}</p>`, { frameHosts: form ? allowedHosts(form) : [] });
  } catch (e) {
    if (json) return envelope(e, headers);
    if (e instanceof OpsError && ['VALIDATION', 'RATE_LIMITED', 'PERMISSION_DENIED'].includes(e.code)) {
      return page('Not submitted', `<h1>Your form was not submitted</h1><p class="err">${esc(e.message)}</p><p>${esc(e.hint ?? '')}</p><p><a href="/p/f/${esc(encodeURIComponent(key))}">Back to the form</a></p>`,
        { status: e.code === 'RATE_LIMITED' ? 429 : e.code === 'PERMISSION_DENIED' ? 403 : 400, frameHosts: form ? allowedHosts(form) : [] });
    }
    return missing(e);
  }
};

/** POST /p/f/intake: the website worker's signed server-to-server submit (no CORS). */
export const intakePost: PublicHandler = async (req, h) => {
  const text = await req.text();
  if (text.length > BODY_MAX) throw new OpsError('VALIDATION', 'The intake body is too large.');
  return submitIntake(h.db, text, req.headers.get('x-ops-signature'), { now: h.now });
};

const EMBED = `(function(){var s=document.currentScript;if(!s)return;var u=new URL(s.src),k=u.searchParams.get('k')||'',B=u.origin;if(!k)return;
var box=document.createElement('div');box.className='ops-form';s.parentNode.insertBefore(box,s.nextSibling);
function el(t,a,x){var e=document.createElement(t);for(var n in a)if(a[n]!=null)e.setAttribute(n,a[n]);if(x)e.textContent=x;return e}
function ck(n){var m=document.cookie.match(new RegExp('(?:^|; )'+n+'=([^;]*)'));return m?m[1]:''}
function rid(){var a=new Uint8Array(16),i,o='';crypto.getRandomValues(a);for(i=0;i<16;i++)o+=('0'+a[i].toString(16)).slice(-2);return o}
var q=new URLSearchParams(location.search),vid=ck('fo_vid');
fetch(B+'/p/f/'+encodeURIComponent(k)+'?format=json'+(vid?'&vid='+encodeURIComponent(vid):''),{credentials:'omit'}).then(function(r){return r.json()}).then(function(j){
if(!j||!j.ok)return;var d=j.data,f=el('form',{novalidate:null}),key=rid(),hp=el('input',{type:'text',name:'fo_hp',tabindex:'-1',autocomplete:'off'}),hw=el('div',{'aria-hidden':'true',style:'position:absolute;left:-10000px'});
hw.appendChild(hp);f.appendChild(hw);
d.fields.forEach(function(x){var i,w=el('div',{'class':'ops-field'});
if(x.type==='hidden'){var src=x.hiddenSource||'',v=src.indexOf('utm_')===0?(q.get(src)||''):src==='page_url'?location.href:src==='referrer'?document.referrer:'';i=el('input',{type:'hidden',name:x.id,value:v});f.appendChild(i);return}
if(x.type==='checkbox'||x.type==='consent'||x.type==='text_consent'){var l=el('label');i=el('input',{type:'checkbox',name:x.id});if(x.required)i.required=true;l.appendChild(i);l.appendChild(document.createTextNode(' '+(x.type==='consent'&&d.consentWording?d.consentWording:x.label)));w.appendChild(l);f.appendChild(w);return}
w.appendChild(el('label',{},x.label));
if(x.type==='textarea')i=el('textarea',{name:x.id});else if(x.type==='select'){i=el('select',{name:x.id});i.appendChild(el('option',{value:''}));(x.options||[]).forEach(function(o){i.appendChild(el('option',{value:o},o))})}
else i=el('input',{type:x.type==='email'?'email':x.type==='phone'?'tel':'text',name:x.id});
if(x.required||x.type==='email')i.required=true;if(x.maxLength)i.maxLength=x.maxLength;w.appendChild(i);f.appendChild(w)});
var tw=null;if(d.turnstileSiteKey){tw=el('div');f.appendChild(tw);var ts=el('script',{src:'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',async:''});ts.onload=function(){tw._id=window.turnstile.render(tw,{sitekey:d.turnstileSiteKey})};document.head.appendChild(ts)}
var b=el('button',{type:'submit'},d.submitLabel||'Submit'),msg=el('p',{'class':'ops-msg',role:'status'});f.appendChild(b);f.appendChild(msg);box.appendChild(f);
f.addEventListener('submit',function(e){e.preventDefault();if(!f.reportValidity())return;b.disabled=true;var v={};
Array.prototype.forEach.call(f.elements,function(x){if(!x.name)return;v[x.name]=x.type==='checkbox'?x.checked:x.value});
var body={values:v,renderedAt:d.renderedAt,clientKey:key,pageUrl:location.href,referrer:document.referrer,visitorId:vid||undefined,botToken:tw&&window.turnstile?window.turnstile.getResponse(tw._id):undefined};
fetch(B+'/p/f/s/'+encodeURIComponent(k),{method:'POST',credentials:'omit',headers:{'content-type':'application/json'},body:JSON.stringify(body)}).then(function(r){return r.json()}).then(function(r){
if(r&&r.ok){if(r.data.redirect){location.href=r.data.redirect;return}f.replaceChildren(el('p',{'class':'ops-msg',role:'status'},r.data.status==='PendingConfirm'?'Check your inbox to confirm your subscription.':(r.data.message||'Thank you.')))}
else{msg.textContent=(r&&r.error&&r.error.message)||'Something went wrong. Try again.';b.disabled=false}}).catch(function(){msg.textContent='Something went wrong. Try again.';b.disabled=false})})})})();`;

/** GET /p/f/embed.js?k=<key>: renders the form inline on an allowed site and posts JSON to /p/f/s/<key>. */
export const embedScriptGet: PublicHandler = async () => new Response(EMBED, {
  status: 200,
  headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff' },
});

const badLink = () => page('Link not valid', '<h1>This link is not valid or has expired</h1><p>Submit the form again to get a new confirmation email.</p>', { status: 400 });

/** GET /p/f/confirm/<token>: shows a Confirm button and changes nothing (mail scanners fetch links with GET). */
export const confirmGet: PublicHandler = async (req, h) => {
  const token = lastSegment(req);
  let address: string;
  try {
    const d = verifyToken<{ a?: unknown }>('p3.doi', token, h.now);
    if (typeof d.a !== 'string') return badLink();
    address = d.a;
  } catch {
    return badLink();
  }
  return page('Confirm your subscription', `<h1>Confirm your subscription</h1><p>Email address: <strong>${esc(address)}</strong></p>
<form method="post" action="/p/f/confirm/${esc(encodeURIComponent(token))}"><button type="submit">Confirm my subscription</button></form>`);
};

async function preferencesHref(db: Db, submissionToken: string, address: string, now: Date): Promise<string | null> {
  try {
    const d = verifyToken<{ s?: unknown }>('p3.doi', submissionToken, now);
    if (typeof d.s !== 'string') return null;
    const [s] = await rows<{ id: string }>(db, sql`select "id" from "send" where "dedupe_key" like ${`o:FormSubmission:${d.s.replace(/[%_\\]/g, '')}:%`} order by "created_date" limit 1`);
    return s ? `/p/mkt/pref/${encodeURIComponent(unsubscribeToken(s.id, address, now))}` : null;
  } catch {
    return null;
  }
}

/** POST /p/f/confirm/<token>: confirms once; an all-scope opt-out stays and the page offers the preference centre. */
export const confirmPost: PublicHandler = async (req, h) => {
  const token = lastSegment(req);
  let r: { address: string; confirmed: boolean; globalOptOut: boolean };
  try {
    r = await confirmDoubleOptIn(h.db, token, h.now);
  } catch (e) {
    if (e instanceof OpsError && (e.code === 'UNAUTHENTICATED' || e.code === 'NOT_FOUND')) return badLink();
    throw e;
  }
  let extra = '';
  if (r.globalOptOut) {
    const href = await preferencesHref(h.db, token, r.address, h.now);
    extra = `<p class="note">You earlier unsubscribed from all Example Co marketing email, so you will not receive it until you resubscribe.${
      href ? ` <a href="${esc(href)}">Open the preference centre</a> to resubscribe.` : ''}</p>`;
  }
  return page('Subscription confirmed', `<h1>Thank you</h1><p class="msg">Your subscription for <strong>${esc(r.address)}</strong> is confirmed.</p>${extra}`);
};
