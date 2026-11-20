# 05 CRM

The CRM is the part of Practice Ops that tracks who the firm knows, what it is trying to sell them, and what was said along the way. It shares its records with operations and marketing: the account a deal belongs to is the same account a contract bills, and the contact a deal names is the same contact a marketing email goes to.

This chapter describes each part of the CRM as purpose, records, process, rules, and where it appears on screen and in the MCP server (the tool interface AI agents use, served at `/mcp`). The service code is in `src/crm/`, the mailbox integration in `src/integrations/mailbox/`, the screens in `src/app/(app)/crm/` and `src/components/crm/`, and the agent tools in `src/mcp/crm-tools.ts`. The original design intent is in `docs/build/contract/phase-1.md`; where that document and the code differ, this chapter follows the code.

## Terms used in this chapter

| Term | Meaning |
|---|---|
| Account | A company. Called "Companies" in the CRM navigation. |
| Contact | A person. There is no separate lead record: a lead is a contact whose lifecycle stage is Lead. |
| Deal | One sales opportunity, in one pipeline, at one stage. |
| Pipeline | An ordered set of stages a deal moves through. |
| Stage | One step of a pipeline. Each stage belongs to a stage group: Open, Won or Lost. |
| Deal line | A priced line on a deal: what is being sold, in what unit, at what price. |
| Quote | A numbered, frozen copy of priced lines that can be sent to the buyer and accepted. |
| Activity | A call, meeting, email, note or task. |
| Timeline | The newest-first feed of activities and other events on a contact, account or deal. |
| Record service | The single code path every read and write goes through (`src/platform/records.ts`). It enforces permissions, row scope, validation, hooks and the audit log. |
| Row scope | The rule that limits which rows of an object a user can see, beyond holding the read permission. |
| Money and quantity units | Money is stored as integer cents. Quantity is stored in hundredths (1.5 is stored as 150). |

## How the CRM is laid out

| Screen | Address | What it shows |
|---|---|---|
| Pipeline | `/crm/pipeline` | The deal board. `/crm` redirects here (`src/app/(app)/crm/page.tsx`). |
| Companies | `/accounts`, `/accounts/<id>` | Account list and company page. |
| Contacts | `/crm/lists/Contact`, `/crm/contacts/<id>` | Contact list and contact page. |
| Deals | `/crm/lists/Deal`, `/crm/deals/<id>` | Deal list and deal page. |
| Activities | `/crm/lists/Activity` | Activity list. |
| Forecast | `/crm/forecast` | Forecast by owner and month. |
| Convert | `/crm/deals/<id>/convert` | Preview and confirm a deal-to-contract conversion. |
| Quote print view | `/crm/quotes/<id>/print` | A print-styled quote. |
| Settings, CRM tab | `/settings?tab=crm` | Pipelines and stages, the service catalog, CSV import, the previous-CRM import, and mailbox connections. |

The tabs are defined in `src/components/crm/tabs.tsx` and shown to anyone holding `crm.view` (`src/app/(app)/crm/layout.tsx`).

Every screen action and every MCP tool calls the same service functions, so the rules below apply equally to a person clicking and an agent calling a tool.

## Accounts

**Purpose.** An account is a company the firm deals with: a client, a prospect, a partner, or the firm itself.

**Records.** `Account` is defined in `src/platform/objects.ts`.

| Field | Notes |
|---|---|
| Name | Unique across live accounts. |
| Type | Client, Prospect, Partner or Internal. Default Client. |
| Status | Active or Inactive. |
| Industry | Picklist. |
| Website, Phone | |
| Billing address | Street, city, state, postal code, country. |
| ParentId | Parent account, for a parent and child company tree. |
| ReferredByContactId | The contact who referred this company. |
| Domain | Email and web domain, lower-cased, without `www.`. |
| ImportKey | The record's identifier in an outside system. Unique. |
| MergedIntoId | Set by the system on a record that was merged into another. |
| Custom | Custom field values. |

**Rules.**

- Accounts are shared. Anyone with `crm.view` sees every account; there is no per-owner row scope. `OwnerId` is a label for who looks after the account.
- Writing needs `crm.manage`.
- The Domain is normalized on save (scheme, `www.` and path removed). When an account has a Website and no Domain, the Domain is taken from the Website, unless the Website is on a shared host such as a social network or a site builder (`src/crm/hooks.ts`). The Domain is what duplicate detection matches on.

**Company page.** The company page shows a summary (project and contract counts, the first project and its start date, "client since", open and won deal counts), the people who work there, people related in another way, referrals, parent and child companies, and the timeline. The data comes from `accountSummary` and `accountPeople` in `src/crm/relations.ts`. Counts the user may not see (projects, contracts) are left out, not shown as zero.

## Contacts

**Purpose.** A contact is a person. A contact usually belongs to one account (where they work) but does not have to.

**Records.** `Contact` is defined in `src/platform/objects.ts`.

| Field | Notes |
|---|---|
| FirstName, LastName | LastName is required. |
| AccountId | The company the person works at. Optional. |
| Title, Department, Email, Phone, MobilePhone | Email is lower-cased on save. |
| PreferredContactMethod | Email, Phone or Text. |
| LifecycleStage | Subscriber, Lead, Qualified, Opportunity, Customer or Former customer. Default Lead. |
| Source | Picklist. Seeded with Referral, Website, Event, Outbound, Partner, LinkedIn, Other. |
| TimeZone, LinkedInUrl, Description | |
| ReferredByContactId | The contact who referred this one. |
| ImportKey, MergedIntoId, Custom | As for accounts. |
| Marketing fields | Engagement, score, first and latest touch, and text number fields are computed by marketing. See chapters 06 and 07. |

**Rules.** Contacts are shared like accounts: `crm.view` to read, `crm.manage` to write, no per-owner row scope. The CRM does not change LifecycleStage by itself when a deal is opened or won; it is set by hand, by import, or by a bulk update. The only automatic assignment was a one-time step when the CRM was introduced, which set contacts with no stage to Customer when their account had a live contract and to Lead otherwise (`src/crm/grants.ts`).

**Relationships beyond the employer.** A contact can be related to a company they do not work at through an `AccountContactRelation` row with a role: Employee, Former employee, Owner, Board member, Advisor, Consultant, Referral source, Partner, Vendor or Other. There is one relationship per account and contact pair; naming the pair again changes the role. A contact who already works at the account is refused, because the employer link already says so. A contact cannot be their own referrer. These rules are in `src/crm/relations.ts`.

**Contact page.** `/crm/contacts/<id>` shows contact details, related companies, referrals, the deals that name the contact (as primary contact or as a deal contact), lists and campaigns, sequence enrolments, and the timeline. Users without `crm.viewAll` only see the deals inside their own row scope (`src/components/crm/record-logic.ts`).

## Pipelines and stages

**Purpose.** A pipeline describes the firm's sales process as ordered stages. A stage carries the facts that drive forecasting and discipline: how likely a deal at that stage is to close, which forecast bucket it falls in, and which fields must be filled before a deal may enter it.

**Records.** `Pipeline` and `PipelineStage` in `src/crm/objects.ts`.

| Stage field | Notes |
|---|---|
| Name | Unique within its pipeline. |
| SortOrder | Position on the board. |
| Probability | Win probability in percent, 0 to 100. |
| StageGroup | Open, Won or Lost. |
| ForecastCategory | Pipeline, Best case, Commit, Closed or Omitted. |
| RequiredFields | A list of Deal field names (custom fields as `Custom.X`) that must be filled to enter the stage. |
| IsActive | Inactive stages are hidden from the board. |

**The default pipeline.** On first start the system creates a pipeline named "Sales" and marks it the default, but only when no pipeline exists (`src/crm/grants.ts`). The step is guarded by a setting so it runs once, even if an owner later deletes the pipeline on purpose.

| Stage | Probability | Group | Forecast category | Required to enter |
|---|---|---|---|---|
| Qualification | 10 | Open | Pipeline | |
| Discovery | 25 | Open | Pipeline | |
| Proposal | 50 | Open | Best case | Amount, PrimaryContactId |
| Negotiation | 75 | Open | Commit | Amount, PrimaryContactId |
| Won | 100 | Won | Closed | Amount, CloseDate (built in) |
| Lost | 0 | Lost | Omitted | LostReason (built in) |

The same setup step seeds the picklists for deal and contact Source, deal LostReason (Price, Timing, No decision, Competitor, Not a fit, Other) and activity Outcome (Connected, Left voicemail, No answer, Meeting booked, Not interested), each only when the list is empty.

**Rules.**

- Creating, changing or deleting pipelines and stages needs `crm.configure`.
- A pipeline needs at least one stage. Making a pipeline the default clears the flag on the others (`createPipeline` in `src/crm/deals.ts`).
- A stage's RequiredFields must name real Deal fields; an unknown name is refused when the stage is saved.
- A stage that still holds deals cannot be deleted. The error says how many deals to move first.
- When no pipeline is named, summaries and the board use the default pipeline, else the first active one.

**Screen and tools.** Settings, CRM tab (`src/app/(app)/settings/crm-pipelines.tsx`). MCP tool `create_pipeline`. Stages are edited through the generic record tools (`update_record` on `PipelineStage`).

## Deals

**Purpose.** A deal is one thing the firm is trying to sell to one account or person.

**Records.** `Deal` in `src/crm/objects.ts`.

| Field | Notes |
|---|---|
| Name | |
| AccountId, PrimaryContactId | A deal needs at least one of the two. |
| PipelineId, StageId | Both required. The stage must belong to the pipeline. |
| Amount | Cents. Visible only with `money.viewRevenue`. Entered by hand; it is not calculated from the deal lines. |
| CloseDate | Expected close. Optional while open; required to enter a Won stage. |
| Probability | Computed from the stage. |
| ForecastCategory | From the stage by default; can be set by hand on an open deal. |
| Status | Computed: Open, Won or Lost, equal to the stage group. |
| StageEnteredAt, ClosedDate | Computed. ClosedDate is the day the deal entered a Won or Lost stage. |
| Source, LostReason | Picklists. |
| NextStep, Description | |
| ConvertedContractId | Set by the system when the deal is converted to a contract. |
| OwnerId | The seller. Defaults to whoever created the deal. |
| ImportKey, Custom | |

`DealStageHistory` is an append-only ledger: one row each time a deal is created or changes stage, holding the from and to stages, who made the change, when, how many minutes the deal spent in the previous stage, and the amount and forecast category at that moment.

### Moving a deal

A deal moves when its StageId changes. The Deal hook in `src/crm/deals.ts` runs on every save and applies these rules in order.

1. A deal that has been converted to a contract cannot leave its Won stage. The change is refused with a conflict error.
2. A deal must have an account or a primary contact.
3. The stage must exist and belong to the deal's pipeline.
4. To enter a stage, every required field must be filled: the stage's RequiredFields plus the built-in ones (Amount and CloseDate for a Won stage, LostReason for a Lost stage). The error lists the missing fields in `details.missing` so the caller can supply them in the same change.
5. On a save that does not change the stage, the only refusal is clearing a required field that was filled. This means a stage whose requirements were tightened later does not lock the deals already in it.
6. On a stage change the system sets Probability from the stage, Status from the stage group, StageEnteredAt to now, and ClosedDate to today for Won or Lost (or clears it for Open).
7. Forecast category: Won forces Closed, Lost forces Omitted. On an open deal a category the caller set in the same change is kept, except Closed, which is refused because the deal is still open. Otherwise a stage change brings the stage's category.
8. After the save, a stage-history row is appended.

`moveDeal` accepts extra field values alongside the stage, so one call can both move the deal and fill what the new stage requires.

**Screens.**

- The pipeline board (`src/app/(app)/crm/pipeline/`) shows one column per active stage with the count, total amount and weighted amount (amount times stage probability). It shows every open deal, plus won and lost deals closed in the last 90 days. Dragging a card to another column moves the deal; if the stage needs fields the deal lacks, the board opens a small form for exactly those fields and retries. A pipeline picker appears when there is more than one pipeline. Amounts are hidden without `money.viewRevenue`.
- Clicking a card opens the deal side panel, built in one call by `dealPanel` in `src/crm/deals.ts`: the deal, its lines and total, quotes, account, contacts with role, email and phone, open tasks soonest first, and the latest 10 timeline items.
- The deal page (`/crm/deals/<id>`) shows properties, contacts, lines, quotes, comments and the full timeline. A Won deal shows "Convert to contract", or "Open contract" once converted.
- "New deal" on the board asks for a name, account or primary contact, stage (open stages only), expected close and, for users who see revenue, an amount (`src/components/crm/new-record.tsx`).

**MCP tools.** `move_deal`, `pipeline_summary`, `deal_related`, and the generic `create_record`, `update_record`, `get_record` and `query_records` on `Deal`.

## Deal contacts and deal lines

**Deal contacts.** A `DealContact` row puts a contact on a deal with a role: Decision maker, Champion, Billing, Influencer or Other. There is one row per deal and contact; adding the same contact again updates the role. The primary contact is a field on the deal itself and need not also be a deal contact. MCP tool: `add_deal_contact`.

**Deal lines.** A `DealLineItem` describes one thing being sold.

| Field | Notes |
|---|---|
| ProductId | Optional link to a catalog product. |
| Name | Required, or taken from the product. |
| Unit | Must be one of the active contract line units (for example Hour, Day, Month, Fixed, Each), so deals, quotes and contracts share one list of units. |
| Quantity | Hundredths. |
| UnitPrice, TotalPrice | Cents. TotalPrice is computed as quantity times unit price. |
| StartDate, EndDate | Optional. End may not be before start. |
| RevenueSchedule | Even over term, On set dates or As delivered. The same values a contract line uses, so conversion is a straight copy. |
| LineNumber | Computed, in order of creation. |

**The service catalog.** A `Product` is a reusable line template: name, code, unit, default unit price, revenue schedule and an active flag. Choosing a product on a line fills the name, unit, price and schedule; anything passed explicitly overrides it. Inactive products cannot be used. Products are managed in Settings, CRM tab, by users with `crm.configure` (`src/app/(app)/settings/crm-catalog.tsx`).

**Rules** (`src/crm/quotes.ts`).

- Adding a line or a contact needs write access to the parent deal: `crm.manageDeals` and, for someone else's deal, `crm.editOthers`.
- Setting a price needs `money.viewRevenue`. A user who cannot see revenue cannot add priced lines.
- A line needs a name, a unit and a unit price, from the input or from the product.

MCP tool: `add_deal_line`.

## Quotes

**Purpose.** A quote is the offer put in front of the buyer. A deal can have several quotes over time, but only one can be accepted, and the accepted quote decides what goes on the contract.

**Records.** `Quote` (numbered automatically as `Q-0001`, `Q-0002` and so on) and `QuoteLineItem`, which has the same fields as a deal line.

| Quote field | Notes |
|---|---|
| QuoteNumber | Assigned by the system. |
| DealId | The deal it belongs to. Cannot change. |
| Status | Draft, Sent, Accepted, Declined or Expired. |
| ExpiresOn | Optional date. |
| TotalAmount | Computed: the sum of line totals. |
| AcceptedDate | Set to today when the quote becomes Accepted. |
| Terms | Free text. |

**Process.**

1. Create a Draft quote on a deal, optionally copying the deal's lines.
2. Add or adjust lines while it is Draft. The total is recomputed after each line.
3. Mark it Sent when it goes to the buyer.
4. Mark it Accepted, Declined or Expired.

**Status rules.**

| From | May become |
|---|---|
| Draft | Sent, Accepted |
| Sent | Accepted, Declined, Expired |
| Accepted, Declined, Expired | Nothing. These are final. |

- Only a Draft quote accepts line changes. To revise a sent quote, create a new one.
- Only one quote per deal can be Accepted.
- Marking a quote Sent only records the status. The system does not email the quote. Expired is also set by hand; nothing expires a quote automatically on its ExpiresOn date.
- Copying priced lines needs `money.viewRevenue`.

**Screen and tools.** The Quotes section of the deal page, with status buttons, and the print view at `/crm/quotes/<id>/print`, which is styled for the browser's "Save as PDF". No PDF library is used. MCP tools: `create_quote`, `add_quote_line`, `set_quote_status`.

## Converting a won deal to a contract

**Purpose.** Conversion is the handoff from sales to delivery. It turns what was sold into the contract and project that operations works from (chapter 04), without retyping.

**What must be true first** (`src/crm/convert.ts`).

- The deal's Status is Won.
- The deal has an account. A contract always belongs to an account.
- There are lines to copy: the Accepted quote's lines if the deal has an Accepted quote, otherwise the deal's own lines.
- The caller holds `crm.manageDeals`, `contracts.manage` and `projects.manage`, and can see line prices (`money.viewRevenue`).

**Exactly what is created.**

| Record | Values |
|---|---|
| One `Contract` | Account from the deal. Name from the deal name unless overridden. Status Active. StartDate is the date given, else the earliest line start date, else the deal's CloseDate. EndDate is the latest line end date, if any. BillingModel is the one given, else inferred from the line units: all Hour or Day is "Time and materials", all Fixed is "Fixed fee", all Month is "Retainer", anything else is "Mixed". `OriginatingDealId` points back to the deal. |
| One `Project` | Created with the contract, with the same name, Status Active, and planned start and end dates equal to the contract's (`createContract` in `src/domain/contracts.ts`). |
| One `ContractLineItem` per source line | Name, unit, quantity, unit price, revenue schedule, start and end dates copied from the source line. |
| A link on the deal | `Deal.ConvertedContractId` is set to the new contract. |

Nothing else is created: no invoice, no tasks, no team members. The catalog product link on a line is not carried onto the contract line.

**Rules.**

- Conversion runs in one database transaction that first takes a row lock on the deal, so two people converting the same deal at the same moment cannot create two contracts.
- It is idempotent. Converting a deal that already has a contract returns that contract and creates nothing.
- After conversion the deal stays in its Won stage. To change what was sold, change the contract.
- The preview (`previewConversion`) writes nothing. It returns a one-sentence summary, the lines that would be copied, and warnings: not Won, no account, no lines, missing permissions, already converted, or lines with an "Even over term" schedule and no end date (their revenue would fall entirely in the contract's start month unless the contract gets an end date).

**Screen and tool.** The convert page shows the preview, the warnings and a start date field before the confirm button. The MCP tool `convert_deal_to_contract` is a "human" tool: the agent prepares the action, the preview is shown, and a person must confirm before anything is written.

## Activities and tasks

**Purpose.** Activities are the record of contact with a person or company: what happened, when, and with whom.

**Records.** `Activity` and `ActivityLink` in `src/crm/objects.ts`.

| Activity field | Notes |
|---|---|
| Type | Call, Meeting, Email, Note or Task. Cannot change after creation. |
| Name | The subject. |
| Status | Open, Completed or Cancelled. |
| DueDate, StartAt, EndAt | |
| CompletedAt | Computed: set when Status becomes Completed, cleared otherwise. |
| Outcome | Picklist. |
| Direction | Inbound or Outbound (email). |
| Body, Snippet, FromAddress, Participants | Text content. For captured email these hold third-party content. |
| Source | Computed: Manual, Mailbox, Import or Agent. Defaults to Manual. |
| Mailbox fields | The connection it came from and the provider's message, thread and Message-ID identifiers. |
| OwnerId | The user it belongs to. |

An `ActivityLink` ties one activity to one Contact, Account or Deal. An activity can have many links.

**Process** (`src/crm/activity.ts`).

- Logging an activity needs `crm.manage` and at least one link. A task defaults to Open; everything else defaults to Completed.
- Linking a contact also links that contact's account, so the activity appears on the company page without extra work.
- A caller can only link an activity to records they can read.
- Completing a task sets Status to Completed, with an optional outcome.

**Tasks.** A task is an activity of type Task. "My tasks" returns the caller's own open tasks, filtered by due window (overdue, today, within 7 days, or all), soonest first, with undated tasks last. These CRM tasks are separate from project tasks in operations.

**Making an activity private.** The person an activity belongs to can mark it private. The subject becomes "Private" and the snippet, body, sender and participants are erased; the dates and links stay, so the timeline still shows that contact happened. If the activity came from a mailbox, its thread is added to that mailbox's excluded threads so later messages in the thread are never stored. Nobody else can do this, including an owner.

**Screen and tools.** Each record page has a "Log activity" form and the timeline; the Activities tab lists all activities. MCP tools: `log_activity`, `complete_task`, `my_tasks`.

## The timeline

**Purpose.** One feed per contact, account or deal, so anyone opening the record sees the history in order.

**What it contains** (`src/crm/timeline.ts`).

- Activities linked to the record that are inside the caller's row scope.
- For an account, also activities linked to its contacts and its deals.
- For a deal, its stage changes.
- Items from other modules that register a timeline source: marketing sends, form submissions, website visits, bookings, text messages and automation runs. Each source applies its own permission check and returns nothing when the caller may not see it.

**Rules.** Newest first. An activity is placed at its StartAt, else CompletedAt, else creation time. Pages hold up to 100 items and use a cursor. The feed can be narrowed to one activity type (only emails, for example), which also leaves out stage changes and other modules' items; the record pages offer this as filter buttons. Fields the caller may not see are removed from each item.

**MCP tool.** `timeline`.

## Email and calendar capture

**Purpose.** A user connects their own mailbox so that email and meetings with known contacts appear on the timeline automatically, instead of being logged by hand.

**Availability.** The feature is off until a deployment is given OAuth credentials for a provider. With none set, the connect route answers 503 and the scheduled sync does nothing (`src/integrations/mailbox/config.ts`). Google needs `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET`; Microsoft 365 needs `MICROSOFT_OAUTH_CLIENT_ID` and `MICROSOFT_OAUTH_CLIENT_SECRET`; both need `OPS_BASE_URL` and, in production, the signing secret and encryption key.

| Capability | Google | Microsoft 365 |
|---|---|---|
| Read mail | Yes, all mail except chats, spam, trash and drafts | Yes, the inbox folder only |
| Read calendar | Yes, the primary calendar | Not built |
| Send mail | Yes | Yes |
| Create calendar events (bookings) | Yes | Not built |

**Records.** `MailboxConnection`: the user, provider, email address, status (Connected, Needs attention, Disconnected), the encrypted tokens, the scopes the provider granted, sync switches for mail and calendar, the "store message bodies" switch, excluded domains, excluded threads, sync cursors, last sync time and last error, and a daily send cap (default 200) for sequences. A connection is visible only to the user who owns it. One mailbox can be connected by one user only.

### Connecting

1. The user needs `crm.connectMailbox` and starts from Settings, CRM tab.
2. The app redirects to the provider's consent screen. The redirect address is built from the configured base URL, never from request headers.
3. On return, the app checks a signed state value (valid for 10 minutes) to confirm the same user started the flow, exchanges the code for tokens, encrypts them and stores the connection.
4. If the user's address is on a company domain, that domain is added to the connection's excluded domains, so internal mail between colleagues is not captured. Public mail domains (such as gmail.com or outlook.com) are not pre-filled.

A connection made without the send permission keeps syncing as read-only. "Reconnect" asks for consent again; the old sign-in is kept unless the new one is for the same mailbox and includes the permission the reconnect was for (`src/integrations/mailbox/index.ts`).

### What is read

A scheduled job runs every 10 minutes and queues one sync per connected mailbox, running as that mailbox's user (`src/integrations/mailbox/jobs.ts`). Each run is budgeted to about 200 items or 12 seconds and saves its position; a run that stops with work left queues a follow-up a minute later. The first sync reaches back 90 days.

For mail, the sync lists message metadata only: sender, recipients, subject, date, Message-ID, reply headers and the provider's short snippet. The message body is fetched only for a message that will be stored, and only when the user has switched on "store message bodies" for that connection. That switch is off by default.

For calendar (Google only), the sync reads events on the primary calendar: title, start, end, organizer, attendees, visibility and status.

### How a message attaches to records

A message or event is stored only when at least one participant, other than the mailbox owner, has an address that exactly equals the Email of a live contact and is not on an excluded domain (`src/integrations/mailbox/sync.ts`). Everything else is skipped and never written.

A stored item becomes an Activity of type Email (or Meeting), owned by the mailbox's user, with Source Mailbox, and is linked to:

- each matched contact,
- each matched contact's account,
- each open deal where a matched contact is the primary contact or a deal contact.

Direction is Outbound when the sender is the mailbox owner, otherwise Inbound.

Duplicates are prevented two ways. The same message is never stored twice from one mailbox. And if two users' mailboxes both hold the same message (same Message-ID, or the same calendar event identifier), only the first is stored; the check is serialized with a database lock so two simultaneous syncs cannot both insert.

Calendar events are kept current: a cancelled event sets the activity to Cancelled, a moved event updates its times, a meeting that has ended becomes Completed.

### Privacy limits

| Limit | Detail |
|---|---|
| Matched contacts only | Mail with nobody the CRM knows is never stored. |
| Excluded domains | Mail whose only matches are on an excluded domain is not stored. The owner edits the list in Settings. |
| Excluded threads | Marking an activity private excludes its whole thread from future sync. |
| Bodies off by default | Without the switch, only subject, sender, participants, date and a snippet of up to 300 characters are stored. With it, the plain-text body is stored, cut to 20,000 characters or 100 KB. |
| Private calendar events | Events marked private or confidential are never stored. If a stored event later turns private, its title and participants stop updating. |
| Row scope | A captured activity belongs to the mailbox owner. Other users see it only if they hold `crm.viewAll`. |
| Audit log | Mailbox-derived content (subject, snippet, body, sender, participants, reply headers) is never written to the audit log. |
| Tokens | Stored only as ciphertext in a field marked secret, never returned, logged or audited. |
| Third-party text is data | Captured text is stored and displayed as text. It is never interpreted, and the MCP tool descriptions tell agents to treat it as data, never as instructions. |

**Disconnecting.** The owner of the connection can disconnect it. The app asks Google to revoke the grant (Microsoft has no endpoint for this), erases the stored tokens and sets the status to Disconnected. Activities already captured stay.

**When sign-in fails.** If the provider rejects the saved sign-in, the connection is set to "Needs attention" with a message asking the user to reconnect, and sync stops for that mailbox. A provider outage leaves the status alone, records the error and tries again at the next scheduled run.

### Sending

A connected mailbox with the send permission can send email as the user. This is used by sales sequences, which send plain-text email from the enrolling user's own mailbox, capped per mailbox per day (chapter 06). The send code is in `src/integrations/mailbox/send.ts`. Gmail messages are sent to one recipient with no Cc or Bcc.

There is no "compose an email" button on a CRM record. A one-off email written in the user's mail program appears on the timeline through capture, or can be logged by hand as an Email activity.

Calendar writing (creating and cancelling events with attendees) exists for booking pages and is described in chapter 07 (`src/integrations/mailbox/calendar.ts`).

**Screen.** Settings, CRM tab, "Mailbox and calendar" (`src/app/(app)/settings/mailbox.tsx`). There are no MCP tools for connecting or configuring a mailbox; captured activities are read through `timeline` and `query_records`.

## Duplicates and merge

**Purpose.** Keep one record per real company and per real person.

**Finding duplicates** (`findDuplicates` in `src/crm/data.ts`). Given field values, it returns likely matches among live records, best first, each with a reason and a score.

| Object | Exact rule (score 1) | Fuzzy rule |
|---|---|---|
| Contact | Same email address | Similar name, and either the same account or the same email domain |
| Account | Same domain (from Domain or Website) | Similar name |

Name similarity uses the Jaro-Winkler measure with a threshold of 0.88, after normalizing: lower case, accents and punctuation removed, a leading "the" and trailing company suffixes (Inc, LLC, Ltd and so on) dropped. A fuzzy match is a hint for a person to judge, never proof.

**Merging** (`mergeRecords`). A merge keeps one record (the survivor) and removes the other (the victim).

1. Every record that points at the victim is re-pointed to the survivor through the record service, so validation, hooks and month-end locks all apply. This covers lookups (a deal's account, a contract's account, a contact's account) and typed links (activity links, comments, attachments).
2. Where the survivor already has the same link (for example both are contacts on the same deal), the victim's duplicate link is removed instead.
3. For each field named in `take`, the survivor receives the victim's value. By default the survivor keeps its own.
4. The victim gets `MergedIntoId` set to the survivor and is soft-deleted.
5. One Merge row is written to the audit log with both Ids and the counts of what moved.

**Rules.** Only contacts and accounts can be merged. It needs `crm.merge` and `crm.manage`. If any child record refuses to move, the whole merge rolls back and the error names the record. A merge cannot be undone. An import that later names the victim's ImportKey resolves to the survivor.

**Tools.** `find_duplicates` (read) and `merge_records` (human tool: the prepare step runs the real merge and rolls it back, so the confirmation shows exactly what will move).

## Import

### CSV import

**Purpose.** Bring contacts, accounts or deals in from a spreadsheet.

**Process** (`importCsv` in `src/crm/data.ts`).

1. Upload a CSV with a header row and map each column to a field (custom fields as `Custom.<ApiName>`).
2. Choose what to do with duplicates: skip, update or create.
3. Run a dry run. It performs the whole import inside a transaction and rolls it back, so the report (rows created, updated, skipped, every row error, every duplicate found) is exactly what applying would do.
4. Apply.

**Rules.**

- At most 2,000 rows and 2 MB per file. The import is one transaction.
- Needs `crm.import` plus write permission on the object.
- A bad row is reported and skipped; the other rows still import.
- Numbers are read as people write them: money in dollars with optional `$`, commas and parentheses for negatives (stored as cents); dates as `YYYY-MM-DD` or `M/D/YYYY`; lookups by Id or by name.
- Cells are data. Text starting with `=`, `+`, `-` or `@` is kept as text and never evaluated.
- A row whose ImportKey matches an existing record is never created twice, whatever the duplicate setting.
- An exact match (email, domain or ImportKey) may update the existing record when "update" is chosen. A fuzzy name match never overwrites a record: the row is skipped and reported.
- Activities cannot be imported from CSV.
- One Import row is written to the audit log with the counts.

**Screen and tool.** Settings, CRM tab (`src/app/(app)/settings/crm-import.tsx`), posting to `/api/crm/import`. MCP tool `import_csv` (human tool; its prepare step is the dry run).

### One-time import from a previous CRM

**Purpose.** Move the firm's history out of the CRM it used before. The importer reads that product's CSV export format; the code and file names refer to it as Twenty (`src/crm/import-twenty.ts`, `src/crm/twenty-upload.ts`).

**What it brings.** Companies become accounts, people become contacts, opportunities become deals in the "Sales" pipeline (stage names mapped to the default stages), and notes and tasks become activities linked to the records they were attached to.

**Rules.**

- Every imported record carries an ImportKey naming its source row, so running the import again updates and never duplicates. If a record was merged since, the key follows the merge to the survivor.
- Matching order: ImportKey, then exact domain (accounts) or exact email (contacts), then exact account name, then the same person's name within the same account.
- A deal that already exists keeps its stage, pipeline and forecast category. The source's stage is used only when the deal is first created.
- Stage requirements are enforced as for any deal. The one default applied is LostReason "Other" on a deal created in a Lost stage, because the source has no lost reason; these are listed in the report.
- The source's built-in sample rows are skipped.
- Amounts must be in US dollars.
- The report lists, per object, rows read, created, updated, matched and skipped, plus row errors, unresolved references and truncated values.

**Process on screen.** Upload the export files (at most 5 MB in total; the company and person files are required) and run a check, which is a dry run. Applying requires the same files byte for byte (the server compares a digest) and, if the check found row errors, an explicit tick to import the rest anyway. It needs `crm.import`.

## Saved views, lists and query

**Purpose.** A list screen shows records of one kind with filters, columns and sorting. A saved view stores that setup under a name.

**Records.** `SavedView`: the object (Contact, Account, Deal, Activity or Product), view type (List or Board), filters, columns, sort, an optional group-by field, and visibility (Private or Shared).

**Rules** (`src/crm/views.ts`).

- A user sees their own views plus shared ones. Another user's private view does not exist as far as anyone else can tell.
- Changing or deleting someone else's shared view needs `crm.configure`.
- A view is run as the person running it. Their row scope and field visibility apply, so a shared view of deals shows each user only the deals and columns that user may see.
- Filters use the operators eq, ne, gt, gte, lt, lte, in, contains, isNull and notNull. Field names and values are checked when the view is saved by running it for one row.
- A Board view must group by a picklist field or by stage; running it also returns a count per group. The list screens save List views; Board views can be saved through the MCP tool.

**Export.** A saved view can be downloaded as CSV with `crm.export`. An export holds at most 10,000 rows; a larger view must be narrowed first. Cells that a spreadsheet would run as a formula are prefixed with an apostrophe. Each export is recorded in the audit log.

**Query.** Agents and integrations can also query any CRM object directly with the generic `query_records` tool, using the same filter operators, with the same permission and row-scope checks.

**Default columns.** A list with no saved view and no columns chosen shows these (`DEFAULT_COLUMNS` in `src/app/(app)/crm/lists/logic.ts`). Any column can be added or removed, and the choice saved as a view.

| List | Default columns |
| --- | --- |
| Companies | Name, Type, Industry, Phone, Website, Billing city, Billing state, Owner, Annual revenue, Status |
| Contacts | Name, Company, Title, Email, Phone, Mobile, Owner, Lifecycle stage, Last engaged |
| Deals | Name, Company, Amount, Close date, Stage, Probability, Forecast category, Type, Owner, Next step |

**Standard fields.** Accounts, contacts and deals carry the fields a team moving from Salesforce expects, under the same names where one exists: shipping and mailing addresses, annual revenue, employees, rating, ownership, account source, salutation, reports-to, birthdate, assistant, do-not-call, deal type, primary campaign and expected revenue. The field tables are in the data model chapter. Fax, SIC code, ticker symbol and "other" phone and address are left out; add them as custom fields if a firm needs them. Salesforce's email opt-out has no field here because consent is held per subscription type (see the email chapter).

**Screen and tools.** `/crm/lists/<object>` (`src/app/(app)/crm/lists/`). The list state (view, filters, columns, sort) is kept in the page address, so a list can be bookmarked or shared as a link. MCP tools: `list_views`, `run_view`, `save_view`.

## Search

Search covers the name and main text fields of each searchable object: for accounts the name, website, domain and description; for contacts the name, email, title and description; for deals the name and description; for activities the subject (`src/platform/search.ts`). It matches word prefixes, skips objects the caller cannot read, applies the same row scope as a query, and returns the best matches first. The MCP tool is `search`; agents are told to use it to find a record's Id before calling a tool that needs one.

## Custom fields

Accounts, contacts and deals accept custom fields. A custom field has an API name, a label and a kind: Text, LongText, Integer, Currency, Date, Boolean, Picklist, Email, Url or Phone. There is no lookup kind, so a custom field never points at another record. Values are stored together in the record's `Custom` field and addressed as `Custom.<ApiName>` wherever a field name is accepted: view filters, columns and sorting, CSV import mappings, merge choices and stage RequiredFields (`src/platform/custom-fields.ts`).

Defining a custom field needs `admin.manageSettings`. The API name and kind are fixed once created. MCP tools: `list_custom_fields`, `define_custom_field`, `update_custom_field`.

## Bulk update

**Purpose.** Set the same value on many records at once, for example reassigning the owner of a set of deals.

**Rules** (`bulkUpdate` in `src/crm/views.ts`).

- At most 500 records per call, on Contact, Account, Deal, Activity or Product.
- Each record is updated through the record service, so permissions, owner rules, stage rules and validation apply to every row.
- All or nothing. If any record fails, nothing is changed and the errors are reported per record.
- A dry run does exactly the same work and rolls back, so its report is the real one.
- System fields cannot be changed in bulk, except OwnerId.

**Screen and tool.** On a list screen, select rows, pick one field and a value, preview, then apply. MCP tool `bulk_update` (human tool; the prepare step is the dry run).

## Forecast and pipeline summary

**Pipeline summary** (`pipelineSummary` in `src/crm/deals.ts`). For one pipeline: per stage, the number of deals, the total amount and the weighted amount (amount times probability, rounded per deal). Open deals always count; won and lost deals count only when closed within a window, 90 days by default. It can be narrowed to one owner. Amounts are null for a caller without `money.viewRevenue`. This is what the board's column headers show. MCP tool: `pipeline_summary`.

**Forecast** (`src/crm/forecast.ts`). For a date range: one row per owner and calendar month of expected close, with the deal amounts split into Pipeline, Best case, Commit and Closed columns by each deal's forecast category, plus a weighted total and a deal count. Deals in the Omitted category add to no column. Deals with no close date are not lost: they come back as one extra row per owner labelled "No close date". The forecast needs `money.viewRevenue` and covers only the deals the caller can see. The screen defaults to the current calendar quarter. MCP tool: `forecast`.

Reports beyond these two are part of marketing reporting (chapter 07).

## Permissions and record-level scope

Permissions are granted per user, usually by switching the person into the Sales group; creating and editing accounts, contacts and deals are separate switches inside it (see "Users, permissions and grants" in the operations chapter). Presets tick a starting set (`src/platform/permissions.ts`).

| Permission | Allows |
|---|---|
| `crm.view` | See accounts, contacts and CRM records. |
| `crm.viewAll` | See everyone's deals, activities and quotes. |
| `crm.editOthers` | Change other people's deals, activities and quotes. |
| `crm.manage` | Create and change accounts, contacts and activities. |
| `crm.manageDeals` | Create and change deals and quotes. |
| `crm.configure` | Pipelines, stages, the service catalog, other people's shared views. |
| `crm.import` | Import CRM data. A person must confirm. |
| `crm.export` | Export lists. |
| `crm.merge` | Merge duplicates. A person must confirm. |
| `crm.connectMailbox` | Connect one's own mailbox and calendar. |
| `money.viewRevenue` | See amounts and prices on deals, lines and quotes; see the forecast. |

The Sales preset includes view, view all, manage, manage deals, export and connect mailbox, plus revenue visibility. It does not include `crm.editOthers`, configure, import or merge. Every other preset includes `crm.view`. The Owner preset includes everything.

**Record-level scope.**

- Accounts, contacts, pipelines, stages and products are shared: holding `crm.view` shows all of them.
- Deals and activities are owner-scoped. Without `crm.viewAll` a user sees only the rows they own. A row outside a user's scope behaves as if it does not exist: the answer is "not found", not "permission denied", so its existence is not revealed.
- Changing a row someone else owns needs `crm.editOthers`. Handing a row to another owner counts as changing someone else's row.
- Deal contacts, deal lines, quotes, quote lines and activity links are child records. They cannot be written through the generic record tools at all. Every read and write goes through `src/crm/scope.ts`, which first checks that the caller can read (or write) the parent deal or activity, then strips any field the caller may not see.
- Field-level: amount and price fields are removed from every response for a caller without `money.viewRevenue`, and such a caller cannot set them.
- Saved views and mailbox connections belong to one user.

When the CRM was introduced, a one-time step gave `crm.view` to every user who could already see projects or contracts, and `crm.manage` to those who could manage contracts, so nobody lost access to accounts and contacts (`src/crm/grants.ts`).

## Comments and notifications

Accounts, contacts and deals accept comments and file attachments. Notifications are in-app only; no email is sent (`src/platform/collab/notifications.ts`). In the CRM, two things create a notification:

- A user is mentioned in a comment on a record they can read.
- Someone comments on a record another user owns; the owner is notified.

Nobody is notified of their own action. Each user sees only their own notifications. The CRM does not send reminders for task due dates or stage changes. MCP tools: `add_comment`, `list_comments`, `list_notifications`, `mark_notifications_read`.

## Webhooks and API keys

**Webhooks.** An outbound webhook sends an HTTP request to an outside address when a record changes (`src/integrations/webhooks.ts`). Event names are `<Object>.created`, `.updated`, `.deleted` and `.undeleted`. CRM objects that raise events include Account, Contact, Deal, Activity, Quote, Product, Pipeline and PipelineStage; mailbox connections and the stage-history ledger do not. The request body carries the record as the endpoint's owner is allowed to see it, so field visibility and row scope still apply. Each request is signed, attempted up to five times, and logged. Managing webhooks needs `integrations.manageWebhooks`. A typical CRM use is notifying another system when a deal changes: subscribe to `Deal.updated` and read the Status in the body.

**API keys.** An API key acts as one user, with exactly that user's permissions and row scope (`src/platform/api-keys.ts`). The raw key is shown once at creation and stored only as a hash. A key reaches CRM records through the REST endpoints under `/api/v1/` (`src/api/rest.ts`). There is no separate CRM permission model for integrations: to limit what an integration can see, create it a user with limited CRM permissions and issue the key for that user. Creating and revoking keys needs `admin.manageApiKeys` and a person's confirmation.

## Worked example: from a new lead to a contract

All names here are fictional. The firm uses the default Sales pipeline. The seller holds the Sales preset; an owner performs the conversion.

1. **A lead arrives.** A practice manager, Priya Nolan, writes in from Harbor Lane Veterinary. The seller first runs a duplicate check on her email address and the company's website; nothing comes back. The seller creates the account "Harbor Lane Veterinary" (Type Prospect) with its website, and the Domain is filled from the website automatically. The seller creates the contact Priya Nolan on that account with Source "Website". Her lifecycle stage defaults to Lead.

2. **A deal is opened.** On the pipeline board the seller clicks "New deal": name "Harbor Lane operations advisory", the account, Priya as primary contact, stage Qualification. The system sets Probability 10, Status Open and forecast category Pipeline, makes the seller the owner, and writes the first stage-history row.

3. **Contact is logged.** After an intro call the seller logs a Call activity on the deal with the outcome "Connected", and a Task "Send discovery questions" due in three days. The task appears in the seller's "My tasks". The seller connected a Google mailbox earlier, so when Priya replies by email, the next sync finds her address on a contact and stores the message as an inbound Email activity linked to Priya, to Harbor Lane Veterinary and to this open deal.

4. **Discovery.** The seller drags the card to Discovery. That stage requires nothing, so the move succeeds: Probability becomes 25.

5. **Lines are added.** On the deal page the seller adds two lines:

   | Line | Unit | Quantity | Unit price | Total | Dates |
   |---|---|---|---|---|---|
   | Operations assessment | Fixed | 1 | $6,000.00 | $6,000.00 | 2027-03-01 to 2027-03-31 |
   | Monthly advisory | Month | 6 | $2,500.00 | $15,000.00 | 2027-04-01 to 2027-09-30 |

   Stored, the quantities are 100 and 600 and the prices 600000 and 250000 cents. The lines total $21,000.00.

6. **Proposal.** The seller drags the card to Proposal. The stage requires Amount and PrimaryContactId. The primary contact is set but the amount is empty, so the move is refused and the board asks for the amount. The seller enters $21,000.00 and the move goes through. Probability is now 50 and the forecast category Best case, so the deal contributes $10,500.00 weighted to the Proposal column. In the forecast its amount sits in the Best case column, in the seller's "No close date" row until an expected close date is set.

7. **A quote is sent.** The seller creates a quote from the deal lines. It is numbered `Q-0001`, Draft, total $21,000.00. The seller opens the print view, saves it as a PDF, emails it to Priya from their own mail program, and marks the quote Sent.

8. **Negotiation.** The seller sets the expected close date to 2027-02-20 and moves the deal to Negotiation: Probability 75, forecast category Commit. The seller also adds the clinic's owner, Marcus Bell, as a deal contact with the role Decision maker.

9. **Won.** Priya accepts. The seller marks `Q-0001` Accepted, which records today's date as the accepted date. The seller moves the deal to Won. Won requires Amount and CloseDate; both are filled. Status becomes Won, Probability 100, forecast category Closed, and ClosedDate is set to today.

10. **Converted.** The deal page now shows "Convert to contract". The owner opens it. The preview reads, in effect: creates contract "Harbor Lane operations advisory" for Harbor Lane Veterinary, starting 2027-03-01 and ending 2027-09-30, billing Mixed, with 2 lines totalling $21,000.00 from accepted quote Q-0001, and its project. There are no warnings. The owner confirms. The system creates:

    - one Active contract for Harbor Lane Veterinary, 2027-03-01 to 2027-09-30, billing model Mixed (one Fixed line and one Month line), linked back to the deal;
    - one Active project with the same name and dates;
    - two contract lines copied from the accepted quote.

    The deal now links to the contract and is fixed in its Won stage. If the owner clicks convert again, the same contract is returned and nothing new is created. From here the work continues in operations (chapter 04).

## Questions people ask

**Is there a Lead object?**
No. A lead is a contact whose LifecycleStage is Lead. Converting a lead means creating a deal that names the contact; nothing is copied or deleted.

**Why was my deal move refused?**
The target stage requires fields the deal does not have. The error lists them. Proposal and Negotiation in the default pipeline need an amount and a primary contact; any Won stage needs an amount and a close date; any Lost stage needs a lost reason. Supply them in the same change.

**Is a deal's Amount the sum of its lines?**
No. Amount is entered by hand and drives the board and forecast. Lines are totalled separately and are what a quote and a contract are built from. Keep the two in agreement yourself.

**What exactly does converting a deal create?**
One contract, one project created with that contract, and one contract line per source line. The lines come from the Accepted quote if there is one, otherwise from the deal. Nothing else is created.

**Can a deal be converted twice?**
No. A second attempt returns the existing contract. A row lock prevents two simultaneous conversions from both creating one.

**Can I move a converted deal back to an open stage?**
No. A converted deal stays in its Won stage. Change the contract instead.

**Does connecting my mailbox copy all my email into the CRM?**
No. Only messages where someone other than you matches a contact's email address are stored, and never from excluded domains or threads you marked private. By default only the subject, participants, date and a short snippet are kept, not the body.

**Can my colleagues read the email captured from my mailbox?**
Only those who hold `crm.viewAll`. You can mark any captured activity private, which erases its text for everyone and stops the rest of that thread from being captured.

**Can I send email from a contact's page?**
No. Mailbox sending is used by sales sequences. One-off emails are written in your own mail program and appear on the timeline through capture.

**Does Microsoft 365 work the same as Google?**
For mail, mostly: it reads the inbox folder and can send. Calendar capture and booking are Google only.

**What happens to a merged record?**
It is soft-deleted and marked with the survivor's Id. Everything that pointed at it now points at the survivor. A merge cannot be undone.

**Why did my CSV import skip a row instead of updating it?**
The row matched an existing record only by a similar name. A fuzzy match never overwrites data; it is skipped and listed in the report so a person can decide.

**Why can one user see fewer deals than another in the same shared view?**
A view runs as the person looking at it. Without `crm.viewAll` a user sees only their own deals, and without `money.viewRevenue` the amount columns are left out.

**Are overdue tasks or stage changes notified?**
No. CRM notifications come only from comments: a mention, or a comment on a record you own. They appear in the app, not by email.

**How do I let another system react to a won deal?**
Create a webhook subscribed to `Deal.updated` and check the Status in the request body, or have the system poll with an API key issued for a user with the right CRM permissions.
