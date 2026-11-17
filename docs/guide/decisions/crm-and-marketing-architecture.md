# Decisions: CRM and marketing architecture

This record covers the CRM and marketing build as it was decided in its planning session: the goal, the phase plan, and the choices about scope, architecture, sending, consent, security, vendors, AI, process and cost. It is drawn from the planning session and its side session, from `docs/build/` (`START-HERE.md`, `DECISIONS.md`, `CONVENTIONS.md`, `plan-v1-extract.md`, `marketing-gap-check-2026-11-15.md`, `reports/build-summary.md`, `reports/followups.md`), and from the code. Package-level decisions inside each phase are in [CRM build, phases 0 to 3](crm-phases-0-to-3.md) and [CRM build, phases 4 to 8](crm-phases-4-to-8.md).

Terms used throughout:

| Term | Meaning |
|---|---|
| The owner | The person who owns the company and the product. Decides anything that acts outside the codebase. |
| The build agent | The AI session that acted as advisor for the build. It held final say on design and code. |
| Project manager, builder, checker | Other AI sessions the build agent directed. See "Build process and roles". |
| Phase | One stage of the build, numbered 0 to 8. Each has a contract in `docs/build/contract/`. |
| Send gate | The one function every outbound message passes before it can reach a provider (`src/marketing/gate.ts`). |
| Ledger | A high-volume table written by the system, not edited by people (`src/platform/ledger.ts`). |
| Fake | A stand-in for an outside provider that follows the provider's documented request and response shapes, used in tests. |

## The goal and constraints as the owner stated them

The planning session opened on 13 November 2026. The owner's first request, in summary:

- Review the operations build already under way and build on its architecture. At that point, plan only.
- Plan the CRM portion.
- Add a plan for a full marketing suite, in the class of HubSpot Marketing Hub Professional, hosted on the company's own architecture. It had to cover: campaigns; multi-step sequences; text messages; LinkedIn messaging if possible; lists, segments, email automation and reporting; hosted forms and website usage data feeding campaign reporting; and connections to ad spend.
- Version 1 is the email builder with sequences, email campaigns and templates, connected to the CRM.
- Do web research, study open-source projects that have done similar things, and plan for an enterprise-level application.

Constraints the owner added as the session went on:

| Date | Constraint | Effect |
|---|---|---|
| 13 Nov | The system is for this company only. | One deployment, no shared multi-tenant database. |
| 13 Nov | Replace the existing CRM (Twenty). | A one-time import; no two-way sync. |
| 13 Nov | Gmail first for sales email, then Microsoft 365. | Reversed the build agent's recommended order. |
| 13 Nov | Start as soon as version 1 of the operations portal is built. Do not wait for the bank integration. | The two builds ran side by side in one repository. |
| 13 Nov | The build must be sub-agent-driven and token-efficient. | The role model below. |
| 13 Nov | The build agent is the advisor, has final say, and is fully responsible for the outcome and the code. A named mid-tier model is the project manager. | The owner stopped approving contracts. |
| 14 Nov | Marketing email is for one brand. | No per-brand domains, footers or caps. |
| 14 Nov | Lead on token efficiency; a new project manager per phase with a handoff document is fine. | Handoff files in `docs/build/HANDOFF-phase-N.md`. |
| 14 Nov | The go-ahead covers the whole plan, not only the email phase. | The build agent moved from phase to phase without asking. |
| 15 Nov | Any agent must be able to take over at any point and see scope, progress and how to run the build. | `docs/build/START-HERE.md`. |

The owner also set a standing goal for the advisor session, recorded in `docs/build/START-HERE.md`:

> Complete this build while optimizing token efficiency and build quality. Minimize user questions and continue to move forward unless completely blocked. Use the advisor, project manager, sub-agent, checker model. You are fully responsible for the code base and the build outcome.

Four kinds of action stayed with the owner throughout: credentials and DNS records, anything that spends money, the first real send to real contacts, and retiring the old CRM. Accepting a provider's terms and creating accounts were treated the same way.

## The phase plan

The plan had seven phases (0 to 6). Phases 7 and 8 were added during the build. Sizes are the plan's relative estimates from `docs/build/plan-v1-extract.md`.

| Phase | Delivers | Done when | Why here | Size | Live |
|---|---|---|---|---|---|
| 0 | Platform groundwork: job runner, ledger lane, owner scope, custom fields, search, public surface with signed tokens, REST API, outbound webhooks, notifications, comments, attachments | A scheduled job, a signed public endpoint and a webhook delivery run in production | Every later phase needs jobs, ledgers and public endpoints; the operations side shares them | 0.75 | 13 Nov, PR #1 |
| 1 | CRM core: accounts, contacts, pipelines, deals, quotes, forecast, activities, timeline, saved views, imports, mailbox and calendar sync, deal to contract | The real pipeline is in the system, mail with contacts shows on timelines, a won deal becomes a contract | Marketing needs contacts and accounts; sales sequences send through the mailbox connection built here | 1.75 | 13 Nov, PR #6 |
| 2 | Version 1: sending domains, provider adapter, consent and suppression, send gate, lists and segments, block editor, broadcasts, sequences, campaigns, reports | Six acceptance checks in `docs/build/contract/phase-2.md` | The owner's stated version 1 | 2.25 | 15 Nov, PR #19 |
| 3 | Forms, website tracking, events API, lead scoring, one automation engine for CRM rules and journeys, booking | A form fill starts a journey and shows on the contact timeline with its source | Builds on the send gate and segments; journeys reuse the sequence engine's ideas | 1.5 | 15 Nov, PR #26 |
| 4 | Text messages: provider adapter, consent per number, STOP and HELP, text steps, two-way inbox | A consented contact gets a text step and STOP suppresses the number everywhere | Small, and carrier registration takes days to weeks, so registration was meant to start during phase 2 | 0.5 | 15 Nov, PR #29 |
| 5 | Ads and attribution: ad account connections, spend import, click ids, offline conversions, touchpoints, attribution, report builder | One report shows spend, leads, deals, contract revenue and margin by campaign | Needs the touchpoints that phases 2 to 4 create and the contract data from operations | 1.5 | 15 Nov, PR #30 |
| 6 | Hardening: load test, retention and deletion, alerts, restore drill, security review, parked follow-ups | A restore drill and a security review pass, with reports in the repository | Last, so it reviews everything | 1 | 15 Nov, PR #44 |
| 7 | Marketing usability: marketing tabs, segment builder, editor screens, dynamic content, tokens, campaigns as the hub, journeys as the one tool for marketing email over time | A person using screens only builds a segment and an email, ties a form, emails and a journey to a campaign, starts the journey and sees people leave it automatically | Added after a second comparison against the benchmark products found the engine ahead of the screens | not in plan | 16 Nov, PR #46 |
| 8 | Closeout: Microsoft 365 mailboxes, sender identity and DMARC steps, send as owner, resend to non-openers, segment refresh on record change, journey reply matching, removal of the retired marketing sequence engine, verification debt, whole-build summary | Every item built and checked, or recorded with an owner-only reason | Added by the build agent to close what phase 7 left | not in plan | 16 Nov, PR #47 |

Phases 4 and 5 were built at the same time by two advisor sessions (the planning session and a fork of it), each in its own branch and working copy. Phase 6's contract was drafted before phase 5 merged, and its packages that touched no phase 5 file started early.

## Decision log

Each entry gives the decision, the alternatives considered, the reason, who decided and when (all dates are November 2026), and where it shows in the code. "Differs" marks a place where the code or a document no longer matches what was decided.

### Scope and build-versus-buy

| # | Decision | Alternatives considered | Reason | Decided by, date | In the code |
|---|---|---|---|---|---|
| 1 | Build the CRM and the marketing suite as two modules on the existing operations platform. | Keep a separate CRM and buy a marketing product; build a separate application. | One contact record, one permission model and one audit trail cover operations, CRM and marketing; every operation is also an agent tool; a campaign-to-margin report is only possible because contracts are in the same database. | The owner set "hosted on my architecture"; the build agent chose the module design. 13 Nov | `src/crm/`, `src/marketing/`, `src/automation/`, all on `src/platform/objects.ts` and `src/platform/records.ts` |
| 2 | One company per deployment. | One system serving many customers. The build agent estimated that roughly doubles the groundwork. | The owner needs it for this company; another firm can get its own copy. | The owner. 13 Nov | No tenant column on any object. The client edition (see [Client edition](client-edition.md)) is the "own copy" route. |
| 3 | One brand for marketing email. | Several brands per account, each with its own sending domain, footer, subscription types and frequency cap, as both benchmark products allow. The build agent noted it is cheap to design in early and expensive to add later. | The owner sends for one company. | The owner. 14 Nov | One brand kit and one set of marketing settings (`src/marketing/objects.ts`). Phase 8 let an email name its own sending domain (`Email.SendingDomainId`); that is sender identity, not multi-brand. |
| 4 | The system replaces the existing CRM (Twenty) after a one-time import. | Two-way sync; keep both. | One source of truth for contacts and deals. | The owner. 13 Nov | `src/crm/import-twenty.ts`, `src/crm/twenty-upload.ts` (an owner-only import screen), `scripts/import-twenty.mts`. Retiring the old CRM is still open (see follow-ups). |
| 5 | No separate Lead object. A contact carries a lifecycle stage. | A Lead object converted to a contact, as in older CRM designs. | Fewer objects and no conversion step; the benchmark marketing product works this way. | The build agent. 13 Nov | `Contact.LifecycleStage`, default `Lead`, in `src/platform/objects.ts`; `src/crm/grants.ts` marks contacts at accounts with a live contract as `Customer`. |
| 6 | Version 1 is the email builder, templates, campaigns and sequences. Forms and tracking, texts, and ads follow in that order. | None recorded; this was the owner's brief. | The owner's priority. | The owner. 13 Nov | Phase 2 contract, `docs/build/contract/phase-2.md` |
| 7 | Widen the CRM scope after comparing with Salesforce and Twenty: mailbox and calendar sync, automation rules on any record, service catalog and quotes, saved views with bulk edit, notifications, comments and files on any record, a REST API and outbound webhooks. | Leave the first plan as it was. | The owner asked for the comparison. Mail and calendar sync was the largest gap. The CRM phase grew from size 1 to 1.75 and the groundwork from 0.5 to 0.75. | The owner asked; the build agent chose the list. 13 Nov | `src/integrations/mailbox/`, `src/automation/`, `src/crm/quotes.ts`, `src/crm/views.ts`, `src/platform/collab/`, `src/api/rest.ts`, `src/integrations/webhooks.ts` |
| 8 | Widen the marketing scope after reading the help documentation of HubSpot and Salesforce Account Engagement: twelve additions to version 1 (message class, skipping unengaged contacts, frequency cap rules, repeated soft bounce suppression, resubscribe, per-recipient skip reasons, a no-repeat guard, sequence rules, edits to a live sequence applying forward only, bounce-address records, a sender health view, freezing a segment into a list) and five to phase 3. | Keep the plan as first written. | The owner asked for the check and then said to build the findings into the plan. | The owner asked; the build agent chose the list. 14 Nov | `docs/build/phase-2-gap-check.md`; each item is a contracted test in phase 2 or 3. |
| 9 | Build the email editor in-house on an MJML renderer. | Easy Email (its document format becomes yours; advanced parts are paid); an embedded hosted editor (the editor is someone else's service); a general page builder with an MJML preset (heavy configuration). | The company owns the document format, so dynamic content, tokens, saved sections and agent authoring are first-class, with no vendor in the middle. Accepted cost: the largest single piece of version 1. | The build agent recommended; the owner agreed. 13 Nov | `src/marketing/render/`, `src/components/marketing/editor/`; `mjml`, `@dnd-kit/*`, `@tiptap/*` and `liquidjs` in `package.json` |
| 10 | Match HubSpot Marketing Hub Professional in what a person can do, not in its object model. | Rebuild the data model to mirror the benchmark product. | The model was already live with data; rebuilding it costs far more than closing the gaps. | The owner. 15 Nov (`docs/build/DECISIONS.md`) | Phase 7, `docs/build/contract/marketing-usability.md` |
| 11 | One tool for marketing email over time: journeys. Marketing sequences fold into journeys. Sales sequences from a person's own mailbox stay. | Keep two tools that both send marketing email in steps. | Two overlapping tools were confusing; the benchmark product keeps one. | The owner. 15 Nov (`docs/build/DECISIONS.md`) | `src/marketing/sequences.ts` refuses any change to a marketing sequence with `MARKETING_SEQUENCES_RETIRED`; journeys are in `src/automation/`. |
| 12 | Build provider features against fakes and ship them inert, instead of waiting for each outside account. | Hold a feature until its account exists. | Accounts depend on the owner's time and on outside approval; waiting would have stalled the build. Each feature stays switched off until configured. | The build agent. From 14 Nov; applied to Microsoft 365 and sender identity on 16 Nov | `src/integrations/ses/fake.ts`, `src/integrations/twilio/fake.ts`; `MKT_EMAIL_PROVIDER` defaults to the fake (`.env.example`) |

### Architecture

| # | Decision | Alternatives considered | Reason | Decided by, date | In the code |
|---|---|---|---|---|---|
| 13 | Objects are defined in code in one registry; screens, API, permissions and agent tools read from it. | Metadata edited by an administrator at runtime, as Salesforce and Twenty do. | It is how the operations platform already worked. Runtime custom objects were left out on purpose; custom fields are supported. | The build agent. 13 Nov | `defineObject` in `src/platform/objects.ts`, `src/crm/objects.ts`, `src/marketing/objects.ts`; `src/platform/custom-fields.ts` |
| 14 | Two lanes of data. The registry lane holds low-volume records people edit, with full permissions, hooks and an audit event per change. The ledger lane holds high-volume rows the system writes in bulk, append-only where it is a legal record, with no per-row audit. | Put everything through the record service. | Sends, events and web activity are too many for per-row audit; consent and message events must not be editable. | The build agent. 13 Nov | `src/platform/records.ts`, `src/platform/ledger.ts`. One later exception: `ledger.remove`, limited to `REMOVABLE_LEDGERS` (campaign members only). |
| 15 | Jobs run on a queue held in Postgres, driven by a per-minute cron call. The same queue is the outbox for webhooks. | A hosted queue or workflow product on the hosting platform (the plan's first recommendation for running batches); a separate job service. | No new infrastructure and no new vendor. | The build agent. 13 Nov | `src/platform/jobs/index.ts`, `vercel.json` (cron every minute), `src/app/api/cron/tick/route.ts`. **Differs:** `docs/build/plan-v1-extract.md` still names a hosted queue or workflow product as the executor; none is used. |
| 16 | Sequence and journey state lives in database rows (one per person, with the current step and the time of the next step). A tick claims due rows in batches. | Hold each enrolment inside a durable-workflow engine. | Live sequences get edited, paused and reported on, and all three need state that can be queried and changed. | The build agent. 13 Nov | `src/marketing/sequences.ts` and `src/automation/engine.ts`; both claim rows with `FOR UPDATE SKIP LOCKED` |
| 17 | Search uses Postgres full-text search with no extensions. | A search service; a Postgres extension. | Enough for the data size, nothing to operate. | The build agent. 13 Nov | `src/platform/search.ts` |
| 18 | Rate limiting uses a Postgres table. | Redis. | Same reason. | The build agent. 13 Nov | `src/public/ratelimit.ts` |
| 19 | One automation engine serves CRM record-change rules and marketing journeys. | A rules engine for the CRM and a separate journey engine. | Triggers, branches, waits and actions are the same machinery. | The build agent. 13 Nov | `src/automation/` |
| 20 | CRM and marketing tools go on the existing agent (MCP) server at the same address. No new server. | A second server for CRM and marketing. | The server builds its tool list from the registry and service layer, so sign-in, permissions, dry run and confirm-before-acting carry over. If the tool count becomes unwieldy, group tools by area on the same server. | The owner asked; the build agent decided. 13 Nov | `src/app/mcp/route.ts`, `src/mcp/*-tools.ts`. The address is shown in Settings (`src/app/(app)/settings/agent-access.tsx`), added at the owner's request on 14 Nov. |
| 21 | Public endpoints (hosted forms, tracking, link redirects, unsubscribe and preference pages, provider webhooks) never share a session with the signed-in app. They use signed tokens, their own rate limits, and fail closed when their secrets are missing. | Serve them from the signed-in app's routes. | A public page must not be able to act as a signed-in user. | The build agent. 13 Nov | `src/public/` (`tokens.ts`, `crypto.ts`, `ratelimit.ts`, `route.ts`), routes under `src/app/p/` |
| 22 | The stored email is a versioned document of typed blocks. It is rendered to HTML and plain text when a version is saved, and that stored result is what is sent. | Render from editor state at send time. | What was approved is exactly what is sent; an agent can write the same document through a tool. | The build agent. 13 Nov | `src/marketing/types.ts`, `src/marketing/content.ts`, `src/marketing/render/` |
| 23 | A segment is a rule tree stored as JSON and compiled to one SQL query. Membership is stored and refreshed. | Evaluate rules in application code. | One query, with field names looked up in the registry and values bound as parameters. | The build agent. 13 Nov | `src/marketing/segments.ts`. Refresh is by timer, plus on record change for segments a journey or broadcast uses (`src/marketing/segment-watch.ts`, phase 8). |
| 24 | Migrations are generated from the registry, never edited once pushed, and prefixed per phase. | Editable migrations until release. | A push can deploy a preview that migrates a real database (see entry 25). | The build agent. 13 Nov | `docs/build/CONVENTIONS.md`, `src/db/migrations/` |
| 25 | A preview deployment may open, migrate or write a database only when it is declared to have its own. | Trust the hosting integration to isolate previews. | On 13 Nov a preview build ran migrations before anyone had confirmed which database it used. It turned out to be an isolated copy, but nothing had guaranteed that. | The build agent built the guard; the owner approved declaring previews isolated. 13 Nov | `src/db/policy.ts` (`OPS_PREVIEW_DATABASE=isolated`) |
| 26 | Table partitioning by month was first deferred from phase 0 to the phase where high-volume tables appear, then dropped in phase 6. | Partition sends, message events, web events and consent by month, as the plan described. | A partitioned table cannot hold a unique index without its time column, and every candidate table relies on a global unique key for duplicate protection. Duplicate protection outranks partitioning. Retention deletes in batches instead. | The build agent. 13 Nov and 15 Nov | No partitioned table in `src/db/migrations/`. **Differs:** `plan-v1-extract.md` still says "partitioned by month", and the phase 6 scope row in `START-HERE.md` still lists partitioning. |

### Data model

| # | Decision | Alternatives considered | Reason | Decided by, date | In the code |
|---|---|---|---|---|---|
| 27 | Accounts and contacts, which operations already had, moved to their own CRM permissions. Everyone who could see or edit them kept that access through a one-time copy of grants. | Leave them under operations permissions. | The CRM needs to grant access to salespeople who have no operations role. | The build agent. 13 Nov | `src/crm/grants.ts` |
| 28 | A deal's close date is optional while the deal is open and required to mark it won. | Required on every deal (the first contract). | The real import had many open deals with no close date. Undated deals get their own forecast row. | The build agent, after a dry run on real data. 13 Nov | `Deal.CloseDate` in `src/crm/objects.ts`; `src/crm/forecast.ts` |
| 29 | Entering a pipeline stage requires that stage's fields. A save within a stage only refuses clearing a required field that was filled. | Apply stage requirements on every save. | Applying them on every save would freeze older deals when a stage's requirements grow, and break merges and imports. | The build agent. 13 Nov | Deal hook in `src/crm/deals.ts` |
| 30 | Import updates a record only on an exact email, domain or import-key match, or the same name on the same account. A near match on name never overwrites. A matched account keeps its own name. A repeated import never moves a deal's stage back. | Fuzzy matching that updates. | A near match could overwrite the wrong person; two checks against real data would otherwise have duplicated existing client accounts. | The build agent. 13 Nov | `src/crm/data.ts`, `src/crm/import-twenty.ts` |
| 31 | Merging duplicates goes through the normal record rules, and converting a deal to a contract locks the deal first. | Direct updates. | A merge must not move a contract in a closed month; two people converting one deal must get one contract. | The build agent. 13 Nov | `src/crm/data.ts`, `src/crm/convert.ts` |
| 32 | Child objects of a deal or quote have no generic write. They are read and written through their parent. | Give each child its own permissions. | The parent's visibility and write rules apply once, in one helper. | The build agent. 13 Nov | `src/crm/scope.ts` |
| 33 | One person can connect several mailboxes; each address is connected once. | One mailbox per user. | The owner needed several addresses. | The owner asked; already supported. 14 Nov | `MailboxConnection` in `src/crm/objects.ts` |
| 34 | A contact can be in one live sales sequence and, originally, one live marketing sequence at the same time. | One sequence in total per contact (the contract draft). | A sales cadence and a marketing nurture are different conversations. | The build agent. 14 Nov | `src/marketing/sequences.ts` ("one live per contact and kind"). Marketing sequences were later retired (entry 11). |
| 35 | Derived records take their visibility from the record they describe. Attribution results and conversion uploads are visible only to someone who can see the deal; saved reports and dashboards are visible to their owner, or to everyone when shared. | Rely on screens to hide them. | The phase 6 security review found attribution reports ignoring deal visibility. The fix had to be additive and enforced in the record service, so screens, export, REST and agent tools all inherit it. | The build agent. 15 Nov | `scopeVia` and `ownerScope.sharedField` in `src/platform/fields.ts`; applied in `src/platform/records.ts` |

### Email sending and deliverability

| # | Decision | Alternatives considered | Reason | Decided by, date | In the code |
|---|---|---|---|---|---|
| 36 | Bulk email goes through Amazon SES, behind an adapter. | Postmark or Resend: faster to start, cost more, less control. | Lowest cost at volume, a raw event stream, and the company owns its sending reputation. More setup. | The build agent recommended; the owner agreed. 13 Nov | `src/integrations/ses/` (request signing in `sigv4.ts`, no vendor SDK), `src/integrations/outbound/channel.ts` |
| 37 | Marketing mail is sent from a dedicated sending subdomain; tracked links, unsubscribe and the preference centre use a separate links subdomain. Both names are settings. | Send from the company's main domain. | A bad campaign cannot damage the reputation of everyday mail; links show the company's domain. | The build agent. 14 Nov; set up with the owner 16 Nov | `src/marketing/domains.ts`, `src/marketing/tokens.ts`; `OPS_LINKS_HOST` |
| 38 | A sending domain is not enabled until every DNS record verifies: DKIM, a bounce-address pair, and DMARC. | Enable on DKIM alone. | Mailbox providers require aligned SPF, DKIM and DMARC from bulk senders. | The build agent. 13 Nov | `src/marketing/domains.ts` |
| 39 | DMARC starts in report-only mode. Phase 8 shows the later steps (quarantine, reject) for the owner to publish. | Start with an enforcing policy. | Nothing is blocked while reports are watched. | The build agent. 14 Nov | `SendingDomain.DmarcStage` in `src/marketing/objects.ts`; steps in `src/marketing/domains.ts` |
| 40 | The root domain's SPF suggestion keeps an existing record, or suggests the record for the mail provider it detects (Google or Microsoft 365), or shows a placeholder. It never suggests the bulk provider for the root. | Suggest a record naming the bulk provider (the first version). | During real setup on 16 Nov the first version suggested a record that left out the company's everyday mail provider. The root does not need the bulk provider at all, because bulk mail uses the bounce subdomain. Lookups time out after three seconds. | The build agent. 16 Nov | Root SPF logic in `src/marketing/domains.ts` |
| 41 | No dedicated sending IP. | A dedicated IP. | One benchmark vendor recommends it only above about 100,000 emails a month. | The build agent. 14 Nov | Nothing to show |
| 42 | Warm-up is built into the scheduler: a new domain's daily volume starts small and rises on a plan. | Leave warm-up to the person sending. | A new domain has no reputation. | The build agent. 13 Nov | `WarmupStartedOn` and `WarmupPlan` on the sending domain; the gate counts warm-up per domain used (phase 8) |
| 43 | Every outbound message, whatever started it, passes one send gate, and only one function may hand a message to a provider. That function checks a ticket the gate issued for that send and address. | Checks in each feature. | "An unsubscribed or bounced address cannot be sent to by any path, including an agent" has to be provable. Blocked sends are recorded with the reason. | The build agent. 13 Nov | `src/marketing/gate.ts`; `deliver` in `src/integrations/outbound/channel.ts` calls `assertTicket`; texts go through `src/integrations/outbound/text.ts` |
| 44 | Outside production every message is redirected to a sandbox inbox. This is enforced in the adapter and no setting turns it off. | A configuration flag. | Nothing may leave a test environment by accident. | The build agent. 13 Nov | `src/integrations/outbound/sandbox.ts` |
| 45 | Sending is at most once. A broadcast freezes its audience into one send row per contact under a unique key. A send whose outcome is unknown (a crash or a network failure after the provider may have accepted it) is marked Unknown after 15 minutes and never resent. | Retry until confirmed. | An email platform that sends twice is worse than one that occasionally sends nothing. | The build agent. 14 Nov | `src/marketing/broadcast.ts`, `src/marketing/dispatch.ts`; `DeliveryOutcomeUnknown` in the SES and mailbox adapters |
| 46 | Defaults that protect reputation: a broadcast pauses itself when complaints pass 0.1 percent or hard bounces pass 2 percent; five soft bounces in a row suppress an address; contacts with 11 delivered sends and no human open or click are skipped unless a send overrides it; a frequency cap of 4 marketing sends per 7 days; quiet hours from 20:00 to 08:00 recipient time. | Looser or no defaults. | Taken from the benchmark products' documented behaviour and mailbox providers' bulk-sender rules. | The build agent. 14 Nov | `PauseComplaintPermille`, `PauseHardBouncePercent`, `SoftBounceLimit`, `UnengagedSends`, `FrequencyCapCount`, `FrequencyCapDays`, `QuietStartMinute` in `src/marketing/objects.ts` |
| 47 | Every send has a class, marketing or operational. Operational mail reaches people who opted out of marketing, may not promote, and cannot be sent to an audience by an automation rule. | One class. | Proposals and portal notices must still arrive. | The build agent. 14 Nov | Message class on `Email`; enforced in `src/marketing/gate.ts` |
| 48 | A/B tests pick the winner by clicks, and machine opens and scanner clicks are flagged and left out of engagement rates. | Winner by opens. | Opens are inflated by mail privacy features. | The build agent. 13 Nov | `src/marketing/broadcast.ts`, `src/marketing/events.ts` |
| 49 | One-to-one sales email leaves from the sender's own mailbox: Gmail first, then Microsoft 365. | Microsoft 365 first (the build agent's recommendation); send sales mail through the bulk provider. | Mail shows in the sender's Sent folder and replies are detected on the thread. The owner's mail is on Google. | The owner chose the order. 13 Nov. Microsoft 365 was built in phase 8, 16 Nov | `src/integrations/mailbox/google.ts`, `microsoft.ts`, `send.ts`; the gate accepts either provider's send permission (`hasSendScope`) |
| 50 | Adding the ability to send did not break existing mailbox connections. They stay read-only until the person reconnects and grants sending. | Require everyone to reconnect at once. | Mail sync must keep working. | The build agent. 14 Nov | `MailboxConnection.GrantedScopes` in `src/crm/objects.ts` |
| 51 | Sales sequences have two daily caps: per sequence (default 50, rolling 24 hours) and per mailbox across all its sequences (default 200 per calendar day). The lower one binds, and a capped email is deferred, not dropped. | A per-sequence cap only. | Several sequences on one mailbox could together exceed what the mailbox provider tolerates. The 200 is the build agent's default and can be edited. | The build agent. 16 Nov | `Sequence.MailboxDailyCap`, `MailboxConnection.DailySendCap`, `DEFAULT_MAILBOX_DAILY_CAP` in `src/marketing/gate.ts` |
| 52 | Links and unsubscribe pages work on the application's own host until the links subdomain exists. | Block sending until the links subdomain is verified. | The build must not wait on DNS. | The build agent. 14 Nov | `linksBase` in `src/marketing/tokens.ts` |
| 53 | An email that names its own sending domain is blocked, not rerouted, when that domain is missing, removed, unverified or links-only, or when the from-address is not on the domain's allowed list. | Fall back to the default domain. | Silently sending from a different domain than the author chose is worse than not sending. | The build agent. 16 Nov | `src/marketing/gate.ts`; `SendingDomain.AllowedSenders` |
| 54 | A resend to non-openers is a new draft broadcast that a person schedules, with a new subject (which copies the email). One resend per original, no resend of a resend, available 24 hours after the original. | A "resend" button that reuses the email. | The gate's no-repeat rule counts by email, so a copy satisfies it by design instead of bypassing it. | The build agent. 16 Nov | `Broadcast.ResendOfId` and the resend branches in `src/marketing/broadcast.ts` |

### Consent and compliance

| # | Decision | Alternatives considered | Reason | Decided by, date | In the code |
|---|---|---|---|---|---|
| 55 | Subscription types default to subscribed. A contact with no recorded consent is mailable; the scheduling review shows how many recipients have only default consent. | Default to not subscribed (opt-in only). | Permitted for the company's recipients on an opt-out basis; imported contacts are usable from the first day. The count keeps the choice visible at each send. | The build agent proposed; the owner confirmed. 14 Nov | `SubscriptionType.DefaultState` (default `Subscribed`) in `src/marketing/objects.ts`; `defaultConsentOnly` from `prepareSchedule` in `src/marketing/broadcast.ts` |
| 56 | Every marketing email carries a "Manage subscriptions" link to the preference centre, as well as unsubscribe. | Unsubscribe link only. | People can leave one topic without leaving everything. | The owner. 14 Nov | `missing_preferences` check in `src/marketing/checks.ts` |
| 57 | A person's opt-out holds. An opt-in recorded by anyone other than the person (an import, an agent, a default, a single-opt-in form tick, an ad lead form) never overrides it. | Latest event wins. | Only the person can undo their own opt-out. | The build agent. 14 Nov | `NON_PERSON_OPT_IN` and the `CONFLICT` refusal in `src/marketing/consent.ts` |
| 58 | Consent events are append-only and store who, which topic, when, the source and the exact wording shown. A resubscribe is a new event. | A current-state flag. | It is the legal record. | The build agent. 13 Nov | `ConsentEvent` ledger; `src/marketing/consent.ts` |
| 59 | An unsubscribe is applied in the same transaction as the request, and the gate reads suppression at send time, so a queued message is dropped. Complaints and hard bounces write a suppression in the same transaction as the event. | Batch processing of unsubscribes. | Unsubscribes must be honoured promptly and provably. | The build agent. 13 Nov | `src/marketing/consent.ts`, `src/marketing/events.ts`, `src/marketing/gate.ts` |
| 60 | Marketing email must contain a postal address and an unsubscribe link; the pre-send check blocks a version without them. One-click unsubscribe headers are added to every marketing message. | Leave it to the author. | Legal and mailbox-provider requirements. | The build agent. 13 Nov | `src/marketing/checks.ts`, `src/marketing/merge.ts` |
| 61 | Text consent is per number and separate from email consent. STOP holds until the person texts START; START never creates first consent; a form tick after STOP does not reopen it. | Share consent with email. | Carrier and legal rules treat text consent on its own. | The build agent. 15 Nov | `src/marketing/sms-consent.ts`, `src/marketing/p4-objects.ts` |
| 62 | Website tracking stores no raw IP address, does nothing until the site reports consent, honours Do Not Track, and keeps only UTM values and named ad click ids from a URL. | Collect by default. | Privacy by design; the company's site had analytics off. | The build agent. 15 Nov | `src/marketing/tracking.ts` (`clientHash` uses a daily key; the script waits for `consent granted`) |
| 63 | Third-party and visitor-supplied text is data, never instructions; it is length-capped and kept out of the audit log. | Store it like any field. | The audit log cannot be erased, and agents read this text. Mailbox sync review found email subjects reaching the audit log; that was fixed. | The build agent. 13 Nov | `auditOmit` in `src/platform/fields.ts`; rule in `docs/build/CONVENTIONS.md` |
| 64 | Erasing a person never deletes audit rows, but replaces the stored values about that person with a marker, through a separate guarded path that can change nothing else. The erased address and numbers are added to the suppression lists. | Leave the audit history untouched and record that as an exemption (the project manager's default). | Leaving it would keep the person's old name, email and phone readable. Who did what and when stays intact. Suppressing prevents a later re-import from leading to a send. | The build agent. 15 Nov | `src/ops/privacy.ts`, `src/ops/person-data.ts`, guard in `src/db/migrations/0160_p6_guards2.ts`; suppression reason `Erased` |
| 65 | Retention policies ship switched off. Sends and form submissions cannot be set to expire in under 365 days; the general floor is 30 days. | Ship with retention on. | Retention periods are the owner's decision; sends back the no-repeat and frequency-cap checks. | The build agent. 15 Nov | `src/ops/retention.ts` (`MIN_DAYS`, floors), `Enabled` default false in `src/ops/p6-objects.ts` |
| 66 | An ad click id counts as conversion evidence only from the visitor's own consented tracking session, or from the signed intake channel. An id in a page address posted by a browser form does not count. | Accept ids from any consented form submission. | Anyone could submit a public form with a made-up click id and poison ad attribution. Accepted cost: a hosted form on a page without the tracking script sends no click id. | The build agent. 15 Nov | `src/marketing/ads-conversions.ts` |

### Security and access

| # | Decision | Alternatives considered | Reason | Decided by, date | In the code |
|---|---|---|---|---|---|
| 67 | An agent prepares; a person confirms. Sending to an audience, activating a sequence or journey, lifting a suppression, exempting a send from the frequency cap, merging and deleting records are human decisions. | Let agents act within their permissions. | These actions reach real people or cannot be undone. | The build agent, on the operations platform's existing rule. 13 Nov | Tools of kind `human` built with `src/mcp/tool-kit.ts`; listed in `docs/build/DECISIONS.md` and `START-HERE.md` |
| 68 | Agents have the same permissions as people. An agent enrolling more contacts in a sales sequence than a threshold waits for a person. The threshold defaults to zero. | A separate agent permission model. | One model to reason about. | The build agent. 14 Nov | `AgentSendThreshold` in `src/marketing/objects.ts`; `enroll_in_sequence` in `src/mcp/marketing-tools.ts` |
| 69 | REST API keys act as a user and are stored only as a hash. The REST API cannot delete. | Service accounts; deletes over REST. | Deleting is a confirm-first decision, so nothing holding a key can do it in one step. | The build agent. 13 Nov | `src/platform/api-keys.ts`; `DELETE` returns 405 in `src/api/rest.ts` |
| 70 | The Owner role always holds every permission. | Grant new permissions by hand after each release. | Otherwise the owner would be locked out of new settings after a deploy. | The build agent. 13 Nov | `Owner: { permissions: ALL_PERMISSIONS }` in `src/platform/permissions.ts` |
| 71 | Changing a row that belongs to someone else needs an explicit "edit others" permission on every write path. | The earlier behaviour, where viewing all rows plus write access was enough. | The phase 0 project manager found that gap in the existing platform. | The build agent. 13 Nov | Owner scope on writes in `src/platform/records.ts` |
| 72 | Files are stored privately and served only through a signed-in route after a permission check. Only listed content types can be attached. | Public file URLs. | A file follows the record it is attached to. | The build agent. 13 Nov | `src/platform/collab/attachments.ts` (`ALLOWED_CONTENT_TYPES`), `src/platform/collab/blob.ts` |
| 73 | Outbound webhooks and the link checker refuse internal network addresses, at every redirect hop. | No address check. | Server-side request forgery. | The build agent. 13 Nov and 15 Nov | `src/integrations/net.ts` |
| 74 | Every secret value is entered by the owner in the hosting settings, never passed through a chat. Stored tokens are encrypted with a versioned key. | The build agent handles secrets. | Secrets are the owner's alone (`docs/build/DECISIONS.md`). | The owner's standing rule | `src/public/crypto.ts` |
| 75 | Conversion uploads to ad platforms are off by default and run as a dry run until a person turns them on. No agent tool can turn uploads on, leave dry run, send deal values or send an upload. | Let an agent with permission do it. | This is where customer data leaves the system. | The build agent. 15 Nov | `src/marketing/ads-conversions.ts`; the refusal in `src/mcp/p5-tools.ts` |
| 76 | The mail sign-in application at Google is set to external and published, so addresses outside the company's own domain can connect. | Internal only; external in testing mode (connections expire after about a week). | The owner needed other addresses connected. Each connect shows an "unverified app" warning. | The owner. 14 Nov | Provider console setting, not code |
| 77 | The content security policy ships in report-only mode. | Enforce it at release. | It could not be exercised against a real sign-in in a browser before release. Enforcing it is on the owner's list. | The build agent. 15 Nov | `next.config.ts` |

### Integrations and vendors

| # | Decision | Alternatives considered | Reason | Decided by, date | In the code |
|---|---|---|---|---|---|
| 78 | Each outside provider sits behind an adapter, called with plain HTTP, with no vendor SDK. | Vendor SDKs. | Providers can be swapped and faked; the build rule is no new dependencies. | The build agent. 13 Nov | `src/integrations/` (`ses`, `twilio`, `turnstile`, `google-ads`, `meta`, `linkedin`, `mailbox`) |
| 79 | Text messages use Twilio. | Telnyx. | Best registration tooling and documentation. Carrier registration takes days to weeks. | The build agent. 13 Nov | `src/integrations/twilio/` |
| 80 | Images and attachments use the hosting platform's blob store, through the store connected to the project, with no access token. | A token for the store (the first design); another object store. | Already in the stack. The hosting platform now links a store to a project by identity, so the token the build agent first asked for was not needed. | The build agent. 13 Nov | `blobMode` in `src/platform/collab/blob.ts` |
| 81 | Public forms and booking pages use Cloudflare Turnstile when its keys are set, and a honeypot with a too-fast check otherwise. | Honeypot only; a puzzle CAPTCHA. | Free, with no puzzle for the visitor; forms still work before the keys exist. | The build agent. 13 Nov | `src/integrations/turnstile/index.ts` |
| 82 | LinkedIn messages are not automated. A sequence can include a LinkedIn task step with the message ready to copy. Lead-form sync, ads reporting and conversions use the official APIs. | Tools that drive the user's logged-in session. | LinkedIn's official API has no messaging access, and session-driving tools risk the account. | The build agent recommended; the owner agreed. 13 Nov | Step type `LinkedInTask` in `src/marketing/sequences.ts`; `src/integrations/linkedin/` |
| 83 | Ad platforms are Google, Meta and LinkedIn, through official APIs. | Third-party connectors. | Official APIs only. | The build agent. 13 Nov | `src/integrations/google-ads/`, `meta/`, `linkedin/`, `src/marketing/ads*.ts` |
| 84 | Booking pages work with Google calendars only. Microsoft calendar was left out of phase 8. | Build Microsoft calendar with Microsoft mail. | Calendar write needs further consent on the Microsoft side; mail was the gap that mattered. | The build agent. 16 Nov | `src/integrations/mailbox/calendar.ts` returns "not available" for Microsoft mailboxes |

### AI features

| # | Decision | Alternatives considered | Reason | Decided by, date | In the code |
|---|---|---|---|---|---|
| 85 | AI drafting writes, rewrites or shortens an email from a brief. Its output is ordinary blocks a person edits. It never sends. | AI that sends, or AI-only content. | A person stays responsible for what goes out. | The build agent. 13 Nov | `src/marketing/ai.ts` |
| 86 | AI drafting stays hidden until an API key for the model provider is set. | Ship it on. | The key is billed per use, so turning it on is the owner's call. | The build agent. 14 Nov | `ANTHROPIC_API_KEY` check in `src/marketing/ai.ts` |
| 87 | Every capability is also an agent tool, with dry run, under the caller's permissions. | Screens first, tools later. | The stored document and the service layer are the product; a screen and an agent are two ways to reach them. | The build agent. 13 Nov | `src/mcp/` |
| 88 | AI-built lead scores and predictive send time are left out. | Include them. | Scoring is rule-based with caps, decay and history; the benefit did not justify the build. | The build agent. 14 Nov | `src/marketing/scoring.ts` is rule-based |

### Build process and roles

| # | Decision | Alternatives considered | Reason | Decided by, date | In the code or docs |
|---|---|---|---|---|---|
| 89 | Four roles. The advisor owns the outcome, approves each contract, reviews risk-marked changes, gives the go or no-go, merges and verifies production. A project manager runs one phase. A builder builds one package. A checker independently verifies a package and fixes nothing. | One session doing everything; an orchestrator with builders but no checker (the first plan). | Token efficiency and quality: fresh contexts, short briefs, one writer per file. The checker was added at the start of phase 2. | The owner set advisor and project manager; the build agent added the checker; the owner's goal text names all four. 13 to 14 Nov | `docs/build/START-HERE.md` |
| 90 | The advisor has final say on everything inside the codebase. The owner is asked only about things that act outside it. | The owner approves each contract and sees a demo at the end of each phase (the first plan). | The owner's instruction. | The owner. 13 Nov | `START-HERE.md`, "Rules that are settled" |
| 91 | Contract first. No code is written in a phase before the advisor approves its contract. Builders write failing tests from the contract, then make them pass. | Review by reading diffs. | Tests define done; the contract fixes file ownership so packages run in parallel. | The build agent. 13 Nov | `docs/build/contract/` |
| 92 | A fresh project manager session per phase, started from a handoff file, with state kept on disk. | One long-lived project manager. | A long history is re-read on every turn. | The owner agreed. 14 Nov | `docs/build/HANDOFF-phase-N.md`, `docs/build/STATUS.md` |
| 93 | A failed check goes back to the same builder once; a second failure moves the package up one model; a third goes to the advisor. A project manager verifying its own fix is not a pass. | Let the project manager fix and move on. | Independence of the check. | The build agent. 14 to 15 Nov | `START-HERE.md` |
| 94 | Done means a clean working tree and CI green on the pushed commit. A red check is fixed before the next merge. | A local pass. | A file left uncommitted in phase 1 passed locally and failed in CI. In phase 8, five packages were merged on a red branch before the advisor caught it. | The build agent. 13 Nov and 16 Nov | `docs/build/CONVENTIONS.md`, `STATUS.md` |
| 95 | Before a phase merges, its migrations run on an isolated copy of the database through the preview build, and the acceptance suite passes. After the merge the advisor opens the new screens in production. | Merge and rely on a failed deploy to stop a bad migration. | Migrations had only ever run on the local test database. | The build agent. 13 Nov | Go or no-go list in `START-HERE.md` |
| 96 | Test fixtures use realistic sizes for anything a third party issues. | Short fake values. | Real sign-in tokens were longer than the field that stored them; every test had used short fakes. | The build agent. 14 Nov | `START-HERE.md`, "Practical traps" |
| 97 | A takeover guide lets any agent pick up the build at any point. | Rely on the advisor session's memory. | The owner asked for it; sessions had been cut off by usage limits several times. | The owner. 15 Nov | `docs/build/START-HERE.md` |
| 98 | No client names or business figures in the repository. | — | The repository is exported to a client edition. | The owner's rule | `docs/build/DECISIONS.md` |

### Hosting and cost

| # | Decision | Alternatives considered | Reason | Decided by, date | In the code or docs |
|---|---|---|---|---|---|
| 99 | Same hosting project and same database as operations. No new infrastructure service for queues, search or rate limits. | Add managed services. | One deployment to run; cost stays with usage of what already exists. | The build agent. 13 Nov | Entries 15, 17, 18 |
| 100 | Preview deployments use isolated database branches on a paid database plan. | Stay on the free plan. | The free plan's limit on database copies made preview builds fail. | The owner. 15 Nov (`docs/build/DECISIONS.md`) | `src/db/policy.ts` |
| 101 | Costs that scale with use are switched on by the owner: the bulk email account, the blob store, AI drafting, text registration fees, ad platform access. | The build agent sets them up. | Anything that spends money is the owner's. | The owner's standing rule | "Needs the owner" in `START-HERE.md` |
| 102 | CI runs the tests as four parallel shards beside typecheck, lint and build. | One job (about 14 minutes and outgrowing its limit); two shards. | Faster feedback. Accepted cost: more runner minutes per push. When the organisation's included minutes ran out on 16 Nov, the owner raised the budget. | The build agent; the owner approved the spend. 15 to 16 Nov | `.github/workflows/ci.yml` |
| 103 | The full-scale load test ran once on a temporary, empty database branch with synthetic data. | Accept the one-tenth-scale local run; run it on the build machine (tried; the disk filled). | It costs storage and compute, so the owner decided. It found three speed defects the smaller run could not show. | The owner said yes. 16 Nov | `docs/build/reports/load-test.md`, `scripts/load/` |
| 104 | The database keeps six hours of history for point-in-time restore. A longer window is undecided. | Extend the window or schedule snapshots. | May cost more. | Open, for the owner | `docs/build/reports/restore-drill.md` |

### Things deliberately not built

| # | Left out | Reason | Decided by |
|---|---|---|---|
| 105 | Multi-tenant operation and multi-brand sending | Entries 2 and 3 | The owner |
| 106 | Automated LinkedIn direct messages | No official API; account risk | The build agent, owner agreed |
| 107 | A dedicated sending IP | Volume does not justify it | The build agent |
| 108 | Runtime custom objects, territories, a full pricing engine, a service desk | Outside what the company needs; each had its reason in the plan's gap check | The build agent |
| 109 | Sales quotas and PDF proposals | Left out of phase 1 on purpose. Quotes have a print page (`src/app/(app)/crm/quotes/[id]/print/`). | The build agent |
| 110 | Table partitioning | Entry 26 | The build agent |
| 111 | Landing pages and audience sync to ad platforms | Planned as optional later releases, not started | The build agent |
| 112 | AI-built scores and predictive send time | Entry 88 | The build agent |
| 113 | Microsoft calendar for booking pages | Entry 84 | The build agent |
| 114 | Deleting over the REST API | Entry 69 | The build agent |
| 115 | Importing activities by CSV | They would attach to nothing; the one-time CRM import brings notes and tasks | The build agent |
| 116 | Batching journey send steps | A batch would share the warm-up budget and change per-recipient gate decisions | The build agent |
| 117 | Per-mail-client rendering previews | Not planned; needs a third-party service | The build agent |
| 118 | Image resizing in the asset library | Deferred; uploads are capped at 1 MB (`src/marketing/assets.ts`). **Differs** from the plan, which described resizing. | The build agent |

## Open questions and follow-ups

As of 17 November 2026. The standing list is in `docs/build/reports/build-summary.md` under "Not verified" and the owner's list.

**Real-world verification**

- Bulk email. During setup on 16 to 17 Nov the sending and links domains verified, the provider granted production access, sends to the provider's test mailboxes were delivered, and a bounce and a complaint each created a suppression. Test emails reached real inboxes. Still open: a real footer postal address (a placeholder is set and no audience send should go out before it is replaced), the first send to a real audience (the owner confirms it), a check of the authentication results and links on a received message, and dispatch timing measured from the hosting region.
- Microsoft 365. The sign-in application is registered and its credentials saved, but no mailbox on a real tenant has connected or sent.
- Bot check. The keys are set and the widget shows on a test form; a real submission has not been verified.
- Text messages and ad platforms. No account exists yet; everything was tested against fakes.
- Google mailboxes. Each needs reconnecting to grant sending and calendar write.

**Decisions waiting on the owner**

- Retiring the old CRM and repointing the website's intake to the system.
- Retention period per ledger and turning each policy on; who receives deliverability alerts; whether to enforce the content security policy; whether to extend the database history window.
- Scoring rules, the first journey to activate, which conversions to send back, default token fallback wording, final subscription type names.
- Moving DMARC from report-only to an enforcing policy when the settings panel shows it is ready.

**Recorded technical follow-ups**

- Two low-severity security items not done: refusing to publish a booking page without a bot check in production, and a statement timeout for report runs.
- The test that proves only the deliver path can reach a provider is a source scan; an unusually written call could evade it.
- A campaign-level report statement scans the whole event table, so its cost grows with history.
- Webhook delivery does not pin the resolved address between its safety check and the send. This was recorded in phase 0; no later change was found in `src/integrations/net.ts`.
- No unsubscribe header can be set on mail sent from a Microsoft mailbox. Accepted for one-to-one sales mail.
- The new-deal error names fields by identifier instead of label.

**Documents that lag the code**

- `docs/build/START-HERE.md` shows phase 8 as "Merged pending advisor"; pull request 47 is merged. Its phase 6 scope row lists partitioning, which was dropped. Its migration prefix list stops at phase 6.
- `docs/build/plan-v1-extract.md` is a snapshot of the plan on 14 Nov and still describes a hosted queue product, monthly partitioning and marketing sequences.
- `docs/build/reports/build-summary.md` still lists the Microsoft sign-in application and bot-check keys as needed; both were set up after it was written.
- `docs/build/DECISIONS.md` holds mostly operations decisions; most entries in this record are not in it.

## Decisions later reversed

| What was first decided | What replaced it | Why | When |
|---|---|---|---|
| Microsoft 365 first for sales email | Gmail first | The owner's mail is on Google | 13 Nov |
| Start after the bank integration merged | Start once the operations portal's first version was built | The owner did not want to wait; shared files are touched one line at a time | 13 Nov |
| The owner approves each contract and each merge to production | The advisor approves and merges; the owner is asked only about things outside the codebase | The owner gave the advisor final say, then a standing goal | 13 to 14 Nov |
| A go-ahead per phase | One go-ahead for the whole plan | The owner's instruction | 14 Nov |
| Deal close date required | Optional until won | Real data had open deals with no date | 13 Nov |
| An access token for the blob store | The connected store, no token | The hosting platform changed how stores are linked | 13 Nov |
| Previews blocked from any database | Previews declared isolated and allowed | The owner approved after the isolation was confirmed | 13 Nov |
| Mail sign-in application internal to the company's domain | External and published | The owner needed other addresses | 14 Nov |
| Hosted queue or workflow product to run batches | The Postgres job queue alone | No new infrastructure | 13 Nov |
| One sequence per contact | One per kind (sales and marketing) | Different conversations | 14 Nov |
| Marketing sequences as a version 1 feature | Retired in phase 7; engine removed in phase 8 after two production counts of zero | The owner's "one tool" decision | 15 to 16 Nov |
| Sender health view in phase 6 | Moved up to phase 2 | Warm-up needs it | 14 Nov |
| Partition high-volume tables by month | No partitioning | Duplicate protection needs global unique keys | 15 Nov |
| Erase leaves the audit log untouched | Erase redacts the person's values in audit rows | Old values stayed readable | 15 Nov |
| Job dedupe keys unique across all job kinds | Unique per kind, in two migrations | Two different jobs sharing a key silently dropped one | 15 to 16 Nov |
| Any reply ends every live sequence enrolment | A sequence can end on an email reply, a text reply or either | A text reply should not end an email-only cadence | 15 Nov |
| Any inbound email after entry ends a journey | New journeys count only replies to their own messages; older journeys keep the broad rule | The broad rule ended journeys on unrelated mail | 16 Nov |
| Segments refresh on a timer only | Also on record change, bounded per segment per five minutes | The plan had said "on relevant events"; phase 7 recorded it as not built | 16 Nov |
| Microsoft 365 and sender identity wait for a real account | Built against a fake in phase 8 | Consistent with every other provider | 16 Nov |
| Resend to non-openers not planned | Built in phase 8 as a new broadcast | Closed the gap-check item | 16 Nov |
| Root SPF suggestion names the bulk provider | Keeps the existing record or names the everyday mail provider | Real setup showed it could break everyday mail | 16 Nov |
| Accept the one-tenth-scale load test | Full-scale run on a temporary database | The owner approved the cost; it found real defects | 16 Nov |
| Seven phases | Nine | The second gap check and the closeout | 15 to 16 Nov |

## Questions people ask

**Why build a CRM and marketing suite instead of buying one?**
The owner wanted it on the company's own architecture, with contacts, deals, contracts, time and margin in one database, one permission model and one audit trail, and every operation available to an agent. That is what makes a campaign-to-margin report possible.

**Is it multi-tenant?**
No. One deployment serves one company and one brand. Another firm gets its own copy.

**Why Amazon SES and not a simpler email service?**
Lowest cost at volume, a raw event stream, and the company owns its sending reputation. It sits behind an adapter, so it can be replaced.

**Can an agent send email to a list by itself?**
No. An agent can draft an email and build a segment, but sending to an audience, activating a journey or sequence, lifting a suppression and exempting a send from the frequency cap each wait for a person to confirm.

**What stops a message reaching someone who unsubscribed?**
Every message passes one send gate that reads consent and suppression at send time, and only one function can hand a message to a provider, after checking the gate's ticket. Outside production every message is redirected to a sandbox inbox.

**Why are contacts with no recorded consent mailable?**
Subscription types default to subscribed, which the owner confirmed. The scheduling review shows how many recipients have only default consent, and an opt-out always holds.

**Why is there no queue service, Redis or search service?**
Jobs, rate limits and search all run in Postgres, so there is nothing extra to operate or pay for.

**Why are the big tables not partitioned, when the plan said they would be?**
Each one relies on a global unique key to prevent duplicates, and a partitioned table cannot hold that key without its time column. Retention deletes in batches instead.

**What happened to marketing sequences?**
They were built in version 1, then retired when the owner decided journeys are the one tool for marketing email over time. Sales sequences from a person's own mailbox remain.

**Does everything work against real providers?**
Not yet. Bulk email has been set up and tested with real sends to test mailboxes and a few real inboxes. Microsoft 365, the bot check, text messages and the ad platforms were built against fakes and are inert or unverified until their accounts are connected.

**Who decided what?**
The owner decided scope, single tenancy, replacing the old CRM, Gmail first, the consent default, journeys as the one tool, and anything involving money, credentials, DNS or a real send. The build agent decided the architecture, vendors within the owner's recommendations, and every package-level ruling.

**Can LinkedIn messages be automated?**
No, on purpose. LinkedIn offers no official messaging API, so a sequence can only create a task with the message ready to copy.

**Where do I find the current state of the build?**
`docs/build/START-HERE.md` for scope and how the build is run, `docs/build/STATUS.md` for package detail, and `docs/build/reports/build-summary.md` for what is live, what is not verified and what waits on the owner.
