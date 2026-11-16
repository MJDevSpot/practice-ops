# Practice Ops runbook

How to ship, undo, restore and diagnose the production app at `ops.example.com` (Vercel, Neon Postgres, Clerk).

## How a deploy works

1. Every change goes in through a pull request against `main`. Nobody pushes to `main` directly.
2. GitHub Actions runs the required `check` job (`.github/workflows/ci.yml`): install, typecheck, lint, tests, `next build`.
   A red `check` blocks the merge.
3. Merging to `main` makes Vercel build Production. The build command is `npm run vercel-build`, which runs
   `scripts/migrate.mts` (apply pending migrations and first-run setup to `DATABASE_URL`) and then `next build`.
   A migration that fails stops the build, so the previous deployment keeps serving.
4. Pull requests get Preview deployments. A preview never opens the production database: unless the Preview
   environment sets `OPS_PREVIEW_DATABASE=isolated`, migrations are skipped and every route but `/api/health` answers 503.
5. After a deploy, open `https://ops.example.com/api/health?deep=1`. It must answer `{"ok":true,"database":true,"migrations":true}`.

## Roll back

In Vercel: Project, Deployments, pick the last good Production deployment, "Promote to Production" (Instant Rollback).
The switch is immediate and needs no build. Then revert the bad change with a pull request so `main` matches what runs.

A rollback changes code only, never the database. Migrations are forward-only (below), so the older code runs against
the newer schema. Every migration so far only adds tables, columns, indexes or guards, so older code keeps working.
If a migration ever removes or renames something, say so in its pull request and plan the rollback before merging.

## Migrations

- Each migration is SQL in `src/db/migrations/`, listed in apply order in `MIGRATIONS` in `src/db/client.ts`.
  The `_migration` table records which ids have run; each runs once, inside a transaction.
- They are forward-only: there are no down migrations. To undo a change, write a new migration.
- They are frozen: a migration file is never edited once pushed, because a push can deploy a preview that migrates a
  real database. `0001`, `0002` and every `0101_platform_*` file are frozen for good.
- Run them by hand only in an emergency: `DATABASE_URL=... npm run db:migrate`.

## Restore the database to a point in time (Neon)

1. In the Neon console, open the project, Branches, the production branch, "Restore" (or "Create branch" from a
   past point in time if you only want to look first). Choose a time just before the damage; the history window
   depends on the Neon plan.
2. Prefer restoring into a new branch, check it (the deep health check against it, a few screens), then point
   `DATABASE_URL` in Vercel Production at it, or restore the production branch in place once you are sure.
3. Redeploy (or promote the current deployment again) so every function opens connections to the restored data.
4. Anything written after the restore point is gone, including audit events. Note the time window in the incident notes.

## Reopen a closed period

Closing and reopening are human decisions. A user with "Reopen periods" opens Financials, picks the month, and uses
"Reopen" with a reason (or an agent calls `reopen_period`, which asks the person to confirm). Time, expenses and revenue
in the month become editable, the checks run again, and the stored snapshot stays as the earlier version. Correct
what was wrong, answer the checklist, and close the month again; it gets the next version number. See `docs/close-process.md`.

## Rotate a secret

Change the value in Vercel (Project, Settings, Environment Variables, Production), then redeploy. Per variable in `.env.example`:

| Variable | Effect of rotating it |
| --- | --- |
| `DATABASE_URL` | Reset the role password in Neon, paste the new connection string, redeploy. Brief errors until the new deployment is live. |
| `CRON_SECRET` | Vercel Cron sends it automatically; nothing else to change. |
| `OPS_SIGNING_SECRET` | Every signed public link issued before (portal, forms, unsubscribe) stops working. At least 32 bytes. |
| `OPS_ENCRYPTION_KEY` | Stored secrets can no longer be read: rotate every webhook secret (`rotate_webhook_secret`) and reconnect each mailbox afterwards. `openssl rand -base64 32`. |
| `BLOB_READ_WRITE_TOKEN` / `BLOB_STORE_ID` | Create a new token in the Vercel Blob store and paste it; with OIDC (`BLOB_STORE_ID` only) there is nothing to rotate. |
| `GOOGLE_OAUTH_CLIENT_SECRET` (and `_ID`) | Add a new secret in Google Cloud, paste it, redeploy, then delete the old one. Existing mailbox connections keep working. |
| `MERCURY_API_TOKEN` | Create a new read-only token in Mercury, paste it (mark it Sensitive), redeploy, revoke the old one. |
| `OPS_MCP_TOKEN` | Development only; change it in `.env.local`. |
| Clerk keys (`CLERK_SECRET_KEY`, `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`) | Roll the secret key in the Clerk dashboard, paste it, redeploy. Everyone stays signed in. |

`OPS_OWNER_*`, `OPS_SEED_DEMO`, `OPS_PREVIEW_DATABASE`, `OPS_BASE_URL` and `OPS_PORTAL_HOST` are settings, not secrets.

## The every-minute cron

`vercel.json` calls `GET /api/cron/tick` every minute with `Authorization: Bearer <CRON_SECRET>`. One tick:
enqueues any scheduled job that is due (Mercury sync every 12 hours when `MERCURY_API_TOKEN` is set, mailbox sync every
10 minutes when Google is configured, Board archive of stale done cards and platform pruning of old rate-limit windows
daily), then runs queued jobs (webhook deliveries, mailbox and Board work) for up to 20 seconds. Failed jobs retry with
backoff and end as dead after their last attempt. A missed tick only delays work; nothing is lost.

## Rate limits

`/mcp` allows 120 calls a minute per signed-in user and the CSV exports 30 a minute per user; over that they answer
429. Counters live in the `rate_limit` table and are pruned daily.

## Security headers

`next.config.ts` sends HSTS, `nosniff`, `X-Frame-Options: DENY`, a referrer policy, a permissions policy and a
Content-Security-Policy in report-only mode. To enforce it: sign in, use the staff screens and the portal with the
browser console open, add any origin it reports to the policy, then rename the header to `Content-Security-Policy`.

## When the site is down

1. `https://ops.example.com/api/health`: if it does not answer at all, check Vercel status and the latest
   deployment (did a build fail or did a bad deploy go out? Roll back).
2. `/api/health?deep=1`: `database:false` means Neon is down, suspended or `DATABASE_URL` is wrong (Neon console, Vercel env).
   `migrations:false` means the code expects a migration the database has not recorded; read the build log for `migrate:`.
3. Sign-in fails but health is fine: check Clerk status and the Clerk keys in Vercel, then the browser console for
   CSP reports or blocked requests.
4. A screen shows "Something went wrong": find its reference in Vercel, Logs (search for the digest), then fix forward or roll back.
5. Background work stalls (bank, mailbox, webhooks): check the Cron Jobs tab in Vercel and the `job` table for dead jobs.
