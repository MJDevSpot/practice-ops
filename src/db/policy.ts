/**
 * Which database this deployment may use (package 0.10). On Vercel, Preview and Production may share DATABASE_URL,
 * so a preview build or preview request could otherwise migrate and write the production database. A preview build
 * once applied migrations to the Preview DATABASE_URL (a Neon preview branch, it turned out; see docs/build/STATUS.md). A preview may touch a database only when OPS_PREVIEW_DATABASE=isolated declares that
 * Preview has its own database. Reads env only, so the proxy, routes and scripts can all call it.
 */
export type DatabasePolicy = { allowed: true } | { allowed: false; reason: string };

export const PREVIEW_BLOCKED_REASON = 'preview deployment: no isolated preview database is declared';

export function databasePolicy(env: Record<string, string | undefined> = process.env): DatabasePolicy {
  if (env.VERCEL_ENV === 'preview' && env.OPS_PREVIEW_DATABASE !== 'isolated') {
    return { allowed: false, reason: PREVIEW_BLOCKED_REASON };
  }
  return { allowed: true };
}
