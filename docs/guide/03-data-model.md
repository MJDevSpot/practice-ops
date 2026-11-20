# Data model

This is the schema reference for Practice Ops. It explains how data is modelled, then lists every object and table with its fields, relations and rules, and ends with the migrations in the order they apply.

Everything here is read from the code: the object definitions in `src/platform/objects.ts`, `src/crm/objects.ts`, `src/marketing/objects.ts`, `src/marketing/p3-objects.ts`, `src/marketing/p4-objects.ts`, `src/marketing/ads-objects.ts`, `src/automation/objects.ts` and `src/ops/p6-objects.ts`; the field vocabulary in `src/platform/fields.ts`; the write path in `src/platform/records.ts` and `src/platform/ledger.ts`; and the SQL in `src/db/migrations/`.

## How data is modelled

### The object registry

Almost every table in the system is declared once, in TypeScript, as an **object** in the **registry**. An object definition (`ObjectDef` in `src/platform/fields.ts`) names the object, its three-letter Id prefix, its table, its fields, the permissions needed to read and write it, and its uniqueness rules. The registry is the single list `OBJECT_LIST` in `src/platform/objects.ts`, which also spreads in the CRM, marketing, automation and operations-hygiene definitions from the other files.

The registry is used for four things:

1. **Generating SQL.** `src/db/ddl.ts` turns object definitions into `create table`, foreign key, index and unique-index statements. The output is pasted into a migration file and frozen; nothing is generated at startup.
2. **Reading and writing.** The record service (`src/platform/records.ts`) implements `query`, `get`, `create`, `update`, `upsert`, `remove` and `undelete` for any object by looking at its definition. Screens, the REST API and the MCP server all go through it, so validation, permissions, audit and hooks apply to every door.
3. **Describing.** `describe_objects` and `describe_object` return the registry to a caller (minus fields the caller may not see), including units and picklist values.
4. **Scoping.** The definition says which rows a caller may see (see "Ownership and scope" below).

Table and column names are the snake_case form of the object and field names (`ContractLineItem.UnitPrice` is `contract_line_item.unit_price`). The one exception is `User`, whose table is `app_user`.

### Two lanes: registry objects and ledger objects

Objects come in two kinds.

| | Registry lane (the default) | Ledger lane (`ledger: true`) |
| --- | --- | --- |
| Purpose | Low-volume records that people edit | High-volume, mostly append-only facts written by pipelines |
| System fields | All ten (see below) | Only `Id` and `CreatedDate` |
| Soft delete | Yes (`IsDeleted`) | No. There is no `is_deleted` column; every row is live |
| Written by | The record verbs in `records.ts` | Only `ledger.append`, `ledger.update`, `ledger.upsert` in `src/platform/ledger.ts` |
| Per-row audit | Yes | No |
| Write listeners (webhooks and so on) | Yes | No |
| Unique indexes | Partial: `where not is_deleted` | Plain: cover every row |
| Lookups | `Lookup` fields with database foreign keys | Plain `Id` fields, no foreign keys |
| Default index | On `system_modstamp` | On `created_date` |

Ledger rows are read through the same `query` and `get` as everything else, with normal permissions. Ledger rows can be deleted only for objects listed in `REMOVABLE_LEDGERS` (currently `CampaignMember` alone), by the retention job, or by the erase routine.

Within the registry lane, an object can also be marked:

- **Service-only** (`genericWrite: false`): the generic record verbs refuse to write it for an ordinary caller. A task-shaped service (for example the close, or the broadcast scheduler) writes it with `{ system: true }` after doing its own checks.
- **Internal** (`internal: true`): hidden from `describe` and the record verbs entirely, and never audited. Used for plumbing such as jobs and idempotency keys.
- **Append-only** (`appendOnly: true`): never updated or deleted; usually backed by a database trigger as well.

### Raw tables outside the registry

Two tables are not objects:

| Table | Columns | Purpose |
| --- | --- | --- |
| `_migration` | `id` text primary key, `applied_at` timestamptz | Records which migrations have run (`src/db/client.ts`). |
| `rate_limit` | `bucket` text, `window_start` timestamptz, `hits` integer; primary key (`bucket`, `window_start`) | Fixed-window rate-limit counters for public routes, written only by `src/public/ratelimit.ts`. |

Each auto-numbered object also has a Postgres sequence named `seq_<table>`.

### Field kinds

Every field has a kind. The kind decides the SQL type, the validation and the unit.

| Kind | SQL type | Rules |
| --- | --- | --- |
| `Id` | text | A plain record Id with no foreign key. |
| `Text` | text | Trimmed; at most 500 characters unless `maxLength` says otherwise. |
| `LongText` | text | At most 20,000 characters unless `maxLength` says otherwise. |
| `Email` | text | Must look like an address. |
| `Phone` | text | Free text. |
| `Url` | text | Must start with `http://` or `https://`. |
| `Picklist` | text | One of a fixed list, or, when the definition gives no list, one of the active `PicklistValue` rows for that object and field (editable in Settings). |
| `Lookup` | text | The Id of a live row of the referenced object; a foreign key and an index are created. |
| `Boolean` | boolean | |
| `Integer` | integer | Whole number. |
| `Currency` | bigint | Whole cents. |
| `Duration` | bigint | Whole minutes. |
| `Quantity` | bigint | Whole hundredths (1.5 is stored as 150). |
| `Date` | date | `YYYY-MM-DD`. |
| `DateTime` | timestamptz | ISO 8601; stored and returned in UTC. |
| `Json` | jsonb | Any JSON value; the shape is checked by the owning service. |
| `IdList` | jsonb | A list of Id strings. |

A field can also carry these flags, shown in the Flags column of the tables below:

| Flag | Meaning |
| --- | --- |
| R | Required. The column is `not null` and a write without it is refused. |
| C | Computed. Set by a service, a hook or a roll-up; never accepted from a caller. |
| I | Immutable. Settable on create only. |
| S | Secret. Never returned by any screen, export or tool, and never audited. |
| `perm:` | A field-level read permission. Without it the field is invisible everywhere: results, filters, sorts, exports and audit detail. |

### System fields

Every registry-lane object has these fields in addition to the ones listed for it. They are not repeated in the tables below.

| Field | Type | Meaning |
| --- | --- | --- |
| `Id` | Id | Primary key. Computed. |
| `Name` | Text | The record's display name. Always `not null`. Auto-numbered objects default it to their number; some hooks compose it (a contact's is first plus last name). |
| `OwnerId` | Lookup(User) | The owning user. Defaults to the creator. |
| `CreatedDate` | DateTime | Computed. |
| `CreatedById` | Lookup(User) | Computed. |
| `LastModifiedDate` | DateTime | Computed. |
| `LastModifiedById` | Lookup(User) | Computed. |
| `SystemModstamp` | DateTime | Computed. Strictly increases on every change, so it works as an optimistic-concurrency token (`ifModstamp` on update). |
| `IsDeleted` | Boolean | Computed; default false. |
| `DeletedDate` | DateTime | Computed. |

Ledger objects have only `Id` and `CreatedDate`.

### Ids

An Id is a three-letter prefix, an underscore and 26 characters: `prj_01JD3K...` (`src/platform/ids.ts`). The 26 characters are a ULID-style body: 10 characters of millisecond timestamp followed by 16 random characters, in a 32-character alphabet without I, L, O or U. Ids therefore sort by creation time, and the prefix tells you the object. Ids are generated in the application, not by the database.

Some objects also have a human-readable **auto number** drawn from a sequence: `CTR-0001` (contract), `PRJ-0001` (project), `T-0001` (task), `TE-000001` (time entry), `C-0001` (card), `Q-0001` (quote).

Each object has its own prefix. Dashboards created before the prefix was made unique carry `dsh`, the same prefix as deal stage history; new ones carry `dbd`. Ids are unique either way because the body is random.

### Soft delete

Deleting a registry-lane record sets `IsDeleted` and `DeletedDate`; the row stays. Queries exclude deleted rows unless the caller asks for them. A deleted record can be restored for 30 days (`undelete` refuses after that). Unique indexes are partial (`where not is_deleted`), so a deleted record does not block a new one with the same key.

A record cannot be deleted while another live registry-lane record points at it through a lookup: the caller must delete or move the children first. Ledger rows and internal rows do not block a delete.

### Audit

Every create, update, delete and undelete through the record verbs writes one `AuditEvent` row in the same transaction: who, through which channel, what action, the object, the record, and the before and after values (changed fields only on update). Secret fields and system fields are left out. An object can name fields that must never be audited (`auditOmit`): mailbox-derived content on activities and third-party text on ad entities. Reading audit detail obeys the field permissions of the record it describes.

The audit table is protected by a database trigger: rows cannot be deleted, and an update is allowed only under a transaction-local setting used by the erase routine, and then only to replace values with the marker `[redacted]` while keeping every field name (`0160_p6_guards2`).

Internal objects and ledger objects are not audited per row.

### Custom fields

`Account`, `Contact` and `Deal` accept custom fields. Each definition is a `CustomField` row (object, API name, label, kind, picklist options). Values live in one `Custom` jsonb column on the record, keyed by API name. They can be filtered and sorted as `Custom.<ApiName>`. Allowed kinds are Text, LongText, Integer, Currency, Date, Boolean, Picklist, Email, Url and Phone. Deactivating a definition hides its values without deleting them.

### Money, time, quantity and date conventions

- **Money** is integer cents in US dollars. No floating point touches a stored figure (`src/platform/money.ts`). Division rounds half up, away from zero for negatives. When a total is spread over several parts, the remainder cents land on the last part so the parts sum exactly.
- **Time worked** is integer minutes.
- **Quantities** are integer hundredths.
- **Rates and percentages** in the marketing and alerting areas are stated per field: percent, per-thousand, or basis points (100 = 1%).
- **Dates** are calendar dates with no time zone. **Date-times** are UTC instants. Fields named `...Minute` (quiet hours, send windows) are minutes after local midnight in a named time zone.

### Ownership and scope

Four mechanisms decide which rows a caller sees. They are declared on the object and applied by `rowScope` in `src/platform/records.ts`.

| Mechanism | Declared as | Effect |
| --- | --- | --- |
| Object permission | `read`, `write` | The permission needed to read or write any row. `null` means any signed-in user. |
| Owner scope | `ownerScope: { field, viewAll, editAll, sharedField }` | A caller sees only rows whose `field` is their own user Id, unless they hold `viewAll`. Changing someone else's row needs `editAll`. With `sharedField`, rows whose boolean field is true are visible to every reader. |
| Project scope | `projectField` | When the caller's grant for the read permission has scope `Assigned`, they see only rows whose project they are a team member of. |
| Parent scope | `scopeVia`, `targetScope` | A row is visible only when the record it points at is visible. `scopeVia` names an Id field and its object; `targetScope` uses the `TargetType` and `TargetId` pair (comments and attachments). |

Some CRM child objects (deal contacts, deal lines, quotes, quote lines, activity links) have generic read `crm.viewAll` and no generic write; services reach them through `src/crm/scope.ts`, which checks the parent deal or activity first.

### Rules enforced in the database

Application rules live in hooks (`registerHooks` in `records.ts`) and services. A smaller set of rules is also enforced by the database, so they hold even if application code is wrong:

| Rule | Mechanism |
| --- | --- |
| The audit log is append-only (redaction excepted, as above) | Trigger `audit_event_guard` |
| Time entries and expenses with status `Locked` cannot change or be deleted, except inside the reopen routine | Trigger `guard_locked`, lifted by the setting `ops.allow_locked` |
| Close snapshots (`project_financials`, `project_cost`) cannot be deleted, and only `is_current` may change | Trigger `guard_snapshot` |
| Append-only ledgers refuse update and delete, except under the erase or retention setting `ops.erasure` | Trigger `forbid_change` on `webhook_delivery`, `deal_stage_history`, `message_event`, `score_event`, `automation_step_log` |
| Consent records are never deleted; erasure may only clear their non-identifying links | Trigger `guard_consent` on `consent_event`, `text_consent_event` |
| Suppressions are never deleted (lifting is an update) | Trigger `forbid_delete` on `suppression`, `number_suppression` |
| Web events are never updated (retention may delete them) | Trigger `forbid_update` on `web_event` |
| Sanity checks on amounts and dates | Check constraints listed with each object |
| Ad platform tokens are stored only sealed | Check constraint on `ad_account.token_ciphertext` |

## Core records

Accounts, contacts and users are shared by every area.

```mermaid
erDiagram
  Account ||--o{ Contact : "employs"
  Account ||--o{ Account : "parent of"
  Contact ||--o{ Contact : "referred"
  Contact ||--o{ Account : "referred"
  User ||--o{ Account : "owns"
  User }o--o| TimeCategory : "default category"
```

### Account

A company: a client, prospect, partner or the firm itself. Prefix `acc`. Read `crm.view`, write `crm.manage`. Accepts custom fields. Searchable on Name, Website, Domain, Description.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Type | Picklist | | Client (default), Prospect, Partner, Internal |
| Status | Picklist | | Active (default), Inactive |
| Industry | Picklist | | Values held as `PicklistValue` rows |
| Website | Url | | |
| Phone | Phone | | |
| BillingStreet, BillingCity, BillingState, BillingPostalCode, BillingCountry | Text | | Billing address |
| ShippingStreet, ShippingCity, ShippingState, ShippingPostalCode, ShippingCountry | Text | | Shipping address |
| AccountNumber | Text | | The firm's own number for the account |
| Site | Text | | Which location of the company this is, such as Headquarters |
| AnnualRevenue | Currency | | Estimated yearly revenue of the company |
| NumberOfEmployees | Integer | | |
| Rating | Picklist | | Hot, Warm, Cold |
| Ownership | Picklist | | Public, Private, Subsidiary, Other |
| AccountSource | Picklist | | Referral, Website, Event, Outbound, Partner, LinkedIn, Other |
| ParentId | Lookup(Account) | | Parent account |
| ReferredByContactId | Lookup(Contact) | | The contact who referred this company |
| Description | LongText | | |
| Domain | Text | | Email and web domain, lower-cased, without `www.` |
| ImportKey | Text | | Natural key from an import |
| MergedIntoId | Lookup(Account) | C | The account this one was merged into |
| Custom | Json | | Custom field values keyed by API name |

Rules: Name is unique among live accounts; ImportKey is unique among live accounts. The hook in `src/crm/hooks.ts` normalizes Domain (lower case, no scheme, no `www.`, no path) and, when Domain is empty, derives it from Website unless the website is on a shared host such as a social network or site builder.

### Contact

A person. There is no separate lead object: a contact's place in the funnel is its lifecycle stage. Prefix `con`. Read `crm.view`, write `crm.manage`. Accepts custom fields. Searchable on Name, Email, Title, Description.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| AccountId | Lookup(Account) | | The company the person works at. Optional. |
| FirstName | Text | | |
| LastName | Text | R | |
| Title, Department | Text | | |
| Email | Email | | Lower-cased by the hook |
| Phone, MobilePhone | Phone | | |
| PreferredContactMethod | Picklist | | Email, Phone, Text |
| Description | LongText | | |
| Salutation | Picklist | | Mr., Ms., Mrs., Mx., Dr., Prof. |
| ReportsToId | Lookup(Contact) | | The person's manager |
| MailingStreet, MailingCity, MailingState, MailingPostalCode, MailingCountry | Text | | Mailing address |
| Birthdate | Date | | |
| AssistantName, AssistantPhone | Text, Phone | | |
| DoNotCall | Boolean | | Default false. A note for people; nothing in the system places calls. |
| LifecycleStage | Picklist | | Subscriber, Lead (default), Qualified, Opportunity, Customer, Former customer |
| Source | Picklist | | Values held as `PicklistValue` rows |
| TimeZone | Text | | |
| LinkedInUrl | Url | | |
| ImportKey | Text | | |
| MergedIntoId | Lookup(Contact) | C | |
| ReferredByContactId | Lookup(Contact) | | |
| SendsSinceEngagement | Integer | C | Delivered marketing sends since the last human open or click; default 0 |
| LastEngagedAt | DateTime | C | |
| FitScore | Integer | C | Fit points in the default scoring model |
| EngagementScore | Integer | C | Engagement points in the default scoring model |
| ScoreLabel | Text | C | Label from the default model's thresholds |
| FirstSeenAt | DateTime | C | First website visit by any visitor bound to this contact |
| FirstTouch | Json | C | UTM, referrer and landing path of the first known touch; set once |
| LatestTouch | Json | C | The latest session or submission carrying UTM or click ids |
| TextNumber | Text | C | E.164 form of MobilePhone, else Phone; blank when neither parses. Texts go here. |
| PhoneIssue | Text | C | Why the phone numbers could not be used for texts |
| Custom | Json | | Custom field values |

Rules: ImportKey is unique among live contacts. Name is always composed from first and last name (`src/domain/access.ts`). Email is not unique in the database; there is an index on the lower-cased email.

### User

A person who signs in to the app, or a system identity. Prefix `usr`, table `app_user`. Readable by any signed-in user; write `admin.manageUsers`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| FirstName, LastName, Title | Text | | |
| Email | Email | R | |
| UserType | Picklist | | Owner, Employee (default), Contractor, System |
| IsActive | Boolean | | Default true |
| TimeZone | Text | | Default `America/Chicago` |
| ClerkUserId | Text | | The Clerk identity bound to this user |
| DefaultTimeCategoryId | Lookup(TimeCategory) | | |

Rules: Email is unique; ClerkUserId is unique. Name is composed from first and last name, falling back to the email.

## Platform

These objects support every area: permissions, audit, settings, jobs, API keys, webhooks, comments, attachments, notifications, and data hygiene.

```mermaid
erDiagram
  User ||--o{ PermissionGrant : "holds"
  User ||--o{ AuditEvent : "acts in"
  User ||--o{ ApiKey : "acts through"
  User ||--o{ Notification : "receives"
  User ||--o{ WebhookEndpoint : "owns"
  WebhookEndpoint ||--o{ WebhookDelivery : "attempts"
  Job ||--o{ WebhookDelivery : "runs"
  CustomField }o--|| Account : "defines fields for"
  Comment }o--|| Account : "targets (one of several)"
  Attachment }o--|| Project : "targets (one of several)"
  Project ||--o{ PicklistValue : "scopes task statuses"
  Contact ||--o{ DeletionRequest : "is subject of"
```

### PermissionGrant

One permission held by one user. Prefix `grt`. Read and write `admin.manageUsers`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| UserId | Lookup(User) | R | |
| Permission | Text | R | A permission key such as `time.viewAll` |
| Scope | Picklist | | All (default), Assigned (only the user's assigned projects) |
| GrantedById | Lookup(User) | | |
| GrantedDate | DateTime | | |

Rule: one grant per user and permission.

### AuditEvent

The append-only record of every change. Prefix `aud`. Read `admin.viewAudit`; no generic write.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ActorUserId | Lookup(User) | | Who made the change |
| Channel | Picklist | | Screen, MCP, API, Job, Portal |
| ClientName | Text | | The calling client, when known |
| Action | Picklist | | Declared values: Create, Update, Delete, Undelete, Approve, Close, Reopen, Grant, Revoke, Connect, Export, Merge, Import |
| ObjectType | Text | | Object name |
| RecordId | Id | | |
| RecordName | Text | | Blank when the object marks its name as never-audited |
| Before, After | Json | | Field values before and after; changed fields only on update |
| EventDate | DateTime | | |
| RequestId | Text | | Ties the event to one request |

Notes: audit rows are inserted with direct SQL, so the Action picklist is not enforced. Services also record their own action names, for example Pause, Resume, Cancel, Activate, Archive, Snapshot and Complete (`src/marketing/broadcast.ts`, `src/automation/versions.ts`). Indexed on `event_date` and `record_id`.

### PicklistValue

An editable value for a picklist field that has no fixed list (task statuses, expense categories, line units, industries and so on). Prefix `plv`. Readable by anyone; write `admin.manageSettings`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ObjectName | Text | R | |
| FieldName | Text | R | |
| SortOrder | Integer | | Default 0 |
| IsActive | Boolean | | Default true |
| IsDefault | Boolean | | Default false |
| StatusGroup | Picklist | | Not started, Active, Done, Closed. Maps a task status to a group. |
| ProjectId | Lookup(Project) | | Scopes a task status to one project |
| Color | Text | | |

Rule: unique on object, field, project and Name (the value itself is the row's Name).

### Setting

A named JSON setting. Prefix `set`. Readable by anyone; write `admin.manageSettings`; service-only.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| Value | Json | | The setting's value. The Name is the key and is unique. |

### IdempotencyKey

Remembers the result of a tool call so a retry returns the same answer. Prefix `idm`. Internal.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| UserId | Lookup(User) | R | |
| Tool | Text | R | |
| ArgsHash | Text | | |
| Result | Json | | |
| ExpiresAt | DateTime | | |

Rule: unique on user, tool and Name (the key).

### ConfirmationToken

Backs the two-step confirm that human-only tools require. Prefix `cnf`. Internal.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| UserId | Lookup(User) | R | |
| Tool | Text | R | |
| ArgsHash | Text | R | Hash of the arguments that were previewed |
| SummaryHash | Text | R | Hash of the summary the person saw |
| ExpiresAt | DateTime | R | |
| UsedAt | DateTime | | |

### RunningTimer

A user's running time-tracking timer. Prefix `tmr`. Internal.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| UserId | Lookup(User) | R | |
| ProjectId | Lookup(Project) | R | |
| ProjectTaskId | Lookup(ProjectTask) | | |
| TimeCategoryId | Lookup(TimeCategory) | | |
| Description | LongText | | |
| StartedAt | DateTime | R | |

Rule: one running timer per user.

### Job

A unit of background work in the queue. Prefix `job`. Internal.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Kind | Text | R | The handler name, such as `mkt.broadcast.snapshot` |
| Payload | Json | | |
| RunAt | DateTime | R | Earliest time to run |
| Attempts | Integer | | Default 0 |
| MaxAttempts | Integer | | Default 5 |
| Status | Picklist | | Queued (default), Running, Done, Failed, Dead |
| LockedUntil | DateTime | | A Running job whose lock has expired is reclaimed |
| LastError | LongText | | |
| DedupeKey | Text | | |
| ActorUserId | Lookup(User) | | The user the job runs as |
| StartedAt, FinishedAt | DateTime | | |

State machine (`src/platform/jobs`): Queued to Running to Done. A failed attempt goes to Failed with `RunAt` pushed back and is retried; after `MaxAttempts` the job goes to Dead. A job with no registered handler, or whose actor is inactive, goes straight to Dead.

Rule: `DedupeKey` is unique per `Kind` among live rows. The registry still declares a unique on `DedupeKey` alone; that global index was replaced by the per-kind index in two migrations (`0160_p6_3_jobs`, `0170_mu_1_job_dedupe_drop`), so the database is the authority here.

### CustomField

The definition of one custom field. Prefix `cfd`. Readable by anyone; write `admin.manageSettings`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ObjectName | Text | R, I | Account, Contact or Deal |
| ApiName | Text | R, I | Letters and digits starting with a capital, at most 40 characters |
| Label | Text | R | |
| Kind | Picklist | R, I | Text, LongText, Integer, Currency, Date, Boolean, Picklist, Email, Url, Phone |
| Options | Json | | Picklist values: 1 to 200 distinct non-empty strings. Only for kind Picklist. |
| HelpText | Text | | |
| SortOrder | Integer | | Default 0 |
| IsActive | Boolean | | Default true |

Rule: unique on object and API name.

### ApiKey

A key that lets a program act as a user. Prefix `key`. Read and write `admin.manageApiKeys`; service-only.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| UserId | Lookup(User) | R | The key acts as this user, with their permissions |
| Prefix | Text | R, C | The visible start of the key; unique |
| SecretHash | Text | R, S | Hash of the secret; the secret itself is never stored |
| ExpiresAt | DateTime | | |
| RevokedAt | DateTime | C | |
| RevokedById | Lookup(User) | C | |
| LastUsedAt | DateTime | C | |

### WebhookEndpoint

An outbound webhook subscription. Prefix `whe`. Read and write `integrations.manageWebhooks`; service-only.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| Url | Url | R | |
| SecretCiphertext | Text | S | The signing secret, encrypted |
| Events | Json | R | Event names such as `Account.created`; `*` for all |
| IsActive | Boolean | | Default true |
| OwnerUserId | Lookup(User) | R | Payloads carry only the fields this user may see |
| Description | Text | | |

### WebhookDelivery (ledger)

One attempt to deliver a webhook. Prefix `whd`. Read `integrations.manageWebhooks`. Append-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| WebhookEndpointId | Lookup(WebhookEndpoint) | R | |
| Event | Text | R | |
| ObjectType | Text | | |
| RecordId | Id | | |
| JobId | Id | | |
| Attempt | Integer | R | |
| Outcome | Picklist | R | Delivered, Failed, Skipped |
| StatusCode | Integer | | HTTP status |
| DurationMs | Integer | | |
| Error | LongText | | |

### Comment

A comment on a record. Prefix `cmn`. No object permission; visibility follows the target record (target scope). Service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| TargetType | Picklist | R, I | Account, Contact, Contract, Project, ProjectTask, Card, Deal, Campaign |
| TargetId | Id | R, I | |
| Body | LongText | R | |
| Mentions | IdList | | User Ids mentioned in the body; each gets a notification |

### Attachment

A file attached to a record. Prefix `att`. Target-scoped like comments; service-only.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| TargetType | Picklist | R, I | Same values as Comment |
| TargetId | Id | R, I | |
| FileName | Text | R | |
| ContentType | Text | R | |
| SizeBytes | Integer | R | |
| StorageKey | Text | R, C, S | Where the bytes live in blob storage |
| Sha256 | Text | C | |

### Notification

An in-app notification for one user. Prefix `ntf`. Owner-scoped on `UserId`: nobody sees another user's notifications. Service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| UserId | Lookup(User) | R | |
| Kind | Picklist | R | Mention, Comment, System |
| Title | Text | R | |
| Body | LongText | | |
| TargetType | Text | | |
| TargetId | Id | | |
| ReadAt | DateTime | | |

### RetentionPolicy

How long one ledger's rows are kept. Prefix `rtp`. Read and write `ops.configure`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Target | Picklist | R, I | WebEvent, MessageEvent, AutomationStepLog, AutomationSignal, WebSession, InboundText, FormSubmission, Send, Touchpoint, AttributionResult, ConversionUpload, AdSpendDaily |
| Days | Integer | R | Rows older than this are removed. At least 30. |
| Enabled | Boolean | | Default false. Nothing is removed while this is off. |
| LastRunAt | DateTime | C | |
| LastRemoved | Integer | C | |

Rules: one policy per target. Policies are seeded disabled. Suppressions, consent records and the audit log can never be targets.

### DeletionRequest

A request to erase or export one person's data. Prefix `dlr`. Read `privacy.manage`; service-only. It never holds the person's email, phone or name.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Kind | Picklist | R, I | Erase, Export |
| ContactId | Id | | The person; cleared once an erase completes |
| SubjectHash | Text | C | Keyed hash of the email and phone, set when an erase completes |
| Status | Picklist | C | Pending (default), Confirmed, Running, Done, Failed, Cancelled |
| RequestedById, ConfirmedById | Lookup(User) | C | |
| ConfirmedAt, CompletedAt | DateTime | C | |
| Counts | Json | C | Rows found or removed per object; counts only |
| ExportAttachmentId | Text | C | |
| ExpiresAt | DateTime | C | When an export file expires |
| Error | Text | C | At most 500 characters |

State machine (`src/ops/privacy.ts`): an erase goes Pending to Confirmed (a person confirms on a screen; an agent or API call is refused) to Running to Done, or to Failed. A Failed erase can be confirmed again and resumes as Running. Pending and Confirmed requests can be Cancelled. An export goes straight to Done.

### AlertThreshold

The rate at which a deliverability metric warns or pauses sending. Prefix `alt`. Read `marketing.view`, write `ops.configure`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Metric | Picklist | R, I | BounceRate, ComplaintRate, BlockRate, TextFailRate |
| Scope | Picklist | R, I | Domain, Number |
| WarnBps | Integer | R | Warn at this rate, in basis points |
| PauseBps | Integer | R | Notify and pause sending at this rate |
| MinVolume | Integer | R | No alert until this many sends exist in the 7-day window |
| Enabled | Boolean | | Default true |

Rule: one threshold per metric and scope.

### AlertState (ledger)

One fired alert. Prefix `als`. Read `marketing.view`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Key | Text | R | `metric:scope-value:day` or `event-kind:id`; unique, so one alert per key |
| Level | Picklist | R | Warn, Pause, Event |
| FiredAt | DateTime | R | |
| Detail | Json | | Rates and counts, under 1 KB; no person data |

## Operations

Operations covers contracts, projects, tasks, time, expenses, the month-end close, the bank mirror, the internal board, the client portal and the Basecamp mirror.

```mermaid
erDiagram
  Account ||--o{ Contract : "signs"
  Contract ||--|| Project : "delivered by"
  Contract ||--o{ ContractLineItem : "has"
  ContractLineItem ||--o{ ProjectRevenue : "schedules"
  Project ||--o{ ProjectTask : "has"
  Project ||--o{ ProjectTeamMember : "staffed by"
  Project ||--o{ TimeEntry : "logs"
  Project ||--o{ ProjectExpense : "incurs"
  Project ||--o{ PortalAccess : "shared through"
  Contact ||--o{ PortalAccess : "granted"
  User ||--o{ TimeEntry : "works"
  User ||--o{ CostRate : "costs"
  TimeCategory ||--o{ TimeEntry : "classifies"
  FinancialPeriod ||--o{ TimeEntry : "contains"
  FinancialPeriod ||--o{ ProjectExpense : "contains"
  FinancialPeriod ||--o{ ProjectRevenue : "contains"
  FinancialPeriod ||--o{ CloseItem : "checked by"
  FinancialPeriod ||--o{ ProjectCost : "snapshots"
  FinancialPeriod ||--o{ ProjectFinancials : "snapshots"
  ProjectCost ||--o{ TimeEntry : "locks"
  ProjectCost ||--o{ ProjectExpense : "locks"
```

### Contract

A commercial agreement with an account. Prefix `ctr`. Read `contracts.view`, write `contracts.manage`. Auto number `CTR-0001`. Searchable on Name, ContractNumber, Description.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ContractNumber | Text | C | |
| AccountId | Lookup(Account) | R | |
| Status | Picklist | | Draft (default), Active, Completed, Cancelled |
| BillingModel | Picklist | | Retainer, Fixed fee, Time and materials, Mixed |
| StartDate | Date | R | |
| EndDate | Date | | |
| ContractTerm | Integer | | Term in months |
| SignedDate | Date | | |
| CustomerSignedById | Lookup(Contact) | | |
| DocumentUrl | Url | | |
| Description | LongText | | |
| OriginatingDealId | Id | | The deal this contract was converted from |
| IsInternal | Boolean | | Default false. Holds an internal project such as Admin. |

Rule: `EndDate` is not before `StartDate` (check constraint).

### ContractLineItem

One priced line of a contract. Prefix `cli`. Read `contracts.view`, write `contracts.manage`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ContractId | Lookup(Contract) | R, I | |
| ProjectId | Lookup(Project) | C | The contract's one project |
| LineNumber | Integer | C | |
| Unit | Picklist | R | Values held as `PicklistValue` rows; default Fixed |
| Quantity | Quantity | R | Hundredths |
| UnitPrice | Currency | R, perm: `money.viewRevenue` | |
| TotalPrice | Currency | C, perm: `money.viewRevenue` | Quantity times unit price |
| StartDate, EndDate | Date | | Default to the contract's dates |
| RevenueSchedule | Picklist | R | Even over term (default), On set dates, As delivered |
| QuantityDelivered | Quantity | C | Default 0 |

Rules: unique on contract and line number; quantity is not negative; end date is not before start date. Saving a line rebuilds its scheduled revenue: recognized rows in closed periods are never touched, and what remains of the line total is spread over the open months so the schedule always sums to the total (`src/domain/contracts.ts`). A line with recognized revenue cannot be deleted.

### Project

The delivery side of a contract. Prefix `prj`. Read `projects.view`, write `projects.manage`. Project-scoped on its own Id. Auto number `PRJ-0001`. Searchable on Name, ProjectNumber, Description.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ProjectNumber | Text | C | |
| ContractId | Lookup(Contract) | R, I | |
| AccountId | Lookup(Account) | C | Copied from the contract |
| Status | Picklist | | Planned, Active (default), On hold, Completed, Cancelled |
| ProjectManagerId, SoldById | Lookup(User) | | |
| PlannedStartDate, PlannedEndDate, ActualStartDate, ActualEndDate | Date | | |
| Term | Integer | | |
| InitialAmount | Currency | perm: `money.viewRevenue` | |
| BudgetedMinutes | Duration | | |
| BudgetedCost | Currency | perm: `money.viewCost` | |
| MonthlyCapacityMinutes | Duration | | Hours included each month on a capacity-based engagement; the close asks about any month that goes over |
| AllowedTimeCategoryIds | IdList | | Empty means all categories |
| Description | LongText | | |
| OriginatingDealId | Id | | |

Rule: one project per contract (unique on `ContractId`).

### ProjectTeamMember

A user assigned to a project. Prefix `ptm`. Read `projects.view`, write `projects.manageTeam`. This table is what the `Assigned` scope checks.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| ProjectId | Lookup(Project) | R | |
| UserId | Lookup(User) | R | |
| ProjectRole | Picklist | | Values held as `PicklistValue` rows |
| StartDate, EndDate | Date | | |
| AllocationPercent | Integer | | |

### ProjectTask

A task on a project. Prefix `tsk`. Read `projects.view`, write `projects.manage`. Auto number `T-0001`. Searchable on Name, TaskNumber, Description.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| TaskNumber | Text | C | |
| ProjectId | Lookup(Project) | R, I | |
| ParentTaskId | Lookup(ProjectTask) | | Subtasks go one level deep, within the same project |
| Description | LongText | | Internal; never shown to a client |
| Status | Picklist | | Values held as `PicklistValue` rows, optionally per project; default To do |
| StatusGroup | Picklist | C | Not started, Active, Done, Closed; looked up from the status |
| AssigneeId | Lookup(User) | | |
| Priority | Picklist | | Low, Normal (default), High, Urgent |
| StartDate, DueDate | Date | | |
| CompletedDate | Date | | Set when the status group becomes Done or Closed; cleared when it leaves |
| EstimatedMinutes | Duration | | |
| Rank | Text | | Sort key within a list |
| ExternalSource, ExternalId | Text | | Where the task came from, when adopted from an external item |
| Visibility | Picklist | C | Internal (default), Client. Only the share service sets Client. |
| ClientTitle | Text | | What the client reads instead of the task name |
| ClientDescription | LongText | | What the client reads |
| WaitingOnClient | Boolean | | Default false. Allowed only on a task shared with the client. |
| SharedById | Lookup(User) | C | |
| SharedDate | DateTime | C | |

Rule: `Visibility` is Internal or Client (check constraint).

### PortalAccess

Lets one contact see one project in the client portal. Prefix `pta`. Read `projects.view`, write `portal.manageAccess`; service-only.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| ContactId | Lookup(Contact) | R, I | |
| ProjectId | Lookup(Project) | R, I | |
| IsActive | Boolean | | Default true |
| InvitedById | Lookup(User) | C | |
| InvitedDate | DateTime | C | |
| ClerkUserId | Text | C | Set on the contact's first sign-in; after that it alone identifies them |
| LastSeenDate | DateTime | C | |

Rule: one row per contact and project.

### TimeEntry

Time worked by one user on one project on one date. Prefix `tme`. Read and write `time.logOwn`; owner-scoped on `UserId` (see others with `time.viewAll`, change others with `time.editOthers`). Auto number `TE-000001`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| EntryNumber | Text | C | |
| UserId | Lookup(User) | R | |
| ProjectId | Lookup(Project) | R | Must be Active when the entry is created or moved |
| ProjectTaskId | Lookup(ProjectTask) | | Must belong to the project |
| ContractLineItemId | Lookup(ContractLineItem) | | Must belong to the project |
| WorkDate | Date | R | |
| DurationMinutes | Duration | R | Never zero; negative only on a prior-period adjustment; at most 24 hours |
| StartedAt, EndedAt | DateTime | | |
| TimeCategoryId | Lookup(TimeCategory) | | |
| IsBillable | Boolean | | Defaults from the category, else true |
| Description | LongText | | |
| CostRateSnapshot | Currency | C, perm: `money.viewCost` | Cents per hour, copied from the cost rate on the work date and frozen |
| CostAmount | Currency | C, perm: `money.viewCost` | Minutes times rate, divided by 60 |
| Status | Picklist | C | Draft, Submitted, Approved, Locked |
| ApprovedById | Lookup(User) | C | |
| ApprovedDate | DateTime | C | |
| FinancialPeriodId | Lookup(FinancialPeriod) | C | The open period containing the work date |
| ProjectCostId | Lookup(ProjectCost) | C | The cost row that locked this entry at close |
| IsPriorPeriodAdjustment | Boolean | | Default false |
| Source | Picklist | C | Screen, Timer, Agent, Import |

State machine: an entry is created as Draft, or as Approved when the auto-approve setting is on. Approval moves Draft or Submitted to Approved. Closing the period moves Approved to Locked; reopening moves Locked back to Approved. Submitted is a declared value that the approval and close code accept, but no code path sets it. A Locked entry cannot be changed or deleted (hook and database trigger). The cost rate is looked up again only when the person, project or date changes.

Check constraints: duration is not zero; the rate snapshot is not negative. Indexed on (user, date) and (project, date).

### TimeCategory

A kind of work, such as Build or Meetings. Prefix `tct`. Readable by anyone; write `admin.manageSettings`. Name is unique.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| IsBillableDefault | Boolean | | Default true |
| Color | Text | | |
| SortOrder | Integer | | Default 0 |
| IsActive | Boolean | | Default true |

### CostRate

What an hour of one user's time costs the firm. Prefix `rte`. Read `money.viewCostRates`, write `money.manageCostRates`; service-only.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| UserId | Lookup(User) | R | |
| ProjectId | Lookup(Project) | | Optional project-specific override |
| HourlyCost | Currency | R | Cents per hour; not negative |
| EffectiveStartDate | Date | R | |
| EffectiveEndDate | Date | | Empty means still in effect; not before the start |
| Notes | Text | | |

Rule: for a work date, a project-specific rate wins over a general one, and the latest start date wins (`src/domain/time.ts`).

### ProjectExpense

A cost incurred on a project. Prefix `exp`. Read `projects.view`, write `money.manageExpenses`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ProjectId | Lookup(Project) | R | |
| UserId | Lookup(User) | R | |
| ExpenseDate | Date | R | |
| Amount | Currency | R, perm: `money.viewCost` | |
| Category | Picklist | | Values held as `PicklistValue` rows |
| Vendor, Description | Text | | |
| IsBillable | Boolean | | Default false |
| ReceiptUrl | Url | | |
| Status | Picklist | C | Draft, Submitted, Approved, Locked. Defaults to Approved on save. |
| FinancialPeriodId | Lookup(FinancialPeriod) | C | |
| ProjectCostId | Lookup(ProjectCost) | C | |

Rule: Locked at close, back to Approved at reopen; a Locked expense cannot change (hook and trigger).

### FinancialPeriod

One calendar month of the books. Prefix `per`. Readable by anyone; write `close.closePeriods`; service-only. Name (the month, such as `2026-10`) is unique.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| StartDate, EndDate | Date | R | |
| Status | Picklist | | Open (default), In review, Closed |
| Version | Integer | | Default 0. The version of the latest close. |
| ClosedDate | DateTime | | |
| ClosedById | Lookup(User) | | |
| ReopenedDate | DateTime | | |
| ReopenedById | Lookup(User) | | |
| ReopenReason | Text | | |
| TotalRevenue | Currency | perm: `money.viewRevenue` | |
| TotalCost, Margin | Currency | perm: `money.viewCost` | |
| Checksum | Text | | Hash of the close snapshot |
| CloseStartedDate | DateTime | C | |
| LastCheckedDate | DateTime | C | When the close checks last ran |

State machine (`src/domain/close.ts`): Open becomes In review when the checks run after the month has ended. In review becomes Closed when no close item is open. Closed becomes In review on reopen, which records who and why. Closing locks approved time and expenses, recognizes scheduled revenue, and writes snapshot rows; reopening reverses those status changes and leaves the old snapshot rows in place as superseded versions.

### ProjectRevenue

One dated amount of revenue for a project. Prefix `rev`. Read `money.viewRevenue`, write `contracts.manage`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ProjectId | Lookup(Project) | R | |
| ContractLineItemId | Lookup(ContractLineItem) | | Required unless the source is a manual adjustment |
| FinancialPeriodId | Lookup(FinancialPeriod) | C | |
| RevenueDate | Date | R | |
| Amount | Currency | R | |
| Quantity | Quantity | | |
| Status | Picklist | C | Scheduled, Recognized |
| Source | Picklist | | Schedule, Delivery, Manual adjustment (default) |
| Description | Text | | |

Rule: Scheduled becomes Recognized at close and returns to Scheduled at reopen. A Recognized row cannot be changed or deleted.

### ProjectCost

A frozen cost row written by the close: labor per project and person, or expense per project and category. Prefix `cst`. Read `money.viewCost`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ProjectId | Lookup(Project) | R | |
| FinancialPeriodId | Lookup(FinancialPeriod) | R | |
| PeriodVersion | Integer | R | |
| CostType | Picklist | R | Labor, Expense |
| UserId | Lookup(User) | | Labor rows |
| ExpenseCategory | Text | | Expense rows |
| Minutes | Duration | | |
| Amount | Currency | R | |

Rule: cannot be edited or deleted (trigger).

### ProjectFinancials

The frozen per-project result of a closed period. Prefix `fin`. Read `money.viewCost`; service-only.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| ProjectId | Lookup(Project) | R | |
| FinancialPeriodId | Lookup(FinancialPeriod) | R | |
| PeriodVersion | Integer | R | |
| IsCurrent | Boolean | | Default true. Set false when a later close supersedes this version. |
| Revenue, LaborCost, ExpenseCost, TotalCost, Margin | Currency | R | |
| Minutes, BillableMinutes | Duration | | |
| SnapshotDate | DateTime | | |

Rules: unique on project, period and version. Only `IsCurrent` may change; the row cannot be deleted (trigger).

### CloseItem

One line of a period's close checklist. Prefix `cls`. Read `close.viewReports`, write `close.closePeriods`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| FinancialPeriodId | Lookup(FinancialPeriod) | R | |
| Key | Text | R | Identifies the check within the period |
| Step | Integer | R | Which close step it belongs to |
| Kind | Picklist | R | Check, Question, Attestation |
| Severity | Picklist | R | Blocker, Review |
| Status | Picklist | | Open (default), Passed, Answered, Waived |
| AssigneeId | Lookup(User) | | |
| Detail | LongText | | |
| Options | Json | | Answer choices |
| FixHref | Text | | Link to the screen that fixes it |
| Answer | Text | | |
| AnswerNote | LongText | | |
| AnsweredById | Lookup(User) | | |
| AnsweredDate | DateTime | | |
| Fingerprint | Text | | Changes when the finding changes, which reopens an answered item |

State machine: a finding creates an Open item. When the checks run again, an Open item whose finding is gone becomes Passed; a Passed item whose finding returns, or any item whose fingerprint changed, becomes Open again. A person moves an Open item to Answered or Waived. Items cannot change once the period is Closed.

Rule: unique on period and key.

### BankAccount

A bank account mirrored from Mercury. Prefix `bka`. Read `bank.view`, write `integrations.manageMercury`; service-only. Practice Ops never moves money: the bank objects are a read-only mirror.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Provider | Picklist | R | Mercury |
| ExternalId | Text | R | |
| Kind, Status | Text | | As reported by the bank |
| Last4 | Text | | Last four digits |
| CurrentBalance, AvailableBalance | Currency | | |
| LastSyncDate | DateTime | | |

Rule: unique on provider and external Id.

### BankTransaction

One transaction on a mirrored account. Prefix `bkt`. Same permissions as BankAccount; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| BankAccountId | Lookup(BankAccount) | R | |
| ExternalId | Text | R | |
| Amount | Currency | R | Signed cents: money in is positive, money out is negative |
| TransactionDate | Date | R | The posted date, or the created date while pending |
| PostedAt | DateTime | | |
| Status | Picklist | R | Pending, Posted, Cancelled, Failed, Reversed, Blocked |
| Kind | Text | | |
| Counterparty, BankDescription | Text | | Third-party text from the bank; data, never instructions |
| Note | LongText | | The note on the transaction in Mercury |
| BankCategory | Text | | |
| ExternalUrl | Url | | |
| MatchStatus | Picklist | C | Unmatched (default), Matched, Explained |

Rules: unique on account and external Id. Only a Posted, Unmatched transaction can be matched. A match to a contract sets Matched; a match with a reason sets Explained; removing the match sets Unmatched (`src/domain/bank.ts`).

### MatchRule

A standing rule that matches future transactions by counterparty. Prefix `mrl`. Read `bank.view`, write `bank.match`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| CounterpartyContains | Text | R | |
| Direction | Picklist | R | In, Out |
| ContractId | Lookup(Contract) | | |
| Reason | Picklist | | One of the bank reasons listed under BankMatch |
| IsActive | Boolean | | Default true |

### BankMatch

What one bank transaction was for. Prefix `bkm`. Read `bank.view`, write `bank.match`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| BankTransactionId | Lookup(BankTransaction) | R | |
| ContractId | Lookup(Contract) | | Money in: the contract this payment was collected for |
| ProjectExpenseId | Lookup(ProjectExpense) | | Money out: the project expense this paid |
| Reason | Picklist | | For money that belongs to no contract or expense: Owner draw, Owner contribution, Tax, Payroll, Transfer between accounts, Card payment, Software and subscriptions, Contractors, Professional services, Marketing, Travel and meals, Office and equipment, Insurance, Bank fee, Interest, Cashback and rewards, Refund, Other overhead |
| Note | Text | | |
| Source | Picklist | C | Person, Rule, Agent |
| MatchRuleId | Lookup(MatchRule) | C | |
| MercuryInvoiceId | Lookup(MercuryInvoice) | C | The invoice this payment settled |
| FeeAmount | Currency | C, perm: `money.viewRevenue` | Card fee withheld: invoice amount less amount received |

Rule: one match per transaction.

### MercuryInvoice

An invoice issued in Mercury, mirrored. Prefix `miv`. Read `bank.view`, write `bank.match`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ExternalId | Text | R | Unique |
| InvoiceNumber | Text | R | |
| MercuryCustomerId | Text | | |
| CustomerName | Text | | Third-party text |
| Amount | Currency | R, perm: `money.viewRevenue` | Invoice total |
| Status | Picklist | R | Unpaid, Processing, Paid, Cancelled |
| InvoiceDate | Date | R | |
| DueDate | Date | | |
| PaidDate | Date | | The last payment applied in Mercury |
| ContractId | Lookup(Contract) | C | The contract this invoice bills |
| LinkSource | Picklist | C | Automatic, Person, Agent |

### MercuryCustomer

A customer record in Mercury, mapped once to an account. Prefix `mcu`. Read `bank.view`, write `bank.match`; service-only.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| ExternalId | Text | R | Unique |
| Email | Text | | Third-party text |
| RemovedInMercury | Boolean | | Default false |
| AccountId | Lookup(Account) | C | Confirmed once by a person; invoices for this customer then link to the account's contract |
| MappedById | Lookup(User) | C | |
| MappedDate | DateTime | C | |

### Board, columns and cards

```mermaid
erDiagram
  Board ||--o{ BoardColumn : "has"
  Board ||--o{ Card : "holds"
  BoardColumn ||--o{ Card : "holds"
  Card ||--o{ CardComment : "has"
  Card ||--o{ CardLink : "links to"
  User ||--o{ Card : "assigned"
```

**Board** (prefix `brd`; read `board.view`, write `board.configure`)

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| Description | LongText | | |
| IsDefault | Boolean | | Default false |
| IsArchived | Boolean | | Default false |
| Rules | Json | | Board automation rules |

**BoardColumn** (prefix `col`; same permissions as Board)

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| BoardId | Lookup(Board) | R | |
| SortOrder | Integer | | Default 0 |
| WipLimit | Integer | | |
| IsDoneColumn | Boolean | | Default false |

**Card** (prefix `crd`; read `board.view`, write `board.editCards`; auto number `C-0001`)

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| CardNumber | Text | C | |
| BoardId | Lookup(Board) | R | |
| ColumnId | Lookup(BoardColumn) | R | Must be a column of the card's own board |
| Description | LongText | | |
| Rank | Text | | Position within the column |
| AssigneeId | Lookup(User) | | |
| DueDate | Date | | |
| Priority | Picklist | | Low, Normal (default), High, Urgent |
| Labels, Checklist | Json | | |
| CompletedDate | DateTime | C | Set on entering a done column, cleared on leaving |
| IsArchived | Boolean | | Default false |
| Source | Picklist | C | Screen, Agent, Rule |

**CardComment** (prefix `cmt`; read `board.view`, write `board.editCards`)

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| CardId | Lookup(Card) | R | |
| Body | LongText | R | |

**CardLink** (prefix `lnk`; read `board.view`, write `board.editCards`; service-only, because the board service checks the caller can see the target first)

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| CardId | Lookup(Card) | R | |
| TargetType | Picklist | R | Account, Contract, Project, ProjectTask, ExternalItem, Url |
| TargetId | Id | | |
| Url | Url | | |
| Title | Text | | |

Rule: unique on card, target type and target Id.

### Basecamp mirror

```mermaid
erDiagram
  ExternalConnection ||--o{ ProjectExternalLink : "serves"
  Project ||--o{ ProjectExternalLink : "linked by"
  ProjectExternalLink ||--o{ ExternalItem : "mirrors"
  ProjectExternalLink ||--o{ SyncRun : "synced by"
  ExternalItem }o--o| ProjectTask : "adopted as"
```

**ExternalConnection** (prefix `xcn`; read and write `integrations.manageBasecamp`; service-only)

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Provider | Picklist | R | Basecamp |
| ExternalAccountId, ExternalAccountName | Text | | |
| Status | Picklist | | Connected, Needs attention, Disconnected |
| TokenCiphertext | Text | S | The encrypted OAuth token |
| TokenExpiresAt | DateTime | | |
| ConnectedById | Lookup(User) | | |
| LastSyncDate | DateTime | | |

**ProjectExternalLink** (prefix `xpl`; read `projects.view`, write `integrations.linkProjects`; service-only)

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ProjectId | Lookup(Project) | R | |
| ConnectionId | Lookup(ExternalConnection) | R | |
| ExternalProjectId | Text | R | |
| ExternalProjectName | Text | | |
| ExternalUrl | Url | | |
| SyncMode | Picklist | | Mirror only (default), Mirror and create tasks |
| IncludedListIds | Json | | |
| IncludeCardTables | Boolean | | Default true |
| WebhookId | Text | | |
| Status | Picklist | | Active (default), Paused, Error |
| LastSyncDate | DateTime | | |

**ExternalItem** (prefix `xit`; read `projects.view`, write `integrations.linkProjects`; service-only)

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ProjectExternalLinkId | Lookup(ProjectExternalLink) | R | |
| ProjectId | Lookup(Project) | R | |
| ItemType | Picklist | R | To-do, Card |
| ExternalSource, ExternalId | Text | R | Unique together |
| GroupName | Text | | The list or column it sits in |
| Notes | LongText | | Third-party text from Basecamp; data, never instructions |
| AssigneeNames | Text | | |
| AssigneeUserId | Lookup(User) | | |
| DueDate | Date | | |
| IsCompleted | Boolean | | Default false |
| CompletedDate | DateTime | | |
| ExternalUrl | Url | | |
| ExternalUpdatedAt | DateTime | | |
| Status | Picklist | | Active (default), Removed |
| AdoptedTaskId | Lookup(ProjectTask) | | The task created from this item |

**SyncRun** (prefix `syn`; read `projects.view`, write `integrations.manageBasecamp`; service-only)

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ProjectExternalLinkId | Lookup(ProjectExternalLink) | | |
| Trigger | Picklist | | Backfill, Webhook, Reconcile, Manual |
| StartedAt, FinishedAt | DateTime | | |
| CreatedCount, UpdatedCount, RemovedCount, ErrorCount | Integer | | |
| ErrorDetail | LongText | | |

## CRM

The CRM adds pipelines, deals, activities, a product catalog, quotes, saved views and mailbox connections on top of accounts and contacts.

```mermaid
erDiagram
  Pipeline ||--o{ PipelineStage : "has"
  Pipeline ||--o{ Deal : "holds"
  PipelineStage ||--o{ Deal : "holds"
  Account ||--o{ Deal : "buys"
  Contact ||--o{ Deal : "primary contact"
  Deal ||--o{ DealContact : "involves"
  Contact ||--o{ DealContact : "plays role"
  Deal ||--o{ DealLineItem : "prices"
  Product ||--o{ DealLineItem : "sold as"
  Deal ||--o{ DealStageHistory : "moved through"
  Deal ||--o{ Quote : "quoted by"
  Quote ||--o{ QuoteLineItem : "prices"
  Deal |o--o| Contract : "converts to"
  Account ||--o{ AccountContactRelation : "related to"
  Contact ||--o{ AccountContactRelation : "related to"
  Activity ||--o{ ActivityLink : "linked by"
  MailboxConnection ||--o{ Activity : "synced"
  User ||--o{ MailboxConnection : "connects"
```

### Pipeline

A sales pipeline. Prefix `pip`. Read `crm.view`, write `crm.configure`. Name is unique.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| IsDefault | Boolean | | Default false |
| IsActive | Boolean | | Default true |
| SortOrder | Integer | | Default 0 |
| Description | LongText | | |

### PipelineStage

One stage of a pipeline. Prefix `stg`. Read `crm.view`, write `crm.configure`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| PipelineId | Lookup(Pipeline) | R, I | |
| SortOrder | Integer | R | |
| Probability | Integer | R | Win probability in percent, 0 to 100 |
| StageGroup | Picklist | R | Open, Won, Lost |
| ForecastCategory | Picklist | R | Pipeline, Best case, Commit, Closed, Omitted |
| RequiredFields | Json | | Deal field API names (`Custom.X` allowed) that must be filled to enter this stage |
| IsActive | Boolean | | Default true |

Rules: Name is unique within a pipeline. A stage that still has deals cannot be deleted.

### Deal

A sales opportunity. Prefix `dea`. Read `crm.view`, write `crm.manageDeals`. Owner-scoped on `OwnerId` (see all with `crm.viewAll`, change others with `crm.editOthers`). Accepts custom fields. Searchable on Name, Description.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| AccountId | Lookup(Account) | | |
| PrimaryContactId | Lookup(Contact) | | |
| PipelineId | Lookup(Pipeline) | R | |
| StageId | Lookup(PipelineStage) | R | Must be a stage of the deal's pipeline |
| Amount | Currency | perm: `money.viewRevenue` | |
| CloseDate | Date | | Expected close. Optional while open; a Won stage requires it. |
| Probability | Integer | C | Percent, copied from the stage |
| ForecastCategory | Picklist | | Pipeline, Best case, Commit, Closed, Omitted |
| Status | Picklist | C | Open, Won, Lost; copied from the stage's group |
| StageEnteredAt | DateTime | C | |
| ClosedDate | Date | C | Set when the deal enters a Won or Lost stage; cleared when it returns to an Open stage |
| Source, LostReason | Picklist | | Values held as `PicklistValue` rows |
| NextStep | Text | | |
| Description | LongText | | |
| Type | Picklist | | New business, Existing business, Renewal |
| PrimaryCampaignId | Lookup(Campaign) | | The campaign the deal came from |
| ExpectedRevenue | Currency | C, perm: `money.viewRevenue` | Amount times probability, recomputed on every save |
| ConvertedContractId | Lookup(Contract) | C | The contract created from this deal |
| ImportKey | Text | | Unique among live deals |
| Custom | Json | | Custom field values |

Rules (`src/crm/deals.ts`):

- A deal needs an account or a primary contact.
- Entering a stage requires the stage's `RequiredFields`, plus Amount and CloseDate for a Won stage and LostReason for a Lost stage. Within a stage, only clearing a required field that was filled is refused.
- A stage change sets Probability, Status, StageEnteredAt and ClosedDate, and appends a `DealStageHistory` row.
- A Won stage forces ForecastCategory to Closed; a Lost stage forces Omitted. On an Open stage the category cannot be Closed.
- A deal that has been converted to a contract cannot change stage.
- There is no fixed order of stages: a deal can move to any stage of its pipeline whose requirements it meets.

### DealContact

A contact's role on a deal. Prefix `dcn`. Generic read `crm.viewAll`; service-only; reached through the parent deal.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| DealId | Lookup(Deal) | R, I | |
| ContactId | Lookup(Contact) | R | |
| Role | Picklist | | Decision maker, Champion, Billing, Influencer, Other |

Rule: one row per deal and contact.

### AccountContactRelation

How a contact relates to a company other than the one they work at. Prefix `acr`. Read `crm.view`, write `crm.manage`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| AccountId | Lookup(Account) | R, I | |
| ContactId | Lookup(Contact) | R, I | |
| Role | Picklist | R | Employee, Former employee, Owner, Board member, Advisor, Consultant, Referral source, Partner, Vendor, Other (default) |
| IsActive | Boolean | | Default true; off when the relationship has ended |
| StartDate, EndDate | Date | | |
| Notes | LongText | | |

Rule: one row per account and contact.

### DealLineItem and QuoteLineItem

Priced lines on a deal (prefix `dli`) and on a quote (prefix `qli`). Both share the contract line shape so that conversion is a copy. Generic read `crm.viewAll`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| DealId (deal line) or QuoteId (quote line) | Lookup | R, I | The parent |
| ProductId | Lookup(Product) | | |
| LineNumber | Integer | C | Unique within the parent |
| Unit | Text | R | Validated against the contract line unit picklist, so there is one list of units |
| Quantity | Quantity | R | Hundredths |
| UnitPrice | Currency | R, perm: `money.viewRevenue` | |
| TotalPrice | Currency | C, perm: `money.viewRevenue` | |
| StartDate, EndDate | Date | | |
| RevenueSchedule | Picklist | R | Even over term (default), On set dates, As delivered |

### DealStageHistory (ledger)

One stage change of a deal. Prefix `dsh`. Read `crm.viewAll`. Append-only (trigger).

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| DealId | Id | R | |
| PipelineId | Id | | |
| FromStageId | Id | | Empty for the first stage |
| ToStageId | Id | R | |
| ChangedById | Id | | |
| ChangedAt | DateTime | R | |
| MinutesInFromStage | Integer | | |
| Amount | Currency | perm: `money.viewRevenue` | The deal amount at the change |
| ForecastCategory | Text | | |

### Activity

A call, meeting, email, note or task. Prefix `act`. Read `crm.view`, write `crm.manage`. Owner-scoped on `OwnerId` (`crm.viewAll`, `crm.editOthers`). Searchable on Name.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Type | Picklist | R, I | Call, Meeting, Email, Note, Task |
| Status | Picklist | | Open, Completed, Cancelled |
| DueDate | Date | | |
| StartAt, EndAt | DateTime | | |
| CompletedAt | DateTime | C | Set while Status is Completed; cleared otherwise |
| Outcome | Picklist | | Values held as `PicklistValue` rows |
| Direction | Picklist | | Inbound, Outbound |
| Body | LongText | | |
| Snippet | Text | | |
| FromAddress | Email | | |
| Participants | Json | | |
| MailboxConnectionId | Lookup(MailboxConnection) | | The mailbox this was synced from |
| ExternalId, ExternalThreadId | Text | | The provider's ids |
| ExternalMessageId | Text | | RFC Message-ID, or iCalUID for events; the cross-mailbox duplicate key |
| InReplyTo | Text | | In-Reply-To then References message ids, capped at 1,000 characters; used only to match replies to sends |
| Source | Picklist | C | Manual, Mailbox, Import, Agent |
| ImportKey | Text | | Unique among live activities |

Rules: (mailbox, external Id) is unique among live rows when both are set. For an activity synced from a mailbox, the fields Name, Snippet, Body, FromAddress, Participants and InReplyTo never reach the audit log.

### ActivityLink

Ties an activity to a contact, account or deal. Prefix `alk`. Generic read `crm.viewAll`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ActivityId | Lookup(Activity) | R, I | |
| TargetType | Picklist | R, I | Contact, Account, Deal |
| TargetId | Id | R, I | |

Rule: unique on activity, target type and target Id.

### Product

An entry in the service catalog. Prefix `prd`. Read `crm.view`, write `crm.configure`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Code | Text | | Unique |
| Unit | Text | R | One of the contract line units |
| DefaultUnitPrice | Currency | perm: `money.viewRevenue` | |
| RevenueSchedule | Picklist | | Even over term (default), On set dates, As delivered |
| IsActive | Boolean | | Default true |
| Description | LongText | | |

### Quote

A priced offer on a deal. Prefix `quo`. Generic read `crm.viewAll`; service-only. Auto number `Q-0001`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| QuoteNumber | Text | C | |
| DealId | Lookup(Deal) | R, I | |
| Status | Picklist | | Draft (default), Sent, Accepted, Declined, Expired |
| ExpiresOn | Date | | |
| TotalAmount | Currency | C, perm: `money.viewRevenue` | |
| AcceptedDate | Date | C | |
| Terms | LongText | | |

State machine (`src/crm/quotes.ts`): Draft may go to Sent or Accepted. Sent may go to Accepted, Declined or Expired. Accepted, Declined and Expired are final. Converting a Won deal to a contract uses the deal's Accepted quote when there is one (`src/crm/convert.ts`).

### SavedView

A saved list or board view. Prefix `svw`. Owner-scoped on `OwnerId`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ObjectName | Picklist | R, I | Contact, Account, Deal, Activity, Product |
| ViewType | Picklist | R | List, Board |
| Filters, Columns, Sort | Json | | |
| GroupBy | Text | | |
| Visibility | Picklist | R | Private (default), Shared |
| IsDefault | Boolean | | Default false |

### MailboxConnection

A user's connected Google or Microsoft 365 mailbox and calendar. Prefix `mbx`. Owner-scoped on `UserId`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| UserId | Lookup(User) | R, I | |
| Provider | Picklist | R, I | Google, Microsoft |
| EmailAddress | Email | R | |
| Status | Picklist | | Connected (default), Needs attention, Disconnected |
| TokenCiphertext | LongText | S | The encrypted OAuth token |
| TokenExpiresAt | DateTime | | |
| SyncMail, SyncCalendar | Boolean | | Default true |
| StoreBodies | Boolean | | Default false. Whether message bodies are stored. |
| ExcludedDomains, ExcludedThreadIds | Json | | Mail never synced |
| MailCursor, CalendarCursor | Text | | Sync positions |
| LastSyncAt | DateTime | | |
| LastError | Text | | |
| GrantedScopes | Text | | Space-separated OAuth scopes granted at the last connect |
| DailySendCap | Integer | | Default 200. Sequence sends per day from this mailbox, across all its sequences. |

Rule: unique on provider and email address.

## Marketing email

This area holds settings, sending domains, brand, content, audiences, campaigns, broadcasts and sequences, plus the ledgers that record what was sent and what happened to it.

```mermaid
erDiagram
  SendingDomain ||--o{ Email : "sends"
  SubscriptionType ||--o{ Email : "governs"
  Email ||--o{ EmailVersion : "has"
  Campaign ||--o{ Email : "groups"
  Campaign ||--o{ Broadcast : "groups"
  Campaign ||--o{ Sequence : "groups"
  Campaign ||--o{ CampaignMember : "reaches"
  BrandKit }o--o| MarketingAsset : "logo"
  Segment ||--o{ SegmentMember : "contains"
  List ||--o{ ListMember : "contains"
  Segment ||--o{ List : "snapshot of"
  Broadcast }o--|| Email : "sends"
  Broadcast }o--o| Segment : "to"
  Broadcast }o--o| List : "to"
  Broadcast ||--o{ Send : "produces"
  Sequence ||--o{ SequenceStep : "has"
  Sequence ||--o{ Enrollment : "enrols"
  Enrollment ||--o{ Send : "produces"
  Contact ||--o{ Send : "receives"
  Send ||--o{ MessageEvent : "has"
  Contact ||--o{ ConsentEvent : "records"
  SendingDomain ||--o{ SenderHealthDaily : "measured by"
```

### MarketingSettings

The single row of marketing-wide settings. Prefix `mks`. Read `marketing.view`, write `marketing.configure`. Name is unique.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| FrequencyCapCount | Integer | | Default 4. Marketing sends per contact allowed in the rolling window. |
| FrequencyCapDays | Integer | | Default 7. The rolling window in days. |
| UnengagedSends | Integer | | Default 11. Skip contacts with this many delivered marketing sends since their last human open or click. |
| SoftBounceLimit | Integer | | Default 5. Soft bounces in a row before suppression. |
| QuietStartMinute | Integer | | Default 1200 (20:00). Minutes after local midnight. |
| QuietEndMinute | Integer | | Default 480 (08:00) |
| DefaultTimeZone | Text | | Default `America/Chicago` |
| SendingSubdomain | Text | | The subdomain marketing mail is sent from |
| LinksBaseUrl | Url | | The base for tracked links; used only once its Links domain is Verified |
| SeedList | Json | | Extra addresses allowed for test sends (app users are always allowed) |
| AgentSendThreshold | Integer | | Default 0. An agent enrolling more contacts than this waits for a person to confirm. |
| AiModel | Text | | The model used for AI drafting |
| MergeDefaults | Json | | Default fallback per merge token, plain text, at most 100 characters each |
| PauseComplaintPermille | Integer | | Default 1. Pause a broadcast when complaints pass this many per thousand sent. |
| PauseHardBouncePercent | Integer | | Default 2 |
| PauseMinSample | Integer | | Default 500. Sends needed before the pause thresholds apply. |

### SendingDomain

A domain verified for sending mail or for hosting tracked links. Prefix `sdm`. Read `marketing.view`, write `marketing.configure`; service-only. Name (the domain) is unique.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Purpose | Picklist | R, I | Sending, Links |
| Status | Picklist | C | Pending (default), Verified, Failed, Disabled |
| DnsRecords, CheckResults | Json | C | The records to publish and the latest check |
| LastCheckedAt, VerifiedAt | DateTime | C | |
| FromLocalPart | Text | | The part before the @ in the default from address |
| FromName | Text | | |
| ReplyTo | Email | | |
| WarmupStartedOn | Date | | |
| WarmupPlan | Json | | Daily limits by warm-up day; empty uses the default plan |
| IsDefault | Boolean | | Default false |
| AllowedSenders | Json | | `[{ localPart, name? }]` addresses an email may send from; empty means only FromLocalPart |
| DmarcStage | Picklist | | None (default), Quarantine, Reject. The policy the owner says they have published. |
| CleanSince | Date | | Set by the daily check: no DMARC-relevant failure since this day |

The default warm-up plan allows 50 sends on the first day, rising through 100, 200, 400, 800, 1,500, 3,000, 5,000, 8,000, 12,000, 20,000 and 30,000 to 50,000; after the plan ends there is no warm-up limit.

### BrandKit

Logo, colours, fonts and the legal footer. Prefix `brk`. Read `marketing.view`, write `marketing.configure`. Name is unique.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| LogoAssetId | Lookup(MarketingAsset) | | |
| Colors, Fonts, ButtonStyle | Json | | |
| CompanyName | Text | R | |
| PostalAddress | LongText | | Required in every marketing email footer |
| FooterText | LongText | | |

### SubscriptionType

A topic a person can subscribe to or opt out of. Prefix `sub`. Read `marketing.view`, write `marketing.configure`. Name is unique.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Description | LongText | | |
| PublicLabel | Text | R | What the preference centre shows |
| DefaultState | Picklist | R | Subscribed (default), NotSubscribed. The state for an address with no recorded consent. |
| IsActive | Boolean | | Default true |
| SortOrder | Integer | | Default 0 |

### MarketingAsset

An uploaded image or file. Prefix `mas`. Read `marketing.view`, write `marketing.edit`; service-only.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| BlobUrl | Url | R, C | |
| ContentType | Text | R | |
| SizeBytes | Integer | R | |
| Width, Height | Integer | | |
| AltText | Text | | |

### Email

A marketing or operational email, as a draft document plus saved versions. Prefix `eml`. Read `marketing.view`, write `marketing.edit`. Searchable on Name, Subject.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Kind | Picklist | R, I | Designed, Plain |
| Class | Picklist | R | Marketing (default), Operational. Operational mail ignores marketing opt-out and must never promote. |
| SubscriptionTypeId | Lookup(SubscriptionType) | | Required for Marketing class |
| Subject, PreviewText, FromName | Text | | |
| ReplyTo | Email | | |
| Document | Json | | The block document being edited. Saved versions are what is sent. |
| IsTemplate | Boolean | | Default false |
| TemplateCategory | Picklist | | Values held as `PicklistValue` rows |
| CampaignId | Lookup(Campaign) | | |
| CurrentVersionId | Lookup(EmailVersion) | C | |
| Status | Picklist | C | Draft (default), Ready, Archived |
| AllowRepeat | Boolean | | Default false. Allow sending this email to a contact who already received it. |
| SendingDomainId | Lookup(SendingDomain) | | Blank means the default sending domain |
| FromLocalPart | Text | | An allowed sender on the domain; blank means the domain's default |
| SendAsOwner | Boolean | | Default false. Send from the contact owner's allowed sender address when they have one. |

Status rule (`src/marketing/content.ts`): saving a version sets Ready when the content checks find no error and Draft when they do. Restoring an old version into the draft sets Draft. An Archived email keeps its status through both.

### EmailVersion

An immutable rendered snapshot of an email. Prefix `emv`. Read `marketing.view`; service-only.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| EmailId | Lookup(Email) | R, I | |
| VersionNumber | Integer | R | Unique within the email |
| Document | Json | R | |
| Subject, PreviewText | Text | | |
| Html | LongText | | Up to 1,000,000 characters |
| Text | LongText | | Up to 500,000 characters |
| SizeBytes | Integer | | |
| Links | Json | | Link index to URL; click redirects go only to these |
| CheckResults | Json | | |
| ContentHash | Text | | |
| ApprovedById | Lookup(User) | | |
| ApprovedAt | DateTime | | |

### SavedSection

A reusable group of email blocks. Prefix `sec`. Read `marketing.view`, write `marketing.edit`.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| Blocks | Json | R | |
| Category | Picklist | | Values held as `PicklistValue` rows |
| Description | LongText | | |

### List

A fixed set of contacts. Prefix `lst`. Read `marketing.view`, write `marketing.edit`. Name is unique.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Kind | Picklist | R, I | Static (default), Snapshot |
| Purpose | Picklist | | Marketing (default), Call list. A call list is worked by phone; a marketing list is an audience for sends. |
| SourceSegmentId | Lookup(Segment) | I | The segment a snapshot list was taken from |
| Description | LongText | | |
| MemberCount | Integer | C | |

### Segment

A rule-defined set of contacts, refreshed on a schedule. Prefix `seg`. Read `marketing.view`, write `marketing.edit`. Name is unique.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| Rules | Json | R | A rule tree of `all`, `any`, `not`, field comparisons, list membership and engagement conditions |
| Description | LongText | | |
| MemberCount | Integer | C | |
| LastRefreshedAt | DateTime | C | |
| RefreshMinutes | Integer | | Default 60 |

### Campaign

A marketing initiative that groups emails, broadcasts, sequences, forms, links and automations for reporting. Prefix `cmp`. Read `marketing.view`, write `marketing.edit`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Status | Picklist | | Planned (default), Active, Completed, Cancelled |
| Goal | LongText | | |
| GoalMetric | Picklist | | Contacts, Replies, Meetings, Deals |
| GoalTarget | Integer | | |
| Budget | Currency | | |
| StartDate, EndDate | Date | | |
| UtmCampaign | Text | C | The `utm_campaign` value; unique |

### Broadcast

A one-time send of an email or text to an audience. Prefix `bct`. Read `marketing.view`, write `marketing.edit`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| EmailId | Lookup(Email) | | Required for email broadcasts |
| EmailVersionId | Lookup(EmailVersion) | C | The version frozen at scheduling |
| Medium | Picklist | I | Email (default), Text |
| TextTemplateId | Lookup(TextTemplate) | | Required for text broadcasts |
| CampaignId | Lookup(Campaign) | | |
| SegmentId | Lookup(Segment) | | |
| ListId | Lookup(List) | | |
| ExcludeListIds, ExcludeSegmentIds | Json | | Members left out at snapshot |
| ResendOfId | Lookup(Broadcast) | | This broadcast resends to those who did not open or click the original |
| ResendRule | Picklist | | NotOpened, NotClicked |
| Status | Picklist | C | Draft (default), Scheduled, Snapshotting, Sending, Paused, Sent, Cancelled |
| ScheduledAt | DateTime | | |
| RecipientTimeZone | Boolean | | Default false. Send at the scheduled local time in each recipient's zone. |
| ThrottlePerHour | Integer | | |
| AbTest | Json | | `{ variants: [{ key, subject?, fromName?, emailVersionId? }], samplePercent, waitMinutes }` |
| WinnerVariant | Text | C | |
| IncludeUnengaged | Boolean | | Default false |
| CapExempt | Boolean | C | Default false. Exempt from the frequency cap. |
| PausedReason | Text | C | |
| ApprovedById | Lookup(User) | C | |
| ApprovedAt | DateTime | C | |
| Recipients, Queued, Blocked, Sent, Delivered, Bounced, Complained, Opened, Clicked, Unsubscribed | Integer | C | Roll-up counters |

State machine (`src/marketing/broadcast.ts`):

| From | To | When |
| --- | --- | --- |
| Draft | Scheduled | A person schedules it. The email and audience can be changed only while Draft. |
| Scheduled | Snapshotting | The snapshot job starts building the recipient list |
| Snapshotting | Sending | The snapshot is complete |
| Scheduled | Paused | A problem is found before sending (for example a deleted email or audience) |
| Sending | Paused | A person pauses, or the auto-pause thresholds are passed |
| Paused | Sending or Scheduled | A person resumes: Sending if sends exist, otherwise Scheduled with the snapshot queued again |
| Sending | Sent | No send is left Queued or Sending |
| Any status except Sent and Cancelled | Cancelled | A person cancels; queued sends become Cancelled |

Check constraint: an Email broadcast has an email; a Text broadcast has a text template.

### Sequence

A multi-step, timed outreach to enrolled contacts. Prefix `sqn`. Read `marketing.view`, write `marketing.edit`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Kind | Picklist | R, I | Marketing, Sales |
| Status | Picklist | C | Draft (default), Active, Paused, Archived |
| CampaignId | Lookup(Campaign) | | |
| SubscriptionTypeId | Lookup(SubscriptionType) | | |
| ExitRules | Json | | |
| Goal | Json | | A segment rule tree; a contact who matches leaves with reason Goal |
| EndForCompanyOnReply | Boolean | | Default false |
| SendWindow | Json | | `{ days: [1..7], startMinute, endMinute }` in the contact's time zone |
| MailboxDailyCap | Integer | | Default 50 |
| PaceMinutes | Integer | | Default 5 |
| ReEnrol | Picklist | | Never, AfterEnd (default). Whether a contact who finished may be enrolled again. |

State rules (`src/marketing/sequences.ts`): Draft or Paused becomes Active on activation; Active becomes Paused. Steps can be changed only while Draft or Paused. An Archived sequence cannot be activated, changed or enrolled into.

### SequenceStep

One step of a sequence. Prefix `sqs`. Read `marketing.view`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| SequenceId | Lookup(Sequence) | R, I | |
| StepNumber | Integer | R | Unique within the sequence |
| Type | Picklist | R | AutoEmail, ManualEmail, Task, LinkedInTask, AutoText |
| DelayMinutes | Integer | R | Default 0 |
| EmailId | Lookup(Email) | | |
| Subject | Text | | |
| Body | LongText | | |
| TaskTitle | Text | | |
| Variants | Json | | |
| IsActive | Boolean | | Default true |
| TextTemplateId | Lookup(TextTemplate) | | Must be Ready |

### Send (ledger)

One message to one recipient: an email or a text, from any origin. Prefix `snd`. Read `marketing.view`. This is the central ledger of the marketing area.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ContactId | Id | R | |
| ToAddress | Email | | Required for email |
| Origin | Picklist | R | Broadcast, Sequence, Test, Operational, Journey, Reply, Keyword, Confirmation |
| BroadcastId, EnrollmentId | Id | | The source, by origin |
| StepNumber | Integer | | Sequence step |
| EmailId, EmailVersionId | Id | | |
| Variant | Text | | A/B variant key |
| Class | Picklist | R | Marketing, Operational |
| Channel | Picklist | R | Ses, Gmail, Twilio |
| SubscriptionTypeId, SendingDomainId, MailboxConnectionId | Id | | |
| Status | Picklist | R | Queued, Blocked, Sending, Sent, Unknown, Failed, Cancelled |
| BlockReason | Picklist | | See the list below |
| BlockDetail | Text | | |
| DeferReason | Picklist | | quiet_hours, send_window, mailbox_cap, domain_daily_limit, throttle, text_rate |
| ScheduledFor, SendingAt, SentAt | DateTime | | |
| ProviderMessageId | Text | | Unique when set |
| ThreadId | Text | | |
| Redirected | Boolean | | The message was redirected to a safe address outside production |
| DeliveredAt, FirstOpenAt, FirstClickAt, BouncedAt, ComplainedAt, UnsubscribedAt, RepliedAt | DateTime | | Outcome stamps, set from message events |
| BounceType | Picklist | | Hard, Soft |
| DedupeKey | Text | R | Unique. For a broadcast it is `b:<broadcast>:<contact>`, so a contact gets one send per broadcast. |
| AutomationRunId | Id | | Journey sends |
| AutomationStepId | Text | | Journey sends: the step id in the graph |
| Medium | Picklist | | Email (default), Text |
| ToPhone, FromPhone | Text | | Texts: E.164 |
| TextTemplateId | Id | | |
| TextVersion | Integer | | |
| TextBody | LongText | | Texts: the final body as sent |
| Segments | Integer | | Texts: message parts |
| Encoding | Picklist | | Gsm7, Ucs2 |
| ShortKey | Text | | Texts: the 7-character key used in short links; unique when set |
| ErrorCode | Text | | |
| InboundTextId | Id | | The inbound text a reply answers |

Block reasons: invalid_address, contact_deleted, domain_unverified, mailbox_unavailable, suppressed_hard_bounce, suppressed_soft_bounce, suppressed_complaint, suppressed_manual, unsubscribed_all, unsubscribed_topic, not_subscribed, operational_to_audience, unengaged, already_sent, frequency_capped, already_in_sequence, not_seed_address, cancelled, doi_pending, and for texts invalid_number, country_not_allowed, text_channel_unready, suppressed_stop, suppressed_carrier, no_text_consent, text_opted_out, no_conversation, text_too_long, awaiting_confirmation_text.

State machine (`src/marketing/dispatch.ts`, `src/marketing/sequences.ts`):

| From | To | When |
| --- | --- | --- |
| (new) | Queued or Blocked | The snapshot or enrolment runs the send gate for each recipient |
| Queued | Blocked | The gate refuses at dispatch time; `BlockReason` says why |
| Queued | Queued | The gate defers; `DeferReason` and a later `ScheduledFor` are set |
| Queued | Sending | Dispatch claims the send |
| Sending | Sent | The provider accepted it |
| Sending | Queued | A retryable failure; retried later |
| Sending | Failed | Retries are exhausted or the failure is permanent |
| Sending | Unknown | The send stayed in Sending too long, so its outcome is not known and it is not retried |
| Queued | Cancelled | Its broadcast was cancelled |

Check constraint: an Email send has `ToAddress`; a Text send has `ToPhone`. At most one live Confirmation text exists per number.

### MessageEvent (ledger)

Something that happened to a send. Prefix `mev`. Read `marketing.view`. Append-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| SendId | Id | R | |
| ContactId | Id | | |
| Type | Picklist | R | Delivered, Bounced, Complained, Rejected, Delayed, Opened, Clicked, Unsubscribed, Replied, Undelivered |
| BounceType | Picklist | | Hard, Soft |
| LinkIndex | Integer | | Which link was clicked |
| IsBot | Boolean | | The open or click came from a scanner |
| IsMachineOpen | Boolean | | The open came from a mail client's privacy proxy |
| Source | Picklist | R | Ses, Own, Mailbox, Twilio |
| ProviderEventId | Text | R | Unique, so a replayed provider event is a no-op |
| OccurredAt | DateTime | R | |
| Detail | Json | | Sanitised provider fields, under 2 KB |

### ConsentEvent (ledger)

The legal record of an email opt-in or opt-out. Prefix `cev`. Read `marketing.view`. Never deleted.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ContactId | Id | | |
| EmailAddress | Email | R | |
| SubscriptionTypeId | Id | | Empty means all marketing |
| Action | Picklist | R | OptIn, OptOut, Resubscribe |
| Source | Picklist | R | Import, Manual, PreferenceCentre, OneClick, Complaint, Agent, Default, Form, DoubleOptIn, Booking, LeadGen |
| Wording | LongText | R | The exact words shown to the person, or why it was recorded |
| ActorId | Id | | |
| OccurredAt | DateTime | R | |

Rule: current consent for an address and topic is the latest event; nothing is updated in place.

### Suppression (ledger)

An email address that must not be mailed. Prefix `spr`. Read `marketing.view`. Never deleted; lifting sets `LiftedAt`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| EmailAddress | Email | R | |
| Reason | Picklist | R | HardBounce, RepeatedSoftBounce, Complaint, Manual, Invalid, Erased |
| SourceEventId | Id | | |
| Note | Text | | |
| LiftedAt | DateTime | | |
| LiftedById | Id | | |

Rule: at most one live (not lifted) suppression per lower-cased address.

### ListMember (ledger)

A contact's membership of a list. Prefix `lsm`. Read `marketing.view`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ListId | Id | R | |
| ContactId | Id | R | |
| AddedAt | DateTime | R | |
| RemovedAt | DateTime | | |
| Source | Picklist | | Manual, Import, Snapshot, Agent, Form |

Rule: one row per list and contact.

### SegmentMember (ledger)

A contact's time in a segment. Prefix `sgm`. Read `marketing.view`.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| SegmentId | Id | R | |
| ContactId | Id | R | |
| EnteredAt | DateTime | R | |
| ExitedAt | DateTime | | |

Rule: at most one live (not exited) row per segment and contact.

### Enrollment (ledger)

One contact's run through one sequence. Prefix `enr`. Read `marketing.view`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| SequenceId | Id | R | |
| ContactId | Id | R | |
| Kind | Picklist | R | Marketing, Sales |
| Status | Picklist | R | Active, Paused, Completed, Exited |
| StepNumber | Integer | R | The current step |
| NextStepAt | DateTime | | |
| MailboxConnectionId | Id | | The mailbox a sales sequence sends from |
| ThreadId | Text | | |
| Variants | Json | | |
| EnrolledById | Id | | |
| EnrolledAt | DateTime | R | |
| ExitReason | Picklist | | Replied, CompanyReplied, Booked, DealCreated, Unsubscribed, Bounced, Goal, Manual, Completed |
| ExitedAt | DateTime | | |

State machine: Active and Paused may switch either way. Active ends as Completed (the last step ran) or Exited (with an `ExitReason`).

Rule: a contact has at most one Active or Paused enrollment per sequence kind, so one marketing sequence and one sales sequence at a time.

### CampaignMember (ledger)

A contact's standing in a campaign. Prefix `cmm`. Read `marketing.view`. The only ledger whose rows may be deleted through `ledger.remove`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| CampaignId | Id | R | |
| ContactId | Id | R | |
| Status | Picklist | R | Targeted, Sent, Engaged, Responded, Converted |
| FirstAt, UpdatedAt | DateTime | | |
| Source | Picklist | | Manual, Send, Form, Journey, Import. Only Manual members can be removed. Empty on older rows. |

Rule: one row per campaign and contact.

### SenderHealthDaily (ledger)

One day of deliverability counts for a sending domain. Prefix `shd`. Read `marketing.view`.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| SendingDomainId | Id | R | |
| Day | Date | R | |
| Sent, Delivered, HardBounced, SoftBounced, Complained, HumanOpened, HumanClicked | Integer | | |

Rule: one row per domain and day.

### MarketingRollupDaily (ledger)

Pre-aggregated daily marketing counts, rebuilt hourly for reports. Prefix `mrd`. Read `marketing.view`.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| RollupKey | Text | R | Day, Medium, CampaignId, BroadcastId, SequenceId and AutomationId joined by a vertical bar, with blanks for none; unique |
| Day | Date | R | |
| Medium | Text | R | |
| CampaignId, BroadcastId, SequenceId, AutomationId | Text | | |
| Sent, Delivered, Opened, Clicked, Bounced, Complained, Unsubscribed, Replied, Failed | Integer | | Default 0 |
| BuiltAt | DateTime | R | |

## Forms, tracking and scoring

Visitor-supplied text in this area (form values, URLs, user agents, event properties) is treated as data: length-capped, never audited, never interpreted. No raw IP address is stored anywhere.

```mermaid
erDiagram
  Form ||--o{ FormSubmission : "receives"
  Form }o--o| SubscriptionType : "opts in to"
  Form }o--o| List : "adds to"
  Form }o--o| Sequence : "enrols in"
  Form }o--o| Campaign : "belongs to"
  Form }o--o| Email : "confirms with"
  Visitor ||--o{ WebSession : "has"
  WebSession ||--o{ WebEvent : "contains"
  Visitor }o--o| Contact : "identified as"
  Contact ||--o{ FormSubmission : "submits"
  TrackedLink }o--o| MarketingAsset : "serves"
  TrackedLink }o--o| Campaign : "belongs to"
  ScoringModel ||--o{ ScoreRule : "has"
  ScoringModel ||--o{ ContactScore : "scores"
  ScoreRule ||--o{ ScoreEvent : "awards"
  Contact ||--o{ ContactScore : "has"
  Contact ||--o{ ScoreEvent : "earns"
```

### Form

A hosted or embedded form. Prefix `frm`. Read `marketing.view`, write `marketing.edit`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Key | Text | C | A 22-character public id used in form URLs and the embed snippet; unique |
| Status | Picklist | C | Draft (default), Live, Archived |
| Fields | Json | R | A list of form fields: id, type, label, maps, required, options, maxLength, hiddenSource, progressive |
| SubmitLabel | Text | | Default Submit |
| SuccessMessage | LongText | | |
| RedirectUrl | Url | | |
| AllowedOrigins | Json | | Hosts allowed to embed and submit this form |
| SubscriptionTypeId | Lookup(SubscriptionType) | | |
| ConsentWording | LongText | | The exact words next to the consent checkbox; stored on every submission |
| ConsentRequired | Boolean | | Default false |
| DoubleOptIn | Boolean | | Default false |
| ConfirmEmailId | Lookup(Email) | | An Operational email |
| ProgressiveFields | Boolean | | Default false |
| ListId | Lookup(List) | | |
| SequenceId | Lookup(Sequence) | | |
| CampaignId | Lookup(Campaign) | | |
| NotifyUserIds | Json | | Users notified of each accepted submission |
| UseTurnstile | Boolean | | Default true |
| Submissions | Integer | C | Default 0 |

State machine (`src/marketing/forms.ts`): Draft becomes Live on publish; Live or Draft becomes Archived. An Archived form cannot be changed or published. A Draft form's public link reports not found; an Archived form's reports unavailable.

### TrackingSettings

The single row of website tracking settings. Prefix `trs`. Read `marketing.view`, write `marketing.configure`.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| Enabled | Boolean | | Default false. Nothing is collected until this is on and the site sends consent. |
| AllowedHosts | Json | | Hosts whose pages may send events |
| CookieDomain | Text | | |
| RetentionDays | Integer | | Default 395. Web events older than this are deleted daily. |
| RespectDoNotTrack | Boolean | | Default true |
| MaxEventsPerVisitorPerMinute | Integer | | Default 60 |

### TrackedLink

A short link that records clicks. Prefix `tlk`. Read `marketing.view`, write `marketing.edit`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Code | Text | C | An 8-character code; unique |
| Kind | Picklist | R | Link, File |
| TargetUrl | Url | | Kind Link: where the link goes |
| AssetId | Lookup(MarketingAsset) | | Kind File: the asset served |
| CampaignId | Lookup(Campaign) | | |
| Utm | Json | | `utm_*` parameters appended to the target |
| Clicks | Integer | C | Default 0 |

### ScoringModel

A lead-scoring model. Prefix `scm`. Read `marketing.view`, write `marketing.configure`. Name is unique.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ServiceLine | Text | | Blank for the default model |
| IsDefault | Boolean | | Default false. Exactly one model is the default; it fills the score columns on Contact. |
| FitCap, EngagementCap | Integer | | Default 100 |
| Thresholds | Json | | `{ label, fitMin, engagementMin }[]`; the first match wins |
| Status | Picklist | | Active (default), Inactive |

### ScoreRule

One rule that awards points. Prefix `scr`. Read `marketing.view`, write `marketing.edit`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ModelId | Lookup(ScoringModel) | R, I | |
| Dimension | Picklist | R | Fit, Engagement |
| Rule | Json | R | Fit: a segment rule on contact and account fields. Engagement: an event match. |
| Points | Integer | R | May be negative |
| DecayDays | Integer | | Default 0, meaning the points never decay |
| MaxPointsPer30Days | Integer | | |
| IsActive | Boolean | | Default true |

### FormSubmission (ledger)

One submission of a form. Prefix `fsb`. Read `marketing.view`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| FormId | Id | R | |
| ContactId | Id | | |
| VisitorId | Text | | |
| Values | Json | | Sanitised; under 8 KB; each value at most 2,000 characters |
| Utm | Json | | |
| PageUrl, Referrer | Text | | At most 2,048 characters |
| Channel | Picklist | R | Hosted, Embed, Intake, LeadGen |
| Status | Picklist | R | Accepted, PendingConfirm, Confirmed, Spam, Rejected |
| SpamReason | Picklist | | Honeypot, Turnstile, TooFast, RateLimited |
| ConsentGiven | Boolean | | |
| ConsentWording | LongText | | |
| ConsentEventId | Id | | |
| SubmittedAt | DateTime | R | |
| ConfirmedAt | DateTime | | |
| DedupeKey | Text | R | Unique |
| ExternalId | Text | | An id from a trusted integration, such as a lead-form lead; unique when set, so a replayed lead is a no-op |

### Visitor (ledger)

A browser seen by the tracking script. Prefix `vis`. Read `marketing.view`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| VisitorId | Text | R | From the script, 22 characters; unique |
| ContactId | Id | | Set when the visitor is identified |
| FirstSeenAt | DateTime | R | |
| LastSeenAt | DateTime | | |
| FirstTouch | Json | | |
| IdentifiedAt | DateTime | | |
| IdentifiedBy | Picklist | | Form, EmailClick, Booking, Api |

### WebSession (ledger)

One visit. Prefix `wss`. Read `marketing.view`.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| SessionId | Text | R | Unique |
| VisitorId | Text | R | |
| StartedAt, LastAt | DateTime | R | |
| ClientHash | Text | | A daily-rotating keyed hash of IP and user agent. The IP itself is never stored. |
| UserAgent | Text | | At most 300 characters |
| LandingPath | Text | | At most 512 characters |
| Referrer | Text | | At most 2,048 characters |
| Utm | Json | | |
| IsBot | Boolean | | |
| PageViews | Integer | | |
| ClickIds | Json | C | Ad click ids from the first event URL; set once per session |

### WebEvent (ledger)

One tracked event. Prefix `wev`. Read `marketing.view`. Never updated (trigger); retention may delete.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| VisitorId | Text | | |
| ContactId | Id | | Set at insert only |
| SessionId | Text | | |
| Type | Picklist | R | PageView, FormView, FormSubmit, LinkClick, Download, EmailClick, Booking, Custom |
| Name | Text | R | Custom events: the event name, at most 64 characters. Other types: the type. |
| Url | Text | | At most 2,048 characters |
| Path | Text | | At most 512 characters |
| Referrer | Text | | |
| Utm | Json | | |
| Properties | Json | | At most 2 KB |
| IsBot | Boolean | | Bot rows are excluded from reports, scoring and triggers |
| Source | Picklist | R | Script, Api, Link, Form, Email, Booking |
| EventKey | Text | R | Unique, so a repeated event is a no-op |
| OccurredAt, ReceivedAt | DateTime | R | |

### ScoreEvent (ledger)

One change to a contact's score. Prefix `sce`. Read `marketing.view`. Append-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ContactId | Id | R | |
| ModelId | Id | R | |
| RuleId | Id | | |
| Dimension | Picklist | R | Fit, Engagement |
| Kind | Picklist | R | Rule, Decay, Reset, Cap |
| Points | Integer | R | |
| Reason | Text | | |
| SourceKey | Text | | Unique per rule when set, so one source event scores once per rule |
| OccurredAt | DateTime | R | |
| ExpiresAt | DateTime | | |

### ContactScore (ledger)

A contact's current score in one model. Prefix `csc`. Read `marketing.view`.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| ContactId | Id | R | |
| ModelId | Id | R | |
| Fit, Engagement | Integer | | |
| Label | Text | | |
| UpdatedAt | DateTime | R | |

Rule: one row per contact and model. The default model's values are also copied onto the Contact (`FitScore`, `EngagementScore`, `ScoreLabel`).

## Automation

Rules, journeys and per-asset actions share one engine and one set of objects.

```mermaid
erDiagram
  Automation ||--o{ AutomationVersion : "has"
  Automation ||--o{ AutomationRun : "runs"
  Automation }o--o| Campaign : "belongs to"
  Automation }o--o| List : "suppressed by"
  Automation }o--o| Segment : "suppressed by"
  AutomationSignal ||--o{ AutomationRun : "triggers"
  AutomationRun ||--o{ AutomationStepLog : "records"
  AutomationRun ||--o{ Send : "produces"
  Contact ||--o{ AutomationRun : "subject of"
```

### Automation

A rule, journey or asset action. Prefix `aut`. Read `automation.view`, write `automation.edit`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Kind | Picklist | R, I | Rule, Journey, AssetAction |
| SubjectType | Picklist | R, I | Contact, Deal, Account |
| Status | Picklist | C | Draft (default), Active, Paused, Archived |
| Triggers | Json | R | A list of triggers. Kinds: record.created, record.changed, segment.entered, segment.exited, form.submitted, event.received, date.reached, manual. |
| EntryPolicy | Picklist | | Once (default), ReEnter |
| ReEntryTriggerIds | Json | | Trigger ids that may start a second run (ReEnter only) |
| SuppressionListId | Lookup(List) | | |
| SuppressionSegmentId | Lookup(Segment) | | |
| Goal | Json | | A segment rule; a contact who matches leaves with reason Goal |
| CurrentVersion | Integer | C | Default 0 |
| CampaignId | Lookup(Campaign) | | |
| Exits | Json | | `{ reply, meeting, dealCreated, companyWide }` booleans; missing means all off |
| ExitRules | Json | | `{ onReply }` where the value is email, text or any; default any |
| Window | Json | | `{ days, startMinute, endMinute }` in the contact's time zone; missing means any time |
| PauseDates | Json | | `[{ from, to }]` inclusive dates; sends wait until after |
| LeaveWhenNoLongerMatching | Boolean | | Default false. Segment-triggered journeys: exit when the contact leaves the segment. |
| SuppressionListIds, SuppressionSegmentIds | Json | | Extra suppression lists and segments |
| ReplyMatch | Picklist | | Thread (only replies to this journey's messages count), AnyInbound. Blank means AnyInbound. |
| ActivatedById | Lookup(User) | C | |
| ActivatedAt | DateTime | C | |
| Active, Completed, Exited | Integer | C | Run counters; default 0 |

State machine (`src/automation/versions.ts`): Draft or Paused becomes Active on activation or resume; Active becomes Paused. Any status except Archived can be archived, which exits every live run with reason Archived. An Archived automation cannot be edited.

### AutomationVersion

A saved version of an automation's graph. Prefix `auv`. Read `automation.view`; service-only.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| AutomationId | Lookup(Automation) | R, I | |
| VersionNumber | Integer | R | Unique within the automation |
| Graph | Json | R | `{ start, steps }` |
| Note | Text | | |

### AutomationSignal (ledger)

Something that happened that automations might react to. Prefix `asg`. Read `automation.view`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Kind | Picklist | R | The trigger kinds listed under Automation |
| SubjectType | Picklist | R | Contact, Deal, Account |
| SubjectId | Id | R | |
| ContactId | Id | | |
| Payload | Json | | At most 2 KB; visitor-supplied values are copied capped and never interpreted |
| CausedByRunId | Id | | The run whose action produced this signal |
| Depth | Integer | | Default 0. How many automations deep the chain is. |
| Status | Picklist | R | Pending, Matched, Ignored |
| OccurredAt | DateTime | R | |
| ProcessedAt | DateTime | | |
| DedupeKey | Text | R | Unique |

### AutomationRun (ledger)

One subject's passage through one automation. Prefix `aur`. Read `automation.view`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| AutomationId | Id | R | |
| SubjectType | Picklist | R | Contact, Deal, Account |
| SubjectId | Id | R | |
| ContactId | Id | | |
| Status | Picklist | R | Active, Waiting, Completed, Exited, Failed |
| CurrentStepId | Text | | |
| WakeAt | DateTime | | |
| WaitFor | Json | | The event being waited for and the timeout step |
| EntryNumber | Integer | R | Default 1 |
| TriggerSignalId | Id | | |
| EnteredAt | DateTime | R | |
| ExitedAt | DateTime | | |
| ExitReason | Picklist | | Completed, Goal, Suppressed, Manual, StepRemoved, Archived, Failed, Replied, Booked, DealCreated, NoLongerMatching |
| LastError | Text | | At most 500 characters |
| Attempts | Integer | | |

State machine: Active and Waiting alternate as steps run and wait. A run ends as Completed, Exited (with a reason) or Failed.

Rule: at most one live (Active or Waiting) run per automation and subject.

### AutomationStepLog (ledger)

One step executed in one run. Prefix `asl`. Read `automation.view`. Append-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| RunId | Id | R | |
| AutomationId | Id | R | |
| StepId | Text | R | |
| VersionNumber | Integer | R | The graph version the step ran under |
| Outcome | Picklist | R | Done, Yes, No, Waiting, TimedOut, Blocked, Skipped, Failed |
| Detail | Text | | At most 500 characters |
| SendId | Id | | |
| RecordId | Id | | |
| OccurredAt | DateTime | R | |
| StepKey | Text | R | `<run>:<entry>:<step>:<visit>`; unique, so a duplicate means the step already ran |

## Booking

```mermaid
erDiagram
  User ||--o{ BookingPage : "owns"
  MailboxConnection ||--o{ BookingPage : "calendar for"
  BookingPage ||--o{ Booking : "takes"
  BookingPage }o--o| Email : "confirms with"
  Contact ||--o{ Booking : "books"
  Booking |o--o| Activity : "logged as"
```

### BookingPage

A public page where someone can book a meeting with a user. Prefix `bkp`. Read and write `booking.manage`. Owner-scoped on `OwnerId` (see and change others with `booking.manageAll`).

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| MailboxConnectionId | Lookup(MailboxConnection) | R | The calendar that availability is read from and events are written to |
| Slug | Text | R | The public path; unique |
| DurationMinutes | Integer | | Default 30 |
| BufferMinutes | Integer | | Default 0 |
| MinNoticeMinutes | Integer | | Default 240 |
| MaxDaysAhead | Integer | | Default 30 |
| Availability | Json | | `{ timeZone, windows: { day, startMinute, endMinute }[] }` |
| Questions | Json | | |
| Location | Picklist | | Meet (default), Phone, Custom |
| LocationDetail | Text | | |
| ConfirmEmailId | Lookup(Email) | | An Operational email |
| Status | Picklist | | Draft (default), Live, Archived |
| ServiceLine | Text | | |

### Booking (ledger)

One booked or held meeting slot. Prefix `bkg`. Read `booking.manage`. Owner-scoped on `OwnerId` (see all with `booking.manageAll`).

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| BookingPageId | Id | | |
| OwnerId | Id | R | The user being booked |
| ContactId | Id | | |
| Source | Picklist | R | Page, Intake |
| Status | Picklist | R | Held, Confirmed, Cancelled |
| StartAt, EndAt | DateTime | R | |
| TimeZone | Text | | |
| Answers | Json | | At most 4 KB |
| CalendarEventId | Text | | |
| ActivityId | Id | | The meeting activity created at confirmation |
| ExternalId | Text | | Unique when set |
| HeldUntil | DateTime | | |
| CancelledAt | DateTime | | |
| DedupeKey | Text | R | Unique |

State machine (`src/marketing/booking.ts`): a slot is first Held with an expiry. Held becomes Confirmed when the booking completes; a hold that expires, or any booking that is cancelled, becomes Cancelled.

Rule: at most one Held or Confirmed booking per page and start time, so a slot cannot be double-booked.

## Texts

Text consent is per phone number and separate from email consent. No text is ever sent on default or implied consent. Inbound text is data: length-capped, never audited, never interpreted.

```mermaid
erDiagram
  TextTemplate ||--o{ Send : "sent as"
  TextTemplate }o--o| Campaign : "belongs to"
  Contact ||--o{ TextConsentEvent : "records"
  Contact ||--o{ InboundText : "sends"
  InboundText ||--o{ TextConsentEvent : "evidence for"
  InboundText ||--o{ Send : "answered by"
  User ||--o{ InboundText : "assigned"
```

### TextSettings

The single row of text-message settings. Prefix `tst`. Read `marketing.view`, write `marketing.configure`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Enabled | Boolean | | Default false. No text is sent while this is off. |
| SenderNumber | Text | | The sender number in E.164 |
| MessagingServiceSid | Text | | The Twilio messaging service |
| BrandStatus, CampaignStatus | Picklist | | Unregistered (default), Pending, Verified, Failed. Carrier registration; Verified is set by a person. |
| BrandRegistrationId, CampaignRegistrationId | Text | | |
| StatusConfirmedById | Lookup(User) | C | |
| QuietStartMinute | Integer | | Default 1260 (21:00), recipient local time |
| QuietEndMinute | Integer | | Default 480 (08:00) |
| CapCount | Integer | | Default 2 texts |
| CapDays | Integer | | Default 7 days |
| MaxSegments | Integer | | Default 4 |
| PerMinute | Integer | | Default 60. Texts dispatched per minute at most. |
| BrandPrefix | Text | | Added to the start of each text |
| OptOutText | Text | | Added to texts |
| OptOutReminderDays | Integer | | Default 30 |
| HelpText | LongText | | The reply to HELP |
| ConsentWording | LongText | | Shown next to text consent boxes; a draft until the owner sets it |
| ProgramDescription | Text | | |
| ConfirmationText | LongText | | Sent once to a number after its first consent |
| KeywordReplies | Picklist | | Provider (default: Twilio answers STOP, START and HELP), Ops (the app sends those replies) |
| AllowedCountries | Json | | Default `["US"]` |
| WebhookBaseUrl | Url | | The public base URL Twilio calls; signatures are checked against it |

### TextTemplate

The words of a text message. Prefix `ttp`. Read `marketing.view`, write `marketing.edit`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Body | LongText | R | Text with merge fields. The brand prefix and opt-out text are added when sent. |
| CampaignId | Lookup(Campaign) | | |
| Status | Picklist | C | Draft (default), Ready, Archived |
| Version | Integer | C | Default 1 |
| CheckResults | Json | C | |
| AllowRepeat | Boolean | | Default false |
| ApprovedById | Lookup(User) | C | |
| ApprovedAt | DateTime | C | |

State rule (`src/marketing/sms-content.ts`): only a Draft template can be edited or marked Ready. A Ready template is frozen; to change the words, copy it into a new template.

### TextConsentEvent (ledger)

The legal record of text consent for a phone number. Prefix `tce`. Read `texts.view`. Never deleted.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Phone | Text | R | E.164 |
| ContactId | Id | | |
| Action | Picklist | R | OptIn, OptOut, Resubscribe |
| Source | Picklist | R | Form, Keyword, Manual, Carrier |
| Wording | LongText | R | The exact words shown to the person, or the text they sent |
| Evidence | Text | | Form submission id, page URL, inbound text id, or the manual note |
| ActorId | Lookup(User) | | |
| InboundTextId | Id | | |
| ConfirmationSendId | Id | | The confirmation text this event queued (first consent only) |
| OccurredAt | DateTime | R | |

Keywords: STOP, STOPALL, UNSUBSCRIBE, CANCEL, END and QUIT opt a number out. START and UNSTOP re-subscribe a number that opted in before; they never create first consent. HELP returns the help text.

### NumberSuppression (ledger)

A phone number that must not be texted. Prefix `nsp`. Read `texts.view`. Never deleted; lifting sets `LiftedAt`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Phone | Text | R | |
| Reason | Picklist | R | Stop, CarrierInvalid, Landline, CarrierBlocked, Manual, Erased |
| SourceEventId | Id | | |
| ErrorCode | Text | | |
| Note | Text | | |
| LiftedAt | DateTime | | |
| LiftedById | Lookup(User) | | |

Rule: at most one live suppression per phone and reason.

### InboundText (ledger)

A text received from a person. Prefix `itx`. Read `texts.view`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| FromPhone, ToPhone | Text | R | |
| ContactId | Id | | |
| Body | Text | R | At most 1,600 characters, control characters stripped |
| NumMedia | Integer | | Default 0 |
| Keyword | Picklist | R | Stop, Start, Help, None |
| PossibleOptOut | Boolean | | Default false. The body reads like an opt-out without being a keyword. |
| Ambiguous | Boolean | | Default false |
| Status | Picklist | R | New, Read, Archived |
| AssignedToId | Lookup(User) | | |
| ProviderMessageId | Text | R | Unique |
| ReceivedAt | DateTime | R | |

Outbound texts are `Send` rows with `Medium` Text (see "Send" above).

## Ads and attribution

Third-party text in this area (ad names, lead-form answers, platform error bodies) is data: length-capped, never audited, never interpreted.

```mermaid
erDiagram
  AdAccount ||--o{ AdEntity : "contains"
  AdAccount ||--o{ LeadGenForm : "has"
  AdAccount ||--o{ AdSpendDaily : "spends"
  AdAccount ||--o{ ConversionUpload : "receives"
  AdEntity }o--o| Campaign : "mapped to"
  LeadGenForm }o--|| Form : "feeds"
  Contact ||--o{ Touchpoint : "has"
  Touchpoint }o--o| Campaign : "credited to"
  Touchpoint }o--o| AdEntity : "from"
  Deal ||--o{ AttributionResult : "attributed by"
  Touchpoint ||--o{ AttributionResult : "weighted in"
  Deal ||--o{ ConversionUpload : "reported as"
```

### AdAccount

A connected Google, Meta or LinkedIn ad account. Prefix `ada`. Read `ads.view`, write `ads.connect`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| Platform | Picklist | R, I | Google, Meta, LinkedIn |
| ExternalAccountId | Text | R, I | Unique with the platform |
| Currency | Text | | Three letters |
| TimeZone | Text | | |
| Status | Picklist | C | Connected (default), Needs attention, Disconnected |
| TokenCiphertext | LongText | S | The sealed token; a database check refuses plain tokens |
| TokenExpiresAt, RefreshExpiresAt | DateTime | | |
| GrantedScopes | Text | | |
| ConnectedById | Lookup(User) | C | |
| ConversionsEnabled | Boolean | C | Default false. Turned on only through a human-confirmed action. |
| ConversionsDryRun | Boolean | | Default true. Build and store the payload without sending. Outside production every upload is a dry run. |
| ConversionMap | Json | | `{ won?: { action, sendValue? }, qualified?: { action, sendValue? } }` |
| LastImportDate | Date | C | |
| LastImportAt | DateTime | C | |
| LastError | Text | | At most 500 characters |

### AdEntity

A campaign, ad group or ad on a platform. Prefix `ade`. Read `ads.view`; service-only. Its Name and ExternalStatus are never audited.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| AdAccountId | Lookup(AdAccount) | R, I | |
| Level | Picklist | R, I | Campaign, AdGroup, Ad |
| ExternalId | Text | R, I | Unique with account and level |
| ParentExternalId | Text | | |
| ExternalStatus | Text | | |
| CampaignId | Lookup(Campaign) | | Level Campaign only; set by mapping |
| MappedBy | Picklist | | Utm, Name, Manual |

### LeadGenForm

Maps a platform lead form to a Practice Ops form. Prefix `lgf`. Read `ads.view`; service-only.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| AdAccountId | Lookup(AdAccount) | R | |
| ExternalFormId | Text | R | Unique with the account |
| FormId | Lookup(Form) | R | The form whose actions apply to each lead |
| FieldMap | Json | | `{ question, maps }[]` |
| ConsentWording | LongText | | Copied from the platform form |
| CampaignId | Lookup(Campaign) | | |
| Status | Picklist | | Active (default), Paused |
| Cursor | Text | C | |
| LastSyncAt | DateTime | C | |

### AttributionSettings

The single row of attribution settings. Prefix `ats`. Read `reports.view`, write `marketing.configure`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| DefaultModel | Picklist | | FirstTouch, LastTouch, Linear, PositionBased (default) |
| PositionWeights | Json | | Default `{ first: 40, middle: 20, last: 40 }` percent |
| LookbackDays | Integer | | Default 90 |
| KeyPagePrefixes | Json | | Default `["/pricing", "/contact"]`. Page views under these paths become touchpoints. |
| QualifiedStageIds | Json | | Deal stages that fire the Qualified conversion |

### AdSpendDaily (ledger)

One day of spend for one ad entity. Prefix `asd`. Read `ads.view`. Restated days update in place.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| AdAccountId | Id | R | |
| Level | Picklist | R | Campaign, AdGroup, Ad |
| EntityExternalId | Text | R | |
| CampaignExternalId | Text | R | |
| Date | Date | R | In the account's time zone |
| Currency | Text | R | |
| Cost | Integer | R | Cents, rounded half-even from micros |
| Impressions, Clicks | Integer | | |
| PlatformConversions | Integer | | Hundredths |
| ImportedAt | DateTime | R | |

Rule: one row per account, level, entity and date.

### Touchpoint (ledger)

One marketing interaction by a contact that attribution can credit. Prefix `tch`. Read `marketing.view`.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| ContactId | Id | R | Moved by a contact merge; nothing else updates |
| Kind | Picklist | R | AdClick, UtmVisit, EmailClick, FormSubmit, Booking, TextReply, KeyPageView |
| Channel | Picklist | R | PaidSearch, PaidSocial, Email, OrganicSearch, OrganicSocial, Referral, Direct, Text, Other |
| CampaignId, AdEntityId | Id | | |
| Platform | Picklist | | Google, Meta, LinkedIn |
| Utm | Json | | |
| ClickIdType | Text | | |
| SourceType | Picklist | R | WebSession, WebEvent, MessageEvent, FormSubmission, Booking, Text |
| SourceId | Text | R | |
| OccurredAt | DateTime | R | |
| TouchKey | Text | R | `<SourceType>:<SourceId>`; unique |

### AttributionResult (ledger)

The share of one deal credited to one touchpoint under one model. Prefix `atr`. Read `reports.view`. Rows follow their deal's row scope.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| DealId | Id | R | |
| Moment | Picklist | R | Created, Won |
| Model | Picklist | R | FirstTouch, LastTouch, Linear, PositionBased |
| TouchpointId | Id | | Empty for the unattributed share |
| CampaignId | Id | | |
| Channel | Picklist | | The touchpoint channels, plus Unattributed |
| Weight | Integer | R | Basis points; per deal, moment and model they sum to 10,000 |
| DealAmount | Integer | perm: `money.viewRevenue` | Cents; the deal amount at the moment |
| ComputedAt | DateTime | R | |

Rule: unique on deal, moment, model and touchpoint. A recompute replaces a deal's rows.

### ConversionUpload (ledger)

One conversion reported, or considered for reporting, to an ad platform. Prefix `cvu`. Read `ads.view`. Rows follow the row scope of both their deal and their contact.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| AdAccountId | Id | R | |
| Platform | Picklist | R | Google, Meta, LinkedIn |
| DealId, ContactId | Id | R | |
| Event | Picklist | R | Won, Qualified |
| ConversionAction | Text | R | |
| ClickIdType | Text | | |
| Value | Integer | perm: `money.viewRevenue` | Cents; only when the mapping sends value |
| Currency | Text | | |
| OccurredAt | DateTime | R | |
| Status | Picklist | R | Pending, Sending, DryRun, Sent, Failed, Skipped |
| SkipReason | Picklist | | NotMapped, NoConsent, NoIdentifier, OutsideWindow, Disabled (checked in that order) |
| PayloadPreview | Json | | Hashed identifiers truncated to 8 characters; at most 2 KB |
| ResponseCode | Integer | | |
| Error | Text | | |
| Attempts | Integer | | |
| SentAt | DateTime | | |
| UploadKey | Text | R | `<accountId>:<dealId>:<event>`; unique, so each event uploads once per account |

## Reports

```mermaid
erDiagram
  User ||--o{ ReportDefinition : "owns"
  User ||--o{ Dashboard : "owns"
  Dashboard }o--o{ ReportDefinition : "shows as tiles"
```

### ReportDefinition

A saved report. Prefix `rpt`. Read `reports.view`, write `reports.edit`; service-only. Owner-scoped with sharing: a caller sees their own reports and any report whose `Shared` is true.

| Field | Type | Flags | Meaning and allowed values |
| --- | --- | --- | --- |
| OwnerId | Lookup(User) | C | |
| Spec | Json | R | The report specification (version 1) |
| Visualization | Picklist | | Table (default), Bar, Line, Number, Funnel |
| Shared | Boolean | | Default false |
| Description | Text | | |

### Dashboard

A page of report tiles. Prefix `dbd` (`dsh` on dashboards created before the prefix was made unique). Same permissions and sharing as ReportDefinition.

| Field | Type | Flags | Meaning |
| --- | --- | --- | --- |
| OwnerId | Lookup(User) | C | |
| Tiles | Json | | `{ reportId, width }[]` with width 1, 2 or 3; at most 12 tiles. The link to reports is inside this JSON, not a foreign key. |
| Shared | Boolean | | Default false |
| DefaultRange | Text | | Default `last_90_days` |

Reports read from the ledgers above and from `MarketingRollupDaily`; they have no fact tables of their own.

## Migrations

Migrations are TypeScript files that each export one SQL string (`src/db/migrations/`). `migrate` in `src/db/client.ts` runs each unapplied migration in its own transaction and records it in `_migration`. The order is the order of the list in `src/db/client.ts`, which is not the numeric order of the file names: number ranges were assigned to separate lines of work, and each range was appended after whatever was already live. A migration file is never edited once pushed; changes are new migrations.

On Vercel, a preview deployment may migrate or touch a database only when an environment variable declares that previews have their own isolated database (`src/db/policy.ts`).

The migrations in apply order:

| # | Id | What it added |
| --- | --- | --- |
| 1 | `0001_init` | The first 32 tables: accounts, contacts, users, contracts and lines, projects, team members, tasks, time entries, time categories, cost rates, expenses, periods, revenue, cost and financial snapshots, board objects, the Basecamp mirror objects, permission grants, audit events, picklist values, settings, idempotency keys, confirmation tokens and running timers; the sequences for auto numbers; foreign keys and unique indexes. |
| 2 | `0002_guards` | The append-only trigger on the audit log, the locked-record trigger on time entries and expenses, the frozen-snapshot trigger on close snapshots, check constraints on durations, quantities, rates and dates, and indexes on time entries and audit events. |
| 3 | `0003_close` | The `close_item` table; `CloseStartedDate` and `LastCheckedDate` on periods; `MonthlyCapacityMinutes` on projects. |
| 4 | `0101_platform_objects` | Jobs, custom fields, API keys, webhook endpoints and deliveries, comments, attachments and notifications; the `Custom` column on accounts and contacts. |
| 5 | `0101_platform_ledger` | The append-only trigger on webhook deliveries. |
| 6 | `0101_platform_jobs` | Indexes for the job queue's claim query. |
| 7 | `0101_platform_ratelimit` | The `rate_limit` table. |
| 8 | `0101_platform_search` | Full-text (GIN) indexes on accounts, contacts, contracts, projects and tasks. |
| 9 | `0004_bank` | Bank accounts, bank transactions, match rules and bank matches. |
| 10 | `0110_crm_objects` | Pipelines, stages, deals, deal contacts, deal lines, stage history, activities, activity links, products, quotes, quote lines, saved views and mailbox connections; new columns on accounts (domain, import key, merged-into) and contacts (lifecycle stage, source, time zone, LinkedIn URL, import key, merged-into); `Contact.AccountId` becomes optional. |
| 11 | `0110_crm_guards` | The append-only trigger on stage history; the unique index on (mailbox, external id) for activities; import-key uniques; lookup indexes on contact email, account domain, deal stage and activity links. |
| 12 | `0110_crm_search` | Full-text indexes on deals and activities; the account index rebuilt to include the domain. |
| 13 | `0110_crm_1_deal_close_date` | `Deal.CloseDate` becomes optional. |
| 14 | `0005_task_visibility` | The client-visibility columns on tasks, a backfill setting every existing task to Internal, and a check constraint on visibility. |
| 15 | `0006_portal` | The `portal_access` table. |
| 16 | `0007_mercury_invoices` | Mercury invoices and customers; `MercuryInvoiceId` and `FeeAmount` on bank matches. |
| 17 | `0120_mkt_objects` | The marketing email objects and ledgers: settings, sending domains, brand kits, subscription types, assets, emails, versions, saved sections, lists, segments, campaigns, broadcasts, sequences and steps, sends, message events, consent events, suppressions, list, segment and campaign members, enrollments and sender health; engagement columns on contacts; granted scopes on mailboxes. |
| 18 | `0120_mkt_guards` | Append-only triggers on message and consent events; the live-suppression, live-segment-member and one-enrollment-per-kind unique indexes; indexes on sends, enrollments and consent lookups; the email search index. |
| 19 | `0130_p3_objects` | Forms, tracking settings, tracked links, scoring models and rules, booking pages, automations and versions, and the ledgers for submissions, visitors, sessions, web events, score events, contact scores, bookings, automation signals, runs and step logs; score and first-touch columns on contacts; journey columns on sends. |
| 20 | `0130_p3_guards` | Append-only triggers on score events and step logs; the no-update trigger on web events; the one-live-run, one-booking-per-slot and one-score-per-source unique indexes; supporting indexes. |
| 21 | `0140_p4_objects` | Text settings, text templates, text consent events, number suppressions and inbound texts; text columns on contacts, sends, broadcasts and sequence steps. |
| 22 | `0140_p4_guards` | The append-only trigger on text consent events; `Medium` defaulting to Email on sends and broadcasts; the checks that an email send has an address and a text send has a phone, and likewise for broadcasts; the one-live-confirmation and short-key unique indexes. |
| 23 | `0150_p5_objects` | Ad accounts, ad entities, lead-gen forms, attribution settings, report definitions, dashboards, and the ledgers for ad spend, touchpoints, attribution results and conversion uploads; `LatestTouch` on contacts, click ids on sessions, `ExternalId` on form submissions. |
| 24 | `0150_p5_guards` | The unique index on a submission's external id; indexes for touchpoints, spend, attribution and uploads; the check that ad tokens are sealed. |
| 25 | `0160_p6_objects` | Retention policies, deletion requests, alert thresholds, alert states and daily marketing rollups. |
| 26 | `0160_p6_guards` | The audit log moved to a trigger that never yields; the ledger append-only trigger changed to yield under the erasure setting; the consent guard; the no-delete triggers on suppressions. |
| 27 | `0160_p6_guards2` | The audit redaction guard: an audit row may be updated only to replace values with the redaction marker. |
| 28 | `0160_p6_1_index_rollups` | Indexes on message events and sends for the hourly rollup job and engagement queries. |
| 29 | `0160_p6_2_index_send_address` | Indexes on a send's lower-cased address and phone, for the erase search. |
| 30 | `0160_p6_3_jobs` | A unique index on job kind plus dedupe key (step one of scoping dedupe keys by kind). |
| 31 | `0111_crm_relations` | The `account_contact_relation` table; `Contact.ReferredByContactId`; `List.Purpose`. |
| 32 | `0170_mu_1_job_dedupe_drop` | Drops the old global unique index on job dedupe keys (step two). |
| 33 | `0170_mu_2_objects` | The mailbox daily send cap; journey exits, exit rules, window, pause dates, leave-when-no-longer-matching and extra suppression lists on automations; `ReEnrol` on sequences; exclude segments on broadcasts; `Source` on campaign members; merge defaults in marketing settings. |
| 34 | `0180_p8_1_objects` | Allowed senders, DMARC stage and clean-since on sending domains; sending domain, from address and send-as-owner on emails; resend-of and resend rule on broadcasts; reply matching on automations. |
| 35 | `0180_p8_2_reply_headers` | `Activity.InReplyTo`. |
| 36 | `0180_p8_3_index_send_contact_queued` | A partial index on queued sends by contact, for the frequency-cap read. |
| 37 | `0180_p8_4_index_form_submission_person` | Indexes on form submissions by contact and by visitor, for the erase search. |
| 38 | `0180_p8_5_send_autoanalyze` | Makes Postgres refresh statistics on the send table sooner; skipped by an engine that does not support the setting. |
| 39 | `0180_p8_6_index_send_mailbox` | A partial index on sends by mailbox, for the mailbox cap reads. |
| 40 | `0190_crm_standard_fields` | Standard CRM fields: shipping address, account number, site, annual revenue, employees, rating, ownership and source on accounts; salutation, reports-to, mailing address, birthdate, assistant and do-not-call on contacts; type, primary campaign and expected revenue on deals. Fills expected revenue for existing deals. |

## Questions people ask

**Where is the schema defined: in SQL or in code?**
In code. Objects are declared in the registry files, and `src/db/ddl.ts` generates the SQL, which is pasted into a frozen migration. Hand-written SQL is limited to triggers, partial and full-text indexes, check constraints and the `rate_limit` table.

**What is the difference between a registry object and a ledger object?**
A registry object is a low-volume record people edit: it has owner, timestamps, soft delete, per-row audit and is written through the record verbs. A ledger object is a high-volume fact: it has only an Id and a created date, no soft delete, no per-row audit, and is written only through `ledger.append`, `ledger.update` and `ledger.upsert`.

**How can I tell what kind of record an Id refers to?**
By its three-letter prefix: `acc_` is an account, `dea_` a deal, `snd_` a send. The one ambiguity is `dsh_`: it marks stage history rows and also dashboards created before dashboards were given their own prefix, `dbd_`.

**Is anything ever really deleted?**
Registry records are soft-deleted and can be restored for 30 days. Ledger rows are removed only by an enabled retention policy, by the erase routine, or (for manual campaign members) through `ledger.remove`. The audit log, consent records and suppressions are never deleted.

**How is money stored?**
As integer cents in US dollars. Time is integer minutes and quantities are integer hundredths. No floating point is used for a stored figure.

**Why can't I edit a time entry from last month?**
If the period is closed, the entry's status is Locked. A hook and a database trigger both refuse changes. Either log an adjusting entry in the open period (a negative duration is allowed when it is marked as a prior-period adjustment) or reopen the period.

**What does closing a period write?**
It locks approved time and expenses, marks scheduled revenue as Recognized, writes one `ProjectCost` row per project and person (labor) or project and category (expense), writes one `ProjectFinancials` row per project, and stores totals, a version number and a checksum on the period. Reopening leaves the old snapshot rows in place with `IsCurrent` false.

**Is there a Lead object?**
No. A person is always a Contact; `LifecycleStage` (Subscriber, Lead, Qualified, Opportunity, Customer, Former customer) says where they are in the funnel.

**Can a contact be in two sequences at once?**
One marketing sequence and one sales sequence. A unique index allows at most one Active or Paused enrollment per contact and sequence kind.

**Where do I look to see why someone did not get an email?**
The `Send` row for that contact. A Blocked send carries `BlockReason` and `BlockDetail`; a deferred send stays Queued with `DeferReason` and a later `ScheduledFor`.

**How is consent stored?**
As append-only events: `ConsentEvent` per email address and subscription type, and `TextConsentEvent` per phone number. The current state is the latest event. Text consent is separate from email consent and is never implied.

**Are email addresses unique on contacts?**
Not in the database. There is an index on the lower-cased email, and duplicates are handled by the merge feature, which records `MergedIntoId`.

**Where are custom field values stored?**
In a single `Custom` jsonb column on Account, Contact and Deal, keyed by the custom field's API name. The definitions are `CustomField` rows.

**Why is the migration order different from the file numbers?**
Number ranges were handed to separate lines of work, and each new set was appended after what production already had. The list in `src/db/client.ts` is the apply order; the file number is only a name.

**Which fields are hidden from some users?**
Fields with a read permission: revenue amounts and prices need `money.viewRevenue`, costs and rates need `money.viewCost`. Secret fields (tokens, key hashes, storage keys) are never returned to anyone.
