/**
 * REST API v1 (package 0.6): /api/v1/{object} and /api/v1/{object}/{id} over six record verbs (no delete).
 *   GET    /{object}?fields=a,b&where=<json>&orderBy=<json>&limit=&cursor=&includeDeleted=   → records.query
 *   POST   /{object}                 body: values                                           → records.create
 *   PUT    /{object}                 body: {keyFields: string[], values}                    → records.upsert
 *   GET    /{object}/{id}                                                                   → records.get
 *   PATCH  /{object}/{id}            body: values; optional If-Match: SystemModstamp        → records.update
 *   DELETE /{object}/{id}  → 405 UNSUPPORTED, hint: delete in the app or through the MCP confirm flow
 *   POST   /{object}/{id}/undelete                                                          → records.undelete
 * Envelope and error bodies match MCP: {ok:true,data} | {ok:false,error:{code,message,hint,details}}.
 * A human decision must not be reachable in one step with an API key: no delete, and any object whose `write`
 * permission is marked `human` in the catalog is refused for writes (UNSUPPORTED). No `agent.connect` needed.
 * Writes accept Idempotency-Key (IdempotencyKey table, Tool = "api:<METHOD> <Object>"). Rate limit: 120/min per key.
 */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { withTx, type Ctx } from '../platform/context';
import { invalid, OpsError, type ErrorCode } from '../platform/errors';
import { API_KEY_PATTERN, authenticateApiKey } from '../platform/api-keys';
import { PERMISSIONS } from '../platform/permissions';
import * as rec from '../platform/records';
import { clientIp } from '../public/route';
import { hit } from '../public/ratelimit';
import { keyedHash } from '../public/tokens';

export interface RestParams { object: string; id?: string; action?: 'undelete' }

export const STATUS_FOR: Record<ErrorCode, number> = {
  PERMISSION_DENIED: 403, NOT_FOUND: 404, VALIDATION: 400, AMBIGUOUS: 409, CONFLICT: 409, PERIOD_CLOSED: 409,
  CONFIRMATION_REQUIRED: 409, CONFIRMATION_INVALID: 409, UNAUTHENTICATED: 401, UNSUPPORTED: 422, RATE_LIMITED: 429, UNAVAILABLE: 503,
  INTERNAL: 500,
  TOKEN_REVOKED: 409, // Phase 5: an ad platform refused the stored token; reconnect.
};

const MAX_BODY = 1024 * 1024;
/** Failed API-key authentications per client IP per minute (REST and events APIs). */
export const AUTH_FAIL_LIMIT = 20;
/** The auth-failure bucket for a request's client: keyed hash of the IP, never the raw address. */
export const authFailureBucket = (req: Request): string => `api-auth:${keyedHash(clientIp(req))}`;
const KEY_LIMIT = 120;
const WINDOW_SECONDS = 60;

interface Out { status: number; text: string; headers?: Record<string, string> }
const respond = (o: Out): Response =>
  new Response(o.text, { status: o.status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...o.headers } });
const okOut = (status: number, data: unknown): Out => ({ status, text: JSON.stringify({ ok: true, data: data ?? null }) });
const failOut = (e: OpsError, status = STATUS_FOR[e.code], headers?: Record<string, string>): Out =>
  ({ status, text: JSON.stringify({ ok: false, error: e.toJSON() }), headers });
const limitedOut = (resetAt: Date, now: Date): Out => {
  const retry = Math.min(WINDOW_SECONDS, Math.max(1, Math.ceil((resetAt.getTime() - now.getTime()) / 1000)));
  return failOut(new OpsError('RATE_LIMITED', 'Too many requests.', 'Wait a moment and try again.'), 429, { 'Retry-After': String(retry) });
};
const unsupported = (message: string, hint: string, status = STATUS_FOR.UNSUPPORTED) => failOut(new OpsError('UNSUPPORTED', message, hint), status);

/** Reads the body up to the limit, whatever Content-Length claims. */
async function readBody(req: Request): Promise<string> {
  const tooBig = () => invalid('The request body is larger than 1 MB.', 'Send smaller requests, or split the work across several calls.');
  const claimed = Number(req.headers.get('content-length'));
  if (Number.isFinite(claimed) && claimed > MAX_BODY) throw tooBig();
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) { await reader.cancel().catch(() => undefined); throw tooBig(); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const isObject = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);

async function jsonBody(req: Request): Promise<Row> {
  const text = await readBody(req);
  if (!text.trim()) throw invalid('This request needs a JSON body.', 'Send a JSON object with Content-Type: application/json.');
  let v: unknown;
  try { v = JSON.parse(text); } catch { throw invalid('The request body is not valid JSON.', 'Send a JSON object with Content-Type: application/json.'); }
  if (!isObject(v)) throw invalid('The request body must be a JSON object.');
  return v;
}

function jsonParam(url: URL, name: string): unknown {
  const raw = url.searchParams.get(name);
  if (raw == null || raw === '') return undefined;
  try { return JSON.parse(raw); } catch { throw invalid(`"${name}" is not valid JSON.`, `Pass ${name} as URL-encoded JSON.`); }
}

function queryOpts(url: URL): rec.QueryOpts {
  const opts: rec.QueryOpts = {};
  const fields = url.searchParams.get('fields');
  if (fields) opts.fields = fields.split(',').map((s) => s.trim()).filter(Boolean);
  const where = jsonParam(url, 'where');
  if (where !== undefined) {
    if (!Array.isArray(where) || !where.every(isObject)) throw invalid('"where" must be a JSON array of {field, op, value} filters.');
    opts.where = where as rec.Filter[];
  }
  const orderBy = jsonParam(url, 'orderBy');
  if (orderBy !== undefined) {
    if (!Array.isArray(orderBy) || !orderBy.every(isObject)) throw invalid('"orderBy" must be a JSON array of {field, dir} sorts.');
    opts.orderBy = orderBy as NonNullable<rec.QueryOpts['orderBy']>;
  }
  const limit = url.searchParams.get('limit');
  if (limit) {
    if (!/^\d+$/.test(limit)) throw invalid('"limit" must be a whole number.');
    opts.limit = Number(limit);
  }
  const cursor = url.searchParams.get('cursor');
  if (cursor) opts.cursor = cursor;
  if (url.searchParams.get('includeDeleted') === 'true') opts.includeDeleted = true;
  return opts;
}

/** Failed authentications counted in a bucket this minute, without counting one. Windows are fixed-length and aligned to the epoch, as in public/ratelimit.ts. */
export async function authFailures(db: Db, bucket: string, now: Date): Promise<{ hits: number; resetAt: Date }> {
  const ms = WINDOW_SECONDS * 1000;
  const start = Math.floor(now.getTime() / ms) * ms;
  const [r] = await rows<{ hits: number }>(db, sql`select "hits" from "rate_limit" where "bucket" = ${bucket} and "window_start" = ${new Date(start).toISOString()}::timestamptz`);
  return { hits: Number(r?.hits ?? 0), resetAt: new Date(start + ms) };
}

interface Stored { id: string; tool: string; args_hash: string | null; result: { status: number; text: string } | null; expired: boolean }

async function priorIdempotent(ctx: Ctx, key: string): Promise<Stored | undefined> {
  const [r] = await rows<Stored>(ctx.db, sql`select "id", "tool", "args_hash", "result", ("expires_at" <= ${ctx.now.toISOString()}::timestamptz) as expired
    from "idempotency_key" where "user_id" = ${ctx.actor.userId} and "name" = ${key} and "tool" like 'api:%' and not "is_deleted" limit 1`);
  return r;
}

/** Stores the response for 24 hours. An expired row for the same key is refreshed, because (user, tool, name) is unique. */
async function remember(ctx: Ctx, prior: Stored | undefined, tool: string, key: string, argsHash: string, out: Out): Promise<void> {
  const fields = { ArgsHash: argsHash, Result: { status: out.status, text: out.text }, ExpiresAt: new Date(ctx.now.getTime() + 864e5).toISOString() };
  if (prior) await rec.update(ctx, 'IdempotencyKey', prior.id, { ...fields, Tool: tool }, { system: true });
  else await rec.create(ctx, 'IdempotencyKey', { Name: key, UserId: ctx.actor.userId, Tool: tool, ...fields }, { system: true });
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH';

/** Runs the verb. Returns what to send and whether it changed data. */
async function dispatch(ctx: Ctx, req: Request, method: Method, p: RestParams, url: URL, body: Row | undefined): Promise<Out> {
  if (method === 'GET') {
    return okOut(200, p.id ? await rec.get(ctx, p.object, p.id) : await rec.query(ctx, p.object, queryOpts(url)));
  }
  if (p.action === 'undelete') return okOut(200, await rec.undelete(ctx, p.object, p.id!));
  if (method === 'POST') return okOut(201, await rec.create(ctx, p.object, body!));
  if (method === 'PUT') {
    const keyFields = body!.keyFields;
    if (!Array.isArray(keyFields) || !keyFields.length || !keyFields.every((k) => typeof k === 'string')) {
      throw invalid('PUT needs "keyFields", a non-empty array of field names.', 'Send {"keyFields": ["Name"], "values": {...}}.');
    }
    if (!isObject(body!.values)) throw invalid('PUT needs "values", an object of field values.', 'Send {"keyFields": ["Name"], "values": {...}}.');
    const r = await rec.upsert(ctx, p.object, keyFields as string[], body!.values);
    return okOut(r.created ? 201 : 200, r.record);
  }
  const ifMatch = req.headers.get('if-match')?.trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1');
  // records.update makes SystemModstamp strictly increase, so a stale If-Match never matches twice.
  return okOut(200, await rec.update(ctx, p.object, p.id!, body!, ifMatch ? { ifModstamp: ifMatch } : {}));
}

/** Authenticates the API key, rate-limits, dispatches, and always returns the envelope. */
export async function handleRest(req: Request, params: RestParams, deps?: { db?: Db; now?: Date }): Promise<Response> {
  const requestId = randomUUID();
  try {
    const db = deps?.db ?? (await (await import('../services')).database()).db;
    const now = deps?.now ?? new Date();

    // Failed attempts are counted per IP and the count is checked before any key lookup.
    const bucket = authFailureBucket(req);
    const failures = await authFailures(db, bucket, now);
    if (failures.hits >= AUTH_FAIL_LIMIT) return respond(limitedOut(failures.resetAt, now));
    let ctx: Ctx;
    try {
      ctx = await authenticateApiKey(db, req.headers.get('authorization'), now);
    } catch (e) {
      if (e instanceof OpsError && e.code === 'UNAUTHENTICATED') await hit(db, bucket, AUTH_FAIL_LIMIT, WINDOW_SECONDS, now);
      throw e;
    }
    const prefix = API_KEY_PATTERN.exec(/^Bearer\s+(\S+)/i.exec(req.headers.get('authorization')?.trim() ?? '')?.[1] ?? '')?.[1] ?? 'unknown';
    const rate = await hit(db, `api-key:${prefix}`, KEY_LIMIT, WINDOW_SECONDS, now);
    if (!rate.allowed) return respond(limitedOut(rate.resetAt, now));

    const method = req.method.toUpperCase();
    const o = rec.obj(params.object); // unknown and internal objects are NOT_FOUND
    const allowed: Method[] = params.action === 'undelete' ? ['POST'] : params.id ? ['GET', 'PATCH'] : ['GET', 'POST', 'PUT'];
    if (method === 'DELETE') {
      return respond(unsupported('The API cannot delete records.', 'Delete in the Practice Ops app, or through the MCP delete_record confirm flow.', 405));
    }
    if (!allowed.includes(method as Method)) {
      return respond(unsupported(`${method} is not available on this path.`, `Use ${allowed.join(', ')}.`, 405));
    }
    const isWrite = method !== 'GET';
    if (isWrite && o.write && (PERMISSIONS[o.write] as { human?: boolean }).human) {
      return respond(unsupported(`${o.plural} cannot be changed with an API key.`, 'This is a human decision. Make the change in the Practice Ops app, or through the MCP confirm flow.'));
    }

    const url = new URL(req.url);
    const body = isWrite && params.action !== 'undelete' ? await jsonBody(req) : undefined;
    if (isWrite && params.action === 'undelete') await readBody(req); // enforce the size limit even though the body is unused
    const key = req.headers.get('idempotency-key')?.trim();
    if (!isWrite || !key) return respond(await dispatch(ctx, req, method as Method, params, url, body));
    if (key.length > 200) throw invalid('Idempotency-Key is longer than 200 characters.');

    const tool = `api:${method} ${o.name}`;
    const argsHash = rec.hashOf({ method, object: o.name, id: params.id ?? null, action: params.action ?? null, body: body ?? null, ifMatch: req.headers.get('if-match') });
    const prior = await priorIdempotent(ctx, key);
    if (prior && !prior.expired) {
      if (prior.tool !== tool || prior.args_hash !== argsHash || !prior.result) {
        throw new OpsError('CONFLICT', 'This idempotency key was already used for a different request.', 'Use a new Idempotency-Key for a new request.');
      }
      return respond({ ...prior.result, headers: { 'Idempotent-Replayed': 'true' } });
    }
    // The write and its stored response commit together, so a retry never sees one without the other.
    const out = await withTx(ctx, async (tx) => {
      const r = await dispatch(tx, req, method as Method, params, url, body);
      await remember(tx, prior, tool, key, argsHash, r);
      return r;
    });
    return respond(out);
  } catch (e) {
    if (e instanceof OpsError) return respond(failOut(e));
    console.error(`[api ${requestId}]`, e);
    return respond(failOut(new OpsError('INTERNAL', 'Something went wrong on the server. Nothing was changed.', `Try again. If it repeats, report request ${requestId}.`)));
  }
}
