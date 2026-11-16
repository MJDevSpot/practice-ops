/**
 * Signed, purpose-bound, expiring tokens (package 0.4) for links sent outside the app (unsubscribe, portal, forms).
 * Format: base64url(JSON {p: purpose, e: expiry epoch seconds, d: data}) + "." + base64url(HMAC-SHA256).
 * Key: OPS_SIGNING_SECRET (at least 32 bytes). Outside production a fixed development key is used;
 * in production a missing or short secret throws.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { OpsError } from '../platform/errors';

const DEV_SECRET = 'practice-ops-development-signing-secret-not-for-production';
const MIN_SECRET_BYTES = 32;
const BAD_TOKEN = 'This link is not valid or has expired.';

function signingSecret(): Buffer {
  const v = process.env.OPS_SIGNING_SECRET;
  if (v === undefined) {
    if (process.env.NODE_ENV === 'production') {
      throw new OpsError('INTERNAL', 'The signing secret is not configured.', 'Set OPS_SIGNING_SECRET to at least 32 bytes.');
    }
    return Buffer.from(DEV_SECRET, 'utf8');
  }
  const buf = Buffer.from(v, 'utf8');
  if (buf.length < MIN_SECRET_BYTES) {
    throw new OpsError('INTERNAL', 'The signing secret is too short.', 'Set OPS_SIGNING_SECRET to at least 32 bytes.');
  }
  return buf;
}

const mac = (secret: Buffer, payload: string): Buffer => createHmac('sha256', secret).update(payload, 'utf8').digest();

/** Keyed hash (HMAC-SHA256, first 32 hex chars) so stored keys never hold a raw value such as an IP address. */
export function keyedHash(value: string): string {
  return mac(signingSecret(), `keyed-hash:${value}`).toString('hex').slice(0, 32);
}

export function signToken(purpose: string, data: Record<string, unknown>, ttlSeconds: number, now: Date = new Date()): string {
  const secret = signingSecret();
  const e = Math.floor(now.getTime() / 1000) + Math.floor(ttlSeconds);
  const payload = Buffer.from(JSON.stringify({ p: purpose, e, d: data }), 'utf8').toString('base64url');
  return `${payload}.${mac(secret, payload).toString('base64url')}`;
}

/**
 * Verifies signature (constant-time, crypto.timingSafeEqual), purpose and expiry; returns the data.
 * Any failure throws OpsError UNAUTHENTICATED with the same message, so callers cannot tell why it failed.
 */
export function verifyToken<T extends Record<string, unknown> = Record<string, unknown>>(purpose: string, token: string, now: Date = new Date()): T {
  const fail = () => new OpsError('UNAUTHENTICATED', BAD_TOKEN, 'Ask for a new link.');
  const secret = signingSecret();
  if (typeof token !== 'string') throw fail();
  const parts = token.split('.');
  if (parts.length !== 2) throw fail();
  const [payload = '', sig = ''] = parts;
  const given = Buffer.from(sig, 'base64url');
  const expected = mac(secret, payload);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw fail();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw fail();
  }
  if (typeof parsed !== 'object' || parsed === null) throw fail();
  const { p, e, d } = parsed as { p?: unknown; e?: unknown; d?: unknown };
  if (p !== purpose || typeof e !== 'number' || !Number.isFinite(e)) throw fail();
  if (Math.floor(now.getTime() / 1000) >= e) throw fail();
  if (typeof d !== 'object' || d === null || Array.isArray(d)) throw fail();
  return d as T;
}
