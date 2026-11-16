/**
 * The wrapper every unauthenticated route under /p/ uses (package 0.4). It refuses with 503 in production when
 * OPS_SIGNING_SECRET or OPS_ENCRYPTION_KEY is missing, rate-limits by client IP, and turns errors into
 * the standard envelope {ok:false, error:{code,message,hint}} without internals.
 */
import type { Db } from '../db/client';
import { OpsError, type ErrorCode } from '../platform/errors';
import { hit } from './ratelimit';
import { keyedHash } from './tokens';

export interface PublicRouteOpts {
  /** Requests per window per IP. Default 60. */
  limit?: number;
  /** Default 60. */
  windowSeconds?: number;
  /** Rate-limit bucket name. Default: the request path. */
  bucket?: string;
  /** Test seam: the database to use. Default: `database()` from src/services.ts (dynamically imported). */
  getDb?: () => Promise<Db>;
}

export type PublicHandler = (req: Request, h: { db: Db; ip: string; now: Date }) => Promise<Response | unknown>;

const STATUS: Record<ErrorCode, number> = {
  PERMISSION_DENIED: 403, NOT_FOUND: 404, VALIDATION: 400, AMBIGUOUS: 409, CONFLICT: 409, PERIOD_CLOSED: 409,
  CONFIRMATION_REQUIRED: 409, CONFIRMATION_INVALID: 409, UNAUTHENTICATED: 401, UNSUPPORTED: 422, RATE_LIMITED: 429,
  UNAVAILABLE: 503, INTERNAL: 500,
  TOKEN_REVOKED: 409, // Phase 5: an ad platform refused the stored token; reconnect.
};

function envelope(code: ErrorCode, message: string, hint?: string, status = STATUS[code], headers?: Record<string, string>): Response {
  return Response.json({ ok: false, error: { code, message, hint } }, { status, headers });
}

/** A non-Response return value is sent as {ok:true, data}. 429 carries Retry-After. */
export function publicRoute(handler: PublicHandler, opts: PublicRouteOpts = {}): (req: Request) => Promise<Response> {
  const limit = opts.limit ?? 60;
  const windowSeconds = opts.windowSeconds ?? 60;
  return async (req: Request): Promise<Response> => {
    try {
      try {
        assertPublicSecrets();
      } catch (e) {
        console.error('[public] misconfigured', e instanceof OpsError ? e.message : 'error');
        return envelope('INTERNAL', 'This service is not available right now.', 'Try again later.', 503);
      }
      const getDb = opts.getDb ?? (async () => (await (await import('../services')).database()).db);
      const db = await getDb();
      const now = new Date();
      const ip = clientIp(req);
      const bucket = `${opts.bucket ?? new URL(req.url).pathname}:${keyedHash(ip)}`;
      const rate = await hit(db, bucket, limit, windowSeconds, now);
      if (!rate.allowed) {
        const retry = Math.min(windowSeconds, Math.max(1, Math.ceil((rate.resetAt.getTime() - now.getTime()) / 1000)));
        return envelope('RATE_LIMITED', 'Too many requests.', 'Wait a moment and try again.', 429, { 'Retry-After': String(retry) });
      }
      const out = await handler(req, { db, ip, now });
      if (out instanceof Response) return out;
      return Response.json({ ok: true, data: out });
    } catch (e) {
      if (e instanceof OpsError && e.code !== 'INTERNAL') return envelope(e.code, e.message, e.hint);
      console.error('[public]', e);
      return envelope('INTERNAL', 'Something went wrong.', 'Try again later.');
    }
  };
}

/** Throws when public secrets are missing in production; no-op elsewhere. */
export function assertPublicSecrets(): void {
  if (process.env.NODE_ENV !== 'production') return;
  if (!process.env.OPS_SIGNING_SECRET || !process.env.OPS_ENCRYPTION_KEY) {
    throw new OpsError('INTERNAL', 'Public secrets are not configured.', 'Set OPS_SIGNING_SECRET and OPS_ENCRYPTION_KEY.');
  }
}

/** First address in x-forwarded-for (Vercel sets it), else x-real-ip, else "unknown". */
export function clientIp(req: Request): string {
  const first = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  // Capped so a hostile header cannot create oversized rate-limit bucket keys.
  return (first || req.headers.get('x-real-ip')?.trim() || 'unknown').slice(0, 64);
}
