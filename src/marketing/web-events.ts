/** Custom events API and the shared web-event insert (package 3.4). */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { AUTH_FAIL_LIMIT, authFailureBucket, authFailures, STATUS_FOR } from '../api/rest';
import { emitSignal } from '../automation/signals';
import { API_KEY_PATTERN, authenticateApiKey } from '../platform/api-keys';
import { need, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import * as ledger from '../platform/ledger';
import { hit } from '../public/ratelimit';
import { verifyToken } from '../public/tokens';
import { identify, identifyFromLinkToken } from './identity';
import { WEB_EVENT_TYPES } from './p3-objects';
import type { EventMatch, WebEventType } from './p3-types';
import { applyEvent } from './scoring';
import { cleanUrl } from './tracking';

const URL_MAX = 2048;
const PATH_MAX = 512;
const NAME_MAX = 64;
const PROPS_MAX = 2048;
const ID_MAX = 64;
const KEY_MAX = 300;
const EVENTS_PER_CALL = 100;
/** Ruling 4: events per key per minute. */
export const EVENTS_PER_KEY_PER_MINUTE = 600;
const WINDOW_SECONDS = 60;
const MAX_BODY = 512 * 1024;
const BACKDATE_MS = 30 * 86_400_000;
const FUTURE_MS = 5 * 60_000;
const VISITOR_RE = /^[A-Za-z0-9_-]{22}$/;
const EVENT_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}$/;
/** Types an API caller may report; FormSubmit, EmailClick and Booking are recorded only by the server. */
const API_TYPES = new Set<string>(['Custom', 'PageView', 'FormView', 'LinkClick', 'Download']);
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];
/** Same purpose as identity.contactLinkToken; verified here to name the contact of a token-only event. */
const CT_PURPOSE = 'p3.ct';
/** Any spelling of an internal contact id field: refused (Ruling 4). */
const isContactIdKey = (k: string) => k.toLowerCase().replace(/[^a-z]/g, '') === 'contactid';

const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : '');
const str = (v: unknown, max: number): string | null => clean(v, max) || null;
const pathOf = (url: string) => {
  try {
    return new URL(url).pathname.slice(0, PATH_MAX);
  } catch {
    return '';
  }
};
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
const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** JSON at most `max` characters, else null; visitor-supplied values are copied, never interpreted. */
const jsonCapped = (v: unknown, max: number): Record<string, unknown> | null => (isPlain(v) && JSON.stringify(v).length <= max ? v : null);
const isoOf = (v: unknown, fallback: Date): string => {
  if (v == null || v === '') return fallback.toISOString();
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? fallback.toISOString() : d.toISOString();
};

/** Shared insert used by 3.2 to 3.5, B1 and B2; idempotent on EventKey; emits event.received when a contact is known. */
export async function recordWebEvent(ctx: Ctx, event: Omit<Row, 'id'>): Promise<{ inserted: boolean }> {
  const e = event as Row;
  const key = typeof e.EventKey === 'string' ? e.EventKey.slice(0, KEY_MAX) : '';
  if (!key) throw invalid('A web event needs an EventKey.');
  const type = String(e.Type ?? '');
  const url = cleanUrl(String(e.Url ?? ''));
  const bot = e.IsBot === true;
  const visitorId = str(e.VisitorId, ID_MAX);
  let contactId = str(e.ContactId, ID_MAX);
  if (!contactId && visitorId && !bot) {
    const [v] = await rows<{ contact_id: string | null }>(ctx.db, sql`select "contact_id" from "visitor" where "visitor_id" = ${visitorId}`);
    contactId = v?.contact_id ?? null;
  }
  const row: Row = {
    ...e,
    VisitorId: visitorId, ContactId: contactId, SessionId: str(e.SessionId, ID_MAX), Type: type,
    Name: clean(e.Name, NAME_MAX) || type, Url: url || null, Path: (clean(e.Path, PATH_MAX) || pathOf(url)) || null,
    Referrer: cleanUrl(String(e.Referrer ?? '')).slice(0, URL_MAX) || null,
    Utm: jsonCapped(e.Utm, PROPS_MAX) ?? (url ? utmOf(url) : null), Properties: jsonCapped(e.Properties, PROPS_MAX), IsBot: bot,
    EventKey: key, OccurredAt: isoOf(e.OccurredAt, ctx.now), ReceivedAt: isoOf(e.ReceivedAt, ctx.now),
  };
  const ids = await ledger.upsert(ctx, 'WebEvent', [row], ['EventKey'], []);
  if (!ids.length) return { inserted: false };
  if (bot || !contactId) return { inserted: true };

  const props = (row.Properties ?? {}) as Record<string, unknown>;
  const formId = typeof props.formId === 'string' ? props.formId.slice(0, ID_MAX) : undefined;
  const linkId = typeof props.linkId === 'string' ? props.linkId.slice(0, ID_MAX) : undefined;
  const at = new Date(row.OccurredAt as string);
  await emitSignal(ctx, {
    kind: 'event.received', subjectType: 'Contact', subjectId: contactId, contactId,
    payload: { type, name: row.Name, path: row.Path ?? null, formId: formId ?? null, linkId: linkId ?? null },
    dedupeKey: `ev:${key}`, at,
  });
  const match: EventMatch & { sourceKey: string } = { type: type as WebEventType, name: row.Name as string, sourceKey: key };
  if (row.Path) match.pathPrefix = row.Path as string;
  if (formId) match.formId = formId;
  if (linkId) match.linkId = linkId;
  await applyEvent(ctx, { contactId, match, at });
  return { inserted: true };
}

// ── Events API ─────────────────────────────────────────────────────────────────────────────────────

class EventError extends Error {}
const fail = (m: string): never => { throw new EventError(m); };

async function contactByEmail(ctx: Ctx, email: string): Promise<string | null> {
  const found = await rows<{ id: string }>(ctx.db, sql`select "id" from "contact" where lower("email") = ${email.toLowerCase()} and not "is_deleted" limit 2`);
  return found.length === 1 ? found[0]!.id : null; // two contacts with one address: never guess
}

async function contactByToken(ctx: Ctx, token: string, now: Date): Promise<string | null> {
  let sendId: unknown;
  try {
    sendId = verifyToken(CT_PURPOSE, token, now).s;
  } catch {
    return null;
  }
  if (typeof sendId !== 'string' || !sendId) return null;
  const [s] = await rows<{ contact_id: string | null }>(ctx.db, sql`select "contact_id" from "send" where "id" = ${sendId}`);
  return s?.contact_id ?? null;
}

type Outcome = 'accepted' | 'duplicate' | 'unmatched';

async function ingestOne(ctx: Ctx, raw: unknown, now: Date, seen: Set<string>): Promise<Outcome> {
  if (!isPlain(raw)) fail('Each event must be a JSON object.');
  const ev = raw as Record<string, unknown>;
  if (Object.keys(ev).some(isContactIdKey)) fail('Name the contact by email or identify token, never by an internal id.');
  const eventKey = ev.eventKey;
  if (typeof eventKey !== 'string' || !EVENT_KEY_RE.test(eventKey)) fail('eventKey is required: 1 to 128 letters, digits, ".", "_", ":" or "-".');
  const type = ev.type == null ? 'Custom' : String(ev.type);
  if (!API_TYPES.has(type)) fail(`type must be one of ${[...API_TYPES].join(', ')}.`);
  const name = type === 'Custom' ? clean(ev.name, NAME_MAX).trim() : type;
  if (!name) fail('A Custom event needs a name (at most 64 characters).');
  let properties: Record<string, unknown> | null = null;
  if (ev.properties != null) {
    if (!isPlain(ev.properties)) fail('properties must be a JSON object.');
    if (JSON.stringify(ev.properties).length > PROPS_MAX) fail('properties are larger than 2 KB.');
    properties = ev.properties as Record<string, unknown>;
  }
  const visitorId = ev.visitorId == null ? null : String(ev.visitorId);
  if (visitorId != null && !VISITOR_RE.test(visitorId)) fail('visitorId must be the 22-character fo_vid value.');
  const email = ev.email == null ? null : String(ev.email).trim();
  if (email != null && !EMAIL_RE.test(email)) fail('email is not a valid address.');
  const token = ev.token == null ? null : String(ev.token);
  if (token != null && (!token || token.length > 1024)) fail('token is not a valid identify token.');
  if (!email && !token && !visitorId) fail('Name the person by email, identify token or visitorId.');
  let occurred = now;
  if (ev.occurredAt != null) {
    const d = new Date(String(ev.occurredAt));
    if (Number.isNaN(d.getTime()) || d.getTime() > now.getTime() + FUTURE_MS || d.getTime() < now.getTime() - BACKDATE_MS) {
      fail('occurredAt must be an ISO date-time within the last 30 days.');
    }
    occurred = d;
  }
  const url = ev.url == null ? '' : cleanUrl(String(ev.url));
  if (ev.url != null && !url) fail('url must be an http or https URL.');

  // Keys are scoped to the key owner so two integrations cannot collide or overwrite each other.
  const key = `a:${ctx.actor.userId}:${eventKey as string}`;
  if (seen.has(key)) return 'duplicate';
  seen.add(key);

  let contactId: string | null = null;
  if (email) contactId = await contactByEmail(ctx, email);
  if (!contactId && token) contactId = await contactByToken(ctx, token, now);
  if (!contactId && !visitorId) {
    const [dup] = await rows(ctx.db, sql`select 1 from "web_event" where "event_key" = ${key}`);
    return dup ? 'duplicate' : 'unmatched';
  }
  const [dup] = await rows(ctx.db, sql`select 1 from "web_event" where "event_key" = ${key}`);
  if (dup) return 'duplicate';
  if (visitorId && contactId) {
    if (token && !email) await identifyFromLinkToken(ctx.db, { visitorId, token, now });
    else await identify(ctx, { visitorId, contactId, by: 'Api', at: now });
  }
  const r = await recordWebEvent(ctx, {
    VisitorId: visitorId, ContactId: contactId, Type: type, Name: name, Url: url || null, Path: url ? pathOf(url) : null,
    Referrer: ev.referrer == null ? null : cleanUrl(String(ev.referrer)) || null, Properties: properties, IsBot: false, Source: 'Api',
    EventKey: key, OccurredAt: occurred.toISOString(), ReceivedAt: now.toISOString(),
  });
  return r.inserted ? 'accepted' : 'duplicate';
}

/** POST /api/v1/events with a REST API key whose owner holds marketing.sendEvents (Ruling 4). Up to 100 events per call;
 *  each needs `eventKey`; identity by email (matched, never created), identify token, or anonymous visitorId; never an
 *  internal id; properties at most 2 KB; rate limited per key. Idempotent. */
export async function ingestEvents(ctx: Ctx, body: unknown, now?: Date): Promise<{ accepted: number; duplicate: number; unmatched: number; errors: { index: number; message: string }[] }> {
  need(ctx, 'marketing.sendEvents', 'send events through the events API');
  const at = now ?? ctx.now;
  const events = isPlain(body) ? body.events : undefined;
  if (!Array.isArray(events)) throw invalid('The body must be {"events": [...]}.', 'Send a JSON object with an "events" array of 1 to 100 events.');
  if (events.length > EVENTS_PER_CALL) {
    throw invalid(`At most ${EVENTS_PER_CALL} events per call; this call had ${events.length}. Nothing was recorded.`, 'Split the events across several calls.');
  }
  const c: Ctx = { ...ctx, now: at };
  const out = { accepted: 0, duplicate: 0, unmatched: 0, errors: [] as { index: number; message: string }[] };
  const seen = new Set<string>();
  for (let i = 0; i < events.length; i++) {
    try {
      out[await ingestOne(c, events[i], at, seen)]++;
    } catch (e) {
      if (e instanceof EventError) out.errors.push({ index: i, message: e.message });
      else if (e instanceof OpsError && e.code === 'VALIDATION') out.errors.push({ index: i, message: e.message });
      else throw e;
    }
  }
  return out;
}

// ── Route handler (src/app/api/v1/events/route.ts) ─────────────────────────────────────────────────

const respond = (status: number, payload: unknown, headers?: Record<string, string>): Response =>
  new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
const failure = (e: OpsError, headers?: Record<string, string>) => respond(STATUS_FOR[e.code], { ok: false, error: e.toJSON() }, headers);

async function readJson(req: Request): Promise<unknown> {
  const tooBig = () => invalid('The request body is larger than 512 KB.', 'Send at most 100 events per call.');
  const claimed = Number(req.headers.get('content-length'));
  if (Number.isFinite(claimed) && claimed > MAX_BODY) throw tooBig();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (req.body) {
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) { await reader.cancel().catch(() => undefined); throw tooBig(); }
      chunks.push(value);
    }
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw invalid('The request body is not valid JSON.', 'Send {"events": [...]} with Content-Type: application/json.');
  }
}

/** Counts `n` events against the key in a fixed one-minute window (rate-limit counter; no IP in the bucket). */
async function countEvents(db: Db, prefix: string, n: number, now: Date): Promise<{ allowed: boolean; resetAt: Date }> {
  const ms = WINDOW_SECONDS * 1000;
  const start = Math.floor(now.getTime() / ms) * ms;
  const [r] = await rows<{ hits: number }>(db, sql`
    insert into "rate_limit" ("bucket", "window_start", "hits") values (${`api-events:${prefix}`}, ${new Date(start).toISOString()}::timestamptz, ${n})
    on conflict ("bucket", "window_start") do update set "hits" = "rate_limit"."hits" + ${n}
    returning "hits"`);
  return { allowed: Number(r?.hits ?? n) <= EVENTS_PER_KEY_PER_MINUTE, resetAt: new Date(start + ms) };
}

/** POST /api/v1/events: authenticates the API key (failures limited per client IP, shared with the REST API), rate limits per key (600 events a minute), ingests, and answers the
 *  REST envelope `{ok, data}` or `{ok:false, error}`. Never records the caller's IP. */
export async function handleEvents(req: Request, deps?: { db?: Db; now?: Date }): Promise<Response> {
  const requestId = randomUUID();
  try {
    if (req.method.toUpperCase() !== 'POST') throw new OpsError('UNSUPPORTED', `${req.method} is not available on this path.`, 'Use POST.');
    const db = deps?.db ?? (await (await import('../services')).database()).db;
    const now = deps?.now ?? new Date();
    const bucket = authFailureBucket(req);
    const failures = await authFailures(db, bucket, now);
    if (failures.hits >= AUTH_FAIL_LIMIT) {
      const retry = Math.min(WINDOW_SECONDS, Math.max(1, Math.ceil((failures.resetAt.getTime() - now.getTime()) / 1000)));
      return failure(new OpsError('RATE_LIMITED', 'Too many failed sign-ins from this address.', 'Check the API key, wait a minute and try again.'), { 'Retry-After': String(retry) });
    }
    let ctx: Ctx;
    try {
      ctx = await authenticateApiKey(db, req.headers.get('authorization'), now);
    } catch (e) {
      if (e instanceof OpsError && e.code === 'UNAUTHENTICATED') await hit(db, bucket, AUTH_FAIL_LIMIT, WINDOW_SECONDS, now);
      throw e;
    }
    need(ctx, 'marketing.sendEvents', 'send events through the events API');
    const body = await readJson(req);
    const events = isPlain(body) && Array.isArray(body.events) ? body.events : null;
    if (events && events.length > 0 && events.length <= EVENTS_PER_CALL) {
      const prefix = API_KEY_PATTERN.exec(/^Bearer\s+(\S+)/i.exec(req.headers.get('authorization')?.trim() ?? '')?.[1] ?? '')?.[1] ?? 'unknown';
      const rate = await countEvents(db, prefix, events.length, now);
      if (!rate.allowed) {
        const retry = Math.min(WINDOW_SECONDS, Math.max(1, Math.ceil((rate.resetAt.getTime() - now.getTime()) / 1000)));
        return failure(new OpsError('RATE_LIMITED', 'Too many events for this API key. Nothing was recorded.', `At most ${EVENTS_PER_KEY_PER_MINUTE} events a minute; wait and try again.`), { 'Retry-After': String(retry) });
      }
    }
    return respond(200, { ok: true, data: await ingestEvents(ctx, body, now) });
  } catch (e) {
    if (e instanceof OpsError) return failure(e);
    console.error(`[events ${requestId}]`, e);
    return failure(new OpsError('INTERNAL', 'Something went wrong on the server.', `Try again; replays are safe. If it repeats, report request ${requestId}.`));
  }
}
