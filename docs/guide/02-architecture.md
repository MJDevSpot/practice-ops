# Architecture

This file explains how Practice Ops is built: the stack, the code layout, the platform layer every module sits on, how
a request is authenticated and checked, the database, background work, integrations, public endpoints,
configuration, deployment, testing, and the anonymized client edition. `01-overview.md` explains what the system
does.

## Stack and why

| Part | Choice | Why |
| --- | --- | --- |
| Web framework | Next.js 16 with React 19 and TypeScript in strict mode (`package.json`) | Screens, server actions, route handlers and the MCP endpoint live in one deployable application |
| Database | Postgres. PGlite in development and tests, Neon in production (`src/db/client.ts`) | PGlite is real Postgres running in-process, so development and every test run the same SQL, triggers and constraints as production with nothing to install. Neon is reached over WebSockets so interactive transactions work on Vercel |
| Database access | Drizzle ORM, used for connections, transactions and parameterised SQL | Tables are not hand-declared as an ORM schema. They are generated from the object registry (`src/db/ddl.ts`, `scripts/gen-migration.ts`), so the registry stays the single definition |
| Sign-in | Clerk (`src/auth/session.ts`) | One provider covers staff sign-in, portal sign-in and the OAuth that MCP clients use |
| Agent access | An MCP server at `/mcp` built on the MCP SDK (`src/mcp/server.ts`) | Every operation is also a tool, so an agent works from the same records and the same permissions as a person |
| Hosting | Vercel, with Vercel Cron and Vercel Blob (`vercel.json`, `src/platform/collab/blob.ts`) | A push to `main` deploys; one cron entry drives all background work |
| Background jobs | A job queue in Postgres (`src/platform/jobs/index.ts`) | No external queue service. A job is inserted in the same transaction as the change that caused it, so the two commit or roll back together |
| Rate limiting | Fixed-window counters in Postgres (`src/public/ratelimit.ts`) | No Redis |
| Search | Postgres full-text search (`src/platform/search.ts`) | No extensions and no separate search service |
| Email rendering | MJML and Liquid templates (`src/marketing/render/`) | Standard tools for email layout and merge tokens; Liquid runs sandboxed with limits |
| Validation | Zod for tool inputs (`src/mcp/tool-kit.ts`) | The same schema describes a tool to an agent and validates its arguments |
| Tests | Vitest (`vitest.config.ts`) | Each test file runs against its own in-memory Postgres |

Provider adapters for Amazon SES, Twilio, Mercury, Basecamp, Google, Microsoft 365 and the ad platforms are written
by hand over `fetch`, without vendor SDKs, with the `fetch` function injected so tests never touch the network
(`src/integrations/`). The build conventions forbid new dependencies without approval (`docs/build/CONVENTIONS.md`).

Three unit rules hold everywhere: money is integer cents, time is integer minutes, and quantities are integer
hundredths (`README.md`).

## Code layout

| Path | What it holds |
| --- | --- |
| `src/platform/` | The platform layer: object registry, record service, context, permissions, errors, ids, ledger, search, custom fields, API keys, jobs, and collaboration (comments, attachments, notifications) |
| `src/domain/` | Operations rules as hooks and task-shaped services: access and grants, contracts, time, expenses, invoices, bank, close, board, Basecamp mirror, client view, portal access, exports, first-run seed |
| `src/crm/` | CRM objects, deals and pipelines, quotes, forecast, activities, timeline, relations, saved views, import and merge, deal-to-contract conversion |
| `src/marketing/` | Marketing objects and services: consent, the send gate, dispatch, content and rendering, lists, segments, broadcasts, sequences, campaigns, forms, tracking, scoring, booking, texts, ads, attribution, reports |
| `src/automation/` | The one automation engine: signals, triggers, versions, the run engine, step handlers, journey exits |
| `src/ops/` | Privacy (deletion and export requests), retention, deliverability alerts |
| `src/portal/` | The client portal's own service layer, which takes a portal context and cannot call staff services |
| `src/integrations/` | Adapters for outside services: Mercury, Basecamp, mailboxes (Google, Microsoft 365), the outbound channel, SES, Twilio, Turnstile, Google Ads, Meta, LinkedIn, outbound webhooks, and address checks for outbound requests |
| `src/mcp/` | The MCP server and every tool definition, grouped by area |
| `src/api/` | The REST API logic (`rest.ts`) |
| `src/public/` | Shared pieces for unauthenticated routes: the route wrapper, signed tokens, encryption of stored secrets, rate limiting |
| `src/auth/` | Staff, MCP and portal session resolution, and a same-origin check for cookie-authenticated routes |
| `src/db/` | Database handles, the migration list and runner, DDL generation, the migration files, and the preview database policy |
| `src/app/` | Next.js screens and routes: `(app)/` staff screens, `portal/`, `p/` public routes, `api/`, `mcp/`, `.well-known/`, `sign-in/` |
| `src/components/` | Shared interface components |
| `src/site/` | Everything that names the company running this deployment: name, product name, logo, one-time data loads |
| `src/services.ts` | The single service layer. It imports every module (which registers hooks, jobs and listeners), opens the database, and re-exports the service namespaces |
| `src/proxy.ts` | The request proxy that runs before every route: preview database policy, host rules for the portal and links hosts, and Clerk protection |

The layers import in one direction (`docs/build/CONVENTIONS.md`): the registry imports nothing above it; the record
service imports the registry and the database; platform services import those; domain, CRM, marketing, automation
and ops import the platform; and the front doors (`src/app/`, `src/mcp/`) import from `@/services`. This is what
guarantees a rule written once applies to every door.

## The platform layer

### Object registry

`src/platform/objects.ts` defines every object: its fields and types, the permission needed to read and to write it,
its unique keys, whether it supports custom fields, which fields are searchable, and how rows are scoped. CRM,
marketing, automation and ops contribute their objects from their own files and the registry spreads them in. Field
definitions live in `src/platform/fields.ts`.

A field can be marked in ways the record service enforces:

| Mark | Effect |
| --- | --- |
| `required` | A write without it is refused |
| `computed` | Set by the system; never accepted from a caller |
| `immutable` | Settable on create only |
| `secret` | Never returned by any screen, export or tool, and never audited |
| `readPerm` | Visible only to callers holding that permission, everywhere: screens, exports, tool results, audit detail |

Every ordinary object gets the same system fields: Id, Name, OwnerId, created and modified stamps, a modification
stamp used for optimistic locking, and a soft-delete flag. Ids carry a short prefix per object, so an Id identifies its
object.

Object-level settings decide which rows a caller sees. `ownerScope` limits rows to their owner unless the caller
holds a view-all permission. `projectField` applies the Assigned scope: a user whose grant is scoped to Assigned sees
only rows of projects they are on the team of. `scopeVia` and `targetScope` make a row visible only when the record
it points at is visible. `genericWrite: false` means only a task-shaped service may write the object, and `internal`
hides it from the record verbs entirely.

### Record service

`src/platform/records.ts` is the only module that writes business tables. Its verbs are query, get, create, update,
upsert, delete (a soft delete) and undelete. For a create, in one transaction, it:

1. Checks the caller may write the object (`assertWritable`).
2. Validates and coerces each field, refusing unknown, computed, secret and (on update) immutable fields.
3. Fills defaults and system fields.
4. Checks owner scope, runs the object's `beforeSave` hook, and checks owner scope again.
5. Checks required fields and that referenced records exist.
6. Inserts the row, translating database errors into plain errors (a unique violation becomes `CONFLICT`, a closed
   period becomes `PERIOD_CLOSED`).
7. Writes the audit event.
8. Runs the `afterSave` hook and the write listeners.
9. Returns the row with fields the caller may not see stripped.

An update follows the same path, records only the changed fields in the audit event, and accepts an `ifModstamp`
value so a caller cannot overwrite a change made since they loaded the record.

The few exceptions to "only the record service writes" are named in `docs/build/CONVENTIONS.md`: the ledger, the job
queue, rate-limit counters, and bookkeeping columns such as a key's last-used time.

### Hooks and write listeners

A **hook** is an object-specific rule registered with `registerHooks` (for example the time entry hook in
`src/domain/time.ts`). `beforeSave` may fill computed fields or refuse the write; `afterSave` runs in the same
transaction; `beforeDelete` can refuse. Hooks run for every door.

A **write listener** is a cross-cutting subscriber registered with `registerWriteListener`. It runs inside the write
transaction after the audit event; if it throws, the write rolls back. Outbound webhooks, the automation engine's
signals and segment refresh use listeners, and they keep the work cheap by enqueuing a job.

### Ledger

High-volume, append-only facts (sends, message events, consent events, web events, touchpoints) are ledger objects.
They carry only an Id and a created date, are written only through `ledger.append` in chunked inserts, are not audited
per row, and fire no listeners (`src/platform/ledger.ts`). They are read through the normal query and get, with
normal permissions. Database guards make the append-only ledgers refuse updates and deletes.

### Context and actor

Every service function takes a context, `Ctx` (`src/platform/context.ts`):

| Field | Meaning |
| --- | --- |
| `db` | The database handle, or the open transaction |
| `actor` | The user being acted as: id, name, email, time zone, and a map of permission to scope |
| `channel` | The door: `Screen`, `MCP`, `API`, `Job` or `Portal` |
| `clientName` | The agent's client name or the API key's name |
| `requestId` | A random id that ties log lines and audit events to one request |
| `now` | The current time, carried in the context so tests can fix it |
| `inTx` | Whether a transaction is already open |

`withTx` runs a function in one transaction and joins the caller's if one is open. `dryRun` runs a function for real
inside a transaction and then rolls it back, returning exactly what would have changed.

### Permissions and grants

The permission catalog is `src/platform/permissions.ts`. A grant is one permission held by one user at a scope of
All or Assigned, stored as a `PermissionGrant` row. Grants are per user; presets only apply a starting set. The actor
is loaded with its grants on each request (`loadActor` in `src/domain/access.ts`), so a revoked permission takes
effect on the next request.

Services check permissions first with `need(ctx, 'permission.key')`. The record service then applies object
permissions, row scope and field visibility. A row the caller cannot see is reported as `NOT_FOUND`, never as
permission denied, so the system does not confirm that a hidden record exists.

Permissions marked `human` are human decisions: an agent must go through the two-step confirmation, and the REST API
refuses them outright.

### Audit log

Every write through the record service inserts an `AuditEvent`: actor, channel, client name, action, object, record
id and name, before and after values, and the request id. Secret fields are never included, and an object can name
fields that must never be audited (mailbox-derived text). The audit table is append-only, enforced in the database by
the guards migration (`src/db/migrations/0002_guards.ts`).

### Custom fields

A `CustomField` row defines a field on an object that allows them; values live in that object's `Custom` JSON
column. The record service validates each value against its definition, and custom fields can be filtered and sorted
on. Deactivating a definition hides its values without deleting them (`src/platform/custom-fields.ts`).

### Views

A saved view stores a filter, columns and sort for a list or a board. Views are an ordinary object (`SavedView`)
with services in `src/crm/views.ts`. Filters refuse hidden and secret fields.

### Jobs

Described under "Background jobs and scheduled work" below.

### Webhooks

A write listener enqueues a `webhook.deliver` job for each active endpoint subscribed to the event. Delivery builds
the body as the endpoint's owner sees the record, signs it with the endpoint's secret, posts it with a ten-second
timeout, records the attempt in a ledger, and retries up to five times. The destination address is checked against
private and reserved ranges before sending (`src/integrations/webhooks.ts`, `src/integrations/net.ts`). Endpoint
secrets are stored encrypted (`src/public/crypto.ts`).

### API keys

A key acts as one user with that user's permissions on the `API` channel. Only a prefix and a SHA-256 hash are
stored; the raw key is shown once at creation. Authentication compares in constant time and gives one message for
every failure (`src/platform/api-keys.ts`).

## How a request flows

All three doors end in the same service function.

```
Screen (server action or page)      MCP tool call at /mcp           REST call at /api/v1
        |                                   |                              |
  src/proxy.ts: preview policy, host rules, Clerk protection for non-public paths
        |                                   |                              |
  screenCtx()                         mcpCtx(req)                   authenticateApiKey()
  Clerk session -> user               Clerk OAuth token -> user     key hash -> user
  channel Screen                      channel MCP, needs            channel API
                                      agent.connect; rate limit     rate limit
        |                                   |                              |
        |                             runTool: validate args,              |
        |                             dry run, idempotency,                |
        |                             human confirmation                   |
        +-----------------------------------+------------------------------+
                                            |
                          service function in src/services.ts
                          need(ctx, permission) ... withTx(ctx, ...)
                                            |
                          record service: object permission, row scope,
                          field checks, hooks, insert or update, audit,
                          listeners (enqueue jobs)
                                            |
                                        Postgres
                          (guards: append-only audit, locked periods)
```

On the MCP door, `runTool` in `src/mcp/tools.ts` adds three behaviors to every write tool. `dry_run` returns what
would change and changes nothing. `idempotency_key` makes a repeated call return the first result; the key is
remembered for a day. A human decision returns `confirmation_required` with a summary and a `confirmation_token`
valid for ten minutes; the agent must show the summary to the person and call again with the same arguments and the
token. The commit is refused if the arguments differ or if the data changed so that the summary the person saw is out
of date.

Errors carry a stable code, a plain sentence and a hint (`src/platform/errors.ts`). Every door returns the same
envelope, `{ ok, data }` or `{ ok: false, error: { code, message, hint } }`, with no stack traces. Unknown errors are
logged with the request id and reported as `INTERNAL`.

The client portal is deliberately not on this diagram. Portal pages resolve a `PortalCtx` (`src/auth/portal-session.ts`)
and call `src/portal/service.ts`. No staff service accepts a `PortalCtx`, so the record verbs, time, cost, the close
and the bank are unreachable from the portal by construction.

## Authentication

| Door | Mechanism | Detail |
| --- | --- | --- |
| Staff screens | Clerk session | On first sign-in the Clerk identity is linked to the invited user whose email matches a verified Clerk email. After that the Clerk id alone identifies the user, so a later email change cannot move access. A signed-in person who was never invited is refused (`src/auth/session.ts`) |
| Client portal | Clerk session, resolved to a contact | The same first-sign-in linking, against `PortalAccess` records. A staff user who is not also a contact with access is refused, and a contact is refused by the staff session (`src/auth/portal-session.ts`) |
| MCP | Clerk OAuth access token | `/mcp` answers 401 with a pointer to the OAuth metadata published under `/.well-known/`. The user must hold `agent.connect`. Limited to 120 calls a minute per user (`src/app/mcp/route.ts`) |
| REST API | API key as a bearer token | 120 requests a minute per key, and failed authentications are counted per client address (`src/api/rest.ts`) |
| Cron | `CRON_SECRET` as a bearer token | Compared in constant time. Production refuses the route when the secret is unset (`src/platform/jobs/index.ts`) |
| Public routes | None, or a signed token in the link | Signed tokens are purpose-bound and expiring, signed with HMAC-SHA256 (`src/public/tokens.ts`) |
| Provider webhooks | The provider's signature | The SES webhook verifies the SNS signature and topic; Twilio webhooks verify Twilio's signature over the configured public URL |

In development with no Clerk keys, the app runs as the seeded owner, a cookie can name another user to try limited
permissions, and the MCP endpoint answers on localhost only. In production with no Clerk keys, the proxy serves
nothing but the health check. There is no unauthenticated production path to a staff screen or to `/mcp`.

## Database

**Two engines, one dialect.** With no `DATABASE_URL`, `src/services.ts` opens PGlite in `.data/pglite`; with one, it
opens Neon. Production refuses to start without `DATABASE_URL`. The handle is opened once per process and reused.

**Migrations.** Each migration is a TypeScript file in `src/db/migrations/` exporting SQL as a string. `MIGRATIONS`
in `src/db/client.ts` lists them in apply order, which is not the same as file-name order. The `_migration` table
records which have run; each runs once, inside a transaction. The rules (`docs/runbook.md`):

- Forward-only. There are no down migrations; a change is undone with a new migration.
- Frozen. A migration file is never edited once pushed.
- Generated. Table DDL comes from the registry; hand-written SQL holds triggers, indexes and guards.

Guard migrations put the most important rules in the database itself: the audit log is append-only, records in a
closed period are locked, close snapshots are frozen, and append-only ledgers refuse changes. Application code cannot
bypass them.

**When migrations run.** On Vercel the build command is `npm run vercel-build`, which runs `scripts/migrate.mts`
before `next build`. A failing migration stops the build, so the previous deployment keeps serving. The script also
runs first-run setup: it creates the first user from the owner email, re-applies owner grants, creates CRM, marketing,
automation, text and ops defaults, and runs the company-specific steps in `src/site/setup.ts`. Each setup step is
guarded so it happens once. Locally, the same migrations and setup run when the app first opens the database.

**The preview database policy.** On Vercel, Preview and Production can share `DATABASE_URL`, so a preview build or
request could migrate or write the production database. `databasePolicy` in `src/db/policy.ts` allows a preview to
touch a database only when `OPS_PREVIEW_DATABASE` is `isolated`. Otherwise `scripts/migrate.mts` skips
migrations, `src/services.ts` refuses to open the database, and `src/proxy.ts` answers 503 on every route except
`/api/health`, which states the reason. The owner decided that previews use isolated database branches
(`docs/build/DECISIONS.md`).

**Restore.** Neon point-in-time restore is the recovery path; the runbook records a six-hour history window and a
drill procedure (`docs/runbook.md`, `docs/build/reports/restore-drill.md`).

## Background jobs and scheduled work

There is one trigger. `vercel.json` declares a single cron entry that calls `GET /api/cron/tick` every minute. The
route (`src/app/api/cron/tick/route.ts`) checks the cron secret and calls `tick` in `src/platform/jobs/index.ts`.

One tick does two things:

1. **Enqueues due schedules.** Each schedule declared with `schedule(name, everyMinutes, kind)` is enqueued with a
   dedupe key built from its time slot, so a slot runs at most once however often the tick is called.
2. **Runs queued jobs.** It claims runnable jobs one at a time with `FOR UPDATE SKIP LOCKED`, up to 50 per tick and
   for up to 20 seconds, and runs each handler in its own transaction.

A job's life is Queued, Running, then Done. A failure moves it to Failed and pushes its run time back (30 seconds
doubling up to one hour, with jitter). After its last attempt (five by default) it is Dead. A job left Running by a
crash is reclaimed after five minutes. Handlers must be idempotent because a job can run twice. A job runs as the
user who enqueued it, or as the System actor for scheduled work. A missed tick only delays work.

Modules register handlers and schedules at load. A schedule for an integration is registered only when that
integration is configured.

| Schedule (job kind) | Interval | Registered when |
| --- | --- | --- |
| `mkt.dispatch`, `mkt.broadcast.texts`, `mkt.sequence.tick`, `mkt.reply.poll`, `auto.signals`, `auto.tick` | 1 minute | Always |
| `attr.touch`, `booking.release` | 5 minutes | Always |
| `mailbox.syncAll` | 10 minutes | A mailbox provider is configured |
| `mkt.segment.refresh` | 15 minutes | Always |
| `basecamp.reconcile`, `ads.leadgen` | 30 minutes | Basecamp is configured; LinkedIn is configured |
| `mkt.health.rollup`, `auto.dates`, `p6.rollups`, `p6.alerts`, `ads.import` | 60 minutes | Always, except `ads.import`, which needs an ad platform configured |
| `mercury.sync` | 12 hours | A Mercury token is set |
| `board.archiveDone`, `score.decay`, `web.retention`, `p6.retention`, `platform.prune`, `mkt.domain.daily` | Daily | Always, except `mkt.domain.daily`, which needs the SES provider |

Other job kinds are enqueued on demand: webhook delivery, score recomputation, a watched segment's refresh, a
mailbox's follow-up sync, conversion sends, and the batched erase for a deletion request.

## Integrations and their adapters

Each outside service sits behind an adapter with a narrow interface. Where a provider would send messages or cost
money, there is a fake implementation that follows the provider's documented request, error and webhook shapes, and
an environment variable chooses between fake and real.

| Service | Purpose | Adapter | Fake or off by default |
| --- | --- | --- | --- |
| Clerk | Sign-in and MCP OAuth | `src/auth/` | Development runs without it as the seeded owner |
| Neon | Production Postgres | `src/db/client.ts` | PGlite locally |
| Vercel Blob | Attachment storage | `src/platform/collab/blob.ts` | Local disk in development and tests |
| Amazon SES | Marketing email and its delivery events | `src/integrations/ses/` | `MKT_EMAIL_PROVIDER` defaults to the fake |
| Google (Gmail, Calendar) and Microsoft 365 | Mailbox sync, sending from a person's mailbox, calendar | `src/integrations/mailbox/` | Off until OAuth client settings exist |
| Twilio | Text messages | `src/integrations/twilio/`, reached only through `src/integrations/outbound/text.ts` | `MKT_SMS_PROVIDER` defaults to the fake |
| Cloudflare Turnstile | Bot check on public forms and booking | `src/integrations/turnstile/` | A hidden-field fallback when keys are blank |
| Mercury | Bank, card and invoice mirror | `src/integrations/mercury.ts` | Off until a token is set |
| Basecamp | Project to-do and card mirror | `src/integrations/basecamp.ts` | Off until client settings exist |
| Google Ads, Meta, LinkedIn | Spend import, conversions, lead forms | `src/integrations/google-ads/`, `meta/`, `linkedin/` | Each off until its keys exist |
| Anthropic API | AI drafting in the email editor | `src/marketing/ai.ts` | Hidden until a key is set |

Three safety properties are structural, not configuration:

- **Read-only adapters.** The Mercury and Basecamp adapters send only GET requests to one fixed host and an allowed
  list of paths. Tests fail the build if another verb, host or call appears.
- **One deliver path.** Email reaches a provider only through `deliver` in `src/integrations/outbound/channel.ts`,
  and texts only through `deliverText`. Both require a ticket from the send gate for that exact send and address.
- **Sandbox redirect.** Unless the deployment is Vercel production, `deliver` rewrites the recipient to the sandbox
  inbox (or sandbox number for texts) and refuses to send if none is set. No setting turns it off
  (`src/integrations/outbound/sandbox.ts`).

OAuth tokens and webhook secrets are stored encrypted with AES-256-GCM (`src/public/crypto.ts`). Text that comes
back from any third party is treated as data: stored and shown, never acted on as instructions.

## Public endpoints

Everything reachable without sign-in lives under `src/app/p/` and is wrapped by `publicRoute`
(`src/public/route.ts`), which refuses in production when the signing secret or encryption key is missing,
rate-limits by a keyed hash of the client address (never the raw address), and returns the standard error envelope.

| Path | Purpose |
| --- | --- |
| `/p/f/...` | Hosted forms, the embed script, form submission, signed intake from a website, double opt-in confirmation |
| `/p/b/...`, `/p/book/intake` | Hosted booking pages, booking, managing a booking by signed link, signed booking intake |
| `/p/mkt/u/...`, `/p/mkt/pref/...` | Unsubscribe and subscription preferences, by signed token |
| `/p/mkt/o/...`, `/p/mkt/c/...` | Open pixel and click redirect for marketing email |
| `/p/mkt/a/...`, `/p/l/...`, `/p/sms/l/...` | Asset downloads, tracked links, text links |
| `/p/mkt/ses` | The Amazon SES event webhook |
| `/p/sms/in`, `/p/sms/status` | Twilio inbound and status webhooks |
| `/p/t/s.js`, `/p/t/c` | The website tracking script and its collect endpoint |
| `/p/health` | A health check on the public surface |

Other paths that authenticate themselves and are therefore outside Clerk protection: `/mcp`, `/api/v1/...`,
`/api/cron/...`, `/api/health` and the `/.well-known/` OAuth metadata (`src/proxy.ts`).

**Host rules.** `src/proxy.ts` can dedicate two extra hosts. With `OPS_PORTAL_HOST` set, that host serves only the
portal, sign-in and the health check, and every other host answers 404 for `/portal`, so a staff session and a client
session never share a page. With `OPS_LINKS_HOST` set, that host serves only `/p/...`. Redirects go only to stored
`https` targets.

**Security headers.** `next.config.ts` sends HSTS, `nosniff`, frame denial, a referrer policy, a permissions policy,
a no-index header, and a content security policy in report-only mode until it has been checked against a real
sign-in. An independent review of every surface is in `docs/build/reports/security-review.md`; it found no high
findings, and the summary lists which low findings were accepted.

## Environment variables

Names and purpose only. The source is `.env.example`; local development needs none of them.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Neon connection string. Unset locally to use PGlite |
| `OPS_OWNER_FIRST_NAME`, `OPS_OWNER_LAST_NAME`, `OPS_OWNER_EMAIL` | The first user, created once when the database has no users |
| `OPS_MCP_TOKEN` | Development only: a bearer token required on the local MCP endpoint |
| `OPS_SEED_DEMO` | `off` skips the fictional demo data |
| `CRON_SECRET` | The bearer secret Vercel Cron sends to the tick route |
| `OPS_SIGNING_SECRET` | HMAC key for signed public links |
| `OPS_ENCRYPTION_KEY` | AES key for secrets stored in the database |
| `BLOB_STORE_ID`, `BLOB_READ_WRITE_TOKEN` | Attachment storage |
| `OPS_PREVIEW_DATABASE` | `isolated` declares that Preview has its own database |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | Gmail and Google Calendar connection |
| `MICROSOFT_OAUTH_CLIENT_ID`, `MICROSOFT_OAUTH_CLIENT_SECRET`, `MICROSOFT_OAUTH_TENANT` | Microsoft 365 mailbox connection |
| `OPS_BASE_URL` | The app's public base URL; OAuth redirect addresses are built from it, never from request headers |
| `MERCURY_API_TOKEN` | Read-only bank token |
| `BASECAMP_CLIENT_ID`, `BASECAMP_CLIENT_SECRET` | Basecamp connection |
| `OPS_PORTAL_HOST` | A host that serves only the client portal |
| `OPS_LINKS_HOST` | A host that serves only the public routes |
| `MKT_EMAIL_PROVIDER`, `MKT_SANDBOX_INBOX` | Email provider choice (fake or SES) and the sandbox inbox used outside production |
| `MKT_SMS_PROVIDER`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `MKT_SMS_SANDBOX_NUMBER` | Text provider choice, Twilio credentials, and the sandbox number |
| `AWS_SES_REGION`, `AWS_SES_ACCESS_KEY_ID`, `AWS_SES_SECRET_ACCESS_KEY`, `AWS_SES_CONFIGURATION_SET`, `AWS_SNS_TOPIC_ARN` | Amazon SES sending and its event topic |
| `ANTHROPIC_API_KEY` | AI drafting in the email editor |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | Bot check on public forms and booking pages |
| `OPS_FORM_INTAKE_SECRET`, `OPS_BOOKING_INTAKE_SECRET` | Shared secrets for signed form and booking intake from a website |
| `GOOGLE_ADS_CLIENT_ID`, `GOOGLE_ADS_CLIENT_SECRET`, `GOOGLE_ADS_DEVELOPER_TOKEN`, `GOOGLE_ADS_LOGIN_CUSTOMER_ID` | Google Ads |
| `META_APP_ID`, `META_APP_SECRET` | Meta ads |
| `LINKEDIN_CLIENT_ID`, `LINKEDIN_CLIENT_SECRET` | LinkedIn ads |

The code also reads the Clerk keys (`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`), which `.env.example`
does not list, and the platform's own `VERCEL_ENV` and `NODE_ENV`. `docs/runbook.md` describes the effect of rotating
each secret.

## Deployment

1. Every change goes in through a pull request against `main`. The runbook states that nobody pushes to `main`
   directly and that branch protection requires the `check` job.
2. GitHub Actions (`.github/workflows/ci.yml`) runs a `static` job (typecheck, lint, build) and the test suite as
   four parallel shards. The `check` job passes only when all of them passed. It runs with `always()` so a failed or
   cancelled shard fails it instead of skipping it, because a skipped required check would count as passed.
3. Merging to `main` makes Vercel build Production: migrations and first-run setup, then `next build`.
4. Pull requests get Preview deployments, subject to the preview database policy above.
5. After a deploy, `/api/health?deep=1` answers three booleans: the function runs, the database answers, and every
   migration the code ships is recorded as applied. The deep answer is cached for twenty seconds so the public check
   cannot load the database.

Rollback is Vercel's instant rollback to the last good deployment. It changes code only; because migrations so far
only add things, older code keeps working against the newer schema (`docs/runbook.md`).

## Testing

- **Unit and service tests** live in `tests/*.test.ts` and run with `npm test`. `npm run check` runs typecheck, lint
  and tests together. The build summary records 2,782 tests in 198 files on 16 November 2026.
- **A real database per file.** `world()` in `tests/helpers.ts` opens an in-memory PGlite, applies every migration
  and first-run setup, and signs in the owner at a fixed date. `addUser` adds a user with a preset. Because the
  database is real Postgres, the guard triggers and constraints are exercised too.
- **Fixtures** in `tests/fixtures.ts` build accounts, contacts, contracts and projects with names that cannot
  collide, since the tests in a file share one database.
- **No network, no real secrets, no sleeps.** Time is injected through the context, `fetch` and DNS through test
  seams, and blob storage through a test store.
- **Acceptance tests** in `tests/acceptance/` check whole flows against each area's stated completion criteria: a form
  fill starting a journey, STOP suppressing a number everywhere, agent limits on human decisions, webhook replay,
  erase reaching every table. The full-scale runs (`*.full.test.ts`, for example a 100,000-send simulation) are
  excluded from `npm run check` and run with `npm run test:acceptance`.
- **Structural tests** fail the build when a safety property slips: the read-only adapters gaining a verb, the
  portal returning an internal field, a new object holding personal data with no erase handler, or the client edition
  containing a name.
- Vitest is capped at four workers because each file holds its own in-memory Postgres.

## The client edition

The client edition is an anonymized copy of the source that can be handed to another firm. It is generated, never
edited by hand.

**The site folder.** Everything that names the company running a deployment lives in `src/site/`: `config.ts`
(company name, product name, tagline), `logo.tsx`, and `setup.ts` with its `imports/` folder for one-time loads of
real engagement data. Nothing outside that folder may name a company, a client or a person.

**The export.** `npm run export:client -- <target-dir>` runs `scripts/export-client-edition.mts`, which calls
`client-edition/export.ts`. It takes the files tracked in git and, following `client-edition/manifest.ts`:

1. Leaves out `src/site/`, the tests for site-specific imports, company logos, internal build notes
   (`docs/build/`), the export tooling itself, and the source README.
2. Applies literal replacements to every text file and file path, so the product becomes "Practice Ops", the company
   becomes "Example Co", and environment variable prefixes and domains are renamed.
3. Copies `client-edition/overlay/` on top: a neutral `src/site/` (placeholder names, a text wordmark, no data loads)
   and a README.
4. Writes `EDITION.md` naming the source commit.

The target must be outside the source repository, and the export never runs git there or pushes.

**The leak check.** After writing, the export scans every file name and every line of every text file for the terms
in `client-edition/denylist.txt`, the list of company, client and personal names. It also decodes base64-looking
strings and scans the decoded text, because names can hide inside encoded fixtures. Any hit fails the export.
`tests/client-edition.test.ts` runs the same export into a temporary folder as part of the normal test suite, so a
name added outside `src/site/` fails CI.

This guide ships in the client edition, which is why it names no client and no person.

## Questions people ask

**Why can't a module just write to its own tables?**
Because then its writes would skip permission checks, validation, hooks and the audit log. Only the record service
writes business tables, so a rule written once applies to screens, agents, the API and jobs alike. The named
exceptions are the ledger, the job queue and rate-limit counters.

**How does an agent get the same permissions as a person?**
It is the person. The MCP endpoint resolves the OAuth token to a user, builds the same context a screen would with
the channel set to `MCP`, and calls the same service functions.

**What stops an agent from committing a human decision by itself?**
The tool returns a summary and a confirmation token instead of acting. Committing needs a second call with the same
arguments and the token, and is refused if the token is used, expired, or the underlying data has changed. The
instruction to the agent is to show the summary and wait for an explicit yes; the audit log records the door and the
client name.

**Why PGlite and not a mocked database in tests?**
The most important rules are database triggers and constraints: append-only audit, locked periods, frozen
snapshots. A mock would not exercise them. PGlite is real Postgres in-process, so every test file gets a real,
migrated database in memory.

**What runs the background work?**
One Vercel Cron entry calls `/api/cron/tick` every minute. The tick enqueues due schedules and runs queued jobs from
a Postgres table. There is no separate worker or queue service.

**What happens if a job fails or the cron misses a minute?**
A failed job retries with backoff up to its attempt limit, then is marked Dead for a person to look at. A missed
minute only delays work; schedules are keyed by time slot, so nothing runs twice.

**Could a preview deployment damage production data?**
Not unless someone declares the preview database isolated when it is not. Without that declaration a preview skips
migrations, refuses to open the database, and answers 503 everywhere but the health check.

**How do I know a deploy is healthy?**
Open `/api/health?deep=1`. It must report the database reachable and all migrations applied.

**Can a migration be edited after it ships?**
No. Migrations are frozen once pushed and forward-only. A correction is a new migration.

**Can a real email or text go out from a test or preview environment?**
No. Outside Vercel production the deliver path rewrites every recipient to the sandbox inbox or number, and refuses
to send if none is configured.

**Where are secrets stored?**
Deployment secrets are environment variables in the hosting provider. Secrets the application stores itself (OAuth
tokens, webhook secrets) are encrypted in the database with the encryption key. API keys are stored only as a hash.
Fields marked `secret` are never returned or audited.

**What does a new firm change to make the client edition its own?**
The three files in `src/site/` (names, logo, optional one-time data loads) and the environment variables.

**Is the REST API as powerful as the MCP server?**
No, by design. It exposes the record verbs without delete, and refuses writes to any object whose write permission
is a human decision, because an API key has no person to confirm.

**Has an outside party reviewed security?**
An independent code review by a separate reviewer session covered every public route, webhook, OAuth flow, the API
and the MCP tools (`docs/build/reports/security-review.md`). It was a code review; nothing was run against a live
deployment, and the build summary lists what remains unverified against real provider accounts.
