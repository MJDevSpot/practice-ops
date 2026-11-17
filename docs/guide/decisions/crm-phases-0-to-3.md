# Decision record: build phases 0 to 3

This file records what the first four build phases of the CRM and marketing work set out to do, what they delivered, what they left out, and every decision of consequence with its reason and who made it. It covers:

| Phase | Subject | Built on |
| --- | --- | --- |
| Phase 0 | Platform groundwork: jobs, ledger, record-service extensions, public surface, search, REST API, webhooks, collaboration | 2026-11-13 |
| Phase 1 | CRM core: deals, activities, quotes, mailbox sync, import and merge, conversion to a contract, plus five add-on packages | 2026-11-13 to 2026-11-14 |
| Phase 2 | Marketing email: sending domains, consent, the send gate, segments, editor, broadcasts, sequences, reports | 2026-11-14 to 2026-11-15 |
| Phase 3 | Forms, website tracking, lead scoring, the automation engine, booking | 2026-11-15 |

## Sources and their limits

The record is drawn from four kinds of source:

- The phase contracts in `docs/build/contract/` (`phase-0.md` to `phase-3.md`), the builder rules (`phase2-builder-rules.md`, `phase3-builder-rules.md`), the handoff documents (`docs/build/HANDOFF-phase-2.md`, `docs/build/HANDOFF-phase-3.md`), the gap check (`docs/build/phase-2-gap-check.md`) and the status log (`docs/build/STATUS.md`).
- The transcripts of the three project-manager sessions that ran these phases. The transcript reader shows what each session said, the reports its builders and checkers returned, and the messages it received. It does not show the contents of commands, file edits, or the messages the project manager sent out. Where a decision is known only from the contract or the status log, the entry says so.
- The current code, which every decision was checked against. Differences are listed per phase under "Differences from the current code".

Few decisions carry a time of day. Dates are given where a document states them.

## Terms used in this file

| Term | Meaning |
| --- | --- |
| The owner | The person who owns the product and the business. Decides anything that spends money, touches credentials or DNS, or is client-facing. |
| The advisor | A separate reviewing agent session. It approves each contract, reviews risky changes, gives the go or no-go and merges to `main`. The owner delegated final say on the build to it. |
| Project manager (PM) | The agent session that runs one phase: writes the contract, edits the shared files, briefs builders, runs checks, merges packages into the phase branch. |
| Builder | A sub-agent with a fresh context that builds one package in its own git worktree. |
| Checker | An independent sub-agent that verifies a finished package and returns PASS or FAIL. It fixes nothing. Introduced in Phase 2. |
| Contract | The document for a phase that fixes objects, permissions, function signatures, package ownership and the tests that define done. |
| Package | One unit of work with named files it owns and one test file. Numbered `0.1`, `1.12`, `2.G` and so on. |
| Wave | A group of packages that can be built in parallel because their dependencies are already merged. Wave 0 is always the PM's own work on shared files. |
| Risk-marked | A package whose diff must also be reviewed by the advisor. |
| Registry object | A business object declared in the object registry (`src/platform/objects.ts`), written through the record service with a full audit trail. |
| Ledger object | A high-volume object written in bulk with no per-row audit (`src/platform/ledger.ts`). |
| Send gate | The single function every outgoing message must pass (`src/marketing/gate.ts`). |

## How the work was organized

The same method ran through all four phases and was tightened after each.

1. **Contract first.** The PM drafts the contract and stops. No feature code is written until the advisor approves it. After approval the PM commits every exported function signature as real code with a body that throws "not implemented". From then on the stub files are the authoritative signatures; changing one needs the PM's approval.
2. **Wave 0 belongs to the PM.** Shared files (the registry, permissions, migrations, `src/services.ts`, navigation) are edited only by the PM, so that parallel builders never touch the same file. Feature code lives in its own module directory with one-line touches to shared files.
3. **One builder per package.** Each builder gets a brief of under 60 lines and returns a report of under 150 words. It writes the failing tests from the contract first and commits them alone, then makes them pass. It may add tests and may never weaken them.
4. **The PM verifies by running commands, not by reading diffs.** Packages merge one at a time, with the full check after each merge in Phases 0 and 1 and between waves later.
5. **Risk-marked packages go to the advisor** as a commit range. Unblocked packages keep going in the meantime.

Models were assigned by risk: the most capable model (Opus) for risk-marked logic and for the PM, a mid-tier model (Sonnet) for services, adapters and screens, and the smallest model (Haiku) for fixtures and, later, routine checks.

What changed between phases:

| Phase | Change to the method | Why |
| --- | --- | --- |
| 0 | A separate test-writer sub-agent wrote each package's failing tests before the builder started. | To keep the builder from writing tests that fit its own code. |
| 1 | The builder wrote its own failing tests first. One PM session ran both Phase 0 and Phase 1. | A fresh PM session could not be started for Phase 1. |
| 2 | A fresh PM session per phase, started from a handoff document. A checker on every package. "Run to completion" without waiting between waves. Disk rules. At most three builders at once. | Token cost, the Phase 1 slips listed below, and a nearly full disk. |
| 3 | Same as Phase 2, plus helper scripts to create and remove builder worktrees, and "push and update the status log after every merge". | A usage-limit stop in Phase 3 stranded twelve unpushed commits. |

What was learned about the process is collected at the end of this file.

---

## Phase 0: platform groundwork

### What it set out to deliver

Services, a REST API, MCP tools and tests that later phases would stand on, with no new screens beyond three Settings sections (`docs/build/contract/phase-0.md`):

- A job queue in Postgres with a cron driver.
- A ledger lane for high-volume, append-mostly tables.
- Extensions to the record service: write listeners, owner scope on writes, target scope for comments and attachments, custom fields.
- A public surface: signed tokens, secret encryption, rate limiting and routes under `/p/`.
- Full-text search.
- A REST API under `/api/v1` with API keys.
- Outbound webhooks.
- Comments, attachments, notifications and a file store.
- MCP tools for all of the above.

### What was delivered

All of it, in ten packages plus one added during the phase. Tests rose from 22 to 241 at the first draft pull request and 253 after merging `main`. The phase merged to `main` with the owner's direct approval and production health was confirmed.

Added during the phase: `ensureOwnerGrants` (`src/domain/seed.ts`), a per-minute cron entry in `vercel.json`, 21 platform MCP tools (`src/mcp/platform-tools.ts`), and package 0.10, the preview database guard (`src/db/policy.ts`).

### What was cut, deferred or accepted as a limit

| Item | Outcome | Reason |
| --- | --- | --- |
| REST `DELETE` | Never built; returns 405 | Advisor ruling: a human decision must not be one step away for an API key holder. |
| Pinning the resolved address of a webhook host (DNS rebinding) | Accepted as a limit | Only holders of `integrations.manageWebhooks` can create endpoints. |
| Purging attachment files after deletion | Deferred | Not needed for the phase. |
| A cache for custom-field definitions | Not built | A per-request cache was judged enough. |
| `upsert` revealing a hidden row through a unique-key conflict | Accepted as a known limit | Narrow case; recorded for later. |
| Email, table partitioning, CRM objects | Out of scope | Listed under "Not in Phase 0" in the contract. |

### Decision log

| # | Decision | Alternatives considered | Reason | Decided by | Date | Where it shows |
| --- | --- | --- | --- | --- | --- | --- |
| 0-1 | The advisor has final say on the build; the PM owns the contract and shared files and does not merge to `main`. | The owner approving each step. | The owner wanted the build to proceed with few questions. | Owner | 2026-11-13 | `docs/build/HANDOFF-phase-2.md` restates it |
| 0-2 | Jobs are a queue in Postgres. `enqueue` joins the caller's transaction, so a job is created only if the write that caused it commits. | An external queue service. | No new infrastructure, and the queue doubles as a transactional outbox. | Advisor | 2026-11-13 | `src/platform/jobs/index.ts` |
| 0-3 | Jobs are claimed with `FOR UPDATE SKIP LOCKED`; each runs in its own transaction; failures retry with backoff and go Dead at the attempt limit. A Running job whose lock has expired is claimable again and the reclaim counts as an attempt. | Not reclaiming stale jobs. | A crashed worker must not strand work, and must not retry forever. | Advisor | 2026-11-13 | `src/platform/jobs/index.ts` (`tick`, `backoffMs`) |
| 0-4 | The cron route requires a bearer secret compared in constant time and answers 503 in production when the secret is unset. | Open route. | The route runs jobs as the system. | Advisor | 2026-11-13 | `src/app/api/cron/tick/route.ts`, `cronAuthError` |
| 0-5 | A ledger lane: ledger objects carry only an Id and a created date, have no generic write verbs and no per-row audit, and are written in chunks by `ledger.append`. Append-only ledgers get a database trigger that refuses update and delete. No partitioning. | Putting high-volume rows through the audited record service. | Audit rows for every delivery or event would dwarf the data. | Advisor | 2026-11-13 | `src/platform/ledger.ts`, `src/db/migrations/0101_platform_ledger.ts` |
| 0-6 | Write listeners run inside the write transaction, after the audit row. Webhooks, search and notifications subscribe instead of patching the record service. A listener that throws rolls the whole write back. | Hooks added to the record service for each feature. | One extension point; a failed side effect must not leave a half-done write. | Advisor | 2026-11-13 | `registerWriteListener` in `src/platform/records.ts` |
| 0-7 | A new `ownerScope.editAll` permission on owner-scoped objects. Changing another person's row needs it. | Leaving writes governed by the object's write permission. | The PM found that "view all" plus the write permission let a user edit other people's rows. | PM, approved by advisor | 2026-11-13 | `src/platform/fields.ts`, `src/platform/records.ts` |
| 0-8 | Comment and attachment visibility is enforced in row scope: a caller sees one only if they can read its target record. | Checking in each service. | Generic queries must be safe too. | PM | 2026-11-13 | `targetScope` in `src/platform/records.ts` |
| 0-9 | Search is Postgres full-text with the `simple` configuration and expression indexes. | A search extension or service. | No extensions, so the local database (PGlite) and production behave the same. | Advisor | 2026-11-13 | `src/platform/search.ts`, `0101_platform_search.ts` |
| 0-10 | Rate limiting is a fixed window stored in Postgres. | Redis. | No new infrastructure. | Advisor | 2026-11-13 | `src/public/ratelimit.ts` |
| 0-11 | Signed tokens use HMAC-SHA256; stored secrets use AES-256-GCM with a `v1:` prefix and a key that must decode to exactly 32 bytes. | — | A version prefix allows key or algorithm rotation later; a wrong-length key should fail at load, not at first use. | Advisor | 2026-11-13 | `src/public/tokens.ts`, `src/public/crypto.ts` |
| 0-12 | API keys store only a prefix and a SHA-256 hash; hashes are compared in constant time; last-used time is written at most once a minute. | Storing the key. | A database leak must not leak working keys. | Advisor | 2026-11-13 | `src/platform/api-keys.ts` |
| 0-13 | The REST API has six verbs (query, get, create, update, upsert, undelete). `DELETE` returns 405, and any object whose write permission is marked human-only is refused for writes. | A full REST surface. | A human decision must not be reachable in one step with an API key. | Advisor | 2026-11-13 | `src/api/rest.ts` |
| 0-14 | The REST API does not require the `agent.connect` permission. | Requiring it. | API keys are a separate door from the MCP server. | Advisor | 2026-11-13 | `src/api/rest.ts` |
| 0-15 | `ensureOwnerGrants` runs on every migration and app start, so every active Owner holds every permission. | A self-grant in Settings; a one-time grant migration. | New permissions arrive with every phase; an owner must never be locked out of one. | Advisor | 2026-11-13 | `src/domain/seed.ts`, `tests/owner-grants.test.ts` |
| 0-16 | Webhooks: https only, 10-second timeout, five attempts, signed header, redirects treated as failure. The host is resolved and every returned address is checked against loopback, private, link-local, unique-local and mapped ranges. | Checking only the host name. | A host name can resolve to an internal address. | Advisor | 2026-11-13 | `src/integrations/webhooks.ts`, `src/integrations/net.ts` |
| 0-17 | Attachment content types are an allowlist that excludes HTML, SVG and XML. MCP uploads are capped at 5 MB. Downloads are served as attachments with `nosniff`. | A denylist. | Script-capable files must never be served from the app's origin. | Advisor | 2026-11-13 | `src/platform/collab/` |
| 0-18 | `@vercel/blob` pinned to `~2.8.2`. | The newest release. | The newer version was four days old. | PM | 2026-11-13 | `package.json` |
| 0-19 | File storage is private only. | A public fallback the builder had guessed at. | Attachments are access-controlled. | PM | 2026-11-13 | `src/platform/collab/` |
| 0-20 | A job dedupe key blocks re-enqueue while any row holds it, including finished ones, until pruned. Finished jobs older than 30 days are pruned daily. | Releasing the key when the job finishes. | Matches the unique index and keeps "once per slot" schedules simple. | PM | 2026-11-13 | `src/platform/jobs/index.ts` (`PRUNE_KIND`) |
| 0-21 | The record service keeps a strictly increasing modification stamp. | The builder's one-millisecond clock nudge in the REST layer. | Two updates in the same millisecond must not both satisfy `If-Match`. | PM, accepted by advisor | 2026-11-13 | `src/platform/records.ts` |
| 0-22 | `jobs.register` takes an optional `onFailure` hook that runs after the handler's rollback, in its own transaction. A throwing hook is logged and ignored. | Writing the failure record inside the handler. | A failed webhook delivery's own "Failed" ledger row was being rolled back with the failure. | PM proposed, advisor approved | 2026-11-13 | `src/platform/jobs/index.ts`, `src/integrations/webhooks.ts` |
| 0-23 | Stored error text is capped (500 characters for webhook deliveries) and is never a verbatim response body. | Storing the response. | Third-party text is data and may hold secrets. | Advisor | 2026-11-13 | `src/integrations/webhooks.ts` |
| 0-24 | Preview deployments neither open, migrate nor write a database unless an environment variable declares the preview database isolated. A pushed migration file is never edited. | Rolling back the migrations a preview had applied. | See the incident below. | Advisor required, PM built | 2026-11-13 | `src/db/policy.ts`, `tests/db-policy.test.ts` |
| 0-25 | Phase 0 migrations are named `0101_platform_*`. | Continuing the existing sequence. | Another session was adding migrations to the same repository at the same time. | Advisor | 2026-11-13 | `src/db/migrations/` |
| 0-26 | Land Phase 0 on `main` before starting the CRM. | Holding it on a branch. | Owner's call; the PM asked directly because its brief forbade merging to `main`. | Owner | 2026-11-13 | — |

### Problems found and how each was resolved

| Problem | Resolution |
| --- | --- |
| **A preview build applied migrations.** The first push triggered a hosting preview build whose build step ran the migration script against the preview database URL, then failed on a missing variable. It was first feared to be production. | The PM reported it and did not roll back. The advisor confirmed in the database console that the target was a preview branch and production was untouched. The changes were additive. Decision 0-24 followed, and the five migration files were frozen as pushed. Recorded in `docs/build/STATUS.md`. |
| A failed webhook delivery threw, which rolled back its own Failed ledger row. | The `onFailure` hook (0-22). |
| A webhook test deadlocked the local database by reading the root connection inside an open transaction. | The test was fixed. |
| Two job tests ticked across midnight UTC into the daily prune and failed. | Test fix; not a code defect. |
| Four tests for the platform MCP tools read the wrong level of the result or exceeded a transport size cap. | Test fix. |
| A builder's worktree lacked the file-storage package, so it suppressed type errors and guessed the API. | The PM rewrote the code against the real types. |
| One worktree's install rejected the lockfile. | The builder installed without the lockfile in its own worktree only. |
| Review of the record-service package found the owner check too strict for rows with no owner, and internal objects not refused explicitly. | Fixed: the pre-hook check skips a null owner, the post-hook check stays strict, and internal objects are refused. |
| The public-surface review found the client IP unbounded. | Truncated to 64 characters. |

### Differences from the current code

- **Job dedupe keys are now unique per job kind, not globally.** The contract and decision 0-20 describe a global unique key. A later phase found two job kinds colliding on the same key and changed the index to (kind, key) (`0160_p6_3_jobs`, `0170_mu_1_job_dedupe_drop`). `src/platform/jobs/index.ts` documents this.
- **Job registration is idempotent outside production.** Registering the same kind twice replaces the handler in development, so hot reload does not throw. This was added in Phase 3.
- **The tick claims one job at a time.** The contract describes claiming a batch of `n` in one statement; the code claims with `limit 1` in a loop bounded by the batch limit and time budget.
- **Webhook header names are lower case** (`x-ops-event`, `x-ops-delivery`, `x-ops-signature`) where the contract writes them capitalized. HTTP header names are case-insensitive, so receivers are unaffected.
- **The cron route sets a 60-second limit**, added in Phase 1 when the mailbox sync began to share the tick.

---

## Phase 1: CRM core

### What it set out to deliver

A CRM inside the same application, replacing the third-party CRM (Twenty) the firm used (`docs/build/contract/phase-1.md`):

- Changes to Account and Contact, and thirteen new objects: Pipeline, PipelineStage, Deal, DealContact, DealLineItem, DealStageHistory, Activity, ActivityLink, Product, Quote, QuoteLineItem, SavedView, MailboxConnection.
- Stage requirements, stage history and a forecast.
- Activities and a timeline per contact, account and deal.
- CSV import, duplicate detection and merge.
- A service catalog and quotes with a printable proposal.
- Gmail and Google Calendar sync behind a provider adapter.
- Saved views, bulk edit and export.
- Screens: lists, record pages, a pipeline board, a forecast, Settings sections.
- A one-time importer from Twenty.
- Conversion of a won deal into a contract.
- CRM MCP tools and a Sales permission preset.

### What was delivered

Packages 1.0 to 1.13, merged to `main` by the advisor after a rehearsal against a production-like database. The suite stood at 480 tests at the last full run before the merge. A browser pass on the local database covered: deal created, call logged, line added, quote accepted, deal moved to Won, deal converted to a contract with a project and schedule.

Five add-on packages followed:

| Package | What it added | Why |
| --- | --- | --- |
| 1.11R | The Twenty importer rebuilt for the real export format (CSV files, not the JSON shape first assumed). | The first importer was built against an invented shape. |
| 1.15 | An "Import from Twenty" screen in Settings: check, then apply, bound by a digest of the files. | So nobody has to handle the production database password. |
| 1.16 | Account matching by a domain derived from the website, and same-account name matching for people. | A production check showed the import would have duplicated an existing account and three of its people. |
| 1.17 | A deal side panel on the pipeline board, and a full-width board. | Owner feedback: the cards did nothing when clicked and the board was boxed in. |
| Close-date fix | `Deal.CloseDate` made optional (`0110_crm_1_deal_close_date`). | A dry run on real data: 14 of 17 deals failed on the required date. |

Package 1.17 was built but not merged, browser-checked or opened as a pull request when the PM session hit its usage limit on 2026-11-14. It was finished afterwards; `src/components/crm/deal-panel.tsx`, `dealPanel` in `src/crm/deals.ts` and `tests/crm-deal-panel.test.ts` are in the current code.

### What was cut or deferred

| Item | Outcome | Reason |
| --- | --- | --- |
| PDF proposals | Replaced by a print-styled page | The phase allowed no new dependencies. |
| CSV import of activities | Dropped | Imported activities would have no links and so appear on no timeline. The Twenty importer does bring notes and tasks with links. |
| A separate fixtures package | Folded into each package | Each package builds its own test data. |
| Microsoft 365 mail and calendar | Interface only | Google first; Microsoft later behind the same adapter. |
| Sending email, quotas, roll-ups, automation rules, wider reports, import undo, import as a background job | Not in Phase 1 | Later phases. CSV import is capped at 2,000 rows in one transaction instead. |
| Running the Twenty import on real data, retiring Twenty | Left to the owner and advisor | Builders were never allowed to see the real export. |

Known limitation recorded at the end: deleting a contract that came from a deal leaves the deal pinned at Won.

### Decision log

| # | Decision | Alternatives considered | Reason | Decided by | Date | Where it shows |
| --- | --- | --- | --- | --- | --- | --- |
| 1-1 | CRM code lives in its own modules (`src/crm/`, `src/mcp/crm-tools.ts`, `src/integrations/mailbox/`); shared files get one line each and only the PM edits them. | Adding CRM code to existing domain files. | A second session was editing the same shared files for bank sync. | Advisor | 2026-11-13 | `src/crm/index.ts`, `src/services.ts` |
| 1-2 | Single tenant: one firm per installation. | Multi-tenant. | Settled before the contract. | Advisor | 2026-11-13 | — |
| 1-3 | A Contact is the person. There is no Lead object; a `LifecycleStage` field carries the stage, and the account is optional. | A separate Lead object converted into a contact. | One record per person avoids conversion and duplicate handling. | Advisor | 2026-11-13 | `src/platform/objects.ts`, `LIFECYCLE_STAGES` in `src/crm/objects.ts` |
| 1-4 | Account and Contact move to `crm.view` and `crm.manage`, with a one-time copy of grants to existing users. They stay shared; only Deal, Activity and Quote are owner-scoped. | Leaving them under the project and contract permissions. | They are now CRM records first. The contract audits every screen that reads them. | PM proposed, advisor approved | 2026-11-13 | `src/platform/permissions.ts`, `src/crm/grants.ts` |
| 1-5 | Child objects of a deal (contacts, lines, quotes) are read and written only through one helper that checks the parent as the caller, redacts fields the caller cannot see, and keeps the caller as the audit actor. | A generic parent scope inside the record service; each package rolling its own. | One audited place for a rule that is easy to get wrong. | PM proposed, advisor shaped | 2026-11-13 | `src/crm/scope.ts` |
| 1-6 | No unique constraint on contact email. | A database constraint. | Production may already hold duplicates, and the migration would fail. Duplicates are found in the service. | PM | 2026-11-13 | `src/crm/data.ts` |
| 1-7 | Stage requirements are enforced in the record hook, so they apply to every door (screen, REST, MCP, import). | Enforcing in the board only. | A rule that one door skips is not a rule. | Contract | 2026-11-13 | `src/crm/deals.ts` |
| 1-8 | A save on an unchanged stage may not clear a field that stage requires, but is not otherwise blocked. | The builder's "enforce every requirement on every save". | Older deals, imports and merges would have been frozen. | PM narrowed, advisor confirmed | 2026-11-13 | `src/crm/deals.ts` |
| 1-9 | Forecast category "Closed" is refused on open stages. The board shows Won and Lost deals for 90 days. | — | Wave 1 review. | Advisor | 2026-11-13 | `src/crm/deals.ts`, `src/crm/forecast.ts` |
| 1-10 | Stage history is an append-only ledger written in the same transaction as the stage change. | An audited registry object. | History must be tamper-evident and cheap. | Contract | 2026-11-13 | `DealStageHistory` in `src/crm/objects.ts` |
| 1-11 | A mailbox message is stored only when a participant other than the mailbox owner matches a live contact. The owner's own domain is excluded by default only when it is not a public mail domain. | "Never store mail from the owner's own domain." | That rule broke for owners on consumer mail domains. | Advisor (amendment A) | 2026-11-13 | `src/integrations/mailbox/sync.ts` |
| 1-12 | Sync lists metadata first and fetches a body only for matched messages when the user has turned body storage on. Spam, trash, drafts, chat and private calendar events are skipped. | Fetching everything. | Privacy, and fitting a serverless time limit. | Advisor (amendment B) | 2026-11-13 | `src/integrations/mailbox/sync.ts` |
| 1-13 | The same message seen in two mailboxes is stored once, by its message identifier. | One copy per mailbox. | Two colleagues on a thread would double the timeline. | Advisor (amendment C) | 2026-11-13 | `ExternalMessageId` on Activity |
| 1-14 | The OAuth redirect address comes from configuration, never from request headers. Disconnect revokes the token and wipes it. A refresh failure is a normal state shown as "Needs attention". | Building the address from the request. | A forged host header must not redirect a sign-in. | Advisor (amendment D) | 2026-11-13 | `src/integrations/mailbox/` |
| 1-15 | Stored message bodies are capped at 20,000 characters, plain text only. | The contract's 100 KB. | Matches the long-text field limit. | Builder, accepted by advisor | 2026-11-13 | `BODY_MAX_CHARS` in `src/integrations/mailbox/sync.ts` |
| 1-16 | No mailbox-derived content reaches the audit log. | Auditing activities in full. | Email text is third-party data. | Advisor | 2026-11-13 | `auditOmit` on Activity |
| 1-17 | Sync runs 25 messages a page with a 12-second budget and enqueues a follow-up run when more remain. A rate-limit response is not treated as an authorization failure. | One long run. | The job tick is shared and time-limited. | Advisor | 2026-11-13 | `RUN_BUDGET_MS` in `src/integrations/mailbox/sync.ts` |
| 1-18 | "Mark private" on an activity blanks its name, snippet, body, sender and participants, keeps its date and links, and stops the thread from syncing again. Only the activity's owner may do it. | Deleting the activity. | The fact of a contact stays on the timeline; the content does not. | Advisor (ruling 4) | 2026-11-13 | `markPrivate` in `src/crm/activity.ts` |
| 1-19 | Merge re-points every child record through the record service, so hooks and month-end locks run. A refused child rolls the whole merge back. The losing record keeps a pointer to the survivor. | Updating foreign keys in SQL. | A merge must not bypass the rules that protect closed periods. | Advisor (amendment E) | 2026-11-13 | `mergeRecords` in `src/crm/data.ts` |
| 1-20 | Import-key lookups include deleted rows and follow the pointer to the survivor. | Looking at live rows only. | Re-importing after a merge must not recreate the merged record. | Advisor (amendment F) | 2026-11-13 | `resolveImportKey` in `src/crm/data.ts` |
| 1-21 | A fuzzy name match never updates a record; it is reported. Only exact matches (email, domain, import key) update. | Updating on a strong fuzzy score. | A wrong fuzzy match overwrites a real person. | Advisor | 2026-11-13 | `src/crm/data.ts` (`FUZZY_THRESHOLD`) |
| 1-22 | Fuzzy matching is done in TypeScript, with no database extension. The CSV parser is hand-written with no dependency. | A trigram extension; a CSV library. | Local and production databases must behave the same; no new dependencies. | Contract; advisor (amendment I) | 2026-11-13 | `src/crm/data.ts` |
| 1-23 | Cells are data: a text value starting with `=`, `+`, `-` or `@` is stored as text on import and prefixed with an apostrophe on export. | — | Spreadsheet formula injection. | Advisor (amendment I) | 2026-11-13 | `src/crm/data.ts`, `src/crm/views.ts` |
| 1-24 | Conversion to a contract is idempotent and locks the deal row first. A converted deal cannot leave its Won stage. | A check without a lock. | Two people converting at once must produce one contract. | Advisor (amendment G) | 2026-11-13 | `src/crm/convert.ts` |
| 1-25 | Conversion also requires permission to manage projects and to see revenue. | Deal and contract permissions only. | Conversion creates a project and copies priced lines. | Builder | 2026-11-13 | `src/crm/convert.ts` |
| 1-26 | A default Sales pipeline is seeded; contacts whose account has a live contract start as Customer, others as Lead. | An empty CRM. | Existing clients should not appear as leads. | Advisor (amendment H) | 2026-11-13 | `ensureCrmSetup` in `src/crm/grants.ts` |
| 1-27 | The proposal is a print-styled page saved as PDF from the browser. | A PDF library. | No new dependencies in the phase. | Contract | 2026-11-13 | `src/app/(app)/crm/quotes/[id]/print/` |
| 1-28 | The board uses the browser's native drag and drop plus a stage selector on each card. | A drag-and-drop library. | No new dependencies; the selector works by keyboard and on a phone. | Builder | 2026-11-13 | `src/app/(app)/crm/pipeline/` |
| 1-29 | CSV import runs in a route handler with a 5-minute limit. | A form action. | Form actions cap uploads at 1 MB and the page-level time limit was unconfirmed. | Advisor prompted, PM built | 2026-11-13 | `src/app/api/crm/` |
| 1-30 | Twenty import rules: the import key is the source id with a prefix; sample rows created by the source system are skipped; a Lost deal with no reason gets "Other"; dates are read in the firm's time zone; on a re-run a matched deal keeps its stage, pipeline and forecast category. | Forcing every row through; overwriting on re-run. | A re-run after go-live must not undo work done in the new system. | Advisor | 2026-11-13 | `src/crm/import-twenty.ts` |
| 1-31 | The deal close date is optional while open and required to enter a Won stage. Undated deals appear in a "No close date" forecast row. | Keeping it required. | The advisor called the required date a defect in its own contract once real data showed most deals had none. | Advisor | 2026-11-13 | `src/crm/objects.ts`, `0110_crm_1_deal_close_date` |
| 1-32 | "Done" means a clean working tree and a green CI run on the pushed commit, not a green local check. | Local check only. | A package passed locally with a file left uncommitted, and CI went red. | Advisor | 2026-11-13 | `docs/build/STATUS.md`, `docs/build/CONVENTIONS.md` |
| 1-33 | The Twenty import screen is two steps bound by a SHA-256 digest of the files: apply refuses if the files changed since the check, and refuses row errors unless accepted. Importing is a human-only permission. | A single "import" button; a command-line run against production. | The person sees exactly what will happen before it happens, and nobody handles the database password. | Owner approved, advisor specified | 2026-11-13 | `src/crm/twenty-upload.ts` |
| 1-34 | An account's domain is derived from its website unless the website is on a shared host (a social network or site builder). People are matched by name only within the same account, and only empty fields are filled. | Matching by name across accounts. | Two different people share a name; two different firms share a site-builder host. | Advisor | 2026-11-13 | `SHARED_HOSTS` in `src/crm/hooks.ts`, `src/crm/import-twenty.ts` |
| 1-35 | The deal panel loads through one server function and its state lives in the address (`?deal=`), so it survives a reload and can be shared. Full width is a list of paths in the shell. | A client-side hook for width, which flashed a narrow layout first. | — | Owner feedback, advisor specified, builder chose the mechanics | 2026-11-14 | `dealPanel` in `src/crm/deals.ts`, `FULL_WIDTH` in `src/components/shell.tsx` |

### Problems found and how each was resolved

| Problem | Resolution |
| --- | --- |
| The deal rules in package 1.1 (a deal needs an account or a contact) broke tests in other packages. | The PM fixed the older tests to carry an account. |
| With several builders running tests on one machine, test workers crashed and unrelated tests timed out. | Builders ran two workers; the suite was capped at four. |
| The disk reached 99 percent full and a builder's install failed. | The PM removed merged worktrees and freed space. Disk rules followed in Phase 2. |
| The first Twenty importer was built against an invented JSON shape. | Rebuilt as 1.11R against the real CSV headers, using synthetic fixtures. |
| A dry run on the real export: 14 of 17 deals failed on the required close date and 20 references did not resolve. | Decision 1-31; notes and tasks keep whichever targets resolve and report the rest. |
| CI went red because a changed script was never committed. | Committed; decision 1-32. |
| A check against production data showed the import would duplicate an existing account, because accounts created before the Domain field existed had only a website. | Package 1.16 (decision 1-34) with a one-time backfill. |
| Realistic-length sign-in tokens from Google overflowed a 500-character field that short fake tokens had passed. | Field widened; "use realistic sizes in fixtures" became a standing rule. |
| Three packages wrote their tests after the code; one builder linked its dependencies to the wrong checkout. | Recorded as deviations; the checker step in Phase 2 was the response. |
| The PM session hit its usage limit during 1.17 and before writing the Phase 2 contract. | A handover note was left; a fresh PM session ran Phase 2 from a handoff document. |

### Left unverified at the end of the phase

Google sync had run only against hand-written fixtures at the PM's final report; it was later confirmed working with real accounts (`docs/build/HANDOFF-phase-2.md`). Recurring calendar events and sync tokens were not tested live. The board's drag and drop and the CSV import route were not tried in a visible browser.

### Differences from the current code

- **Microsoft 365 is now built.** The Phase 1 contract lists it as interface only; `src/integrations/mailbox/microsoft.ts` was added in a later phase behind the same adapter.
- **New connections now ask Google for more than read access.** Phase 1 requested read-only scopes. Phase 2 added permission to send mail and Phase 3 added permission to write calendar events, for new connections and reconnections only (`GOOGLE_SCOPES` in `src/integrations/mailbox/google.ts`).
- **The full-width list has grown** to include the task board as well as the pipeline (`src/components/shell.tsx`).
- **Collaboration targets** now include Campaign as well as Deal (`COLLAB_TARGETS` in `src/platform/objects.ts`), and a later module adds account and contact relationships (`src/crm/relations.ts`).
- **The fuzzy match is accepted as imperfect**: the candidate query only catches account-name differences after the first three letters of each word. This was known and accepted in the wave 1 review.

---

## Phase 2: marketing email

### What it set out to deliver

The first version of marketing: design an email, send it to an audience or in a sequence, and report on it (`docs/build/contract/phase-2.md`). The contract was written from a plan extract plus a gap check against two established marketing products (`docs/build/phase-2-gap-check.md`), which added twelve items: message class, unengaged suppression, frequency-cap rules, the soft-bounce rule, resubscribe, per-recipient outcomes, a no-repeat guard, sequence rules, live-edit rules, bounce-domain DNS records, a sender health view and segment snapshots.

Scope:

- Sending domains with DNS checks and a warm-up plan; an Amazon SES adapter behind a channel interface.
- Consent per subscription type, suppression, an unsubscribe page and a preference centre.
- The send gate.
- Segments, lists, CSV list import, snapshots.
- A block-based email editor rendering through MJML; merge fields; link rewriting.
- Broadcasts with A/B tests, throttling and auto-pause.
- Sequences: marketing sequences through SES and sales sequences from the user's own Gmail.
- Campaigns, reports, per-recipient outcomes, sender health.
- AI drafting.
- Marketing MCP tools.
- An acceptance suite of six checks.

### What was delivered

All 23 packages (22 in the contract plus 2.2R, a consent follow-up) merged to the phase branch and then to `main` by the advisor. At completion: 1,032 tests in 71 files, the production build green, and acceptance checks 1 to 5 plus a 5,000-send scale test inside the normal check. A browser pass on the local database rendered every marketing screen and exercised the public routes with bad tokens.

No real message was sent in this phase. There was no SES account, so everything was built and tested against a fake provider and the documented event shapes.

### What was cut, deferred or left limited

| Item | Outcome | Reason |
| --- | --- | --- |
| The 100,000-send run inside the normal check | Moved to a separate command; a 5,000-send version stays in the check | Advisor ruling, so the phase would not block on a long run. |
| The 100,000-send run within its time limit | Passed every duplicate check but took about 73 minutes against a 30-minute limit | Fixed in a later hardening phase (`docs/build/STATUS.md`, package 6.LF2). |
| More than one brand | Not built | Owner decision before the contract. |
| Forms, tracking, journeys, scoring, double opt-in, tracked links outside email | Phase 3 | Listed under "Not in Phase 2". |
| Text messages; ads and attribution; landing pages | Later phases | Same. |
| A dedicated sending IP, predictive send time, server-side image resizing, ledger partitioning | Left out on purpose | Volume does not justify them; image uploads are capped at 1 MB instead. |
| A run against the real SES simulator | Not done | Needs an AWS account. |
| Live preview while typing; "save as template" wired into the editor; broadcast edits after creation; recipient paging past 500 | Limited at completion | Recorded as follow-ups; several were closed in Phase 3. |

### Decision log

| # | Decision | Alternatives considered | Reason | Decided by | Date | Where it shows |
| --- | --- | --- | --- | --- | --- | --- |
| 2-1 | One brand: one brand kit, one sending domain, one set of subscription types. | Several brands per installation, as the two reference products allow. | The gap check flagged it as cheap now and expensive later; the owner chose one. | Owner | 2026-11-14 | `BrandKit`, `MarketingSettings` in `src/marketing/objects.ts` |
| 2-2 | Amazon SES behind a channel interface, built against a fake provider. No AWS SDK: request signing and notification-signature checks are hand-written and tested against published vectors. | The AWS SDK. | No SES account existed, and the phase allowed only four named dependencies. The transcript records no further rationale. | Advisor (handoff), PM (contract) | 2026-11-14 | `src/integrations/ses/` (`sigv4.ts`, `sns.ts`, `fake.ts`) |
| 2-3 | New dependencies limited to MJML, Liquid, dnd-kit and Tiptap. | Others, only with the advisor's approval. | An own block editor on an MJML renderer was decided before the contract. | Advisor | 2026-11-14 | `package.json` |
| 2-4 | Outside production every message is redirected to a sandbox inbox, enforced in the adapter with no setting to turn it off. Sending is refused when no sandbox inbox is set. | A configuration flag. | A test environment must never be able to email a real person. | Advisor (handoff) | 2026-11-14 | `src/integrations/outbound/sandbox.ts` |
| 2-5 | Every message passes one gate, whatever started it, at scheduling time and again at dispatch. The first failing check wins and its reason is stored on the send. | Checks in each sending feature. | Consent or suppression may change between scheduling and sending; every skip needs a reason a person can read. | Contract | 2026-11-14 | `src/marketing/gate.ts` |
| 2-6 | `deliver` requires a ticket that only the gate can issue, valid for five minutes and one address. | Trusting callers to run the gate. | No code path can reach a provider without the gate. | PM | 2026-11-14 | `assertTicket` in `src/marketing/gate.ts`, `src/integrations/outbound/channel.ts` |
| 2-7 | Sending is at-most-once. A send is marked Sending before the provider call. A send still Sending after 15 minutes becomes Unknown and is never resent; a later provider event can reconcile it to Sent. | At-least-once with retries. | Emailing someone twice is worse than a rare missing message. | PM, approved by advisor | 2026-11-14 | `src/marketing/dispatch.ts` |
| 2-8 | Ambiguous provider outcomes (network failure, accepted without an id, server errors) are Unknown, not retried. Rate-limit and other client errors stay retryable. | Retrying on any failure. | The provider may already have accepted the message. | PM; advisor for server errors | 2026-11-14 | `src/integrations/ses/index.ts` |
| 2-9 | The gate reads exemptions (cap exemption, include unengaged) from the stored record, never from the caller. | Passing them as arguments. | An agent or a bug must not be able to grant itself an exemption. | Contract | 2026-11-14 | `src/marketing/gate.ts`, `src/marketing/types.ts` |
| 2-10 | Two message classes. Operational mail ignores marketing opt-out but never suppression, goes to one recipient, and may not be sent to an audience. | One class. | Proposals and notices must reach people who unsubscribed from marketing. | Gap check item 1, adopted in the contract | 2026-11-14 | `src/marketing/gate.ts` |
| 2-11 | Open and click tracking run on the firm's own links host; a click token carries only an index into the stored link list. | The provider's tracking; a URL in the token. | No open redirect: a click can only go to a link the email actually contained. | PM | 2026-11-14 | `src/marketing/tokens.ts`, `src/app/p/mkt/` |
| 2-12 | `ledger.update` and `ledger.upsert` for ledger objects that are not append-only. | Raw SQL in each service. | Sends, suppressions and memberships change state; append-only ones still cannot. | PM | 2026-11-14 | `src/platform/ledger.ts` |
| 2-13 | `humanWhen` on MCP write tools: a function decides per call whether a person must confirm. | Making the whole tool human-only. | An agent may enrol a few contacts; above a threshold a person confirms. | PM | 2026-11-14 | `src/mcp/tool-kit.ts` |
| 2-14 | One active sequence per contact per kind. | One active sequence per contact overall. | A contact in a marketing nurture must still be enrollable in a sales sequence. | Advisor (amendment 1) | 2026-11-14 | `Enrollment` in `src/marketing/objects.ts`, `0120_mkt_guards` |
| 2-15 | Adding mail-send permission never breaks read-only sync. Existing connections keep syncing with no forced reconnect; new connections ask for read and send; a connection without send shows a reconnect prompt and the gate blocks its sends. | Forcing everyone to reconnect. | The sign-in app is unverified, so each reconnect costs the user a consent screen; a cancelled reconnect must leave the old token working. | Advisor (amendment 2) | 2026-11-14 | `src/integrations/mailbox/send.ts` |
| 2-16 | Links work before DNS is set up: until a links domain is verified, links use the app's own address. | Refusing to send until DNS is done. | DNS is the owner's task and must not block the build or testing. | Advisor (amendment 3) | 2026-11-14 | `linksBase` in `src/marketing/tokens.ts` |
| 2-17 | AI drafting calls the model API by plain HTTPS with no SDK, takes the model from a setting, returns ordinary blocks and can never send or schedule. Without an API key the feature is hidden. | An SDK. | Dependency rule; the key must never be committed, logged or returned. | Advisor (amendment 4) | 2026-11-14 | `src/marketing/ai.ts` |
| 2-18 | The links host is read from an environment variable, not from the settings record. | The setting. | The request proxy cannot read the database. | PM | 2026-11-14 | `src/proxy.ts` |
| 2-19 | Granted permissions are recorded on each mailbox connection. | Asking Google each time. | The gate must tell a read-only connection from a sending one. | PM | 2026-11-14 | `GrantedScopes` on MailboxConnection |
| 2-20 | Consent default: a contact with no recorded consent is subscribed to each type whose default is Subscribed (an opt-out model). The confirm summary still reports how many recipients have only default consent. | Not subscribed until opt-in, which stricter jurisdictions require. | The firm's audience and jurisdiction. | Owner | 2026-11-14 | `src/marketing/consent.ts`, `prepareSchedule` in `src/marketing/broadcast.ts` |
| 2-21 | Every marketing email carries two footer links: "Unsubscribe" and "Manage subscriptions", the second leading to a preference centre. Pre-send checks block a marketing email missing either. | Unsubscribe only. | A person who wants fewer emails should not have to leave entirely. | Owner | 2026-11-14 | `src/marketing/render/`, `src/marketing/checks.ts` |
| 2-22 | Consent precedence: a global opt-out holds until the person resubscribes or a person records a manual opt-in. An opt-in recorded by an import, an agent or a default never overrides an earlier opt-out; `recordConsent` refuses it. A CSV import reports opted-out rows as skipped. | "The latest event wins." | An import silently overriding an unsubscribe is a compliance failure. | Advisor | 2026-11-14 | `src/marketing/consent.ts`, `src/marketing/gate.ts`, `src/marketing/lists.ts` |
| 2-23 | An upsert against a partial unique index names its target from a fixed allow-list keyed by object. | Free-text predicates. | Postgres rejects a plain conflict target when the only unique index is partial; free text would be an injection risk. | Advisor (wave 0 review) | 2026-11-14 | `PARTIAL_CONFLICTS` in `src/platform/ledger.ts` |
| 2-24 | A checker runs on every package before merge. First FAIL returns to the same builder; a second moves the package up a model; a third goes to the advisor. | PM verification only. | Phase 1 slips: tests written after code, weakened tests, uncommitted files. | Owner (standing instruction) | 2026-11-14 | `docs/build/HANDOFF-phase-2.md` |
| 2-25 | Run to completion: no stopping for approval between waves. Anything that needs the owner goes on a list in the status log, not into a question. | Approval per wave. | The owner wanted the build finished with minimal questions. | Owner (standing instruction) | 2026-11-14 | `docs/build/HANDOFF-phase-2.md`, `docs/build/STATUS.md` |
| 2-26 | Builder worktrees share one copy of the dependencies through a directory link; builders never install or run the production build; dispatch stops under 2 GB free. | An install per worktree. | The disk fell to about 1 GB free. | Advisor | 2026-11-14 | `docs/build/contract/phase2-builder-rules.md` |
| 2-27 | `renderDocument` is asynchronous. | Pinning the older, synchronous major version of MJML. | The current MJML compiles asynchronously only. | PM | 2026-11-14 | `src/marketing/render/index.ts` |
| 2-28 | Delivery runs in separate single-attempt jobs. | Delivering inside the dispatch job. | A job is one transaction; the Sending mark must commit before the provider call. | PM | 2026-11-14 | `mkt.dispatch.deliver` in `src/marketing/dispatch.ts` |
| 2-29 | Previews carry no working tokens: unsubscribe and preference links are placeholders. | Real tokens. | A preview must not be able to unsubscribe anyone, and embedded timestamps made a test flaky. | Builder | 2026-11-14 | `src/marketing/preview.ts` |
| 2-30 | Saving a version runs the pre-send checks; an email is Ready only when no check is blocking. A blank postal address blocks marketing sends. | A separate "check" step. | Nobody can schedule an unchecked version. | PM | 2026-11-14 | `src/marketing/content.ts`, `src/marketing/checks.ts` |
| 2-31 | The acceptance suite includes a static test that `deliver` is the only caller of a provider, and "no path to a suppressed address" across every sending door. | Behavioural tests only. | A new feature must not be able to add an ungated path unnoticed. | Contract | 2026-11-14 | `tests/acceptance/no-path-to-suppressed.test.ts` |
| 2-32 | Sending to an audience, exempting a send from the frequency cap, lifting a suppression and recording an opt-in for someone else are human-only: prepare, then confirm. | Agent-callable. | These are the actions with irreversible reach. | Advisor (handoff) | 2026-11-14 | `src/platform/permissions.ts`, `src/mcp/marketing-tools.ts` |

### Problems found and how each was resolved

| Problem | Found by | Resolution |
| --- | --- | --- |
| The sandbox redirect removed the Cc and Bcc headers but kept the fields, so a non-production send could have reached real addresses. | The Gmail-send builder, in a file it did not own | PM fixed it; the redirect now drops both. |
| The gate's first consent logic let a later type opt-in undo a global unsubscribe. | PM, reading the builder's report | Advisor ruling 2-22, applied in the gate, in a consent follow-up package (2.2R) and in list import. |
| The renderer package was blocked because MJML compiles asynchronously. | Builder | Decision 2-27. |
| Renderer checker FAIL: a required test was missing. | Checker | Test added; PASS. |
| Gmail-send checker FAIL: a contradictory assertion. | Checker | The cause was the PM's own test edit; PM fixed it. |
| Pre-send checks: first FAIL for missing severity assertions, second for a flaky test. | Checker | Moved up a model under the second-FAIL rule; fixed with decision 2-29. |
| Sequence engine: a possible resend on transaction rollback; then a checker FAIL for a missing permission test. | Builder, then checker | Sent back and fixed; test added. |
| The SES adapter retried ambiguous outcomes. | Broadcast builder | Decision 2-8. |
| Deferred sequence sends could have been picked up by broadcast dispatch and sent twice. | PM | Dispatch skips sequence-origin sends. |
| Email HTML hit the 20,000-character long-text cap. | PM | The field's limit was raised for stored versions. |
| Thirteen full-suite failures after the wave 2 merges, from interactions between packages. | Full check | Fixed in one commit. The causes are not visible in the transcript. |
| The production build failed: server-action files exported arrow-function constants, which the framework rejects. No screen had been compiled until wave 3 ended. | Production build | 61 actions converted to `async function` declarations; it became a standing rule for Phase 3 builders. |
| Broadcast reports always showed zero replies: the event handler had no case for a reply. | Acceptance suite | Fixed in `src/marketing/events.ts` and `src/marketing/sequences.ts`. |
| The pull request conflicted with `main`, so CI had never run on the branch. | Advisor | `main` merged in before the go/no-go; "merge `main` before each wave and before reporting done" restated for Phase 3. |
| The PM and the advisor both hit usage limits in wave 2. An in-flight builder died with no commits. | — | The PM stopped at a clean point with successor steps in the status log; the same session resumed and re-dispatched the builder from scratch. |

### Left unverified at the end of the phase

A real send; real SES and its notifications; a real consent screen for mail-send permission; a real AI drafting call; rendering in real mail clients; drag and drop and rich-text editing beyond a brief browser pass. The owner's list before a first real send: an AWS account with production access, DNS records, the postal address and subscription type names, an API key for drafting, and sales users reconnecting their mailboxes.

### Differences from the current code

- **A bad or stale ticket raises `PERMISSION_DENIED`**, not the `GATE_REQUIRED` code the contract names (`assertTicket` in `src/marketing/gate.ts`). No `GATE_REQUIRED` code exists in the source.
- **The gate now also handles text messages.** Block and defer reasons, channels and the Send object have text-message additions from a later phase (`src/marketing/objects.ts`).
- **Suppression has an extra reason, `Erased`**, added by the later privacy work.
- **Mailbox daily cap.** The contract gives sales sequences a per-sequence default of 50 a day, and that field default is still in `src/marketing/objects.ts`. The gate now also applies a per-mailbox cap across all sequences, defaulting to 200 (`DEFAULT_MAILBOX_DAILY_CAP` in `src/marketing/gate.ts`).
- **The two UTM helpers now agree.** At completion, one used a different `utm_source` from the other; both now use the same value (`src/marketing/merge.ts`, `src/marketing/campaigns.ts`). Fixed in Phase 3.
- **Broadcast drafts can be edited** (email, audience, exclusions, A/B off), and reports paginate. Both were Phase 2 limits closed in Phase 3.

---

## Phase 3: forms, website data, scoring, automation and booking

### What it set out to deliver

Done when: a form fill on the website starts a journey and appears on the contact timeline with its source (`docs/build/contract/phase-3.md`).

- Forms: hosted and embeddable, a field builder, hidden UTM fields, a consent checkbox with the exact wording recorded, bot protection, progressive fields, double opt-in, and a signed endpoint the website's own intake can post to.
- Website data: a first-party tracking script, sessions, identity stitching from anonymous visitor to contact, a custom events API, tracked links and file downloads, bot filtering, retention.
- Behavioural and score rules in segments.
- Lead scoring: separate fit and engagement scores with caps, decay, history, reset and labels.
- One automation engine for CRM rules, marketing journeys and simple per-asset actions.
- Booking: an intake endpoint for the website's existing booking path, then hosted booking pages reading and writing Google Calendar.
- MCP tools, with human confirmation on anything that sends or activates.
- An acceptance suite of eight checks.

Five items in the scope came from the gap check: per-asset actions, journey entry rules, scoring detail, tracked links outside email, and double opt-in.

### What was delivered

Every package in the contract merged to the phase branch, plus a wiring package (3.W) created during the phase, each with an independent checker. Three batches of Phase 2 follow-ups were done alongside. After the acceptance suite merged, the full check ran 1,413 passing tests with one stale test that was then fixed; the production build was green before the acceptance suite merged.

The acceptance suite is in `tests/acceptance/p3-*.test.ts`.

### What was cut, deferred or not finished

| Item | Outcome | Reason |
| --- | --- | --- |
| A browser pass of the new screens | Not done in this session | The session ended on a usage limit. |
| A final full check on the last commit, and the final report to the advisor | Not confirmed in this session | Same. |
| The 10,000-contact journey run | Correct but slow (about 290 seconds); kept outside the normal check, with a 2,000-contact version inside | Not a missing index; most of the time is outside the gate and was not profiled. Logged as a follow-up. |
| Campaign activity for journey sends | Not recorded yet | Noted by the builder. |
| Deduplicating anonymous link clicks | Not done | No IP address or hash is stored for them, by design. |
| Text messages; ads and attribution; landing pages; a report builder; more than one brand | Later phases or out of scope | "Not in Phase 3". |
| File upload fields; team or round-robin booking; booking reminders; journey A/B splits and cycles; AI scoring; session replay | Left out on purpose | Same. A journey with a date trigger can send reminders. |

Owner inputs outstanding at the end, none blocking the build: bot-protection keys, two intake secrets, which booking tool the website uses, the tracking snippet and consent call on the website, a privacy policy line, the retention period, reconnecting Google for calendar access, scoring rules, and the first journey to activate.

### Decision log

Decisions marked "contract" are known from the contract and status log; the transcript does not show the PM's reasoning for them beyond what the contract states.

| # | Decision | Alternatives considered | Reason | Decided by | Date | Where it shows |
| --- | --- | --- | --- | --- | --- | --- |
| 3-1 | One engine runs CRM rules, marketing journeys and per-asset actions. They differ only in kind and subject. | A workflow engine for the CRM and a separate journey engine for marketing. | One set of triggers, steps, entry rules and logs to build, test and explain. | Advisor (handoff scope), PM (contract) | 2026-11-15 | `src/automation/` |
| 3-2 | Engine state is rows in Postgres, claimed with `FOR UPDATE SKIP LOCKED` as sequences are. | A workflow or queue product. | Same pattern as Phase 2; no new infrastructure. | Advisor (handoff) | 2026-11-15 | `src/automation/engine.ts` |
| 3-3 | A write listener only inserts a signal row; a per-minute job matches pending signals to active automations. | Matching inside the write transaction. | A record save must stay cheap and must not fail because an automation is misconfigured. | PM (contract) | 2026-11-15 | `src/automation/signals.ts` |
| 3-4 | Loop guard: a signal caused by a run never starts the automation that caused it, and signals more than three levels deep are ignored. | No guard. | Two automations that set each other's fields would otherwise run forever. | PM (contract) | 2026-11-15 | `MAX_DEPTH` in `src/automation/signals.ts` |
| 3-5 | Each step runs at most once: the step-log row is inserted before the step executes, and a duplicate key means the step already ran. Journey sends carry a dedupe key per run, entry and step. | Re-running the step after a crash. | A crash mid-tick must not send twice or create two deals. | PM (contract) | 2026-11-15 | `AutomationStepLog`, `src/automation/engine.ts` |
| 3-6 | Editing a live automation writes a new version. A run uses the latest version from its current step on, keeps its wake time, and exits if its current step was removed. Graphs are acyclic. | Pinning a run to the version it started on. | Matches the Phase 2 sequence rule from the gap check: an edit affects only people who reach a step later. | PM (contract) | 2026-11-15 | `src/automation/versions.ts` |
| 3-7 | Activation is a human action. It records the activator, checks that person can see everything the graph names, and re-checks at every step; a revoked permission fails the step with a plain message. | Runs acting as the system. | An automation must not do what the person who turned it on could not do. | PM (contract) | 2026-11-15 | `src/automation/versions.ts`, `src/automation/engine.ts` |
| 3-8 | Entry is once per subject by default; re-entry only on named triggers and never while a run is active. A suppression list or segment and a goal each skip entry and end a run. | Re-entry on every trigger. | Gap check item 14. | Contract | 2026-11-15 | `src/automation/engine.ts` |
| 3-9 | Journey email goes through the Phase 2 gate using the marketing column, with three differences: no-repeat is per entry, quiet hours apply but not a send window, and a new `doi_pending` block. Operational email in a journey is allowed only for form or booking triggers. | A separate, lighter check for journeys. | Every message goes through the same gate. Operational class is for confirmations, not a way round consent. | PM proposed (it touches Phase 2 files), advisor approved | 2026-11-15 | `src/automation/send-step.ts`, `src/marketing/gate.ts` |
| 3-10 | A blocked journey send is logged with its reason and the run continues. | Stopping the run. | An unsubscribed contact should still get the task or the field change that follows. | Contract | 2026-11-15 | `src/automation/send-step.ts` |
| 3-11 | Nothing under `src/automation` may import a channel or `deliver`; a static test enforces it. | Convention only. | Same reasoning as 2-31. | Contract | 2026-11-15 | `tests/auto-send.test.ts` |
| 3-12 | A consent checkbox on a single-opt-in form is treated like an import: it never overrides an earlier opt-out. A double-opt-in confirmation counts as the person's own act and clears an opt-out of that type, never a global one. An unticked box records nothing; bookings record no consent. | Treating any form tick as the person's own act. | Anyone can type someone else's address into a form; only a click from the mailbox proves control of it. | Advisor (ruling 1, accepting the PM's proposal) | 2026-11-15 | `src/marketing/consent.ts`, `src/marketing/submit.ts`, `src/marketing/doi.ts` |
| 3-13 | No raw IP address is stored anywhere. Bot filtering and session grouping use a keyed hash of IP and user agent that rotates daily and lives only on the session row. User agents are capped at 300 characters. Stored page addresses keep only campaign parameters and the click token. | Storing the IP, or a stable hash. | A rotating hash cannot be used to follow a person across days. | Advisor (ruling 2) | 2026-11-15 | `clientHash`, `cleanUrl` in `src/marketing/tracking.ts` |
| 3-14 | Two people booking the same slot produce one booking: the page row is locked, a unique index backs it up, the calendar is re-checked before the event is created, and a failed event create cancels the booking. | Relying on the calendar. | A visitor must never be told a slot is theirs when it is not. | Advisor (ruling 3) | 2026-11-15 | `src/marketing/booking.ts`, `0130_p3_guards` |
| 3-15 | The events API authenticates with a REST API key whose owner holds a dedicated permission, is rate-limited per key, and names a contact only by email, an identify token or an anonymous visitor id, never by internal id. | A separate key type; accepting internal ids. | Reuses the Phase 0 key machinery; internal ids must not become a public interface. | Advisor (ruling 4) | 2026-11-15 | `src/marketing/web-events.ts`, `src/app/api/v1/events/route.ts` |
| 3-16 | The tracking script collects nothing until the site reports that consent was granted. "Denied" deletes the cookies, drops the queue and stops. | Collecting by default with an opt-out. | Consent is the site's to ask for; the script must do nothing without it. | Advisor (ruling 5) | 2026-11-15 | `src/marketing/tracking.ts` |
| 3-17 | Tracking ships disabled, and the default scoring model ships with no rules. | Enabled defaults. | Both are the owner's choices. | PM (contract) | 2026-11-15 | `TrackingSettings` in `src/marketing/p3-objects.ts`, `ensureP3Setup` |
| 3-18 | No new dependencies. Bot-protection and calendar calls use plain HTTPS with an injectable fetch. The journey builder reuses the drag-and-drop library from Phase 2. | SDKs. | Fewer moving parts; every third-party call can be faked in tests. | PM (contract) | 2026-11-15 | `src/integrations/turnstile/`, `src/integrations/mailbox/calendar.ts` |
| 3-19 | Bot protection has a fallback: without keys, a hidden honeypot field and a minimum fill time apply. | Refusing submissions until keys are set. | Forms work on day one; keys are the owner's task. | Advisor (handoff) | 2026-11-15 | `src/integrations/turnstile/index.ts` |
| 3-20 | The website's booking path is connected through a generic signed intake endpoint. | An adapter for a named booking product. | The booking tool in use was not known; naming it went on the owner's list. | PM | 2026-11-15 | `src/marketing/booking-intake.ts` |
| 3-21 | Calendar write permission follows the Phase 2 pattern: new connections ask for it, existing read-only connections keep syncing, a cancelled reconnect keeps the old token, and booking pages show as unavailable without it. | Forcing a reconnect. | Same reasoning as 2-15. | Advisor (handoff), builder | 2026-11-15 | `canWriteCalendar` in `src/integrations/mailbox/calendar.ts` |
| 3-22 | Calendar event creation is idempotent on a request id. | Trusting a single attempt. | A retried booking must not create two events. | Contract | 2026-11-15 | `createCalendarEvent` in `src/integrations/mailbox/calendar.ts` |
| 3-23 | Web events cannot be updated but can be deleted, by the retention job only. | Fully append-only. | Retention must be able to remove old events; nothing else should change one. | Contract | 2026-11-15 | `0130_p3_guards` |
| 3-24 | A visitor binds to a contact once. A visitor already bound to someone else is not moved; a conflict is reported. | Latest identification wins. | A shared computer must not merge two people's histories. | Contract | 2026-11-15 | `src/marketing/identity.ts` |
| 3-25 | A form submission never overwrites a non-blank contact field. It fills blanks only. | Latest value wins. | Anyone can submit a form with someone else's email. | Contract | 2026-11-15 | `matchOrCreateContact` in `src/marketing/submit.ts` |
| 3-26 | The event name on a web event is required; writers store the event type for non-custom events. | An optional name. | The migration generator makes every name column required. | PM (wave 0 deviation) | 2026-11-15 | `src/marketing/p3-objects.ts` |
| 3-27 | `emitSignal` takes the ordinary request context only. | A separate transaction type, as the contract signature shows. | No such type exists; the context already carries the transaction. | PM (wave 0 deviation) | 2026-11-15 | `src/automation/signals.ts` |
| 3-28 | Bookings are readable by owners of their own pages or by holders of a "manage all" permission. | Also readable under the general marketing view permission, as the contract table says. | The registry allows one read permission per object. | PM (wave 0 deviation) | 2026-11-15 | `src/marketing/p3-objects.ts` |
| 3-29 | Forms, Journeys, Website and Scoring are cards on the marketing home page. | Sub-navigation entries, as the contract says. | There is no marketing sub-navigation. | PM (wave 0 deviation) | 2026-11-15 | `src/app/(app)/marketing/page.tsx` |
| 3-30 | The date-trigger scan runs hourly, deduplicated per subject per local day. | Daily at 06:00, as the contract says. | The scheduler takes intervals, not times of day. | Builder, accepted by PM | 2026-11-15 | `src/automation/signals.ts` |
| 3-31 | Activity triggers fire when the activity is linked to a record, not when it is created. | On create. | The contact is known only once the link exists. | Builder, accepted by PM | 2026-11-15 | `src/automation/signals.ts` |
| 3-32 | Rate-limit keys hold a keyed hash, and message-event detail no longer stores IP addresses, including in existing Phase 2 code. | Leaving Phase 2 as it was. | Ruling 2 exposed that earlier code stored IPs. | PM, from a builder's finding | 2026-11-15 | `src/public/ratelimit.ts`, `src/marketing/events.ts` |
| 3-33 | A replayed booking-intake request that is not newer than the last applied one is a no-op; the dedupe key leads with the signed timestamp. | A separate table of seen signatures, as the checker suggested. | No new column or table needed. | PM | 2026-11-15 | `src/marketing/booking-intake.ts` |
| 3-34 | A wiring package (3.W) was created: contact and list-member source "Form"; form opt-ins treated as not the person's own act; a confirm-link merge field; every web event recorded through one function that emits signals and scoring. | Each package wiring itself. | The form-submit builder listed changes it needed in files it did not own. | PM | 2026-11-15 | `recordWebEvent` in `src/marketing/web-events.ts` |
| 3-35 | The double-opt-in link confirms only on a POST from the confirmation page, not on the GET. | Confirming on the link click itself. | Mail scanners follow links and would confirm on the person's behalf. | Builder | 2026-11-15 | `src/app/p/f/` |
| 3-36 | The events API rate limit sits in the route handler; event keys are stored namespaced by the key's owner. | In the service. | Two integrations must not collide on the same event key. | Builder, accepted by checker | 2026-11-15 | `src/app/api/v1/events/route.ts` |
| 3-37 | A webhook step's result is logged as a second step-log row; detail is capped at 500 characters. | Updating the first row; 512 bytes. | The step log is append-only. | Builder, accepted by PM | 2026-11-15 | `src/automation/steps.ts` |
| 3-38 | Booking: the lock covers the clash check and the hold, calls to Google happen after that commits, and a booking is confirmed only while it is still held. | Holding the lock across the Google call. | A database lock must not be held across a network call. | Builder; PM added the "still held" condition | 2026-11-15 | `src/marketing/booking.ts` |
| 3-39 | Segment entry and exit signals are emitted only for segments an active automation names. | Signals for every segment. | Volume. | PM (brief) | 2026-11-15 | `src/marketing/segment-watch.ts`, `src/marketing/segments.ts` |
| 3-40 | A per-asset action is a one-step automation. One that sends or calls a webhook stays Draft until a person activates it; replacing an action archives the old automation. | A separate mechanism. | Reuses the engine and its human gate. | Contract, builder | 2026-11-15 | `src/automation/asset-actions.ts` |
| 3-41 | Scoring writes scores without audit rows; the model cap clamps silently; a label change emits one "record changed" signal. | Audited score updates. | Scores change constantly; the score-event ledger is the history. | Contract, builder | 2026-11-15 | `src/marketing/scoring.ts` |
| 3-42 | Sending mail from a user's mailbox treats a network failure, a server error or a missing message id as "outcome unknown" and never retries. | Retrying. | Brings mailbox sending in line with decision 2-8. | Advisor (Phase 2 follow-up) | 2026-11-15 | `src/integrations/mailbox/send.ts` |
| 3-43 | Push and update the status log after every merge. | At the end of a wave. | See the usage-limit stop below. | Advisor | 2026-11-15 | `docs/build/HANDOFF-phase-3.md` |

### Problems found and how each was resolved

| Problem | Found by | Resolution |
| --- | --- | --- |
| A usage limit stopped the session just after wave 1 was dispatched. Three builders died, twelve commits were unpushed and the status log was stale. | — | On resume: one package restarted from scratch, two from their failing-test commits; decision 3-43. |
| Tracking: a failing test on the referrer cap. The real cause was a test that assumed an event order that random ids could swap. | Checker | Test fixed; every string capped explicitly. |
| Forms: an assertion about escaping was narrowed after the tests-first commit. | Checker | A stronger assertion restored, plus a test that one contact's data is never prefilled for another. |
| Booking intake: replaying an older signed request after a newer one re-applied old booking state. | Checker | Decision 3-33, with a test that replays A, B, then A. |
| Form submit: more test edits than the builder reported. | Checker | PM reviewed and accepted them as weakening nothing; the remaining gaps went to the wiring package. |
| Step actions: the builder deleted three tests (secret-field refusal, number type kept, revoked permission fails the step). | Checker | Tests restored. |
| The tracking builder found that existing Phase 2 code stored IP addresses in rate-limit keys and event detail. | Builder | Decision 3-32. |
| After wave 3, three older tests failed because their job ticks claimed the schedules the new modules registered. | Full check | Those tests were isolated from module schedules. |
| A wave 0 test still expected the Phase 3 tool list to be empty. | Full check | Test fixed. |
| A form fill took first-touch attribution from the form page rather than the visitor's first visit, because the contact was matched before the visitor was identified. | Acceptance suite | Order corrected in `src/marketing/submit.ts`. |
| A change of score label never started an automation: scoring emitted the signal in a shape the matcher did not read. | Acceptance suite | Signal shape corrected in `src/marketing/scoring.ts`. |
| Journey sends slow sharply with volume (1,000 in about 2 seconds, 10,000 in about 290). | Acceptance suite | Not a missing index; a query rewrite helped only modestly. Logged as a follow-up and kept out of the normal check. |

No advisor review findings on the risk-marked ranges are visible in the Phase 3 transcript; the advisor's visible messages are the contract approval with its five rulings, the follow-up requests and the resume instruction.

### Left unverified at the end of the phase

Any Phase 3 screen in a browser; real Google Calendar reads and writes; the final full suite on the last commit. Checkers also noted small gaps: no test that a form submission row holds no raw IP, and two permission denials not asserted.

### Differences from the current code

- **`cleanUrl` now also keeps ad click identifiers.** Ruling 2 allowed only campaign parameters and the click token; a later phase added the ad platforms' click ids, each capped (`src/marketing/tracking.ts`).
- **A fifteenth step type, `send_text`,** was added by the text-message phase (`STEP_TYPES` in `src/automation/types.ts`). The contract lists fourteen.
- **Consent sources** gained `LeadGen` for ad lead forms (`CONSENT_SOURCES` in `src/marketing/objects.ts`).
- **`src/automation/exits.ts` and `src/marketing/segment-watch.ts`** exist in the current code and are not in the contract's file layout.
- **The status table still shows the booking settings package as "building"** while the notes beneath it say all packages merged. The code confirms the notes: the booking settings screens and `tests/p3-booking-actions.test.ts` are present.
- **Journey sends not recording campaign activity** was a known gap at completion; whether it has since been closed was not checked for this record.

---

## What was learned about the process

These points are stated in the transcripts, handoffs or status log, not inferred.

1. **A contract with committed stubs lets many builders work at once.** Fixed signatures and one owner per file meant packages rarely conflicted. The price is that a defect in the contract is built faithfully: the required close date (1-31) and the first import format (1.11R) were both contract errors found only by real data.
2. **Test against data that already exists.** The importer was correct on an empty database and wrong on production data. Realistic sizes matter for the same reason: real sign-in tokens broke a field that fake ones passed.
3. **"Done" needs a definition that cannot be passed by accident.** A clean tree and green CI on the pushed commit (1-32) replaced "the local check passed".
4. **A pushed migration is frozen.** A preview build applied five migrations before anyone intended it; from then on fixes are new migration files and previews cannot touch a database unless it is declared isolated (0-24).
5. **Tests committed first, then compared by an independent checker, catch weakened tests.** Three cases in Phase 3 were caught by comparing the test file at its first commit with its final state.
6. **Checkers do not catch cross-package faults.** Those surfaced in full-suite runs between waves, in the production build, and in the acceptance suite. In each of Phases 2 and 3 the acceptance suite found product bugs that every package test had passed.
7. **Compile the screens early.** Deferring the production build to the end of Phase 2 hid one systematic error across 61 server actions.
8. **Builders reporting problems in files they do not own is valuable.** The sandbox Cc/Bcc leak, the ambiguous-outcome retries and the stored IP addresses were all found this way.
9. **A phase must be resumable from files alone.** Three PM sessions hit usage limits. Work survived where the status log and pushed branch were current, and was lost where they were not; hence a fresh PM per phase from a handoff document, and push-and-log after every merge.
10. **Machine limits shape the method.** A nearly full disk and crashing test workers led to shared dependencies, a cap of three builders and a cap of four test workers.
11. **Keep the PM's context small.** Briefs under 60 lines, reports under 150 words, builder transcripts never read, and the contract read by section rather than whole.

## Questions people ask

**Why is there no Lead object in the CRM?**
A Contact is the person from first touch onward, with a lifecycle stage field and an optional account (decision 1-3). This avoids a lead-to-contact conversion step and the duplicates it creates.

**Why can an API key not delete records?**
The REST API was deliberately limited to six verbs. Deleting, and writing to any object whose write permission is human-only, must not be one step away for a key holder (decision 0-13). Deletion happens in the app or through the MCP confirm flow.

**Why is the job queue in the database rather than a queue service?**
A job enqueued inside a transaction exists only if that transaction commits, so the queue doubles as a reliable outbox, and no extra infrastructure is needed (decisions 0-2 and 0-3).

**Could a test or preview environment ever email a real person?**
No. Outside production the adapter rewrites the recipient to a sandbox inbox, drops other recipients, and refuses to send if no sandbox inbox is set. There is no setting to turn this off (decision 2-4).

**Can any feature send a message without the consent and suppression checks?**
No. The only function that reaches a provider requires a ticket that only the send gate issues, valid for five minutes and one address (decisions 2-5 and 2-6). A static test checks that nothing else calls a provider.

**Could someone receive the same email twice after a crash?**
The design prefers a rare missing message to a duplicate. A send is marked before the provider call, and one left in that state for 15 minutes becomes Unknown and is never resent (decision 2-7).

**If a contact unsubscribes and is later imported in a list, are they subscribed again?**
No. An opt-in recorded by an import, an agent or a default never overrides the person's opt-out; only the person, or a person recording a manual opt-in through a human-confirmed step, can (decision 2-22). A form tick is treated the same way unless the form uses double opt-in (decision 3-12).

**Is a contact with no recorded consent mailable?**
Yes, for subscription types whose default is Subscribed. The owner chose an opt-out model, and the confirm step before a broadcast reports how many recipients have only default consent (decision 2-20).

**Does the website tracking store IP addresses?**
No. It stores a keyed hash of IP and user agent that changes every day and lives only on the session row, and nothing is collected until the site reports consent. Tracking ships switched off (decisions 3-13, 3-16, 3-17).

**Why one automation engine instead of separate workflow and journey tools?**
CRM rules, journeys and per-asset actions share triggers, steps, entry rules and logs. One engine means one thing to test and one explanation of "why did this happen" (decision 3-1).

**What happens to people already in a journey when it is edited?**
They keep their place and their wait time, and use the new version from their current step onward. Someone whose current step was deleted exits with that reason (decision 3-6).

**Can an AI agent activate a journey or send a broadcast by itself?**
No. Scheduling a broadcast, activating or resuming an automation, and enrolling above a threshold return a summary and wait for a person to confirm (decisions 2-13, 2-32, 3-7).

**Were these phases tested against the real email, calendar and sign-in services?**
Only partly. Google mail and calendar read access was confirmed with real accounts after Phase 1. Amazon SES, sending from a mailbox, calendar writes and AI drafting were built to documented shapes and tested against fakes; no real marketing message was sent in these phases.

**What was the most serious incident, and what changed because of it?**
A preview build applied new migrations to a preview database branch before the phase was approved to merge. Production was not touched. Since then a preview cannot open or migrate a database unless it is declared isolated, and a pushed migration file is never edited (decision 0-24).

**Where does the code no longer match these contracts?**
Each phase has a "Differences from the current code" list above. The main ones: job dedupe keys are now per job kind; Microsoft 365 mail is built; the gate also handles text messages; the gate's ticket error code differs from the contract; and stored page addresses keep ad click identifiers.
