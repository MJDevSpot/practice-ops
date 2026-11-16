/** First-party website tracking: script, collect endpoint, sessions, bots, retention (package 3.3). */
import { createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { need, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { register, schedule, systemCtx } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { applyTouch, CLICK_ID_KEYS, CLICK_ID_MAX, clickIdsFrom, clickIdsFromUrl, touchFromSession } from './clicks'; // P5 5.K
import { identifyFromLinkToken } from './identity';
import { BOT_UA_PATTERNS } from './p3-objects';
import { trackingSettingsRow } from './setup';
import { recordWebEvent } from './web-events';

const URL_MAX = 2048;
const PATH_MAX = 512;
const UA_MAX = 300;
const NAME_MAX = 64;
const PROPS_MAX = 2048;
const EVENTS_PER_CALL = 100;
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const KEY_RE = /^[A-Za-z0-9._:-]{1,64}$/;
/** Types the browser may report; FormSubmit, EmailClick and Booking are recorded only by the server. */
const SCRIPT_TYPES = new Set(['PageView', 'FormView', 'LinkClick', 'Download', 'Custom']);
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];
const DEV_SECRET = 'practice-ops-development-signing-secret-not-for-production';

const jsLiteral = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

const SCRIPT = `(function(w){if(w.__fo)return;w.__fo=1;
var d=w.document,n=w.navigator||{},l=w.location,C=%C%,D=%D%,T=%T%,on=0,q=[],ct='',Y=34128000;
function ck(k){var m=(d.cookie||'').match(new RegExp('(?:^|; )'+k+'=([^;]*)'));return m?m[1]:''}
function dm(){var h=l.hostname,x=String(D||'').replace(/^\\./,'');return x&&(h===x||h.slice(-x.length-1)==='.'+x)?';domain=.'+x:''}
function sc(k,v,a){d.cookie=k+'='+v+';path=/;max-age='+a+dm()+';SameSite=Lax'+(l.protocol==='https:'?';Secure':'')}
function id(){var a='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_',b=new Uint8Array(22),s='',i;w.crypto.getRandomValues(b);for(i=0;i<22;i++)s+=a[b[i]&63];return s}
function dnt(){return T&&(n.doNotTrack=='1'||w.doNotTrack=='1'||n.msDoNotTrack=='1')}
function ev(t,x,p){if(dnt()||q.length>=100)return;var e={type:t,url:l.href,at:Date.now(),key:id()};if(t==='PageView'&&d.referrer)e.referrer=d.referrer;if(x)e.name=x;if(p&&typeof p==='object')e.props=p;q.push(e);flush()}
function flush(){if(!on||!q.length)return;var v=ck('fo_vid')||id(),s=ck('fo_sid')||id(),b;sc('fo_vid',v,Y);sc('fo_sid',s,1800);
b={v:1,vid:v,sid:s,consent:'granted',events:q.splice(0,50),li:ck('li_fat_id')||void 0};if(ct){b.ct=ct;ct=''}if(n.webdriver)b.wd=1;
try{w.fetch(C,{method:'POST',body:JSON.stringify(b),keepalive:true,credentials:'omit',headers:{'content-type':'text/plain'}})}catch(e){}flush()}
function cmd(c,a,b){if(c==='consent'){if(a==='granted'){if(on||dnt())return;on=1;var m=/[?&]fo_ct=([^&#]*)/.exec(l.search||'');try{ct=m?decodeURIComponent(m[1]):''}catch(e){ct=''}ev('PageView')}
else if(a==='denied'){on=0;q=[];ct='';sc('fo_vid','',0);sc('fo_sid','',0);d.cookie='fo_vid=;path=/;max-age=0';d.cookie='fo_sid=;path=/;max-age=0'}}
else if(c==='event'){if(a)ev('Custom',String(a).slice(0,64),b)}else if(c==='page'){if(on)ev('PageView')}}
var pre=(w.ops&&w.ops.q)||[],i;w.ops=function(){cmd.apply(null,arguments)};for(i=0;i<pre.length;i++)cmd.apply(null,pre[i]);
})(window);`;

/** The script served at /p/t/s.js: under 4 KB minified, no dependencies, does nothing until the site calls
 *  ops('consent', 'granted'); then sets fo_vid (CookieDomain, 395 days) and fo_sid (30 min idle), sends page views,
 *  identifies from a `fo_ct` link parameter, and drops queued events if consent is withdrawn. Honors DNT when set. */
export function trackingScript(settings: Row, collectUrl: string): string {
  return SCRIPT.replace('%C%', () => jsLiteral(String(collectUrl)))
    .replace('%D%', () => jsLiteral(typeof settings.CookieDomain === 'string' ? settings.CookieDomain : ''))
    .replace('%T%', () => (settings.RespectDoNotTrack === false ? '0' : '1'));
}

/** Ruling 2: strips the query except utm_*, fo_ct and the ad click ids (each capped at 512), drops the fragment, caps at 2 KB. */
export function cleanUrl(url: string): string {
  if (typeof url !== 'string' || !url) return '';
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return '';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
  const ids: readonly string[] = CLICK_ID_KEYS; // P5 5.K: ad click ids kept, each capped
  const kept = [...u.searchParams].filter(([k]) => k.toLowerCase().startsWith('utm_') || k === 'fo_ct' || ids.includes(k))
    .map(([k, v]) => [k, ids.includes(k) ? v.slice(0, CLICK_ID_MAX) : v]);
  const qs = kept.length ? `?${new URLSearchParams(kept).toString()}` : '';
  return `${u.protocol}//${u.host}${u.pathname}${qs}`.slice(0, URL_MAX);
}

function signingSecret(): string {
  const v = process.env.OPS_SIGNING_SECRET;
  if (v) return v;
  if (process.env.NODE_ENV === 'production') throw new OpsError('INTERNAL', 'The signing secret is not configured.', 'Set OPS_SIGNING_SECRET.');
  return DEV_SECRET;
}

/** Daily-rotating keyed hash of IP and user agent (Ruling 2); the IP itself is never stored. */
export function clientHash(ip: string, userAgent: string, now: Date): string {
  const dailyKey = createHmac('sha256', signingSecret()).update(`p3.client:${now.toISOString().slice(0, 10)}`).digest();
  return createHmac('sha256', dailyKey).update(`${ip}|${userAgent}`).digest('hex');
}

/** True when the user agent matches BOT_UA_PATTERNS or is empty. */
export function isBotAgent(userAgent: string): boolean {
  const ua = (userAgent ?? '').toLowerCase();
  return !ua.trim() || BOT_UA_PATTERNS.some((p) => ua.includes(p));
}

const hostOf = (url: string): string | null => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
};
const allowedHosts = (s: Row): string[] => (Array.isArray(s.AllowedHosts) ? s.AllowedHosts.filter((h: unknown) => typeof h === 'string').map((h: string) => h.toLowerCase()) : []);

/** The Origin header value when tracking is on and its host is in AllowedHosts, else null (used for CORS). */
export async function allowedOrigin(db: Db, origin: string | null): Promise<string | null> {
  if (!origin) return null;
  const s = await trackingSettingsRow(await systemCtx(db));
  const host = hostOf(origin);
  return s.Enabled && host && allowedHosts(s).includes(host) ? origin : null;
}

const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : '');

function utmOf(url: string): Record<string, string> | null {
  try {
    const p = new URL(url).searchParams;
    const out: Record<string, string> = {};
    for (const k of UTM_KEYS) { const v = p.get(k); if (v) out[k] = clean(v, 200); }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}
const pathOf = (url: string) => {
  try {
    return new URL(url).pathname.slice(0, PATH_MAX);
  } catch {
    return '';
  }
};

function propsOf(v: unknown): Record<string, string | number | boolean> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, x] of Object.entries(v).slice(0, 50)) {
    const key = clean(k, 64);
    if (!key) continue;
    const val = typeof x === 'string' ? clean(x, 500) : typeof x === 'number' && Number.isFinite(x) ? x : typeof x === 'boolean' ? x : undefined;
    if (val === undefined) continue;
    out[key] = val;
    if (JSON.stringify(out).length > PROPS_MAX) { delete out[key]; break; }
  }
  return Object.keys(out).length ? out : null;
}

/** /p/t/c: refuses without consent 'granted', from a host not in AllowedHosts, or above the per-visitor rate; flags bots
 *  (BOT_UA_PATTERNS, navigator.webdriver flag); caps every string; dedupes on event key; first sight creates the Visitor. */
export async function collect(db: Db, payload: unknown, req: { userAgent: string; ip: string; origin: string; now?: Date }): Promise<{ accepted: number; duplicate: number; dropped: number }> {
  const now = req.now ?? new Date();
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalid('The tracking payload is not valid.');
  const p = payload as Record<string, unknown>;
  if (p.consent !== 'granted') throw new OpsError('PERMISSION_DENIED', 'Tracking needs the visitor\'s consent.', 'Call ops(\'consent\', \'granted\') first.');
  const ctx = await systemCtx(db, now);
  const settings = await trackingSettingsRow(ctx);
  if (!settings.Enabled) throw new OpsError('UNAVAILABLE', 'Website tracking is off.', 'Turn it on in tracking settings.');
  const hosts = allowedHosts(settings);
  const originHost = req.origin ? hostOf(req.origin) : null;
  if (!originHost || !hosts.includes(originHost)) throw new OpsError('PERMISSION_DENIED', 'This site may not send tracking events.', 'Add its host to AllowedHosts.');
  if (p.v !== 1 || typeof p.vid !== 'string' || !ID_RE.test(p.vid) || typeof p.sid !== 'string' || !ID_RE.test(p.sid) || !Array.isArray(p.events)) {
    throw invalid('The tracking payload is not valid.');
  }
  const vid = p.vid;
  const sid = p.sid;
  const list = p.events as unknown[];
  const max = Math.max(0, Number(settings.MaxEventsPerVisitorPerMinute ?? 60));
  const since = new Date(now.getTime() - 60_000).toISOString();
  const [{ n: recent } = { n: 0 }] = await rows<{ n: number }>(db, sql`select count(*)::int as "n" from "web_event"
    where "visitor_id" = ${vid} and "received_at" > ${since}::timestamptz`);
  const room = max - recent;
  if (room <= 0) throw new OpsError('RATE_LIMITED', 'Too many events from this visitor.', 'Wait a minute and try again.');

  const [sess] = await rows<{ visitor_id: string; is_bot: boolean | null; page_views: number | null; id: string }>(db,
    sql`select "id", "visitor_id", "is_bot", "page_views" from "web_session" where "session_id" = ${sid}`);
  if (sess && sess.visitor_id !== vid) throw invalid('The tracking payload is not valid.');

  const ua = clean(req.userAgent, 4096);
  const bot = isBotAgent(ua) || p.wd === 1 || p.wd === true;
  let dropped = 0;
  const seen = new Set<string>();
  let dupInPayload = 0;
  const events: Row[] = [];
  for (const raw of list.slice(0, EVENTS_PER_CALL)) {
    const e = raw as Record<string, unknown> | null;
    const type = e && typeof e.type === 'string' ? e.type : '';
    const url = e ? cleanUrl(String(e.url ?? '')) : '';
    const host = url ? hostOf(url) : null;
    if (!e || !SCRIPT_TYPES.has(type) || !host || !hosts.includes(host) || typeof e.key !== 'string' || !KEY_RE.test(e.key)) { dropped++; continue; }
    const name = type === 'Custom' ? clean(e.name, NAME_MAX) : type;
    if (!name) { dropped++; continue; }
    const key = `s:${vid}:${e.key}`;
    if (seen.has(key)) { dupInPayload++; continue; }
    seen.add(key);
    const at = typeof e.at === 'number' && Number.isFinite(e.at) && e.at <= now.getTime() + 300_000 && e.at >= now.getTime() - 86_400_000 ? new Date(e.at) : now;
    events.push({
      VisitorId: vid, SessionId: sid, Type: type, Name: name.slice(0, NAME_MAX), Url: url.slice(0, URL_MAX), Path: pathOf(url).slice(0, PATH_MAX),
      Referrer: cleanUrl(String(e.referrer ?? '')).slice(0, URL_MAX) || null,
      Utm: utmOf(url), Properties: propsOf(e.props), IsBot: bot, Source: 'Script', EventKey: key, OccurredAt: at.toISOString(), ReceivedAt: now.toISOString(),
    });
  }
  dropped += Math.max(0, list.length - EVENTS_PER_CALL);
  if (events.length > room) { dropped += events.length - room; events.length = room; }

  const existing = events.length ? new Set((await rows<{ k: string }>(db, sql`select "event_key" as "k" from "web_event"
    where "event_key" in (${sql.join(events.map((e) => sql`${e.EventKey}`), sql`, `)})`)).map((r) => r.k)) : new Set<string>();
  const fresh = events.filter((e) => !existing.has(e.EventKey as string));
  let duplicate = dupInPayload + (events.length - fresh.length);
  if (!fresh.length) return { accepted: 0, duplicate, dropped };

  // Visitor: first sight creates it with the first touch; later sights move LastSeenAt.
  const first = fresh[0]!;
  await ledger.upsert(ctx, 'Visitor', [{
    VisitorId: vid, FirstSeenAt: now.toISOString(), LastSeenAt: now.toISOString(),
    FirstTouch: bot ? null : { utm: first.Utm ?? null, // P5 5.K: bot sessions never set touches
      referrer: String(first.Referrer ?? '').slice(0, URL_MAX) || null, landingPath: String(first.Path ?? '').slice(0, PATH_MAX) || null },
  }], ['VisitorId'], ['LastSeenAt']);
  if (typeof p.ct === 'string' && p.ct.length <= 1024) await identifyFromLinkToken(db, { visitorId: vid, token: p.ct, now });
  const [vis] = await rows<{ contact_id: string | null }>(db, sql`select "contact_id" from "visitor" where "visitor_id" = ${vid}`);
  if (vis?.contact_id && !bot) for (const e of fresh) e.ContactId = vis.contact_id;

  // recordWebEvent is idempotent on EventKey and emits event.received and scoring for a known, non-bot contact.
  let accepted = 0;
  for (const one of fresh) {
    if ((await recordWebEvent(ctx, one)).inserted) accepted++;
    else duplicate++;
  }
  if (!accepted) return { accepted, duplicate, dropped };

  const views = fresh.filter((e) => e.Type === 'PageView').length;
  if (!sess) {
    // P5 5.K: ClickIds once per session, from the first event's URL, else the li_fat_id cookie the script passed.
    const li = typeof p.li === 'string' && /^[A-Za-z0-9._~%+\/=-]{1,512}$/.test(p.li) ? p.li : '';
    const clickIds = clickIdsFromUrl(String(first.Url ?? ''), now) ?? (li ? clickIdsFrom({ li_fat_id: li }, now) : null);
    const row: Row = {
      SessionId: sid, VisitorId: vid, StartedAt: now.toISOString(), LastAt: now.toISOString(), ClientHash: clientHash(req.ip, ua, now),
      UserAgent: ua.slice(0, UA_MAX), LandingPath: String(first.Path ?? '').slice(0, PATH_MAX) || null, Referrer: String(first.Referrer ?? '').slice(0, URL_MAX) || null, Utm: first.Utm ?? null, IsBot: bot, PageViews: views,
      ClickIds: clickIds,
    };
    await ledger.upsert(ctx, 'WebSession', [row], ['SessionId'], ['LastAt']);
    const touch = vis?.contact_id && !bot ? touchFromSession(row) : null; // P5 5.K: a known contact's session moves its touches
    if (touch) await applyTouch(ctx, vis!.contact_id!, touch);
  } else {
    await ledger.update(ctx, 'WebSession', [sess.id], { LastAt: now.toISOString(), PageViews: (sess.page_views ?? 0) + views, IsBot: !!sess.is_bot || bot });
  }
  return { accepted, duplicate, dropped };
}

const BATCH = 5000;

/** Deletes web events and sessions older than RetentionDays (job web.retention, daily, batches of 5,000). */
export async function purgeExpired(ctx: Ctx, now?: Date): Promise<{ deleted: number }> {
  need(ctx, 'marketing.configure', 'purge old website data');
  const at = now ?? ctx.now;
  const s = await trackingSettingsRow(ctx);
  const days = Math.max(1, Math.trunc(Number(s.RetentionDays ?? 395)));
  const cutoff = new Date(at.getTime() - days * 86_400_000).toISOString();
  let deleted = 0;
  for (const [table, column] of [['web_event', 'occurred_at'], ['web_session', 'last_at']] as const) {
    for (;;) {
      const t = sql.raw(`"${table}"`);
      const gone = await rows<{ id: string }>(ctx.db, sql`delete from ${t} where "id" in (select "id" from ${t}
        where ${sql.raw(`"${column}"`)} < ${cutoff}::timestamptz limit ${BATCH}) returning "id"`);
      deleted += gone.length;
      if (gone.length < BATCH) break;
    }
  }
  return { deleted };
}

register('web.retention', async (ctx) => { await purgeExpired(ctx); });
schedule('web.retention', 1440, 'web.retention');
