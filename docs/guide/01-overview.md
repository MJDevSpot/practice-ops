# Overview

This file explains what Practice Ops is, who uses it, what each part does, and how the parts connect. The next file,
`02-architecture.md`, explains how it is built.

## What the system is

Practice Ops is a practice-management application for a small professional-services firm. One deployment serves one
company. It holds three areas of work in one database:

- **Operations**: contracts, projects, tasks, time, expenses, invoices, the bank feed, the month-end close, an
  internal board and a client portal.
- **CRM**: accounts, contacts, pipelines, deals, quotes, the forecast, activities, and mailbox and calendar sync.
- **Marketing**: email, audiences, broadcasts, sequences, journeys, forms, website tracking, lead scoring, booking
  pages, text messages, ad accounts, attribution and reports.

Two ideas shape everything else.

First, every operation a person can do on a screen is also a tool an AI agent can call. The agent connects to an MCP
server at `/mcp` (MCP is the Model Context Protocol, a standard way for an AI agent to call tools). Screens and tools
call the same service functions (`src/services.ts`), so permission checks, validation, period locks and the audit log
apply identically to a person and to an agent.

Second, some decisions belong to a person. The system calls these **human decisions**: closing a month, approving
time, deleting a record, sending to an audience, granting a permission, and others. An agent can prepare a human
decision and show a summary; nothing changes until a person confirms (`src/mcp/tools.ts`, `docs/build/DECISIONS.md`).

## Who uses it

| User | How they get in | What they can do |
| --- | --- | --- |
| The owner | Signs in through Clerk on the staff screens | Everything. Every active user with the Owner preset holds every permission at scope All; `ensureOwnerGrants` in `src/domain/seed.ts` re-applies this on every start so new permissions reach existing owners |
| Staff | Signs in through Clerk on the staff screens | What their permission grants allow. Grants are per user and per permission; presets (Owner, Delivery lead, Contributor, Bookkeeper, Sales, Marketing) only tick a starting set (`src/platform/permissions.ts`) |
| Client portal users | Signs in through Clerk on the portal (`/portal`, or its own host) | See the tasks a staff member has shared on their project, see the agreement without prices, and add a request to the backlog. A portal user is a contact, not a user, and holds no permissions (`docs/client-portal.md`, `src/portal/service.ts`) |
| AI agents over MCP | OAuth through Clerk at `/mcp` | Act as the signed-in user who connected them, with that user's permissions and nothing more. The user must hold "Connect an AI agent through the MCP" (`agent.connect`). Every call is audited with the channel `MCP` and the agent's client name (`src/auth/session.ts`) |
| Other systems | An API key on `/api/v1` | Read and write records as the user the key belongs to. Human decisions and deletes are refused on this door (`src/api/rest.ts`) |
| The public | No sign-in, on `/p/...` | Submit a form, book a meeting, unsubscribe, follow a tracked link. Every public route is rate-limited and uses signed links where it identifies a person (`src/public/route.ts`) |

## The three areas and their modules

### Operations

**Accounts and contacts.** An account is a company; a contact is a person at a company. Both are shared with the
CRM. The company running the deployment has its own internal account, created at first run, so internal work has a
home (`src/domain/seed.ts`).

**Contracts.** A contract is an agreement with a client, made of lines. Each line has a quantity, a unit price and a
revenue schedule that says in which months its revenue is earned. Creating a contract also creates its project.
Revenue is earned on the schedule; a payment arriving never creates revenue (`src/domain/contracts.ts`,
`docs/close-process.md`).

**Projects and tasks.** A project is the delivery side of a contract: a team, tasks grouped in stages, and live
profitability (revenue, labor cost, expense cost, margin, hours). Tasks are internal by default; only the share
service can make one visible to a client (`src/domain/contracts.ts`, `src/domain/client-view.ts`).

**Time.** People log time against a project, optionally a task and a category, by a day view, a week grid or a
timer. Time is stored in integer minutes and recorded in 15-minute steps. Each entry carries the person's internal
cost rate on that date; a project-specific rate wins over the general one. Time moves through Draft, Submitted,
Approved and Locked; approving is a human decision (`src/domain/time.ts`).

**Expenses.** Project expenses by month, with totals by project and category. A user without "View cost and margin"
sees the rows with no amounts and no totals (`src/domain/expenses.ts`).

**Invoices.** Invoices are issued from the bank's invoicing product, not from Practice Ops. Practice Ops mirrors them
read-only, links each one to the contract it bills, and offers a receivables view. A person maps each bank customer to
an account once (`src/domain/invoices.ts`).

**Bank.** A read-only mirror of the Mercury bank and card accounts. Each payment received is matched by a person to a
contract (or to an invoice, which carries the card fee), or given a named reason such as tax or payroll. Match rules
can suggest; a person confirms. Nothing in the system can move money (`src/domain/bank.ts`,
`src/integrations/mercury.ts`).

**Month-end close.** A checklist the system keeps for each calendar month, in six steps: cutoff, revenue, cost, cash
and billing, review, lock. The system runs checks and puts questions to the person who knows the answer. When nothing
is open, a person closes the month: a snapshot per project is stored, the month's time and expenses are locked, and
the database itself refuses later edits. Reopening needs a reason and produces a new version on the next close
(`src/domain/close.ts`, `docs/close-process.md`).

**Board.** An internal kanban board. Cards sit in columns; rules on a board can mark a card done when its task is
done and archive done cards after a number of days (`src/domain/board.ts`).

**Basecamp mirror.** For a firm that runs client delivery in Basecamp, a linked project's to-dos and cards are
copied in as read-only external items so logged work lines up with them. Practice Ops never writes to Basecamp; this is
enforced by a test and at run time (`src/domain/basecamp.ts`, `src/integrations/basecamp.ts`).

**Client portal.** A second front door for client contacts, with its own service layer. It shows only tasks marked
for the client, through a fixed list of fields, and the agreement without prices (`src/portal/service.ts`,
`src/domain/client-view.ts`, `src/domain/portal-access.ts`).

**Exports.** CSV exports of the monthly report, time and expenses. Each needs the export permission, hides money the
caller may not see, and is audited (`src/domain/exports.ts`).

### CRM

**Pipelines and deals.** A pipeline is an ordered set of stages; a deal is an opportunity moving through them. Stage
changes compute probability, status and forecast category, and append a row to the stage history. A default pipeline
is created at first run (`src/crm/deals.ts`, `src/crm/grants.ts`).

**Deal contacts, lines and quotes.** A deal has the people involved, line items drawn from a service catalog
(products), and quotes with their own lines and a printable page. These child records are read and written only
through the deal they hang off, so a person who cannot see a deal cannot see its children (`src/crm/quotes.ts`,
`src/crm/scope.ts`).

**Forecast.** Deal value by owner and month, with a separate row for deals with no close date
(`src/crm/forecast.ts`).

**Activities, tasks and timeline.** Calls, meetings, emails, notes and tasks linked to accounts, contacts and deals.
The timeline on a record merges activities with items from other modules, such as marketing sends and texts
(`src/crm/activity.ts`, `src/crm/timeline.ts`).

**Relationships.** Who works at a company, who is related to it in another way, referrals in both directions, and
parent and child companies (`src/crm/relations.ts`).

**Saved views, bulk edit and export.** A saved view is a stored filter, column set and sort for a list. Lists can be
edited in bulk and exported (`src/crm/views.ts`).

**Import, duplicates and merge.** CSV import, duplicate detection and merging two records. Importing and merging are
human decisions. A one-time importer reads export files from the Twenty CRM (`src/crm/data.ts`,
`src/crm/import-twenty.ts`).

**Mailbox and calendar sync.** A person connects their own Gmail and Google Calendar, or a Microsoft 365 mailbox.
Messages and meetings with known contacts appear as activities. Mailbox-derived text is never copied into the audit
log (`src/integrations/mailbox/`).

**Deal to contract.** A won deal is converted into a contract. The conversion copies the lines of the accepted
quote, or the deal's own lines if there is none, and creates the contract and its project (`src/crm/convert.ts`).

### Marketing

**Settings, sending domains and brand kit.** Marketing settings, the domains email is sent from and tracked links
are served from (with their DNS records, verification and warm-up), a brand kit applied when an email is rendered, and
subscription types a person can opt in or out of (`src/marketing/domains.ts`, `src/marketing/setup.ts`).

**Consent and suppression.** Every opt-in and opt-out is recorded as a consent event. A suppression stops sending to
an address after a hard bounce, repeated soft bounces, a complaint or a manual entry. A global opt-out holds, and an
opt-in recorded by someone other than the person never overrides the person's own opt-out
(`src/marketing/consent.ts`).

**The send gate and dispatch.** A send is one message to one person. Every send, whatever created it, passes one
function, the send gate, which checks consent, suppression, frequency caps, send windows and volume limits and
answers allow, defer or block with a reason. Dispatch then delivers each queued send at most once through a single
`deliver` path. Outside production every message is redirected to a sandbox inbox; no setting turns that off
(`src/marketing/gate.ts`, `src/marketing/dispatch.ts`, `src/integrations/outbound/`).

**Emails, templates and the editor.** Emails are built from blocks, saved as versions, and rendered with merge
tokens that carry fallbacks and with dynamic content that varies by person. Starter templates are seeded once.
Pre-send checks run on the compiled output. AI drafting is available when a key is set; it never sends or schedules
(`src/marketing/content.ts`, `src/marketing/render/`, `src/marketing/checks.ts`, `src/marketing/ai.ts`).

**Lists and segments.** A list is a fixed set of contacts, built by hand or by CSV import. A segment is a rule tree
compiled to SQL and refreshed on a timer, and sooner when a record a watched segment depends on changes
(`src/marketing/lists.ts`, `src/marketing/segments.ts`, `src/marketing/segment-watch.ts`).

**Broadcasts.** One email (or text) to an audience at a time: draft, approve, snapshot the audience, send. Supports
an A/B test with a winner, automatic pause on bad delivery, and a resend to people who did not open. Scheduling a
broadcast is a human decision (`src/marketing/broadcast.ts`).

**Sequences.** A sales sequence is a series of steps (automatic emails, manual emails, tasks) sent from a
salesperson's own connected mailbox to one contact at a time, ending when the person replies, books a meeting or
becomes a deal. Marketing sequences were retired in favor of journeys and remain only as read-only history
(`src/marketing/sequences.ts`).

**Journeys and automation.** One engine runs three things: CRM rules, marketing journeys and per-asset actions. An
automation has a trigger (a record created or changed, a segment entered or exited, a form submitted, an event
received, a date reached, or manual enrolment) and a graph of steps (send an email or text, set a field, create a
task, create a deal, notify, call a webhook, add to or remove from a list, enrol in or exit a sequence). Journeys are
the one tool for marketing email over time. Activating one is a human decision (`src/automation/`).

**Campaigns.** A campaign groups the emails, forms, journeys, links and people that belong to one marketing effort,
with tracking parameters and a calendar. It is the hub reports are grouped by (`src/marketing/campaigns.ts`).

**Forms.** Hosted and embeddable forms, a signed intake path for a website's own forms, optional double opt-in, and
a bot check (Cloudflare Turnstile, or a hidden-field fallback). A submission matches or creates a contact and records
consent (`src/marketing/forms.ts`, `src/marketing/submit.ts`, `src/marketing/doi.ts`).

**Website tracking and events.** A first-party tracking script and collect endpoint that record sessions and page
views only with consent, an events API for custom events, and identity stitching that ties an anonymous visitor to a
contact once they identify themselves. No raw IP address is stored (`src/marketing/tracking.ts`,
`src/marketing/web-events.ts`, `src/marketing/identity.ts`).

**Tracked links.** Short links and file downloads on the links host, with click counts (`src/marketing/links.ts`).

**Lead scoring.** Scoring models with fit rules (who the person is) and engagement rules (what they did), caps,
decay over time and thresholds that give a contact a label. A default model is seeded; its rules are the owner's to
set (`src/marketing/scoring.ts`).

**Booking.** Hosted booking pages that offer slots from the host's calendar, book and cancel meetings, and an intake
path for bookings made on a website's own tool (`src/marketing/booking.ts`, `src/marketing/booking-intake.ts`).

**Text messages.** Texts through Twilio with express written consent per phone number, STOP and HELP handling, text
steps in broadcasts and journeys, and a two-way inbox. A STOP holds against everything except the person's own START
(`src/marketing/sms-consent.ts`, `src/marketing/sms-send.ts`, `src/marketing/sms-inbound.ts`).

**Ads.** Connections to Google Ads, Meta and LinkedIn: daily spend import, mapping ad campaigns to campaigns here,
LinkedIn lead-gen form sync, capture of ad click identifiers, and offline conversion uploads back to the platform.
Uploads stay in dry-run until a person turns them on for an account (`src/marketing/ads.ts`,
`src/marketing/ads-import.ts`, `src/marketing/ads-leadgen.ts`, `src/marketing/ads-conversions.ts`).

**Attribution.** Touchpoints are collected from every source: ad clicks, visits with campaign parameters, email
clicks, form submissions, bookings, text replies and views of key pages. For each deal, credit is split across its
touchpoints by four models: first touch, last touch, linear and position based, measured at the moment the deal was
created and the moment it was won (`src/marketing/attribution-touch.ts`, `src/marketing/attribution.ts`,
`src/marketing/ads-objects.ts`).

**Reports and dashboards.** Fixed reports (email performance, per-recipient outcomes, sender health, attribution,
campaign revenue and margin, funnel, velocity), a report builder with saved reports and dashboards, and CSV export.
Every report runs as the viewer, so it shows only what the viewer may see (`src/marketing/reports.ts`,
`src/marketing/reports-revenue.ts`, `src/marketing/reports-builder.ts`).

### Shared across all three

**Custom fields, comments, attachments, notifications, search.** Custom fields can be added to objects that allow
them. Comments and attachments hang off accounts, contacts, contracts, projects, tasks, cards, deals and campaigns
and follow the access rules of the record they hang off. Notifications are in-app only. Search is full-text over
objects that opt in (`src/platform/custom-fields.ts`, `src/platform/collab/`, `src/platform/search.ts`).

**Audit log.** Every change through the record service writes an append-only audit event: who, when, through which
door, and the before and after values (`src/platform/records.ts`).

**Privacy, retention and alerts.** Data deletion and export requests for a person, retention policies that trim old
high-volume data, and deliverability alerts that warn, and can pause sending, when bounce or complaint rates rise
(`src/ops/privacy.ts`, `src/ops/retention.ts`, `src/ops/alerts.ts`).

**API keys and webhooks.** API keys for the REST API, and outbound webhooks that notify another system when a record
is created, updated, deleted or restored (`src/platform/api-keys.ts`, `src/integrations/webhooks.ts`).

## How the areas connect

### From lead to closed month

| Step | What happens | Where |
| --- | --- | --- |
| Lead | A contact exists, entered by hand, imported, or created by a form or booking | `src/crm/`, `src/marketing/submit.ts` |
| Deal | A deal is opened in a pipeline for the contact's account and moved through stages; quotes are sent | `src/crm/deals.ts`, `src/crm/quotes.ts` |
| Contract | The won deal is converted; the accepted quote's lines become contract lines with revenue schedules | `src/crm/convert.ts`, `src/domain/contracts.ts` |
| Project | The contract's project gets a team and tasks; shared tasks appear in the client portal | `src/domain/contracts.ts`, `src/portal/service.ts` |
| Time | People log time and expenses against the project; each entry carries a cost | `src/domain/time.ts`, `src/domain/expenses.ts` |
| Invoice | Invoices issued from the bank's invoicing are mirrored and linked to the contract | `src/domain/invoices.ts` |
| Bank | Payments received are matched to an invoice or contract by a person | `src/domain/bank.ts` |
| Close | The month's checks and questions are resolved, a person closes it, and the numbers lock | `src/domain/close.ts` |

Revenue comes from the contract schedule, cost from time and expenses, and cash from the bank mirror. The gap between
earned revenue and cash received is unbilled or unpaid work.

### From marketing to attributed revenue

| Step | What happens | Where |
| --- | --- | --- |
| Marketing | A campaign's emails, forms, ads, links and journeys reach people; each interaction is recorded | `src/marketing/` |
| Contact | A form fill, booking or lead-gen sync matches or creates a contact; a visitor's earlier anonymous activity is tied to them | `src/marketing/submit.ts`, `src/marketing/identity.ts` |
| Score | Fit and engagement points accumulate; crossing a threshold changes the contact's score label, which raises a record-changed signal | `src/marketing/scoring.ts` |
| Deal | An automation can react to that signal by creating a task or a deal, or notifying a salesperson; or a person opens the deal | `src/automation/steps.ts` |
| Attribution | The deal's touchpoints share credit under each model; reports show spend, leads, deals, contract revenue and margin by campaign | `src/marketing/attribution.ts`, `src/marketing/reports-revenue.ts` |

Because marketing, CRM and operations share one database, a campaign report can reach all the way to contract revenue
and project margin without an export or a sync.

## What is on by default and what is off until configured

Everything is built and tested. Features that depend on an outside account stay inert until that account and its
settings exist. Local development needs no configuration at all: it runs on a local database, signs in as the seeded
owner, and loads fictional demo data.

| Feature | Default state | What turns it on |
| --- | --- | --- |
| Operations screens, CRM, custom fields, search, audit, in-app notifications | On | Nothing |
| Sign-in in production | Refused until configured | Clerk keys. Without them production serves only the health check (`src/proxy.ts`) |
| Demo data | On locally, never in production | Loaded only when there is no `DATABASE_URL`; `OPS_SEED_DEMO=off` skips it |
| Background jobs in production | Refused until configured | `CRON_SECRET` (`src/platform/jobs/index.ts`) |
| Public routes in production | Refused until configured | The signing secret and the encryption key (`src/public/route.ts`) |
| Attachments in production | Refused until configured | A private Vercel Blob store (`src/platform/collab/blob.ts`) |
| Mailbox and calendar sync | Off ("not configured") | Google or Microsoft OAuth client settings, then each person connects their own mailbox |
| Bank and invoice mirror | Off | A read-only Mercury API token |
| Basecamp mirror | Off | A Basecamp app's client settings |
| Client portal host | Portal answers at `/portal` on the main host | `OPS_PORTAL_HOST` gives it its own host |
| Marketing email sending | Fake provider; nothing can send to a real audience | The provider set to Amazon SES with its keys and a verified sending domain, or a mailbox reconnected with send permission |
| Website tracking | Off (`TrackingSettings.Enabled` false) | Turned on in settings, with the snippet on the website behind its consent banner |
| Forms bot check | Hidden-field fallback | Cloudflare Turnstile keys |
| Lead scoring | A default model with no effect until rules exist | The owner's rules and thresholds |
| Journeys and automations | None exist; every one starts as a draft | A person builds and activates one |
| Text messages | Off (`TextSettings.Enabled` false), fake provider | A Twilio account, sender number, carrier registration, and the setting |
| Ad platforms | Each shows "not configured" and registers no job | That platform's keys, then connecting the ad account |
| Conversion uploads | Dry-run | A person turns uploads on for an ad account |
| AI drafting | Hidden | An Anthropic API key |
| Retention policies | All disabled | The owner enables each with a period |
| Deliverability alerts | Thresholds enabled with defaults | Nothing; they act once there is sending volume |
| Content security policy | Report-only | Renaming the header once sign-in shows no violations (`next.config.ts`) |

As of the last build summary (`docs/build/reports/build-summary.md`), real sending through the email provider, real
texts, real ad connections, the bot check, and Microsoft 365 on a real tenant had not been exercised against live
accounts. They were built and tested against fake providers that follow each provider's documented shapes.

## Glossary

| Term | Meaning |
| --- | --- |
| Account | A company: a client, a prospect, or the firm's own internal account |
| Activity | A call, meeting, email, note or task recorded against CRM records |
| Actor | The user a request acts as. A job's actor is the user who queued it, or the System actor for scheduled work |
| Attribution | Splitting credit for a deal across the touchpoints that preceded it, under a named model |
| Audit event | One append-only row recording a change: actor, channel, action, record, before and after |
| Automation | A trigger plus a graph of steps run by the automation engine. CRM rules, journeys and per-asset actions are all automations |
| Broadcast | One message sent to an audience at one time |
| Campaign | A named marketing effort that groups emails, forms, journeys, links and members |
| Channel | The door a request came through: Screen, MCP, API, Job or Portal |
| Client projection | The fixed list of task fields a client may see, built in one place |
| Close | Finalizing and locking a calendar month. A close item is one check, question or attestation in the checklist |
| Confirmation token | The token returned when an agent prepares a human decision; the same call with the token commits it after the person agrees. It lasts ten minutes |
| Consent event | A recorded opt-in or opt-out for a person and a subscription type |
| Contact | A person at an account. A contact is never a user, even with portal access |
| Context | The object passed to every service call: database handle, actor, channel, request id and the current time |
| Contract | An agreement with a client, made of lines with revenue schedules |
| Cost rate | A person's internal hourly cost on a date, used to cost time |
| Deal | A sales opportunity in a pipeline |
| Dry run | Running a write for real inside a transaction and rolling it back, to show exactly what would change |
| Grant | One permission held by one user, at scope All or Assigned |
| Hook | An object-specific rule that runs inside every write to that object, whichever door it came through |
| Human decision | An action only a person may commit; an agent prepares it and a person confirms |
| Idempotency key | A caller-supplied key that makes a repeated write return the first result instead of writing twice |
| Job | A unit of background work in the database queue. The tick is the once-a-minute pass that runs due jobs |
| Journey | A marketing automation that sends email or texts to people over time |
| Ledger | A high-volume, append-only table (sends, events, consent records) written outside the record service |
| List | A fixed set of contacts |
| Object registry | The single definition of every object, field, type, permission and unique key |
| Period | A calendar month in the books: open, closed, or reopened |
| Pipeline | An ordered set of stages a deal moves through |
| Portal access | A record tying one contact to one project they may see in the client portal |
| Permission group | One of five fixed bundles of permissions (Admin, Sales, Billing, Marketing, Ops) that a person is switched into |
| Preset | An older named starting set of permissions, used by scripts and agents |
| Record service | The one module that reads and writes business tables, applying permissions, validation, audit and hooks |
| Record verbs | Query, get, create, update, upsert, delete and undelete |
| Revenue schedule | The months in which a contract line's revenue is earned |
| Sandbox redirect | Outside production, every outbound message is rewritten to go to a sandbox inbox or number |
| Scope | How far a grant reaches: All records, or only projects the user is assigned to |
| Segment | A set of contacts defined by rules and kept up to date |
| Send | One message to one person, with its status and outcome |
| Send gate | The one function every send passes before it may be delivered |
| Sequence | A series of sales steps sent from a salesperson's own mailbox to one contact |
| Signal | A fact handed to the automation engine (a record changed, a form was submitted) that may match a trigger |
| Site folder | `src/site/`, the only place that names the company running the deployment |
| Snapshot | The per-project figures stored when a month is closed |
| Suppression | A block on sending to an address or number |
| Touchpoint | One recorded marketing interaction by a person, used for attribution |
| Visitor | An anonymous website browser, later tied to a contact if they identify themselves |

## Questions people ask

**Is this one product or three?**
One. Operations, CRM and marketing are modules on one platform, in one database, with one permission system and one
audit log. That is why a campaign report can show contract revenue and margin.

**Can an AI agent do everything a person can?**
An agent can call the same operations, limited to the permissions of the user who connected it. It cannot commit a
human decision on its own: it gets a summary and a confirmation token, and must come back with the token after the
person says yes.

**Which actions are human decisions?**
Among others: approving time, deleting a record, changing a cost rate, granting or revoking a permission, closing or
reopening a month, waiving a close item, giving portal access, importing or merging CRM data, sending to an audience,
activating a journey or sequence, lifting a suppression, exempting a send from the frequency cap, and turning
conversion uploads on. The permission catalog marks them with `human: true` (`src/platform/permissions.ts`).

**Does the system issue invoices or move money?**
No. Invoices are issued from the bank's invoicing and mirrored read-only. The bank integration can only read; a test
fails the build if it gains any other verb, host or path.

**Does a payment create revenue?**
No. Revenue is earned on the contract schedule. A payment only shows that revenue was collected.

**What can a client see in the portal?**
Tasks a staff member has shared on their project, the agreement's name, dates and lines with quantities, and their own
requests. Never prices, hours, cost, assignees or internal notes.

**Can marketing email go out today?**
Not until a sending domain is verified with the email provider, or a mailbox is reconnected with send permission.
Until then the provider is a fake, and outside production every message goes to a sandbox inbox regardless.

**What is the difference between a sequence and a journey?**
A sequence is one-to-one sales outreach from a person's own mailbox. A journey is marketing email or text over time,
run by the automation engine. Marketing sequences were retired; journeys replaced them.

**What happens if someone edits a closed month?**
The database refuses the change. To correct it, post an adjustment in the open month or reopen the period with a
reason, fix it, and close again as the next version.

**Who can see cost and margin?**
Only users holding "View cost and margin". For everyone else those fields are absent or null on screens, in exports,
in tool results and in audit detail, and totals that would reveal them are null.

**Does Practice Ops write to Basecamp, Gmail or the ad platforms?**
It never writes to Basecamp or the bank. It sends email from a connected mailbox only when that mailbox was connected
with send permission, writes calendar events for bookings, and uploads conversions to an ad platform only after a
person turns uploads on.

**Is real client data in the code?**
Company-specific data lives only in `src/site/`. The anonymized client edition replaces that folder and is scanned
for names before it ships (see `02-architecture.md`).
