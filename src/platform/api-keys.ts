/**
 * API keys (package 0.6). A key acts as one user with that user's permissions, on channel 'API'.
 * Raw key format: "fo_" + 8-char prefix + "_" + 32-char secret (Crockford base32). Stored: Prefix and SHA-256 hash.
 * The raw key is returned once, at creation, and never again.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { loadActor } from '../domain/access';
import { makeCtx, need, type Ctx } from './context';
import { invalid, notFound, OpsError } from './errors';
import { create, get, query, update } from './records';

export const API_KEY_PATTERN = /^fo_([0-9A-HJKMNP-TV-Z]{8})_([0-9A-HJKMNP-TV-Z]{32})$/;

/** Same Crockford base32 alphabet as ids.ts. 256 is a multiple of 32, so `byte % 32` is unbiased. */
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const randomChars = (n: number): string => Array.from(randomBytes(n), (b) => B32[b % 32]).join('');
const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');
/** One message for every authentication failure, so a caller learns nothing about why a key was refused. */
const unauthenticated = () => new OpsError('UNAUTHENTICATED', 'The API key is missing or not valid.', 'Send "Authorization: Bearer <key>" with a current key.');
/** Compared when no key matches the prefix, so unknown and wrong-secret keys follow the same path. */
const DUMMY_HASH = sha256Hex('practice-ops-no-such-key');

/**
 * Needs admin.manageApiKeys; a key for another user also needs admin.manageUsers. Audited (secret never in audit).
 * expiresAt: ISO date-time in the future, or omitted for no expiry.
 */
export async function createApiKey(ctx: Ctx, input: { name: string; userId?: string; expiresAt?: string }): Promise<{ key: Row; secret: string }> {
  need(ctx, 'admin.manageApiKeys');
  const userId = input.userId ?? ctx.actor.userId;
  if (userId !== ctx.actor.userId) need(ctx, 'admin.manageUsers');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) throw invalid('An API key needs a name.', 'Name it after the system that will use it, for example "Zapier".');
  if (!(await loadActor(ctx.db, { userId }))) throw notFound('user', userId);
  let expiresAt: string | null = null;
  if (input.expiresAt != null) {
    const t = Date.parse(input.expiresAt);
    if (Number.isNaN(t) || t <= ctx.now.getTime()) {
      throw invalid('expiresAt must be a date-time in the future.', 'Use an ISO date-time such as 2027-01-31T00:00:00Z, or leave it out for no expiry.');
    }
    expiresAt = new Date(t).toISOString();
  }
  for (let attempt = 0; ; attempt++) {
    const prefix = randomChars(8);
    const secret = `fo_${prefix}_${randomChars(32)}`;
    try {
      const key = await create(ctx, 'ApiKey', { Name: name, UserId: userId, Prefix: prefix, SecretHash: sha256Hex(secret), ExpiresAt: expiresAt }, { system: true });
      return { key, secret };
    } catch (e) {
      // A prefix collision is the only unique constraint here: draw again.
      if (!(e instanceof OpsError && e.code === 'CONFLICT') || attempt >= 2) throw e;
    }
  }
}

/** Sets RevokedAt/RevokedById. Idempotent. Needs admin.manageApiKeys. */
export async function revokeApiKey(ctx: Ctx, id: string): Promise<Row> {
  need(ctx, 'admin.manageApiKeys');
  const existing = await get(ctx, 'ApiKey', id);
  if (existing.RevokedAt) return existing;
  return update(ctx, 'ApiKey', id, { RevokedAt: ctx.now.toISOString(), RevokedById: ctx.actor.userId }, { system: true, action: 'Revoke' });
}

/** Keys visible to the caller (records.query on ApiKey), newest first. */
export async function listApiKeys(ctx: Ctx): Promise<Row[]> {
  return (await query(ctx, 'ApiKey', { orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 500 })).records;
}

/**
 * Resolves "Authorization: Bearer fo_…" to a Ctx on channel 'API' with clientName = key Name. Constant-time hash
 * compare. Unknown, revoked, expired, or a key whose user is inactive: OpsError UNAUTHENTICATED (one message for all).
 * Updates LastUsedAt at most once a minute, without audit.
 */
export async function authenticateApiKey(db: Db, authorization: string | null, now: Date = new Date()): Promise<Ctx> {
  const raw = /^Bearer[ \t]+(\S+)$/i.exec(authorization?.trim() ?? '')?.[1];
  const m = raw ? API_KEY_PATTERN.exec(raw) : null;
  if (!raw || !m) throw unauthenticated();
  const [k] = await rows<{ id: string; name: string; user_id: string; secret_hash: string; expires_at: string | null; revoked_at: string | null }>(db, sql`
    select "id", "name", "user_id", "secret_hash", "expires_at", "revoked_at" from "api_key" where "prefix" = ${m[1]!} and not "is_deleted" limit 1`);
  const stored = Buffer.from(k?.secret_hash ?? DUMMY_HASH);
  const given = Buffer.from(sha256Hex(raw));
  // Both are 64 hex characters; the length guard keeps timingSafeEqual from throwing on a malformed stored value.
  const same = stored.length === given.length && timingSafeEqual(stored, given);
  if (!k || !same) throw unauthenticated();
  if (k.revoked_at || (k.expires_at && new Date(k.expires_at).getTime() <= now.getTime())) throw unauthenticated();
  const actor = await loadActor(db, { userId: k.user_id });
  if (!actor) throw unauthenticated();
  // Bookkeeping column, not a business change: direct update, no audit, at most once a minute (atomic in SQL).
  const iso = now.toISOString();
  await db.execute(sql`update "api_key" set "last_used_at" = ${iso}::timestamptz
    where "id" = ${k.id} and ("last_used_at" is null or "last_used_at" <= ${iso}::timestamptz - interval '60 seconds')`);
  return { ...makeCtx(db, actor, 'API', k.name), now };
}
