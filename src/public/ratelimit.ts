/**
 * Fixed-window rate limiting in Postgres (package 0.4), no Redis. Table `rate_limit` (bucket, window_start, hits)
 * created by migration 0101_platform_ratelimit. One upsert per hit: insert … on conflict do update set hits = hits + 1.
 */
import { sql } from 'drizzle-orm';
import { rows, type Db } from '../db/client';
import { invalid } from '../platform/errors';

export interface RateResult { allowed: boolean; remaining: number; resetAt: Date }

/** Longest supported window. Prune relies on it: a window cannot still be open two hours after it started. */
const MAX_WINDOW_SECONDS = 3600;

/** Counts one hit against `bucket` in the current window; allowed while hits <= limit. Runs outside any transaction. */
export async function hit(db: Db, bucket: string, limit: number, windowSeconds: number, now: Date = new Date()): Promise<RateResult> {
  if (!Number.isInteger(windowSeconds) || windowSeconds < 1 || windowSeconds > MAX_WINDOW_SECONDS) {
    throw invalid('The rate limit window must be between 1 and 3600 seconds.');
  }
  const windowMs = windowSeconds * 1000;
  const startMs = Math.floor(now.getTime() / windowMs) * windowMs;
  const start = new Date(startMs).toISOString();
  const r = await rows<{ hits: number }>(db, sql`
    insert into "rate_limit" ("bucket", "window_start", "hits") values (${bucket}, ${start}::timestamptz, 1)
    on conflict ("bucket", "window_start") do update set "hits" = "rate_limit"."hits" + 1
    returning "hits"`);
  const hits = Number(r[0]?.hits ?? 1);
  return { allowed: hits <= limit, remaining: Math.max(0, limit - hits), resetAt: new Date(startMs + windowMs) };
}

/** Deletes windows that ended before `now` minus one hour. Returns rows removed. */
export async function pruneRateLimits(db: Db, now: Date = new Date()): Promise<number> {
  // Windows are at most an hour long, so start < now - 2h guarantees the window ended before now - 1h.
  const cutoff = new Date(now.getTime() - 2 * 3600_000).toISOString();
  const r = await rows<{ bucket: string }>(db, sql`
    delete from "rate_limit" where "window_start" < ${cutoff}::timestamptz returning "bucket"`);
  return r.length;
}
