# Marketing: engagement

This chapter covers everything in marketing other than designing and sending email: forms, website tracking, lead scoring, automation, booking pages, text messages, ads, attribution, the report builder, and data requests. Email design, the send gate for email, broadcasts and sequences are in [06 Marketing: email](06-marketing-email.md).

Each section follows the same order: what the feature is for, the records it keeps, how it works step by step, the rules it enforces, what happens when something fails, and where a person or an agent uses it (the screen and the MCP tool).

## Ideas used throughout this chapter

A few ideas recur. They are defined once here.

| Term | Meaning |
|---|---|
| Registry object | A record type defined in code with its fields, permissions and audit behaviour. The objects in this chapter are defined in `src/marketing/p3-objects.ts` (forms, tracking, scoring, booking), `src/marketing/p4-objects.ts` (texts), `src/marketing/ads-objects.ts` (ads, attribution, reports) and `src/automation/objects.ts` (automation). |
| Ledger | A record type that the system writes and people only read: submissions, web events, score events, runs, touchpoints. Ledgers have no generic write path. Several are append-only. |
| Dedupe key | A unique text key stored with a ledger row. Writing the same key twice is a no-op, so a retried request or a replayed webhook changes nothing. |
| Signal | A small row that says "this happened" (a form was submitted, a record changed). Signals are how features talk to the automation engine without calling it directly. |
| The gate | The single decision function every outgoing email and text passes before it is sent (`src/marketing/gate.ts`). It answers send, defer (try later) or block (never), with a reason. |
| Human step | An action that an agent may prepare but only a signed-in person may confirm. In the MCP server these tools are kind `human`, or `humanWhen` when the confirmation depends on the input. |
| Visitor-supplied text | Anything typed by a visitor or returned by a third party (form values, URLs, user agents, inbound texts, ad names). It is length-capped, stripped of control characters, never audited and never interpreted as an instruction. |
| Links host | The public host that serves `/p/...` routes: hosted forms, the tracking script, tracked links, booking pages and text links. |

Three features are switched off until someone turns them on: website tracking (`TrackingSettings.Enabled` is false), text messages (`TextSettings.Enabled` is false and registration is Unregistered) and conversion uploads to ad platforms (`AdAccount.ConversionsEnabled` is false and `ConversionsDryRun` is true). The defaults are created once by `ensureP3Setup` and `ensureP5Setup` in `src/marketing/setup.ts` and `ensureP4Setup` in `src/marketing/sms-setup.ts`. Automation starts with no automations at all (`src/automation/setup.ts`).

## Forms

### Purpose

A form collects a person's details from a web page, turns them into a contact (or updates the matching contact), records consent in the exact words shown, and starts whatever should happen next.

### Records

| Record | What it holds |
|---|---|
| Form | Name, a 22-character public `Key`, `Status` (Draft, Live, Archived), the field list, submit label, success message, redirect URL, allowed embed hosts, subscription type, consent wording, consent required, double opt-in and its confirmation email, progressive fields, a list, a sequence, a campaign, users to notify, whether to use the bot check, and a submission counter. |
| FormSubmission (ledger) | One row per submission: the form, the contact, the visitor id, the sanitised values, UTM values, page URL, referrer, `Channel` (Hosted, Embed, Intake, LeadGen), `Status` (Accepted, PendingConfirm, Confirmed, Spam, Rejected), the spam reason, whether consent was given, the wording shown, the consent event it created, and the dedupe key. |

A form field has an id, a type, a label, an optional contact or account field it maps to, and options. The field types are `text`, `email`, `phone`, `textarea`, `select`, `checkbox`, `hidden`, `consent` and `text_consent` (`src/marketing/forms.ts`).

### Building and publishing

`createForm` makes a Draft form with one email field. `validateFields` checks every save: between 1 and 50 fields, unique ids, at most 100 options on a select, and exactly one email field. A `hidden` field can fill itself from a UTM parameter, the page URL or the referrer. A `text_consent` checkbox needs a `phone` field on the same form.

A field can be marked progressive: it names another field it replaces. When progressive fields are on and the visitor is already known, the form shows the replacement field instead of a field whose value the contact already has. `formForRender` only uses the contact's data to decide which fields to show. It never prefills a value, so a form cannot leak one person's details to another.

`publishForm` makes the form Live. It refuses when the form has a consent checkbox and no consent wording, or a text consent checkbox and no text consent wording. `archiveForm` makes the public address answer that the form is no longer available. An archived form cannot be edited or published again.

### Embedding

`embedSnippet` returns two snippets for a Live form:

- a script tag that loads `/p/f/embed.js?k=<key>` and renders the form inline on the page;
- an iframe that shows the hosted page `/p/f/<key>`.

The inline script fetches the form's render model as JSON and posts JSON to `/p/f/s/<key>`. Both calls answer with cross-origin headers only when the page's host is in the form's `AllowedOrigins` (`src/app/p/f/handlers.ts`).

### Submission handling

There are three ways in, all in `src/marketing/submit.ts`.

| Path | Function | Who calls it | How it is trusted |
|---|---|---|---|
| Browser | `submitForm` | The hosted page or the embed script | The request origin must be the links host (channel Hosted) or one of the form's allowed hosts (channel Embed). Anything else is refused. |
| Signed intake | `submitIntake` | A server the firm controls, such as its website's form handler | An HMAC signature made with the intake secret. |
| External | `submitExternal` | The lead-gen sync inside the system | Called by trusted code only; idempotent on the platform's lead id. |

An accepted submission does the following inside one database transaction (`accept`):

1. Match or create the contact. The match is by lower-case email first, then by the CRM duplicate finder if exactly one strong match exists. A submission only fills blank contact fields. It never overwrites a value a person entered. A new contact gets `Source` Form.
2. Bind the visitor id to the contact when the form carried one (see identification below).
3. Record the touch: UTM values, referrer, landing path and ad click ids go on the contact's `FirstTouch` if blank, and on `LatestTouch` when the touch carries UTM or click ids.
4. Record email consent if the consent box was ticked, with the form's exact wording. An earlier opt-out of that subscription type or of all email is never overridden by a form.
5. Write the FormSubmission row.
6. Record text consent if the text consent box was ticked and a valid phone number was given. If the number is missing or invalid, a note explaining why nothing was recorded is stored on the submission.
7. Record a `FormSubmit` web event, increase the form's counter, and emit a `form.submitted` signal.

After the transaction, `applyFormActions` adds the contact to the form's list. If the form names a sequence, the contact is enrolled only when it is not a marketing sequence: marketing sequences were retired in favour of journeys, and a journey triggered by `form.submitted` is the supported path. A form tied to a campaign also makes the contact a campaign member with status Responded.

### Double opt-in

When `DoubleOptIn` is on, the submission is stored as PendingConfirm, no consent is recorded, no signal is emitted, and the form's confirmation email (an Operational email) is sent. The email carries a signed link valid for seven days (`src/marketing/doi.ts`). Opening the link shows a Confirm button and changes nothing, because mail scanners fetch links. Pressing the button records the opt-in with source DoubleOptIn, marks the submission Confirmed, emits the signal and applies the form's actions. A confirmation clears an earlier opt-out of that subscription type, but never an opt-out of all email.

Text consent is separate. A ticked text consent box is recorded at submission time even on a double opt-in form, because it is the person's written consent for a different channel.

### Spam defences

| Defence | How it works | Source |
|---|---|---|
| Origin check | A browser submission from a host that is neither the links host nor an allowed origin is refused. | `originChannel` in `src/marketing/submit.ts` |
| Bot check | When a Cloudflare Turnstile secret is configured and the form has `UseTurnstile` on, the token is verified. A failure is stored as Spam with reason Turnstile. | `src/integrations/turnstile/index.ts` |
| Honeypot and timing | Without Turnstile, a hidden field that real visitors never see must be empty, and the form must have been rendered at least two seconds before it was posted. The render time is a signed token, so it cannot be forged. Failures are stored as Spam with reason Honeypot or TooFast. | `honeypotCheck` |
| Rate limits | Ten submissions a minute per client and 300 a minute per form. The client is identified by a keyed hash of the IP address that rotates daily. The IP address itself is never stored. | `submitForm` |
| Size limits | Each value is capped at 2,000 characters and the whole submission at 8 KB. Request bodies are capped at 64 KB. | `sanitize` |
| Idempotency | Each browser submission carries a client key. A repeat of the same key returns the first result. | dedupe key `c:<form>:<clientKey>` |

Spam is recorded, not discarded: a Spam row has no contact, creates no consent and emits no signal, and it is left out of the contact timeline.

### The intake secret

A website that already has its own form handler can post submissions from its server to `/p/f/intake`. The request must carry the header `X-Ops-Signature: t=<unix time>,v1=<hex>` where the hex value is an HMAC-SHA256 of `<t>.<body>` using the secret in the environment variable `OPS_FORM_INTAKE_SECRET`. The rules are:

- the timestamp must be within five minutes of now;
- the comparison is constant-time;
- the same signature sent twice is a no-op that returns the first result;
- the body names the form by its key and may carry UTM values, a page URL, a visitor id, a submission time and ad click ids;
- if the secret is not set, intake answers that it is not configured.

The intake path has no browser checks because the caller is a server that holds the secret. The values are sanitised the same way.

### Failure handling

A validation problem (a bad email, a missing required field, an unknown option) returns a plain message naming the field and stores nothing. A failure to add to the list or enrol in the sequence is logged and does not undo the submission. If the campaign membership write fails, the submission still commits and a job retries the membership. If a double opt-in form has no confirmation email, the submission stays PendingConfirm and the problem is logged.

The form's `NotifyUserIds`, set on the form settings panel, names the users who get an in-app notification for each accepted submission (for a double opt-in form, when the address is confirmed). The notification opens the contact. Only active users are notified, and no email is sent; for an email or a task, attach an action to the form (see per-asset actions) or use a journey.

### Screens and tools

The forms list and the builder are at `/marketing/forms` and `/marketing/forms/[id]`. The MCP tools are `list_forms`, `get_form`, `form_submissions`, `create_form`, `update_form` and `publish_form` (`src/mcp/p3-tools.ts`). Editing needs `marketing.edit`; viewing needs `marketing.view`.

## Website tracking

### Purpose

Tracking records which pages a consenting visitor views on the firm's own website, ties those visits to a contact once the visitor identifies themselves, and feeds scoring, automation and attribution. It is first-party: one small script served by the system, no third-party tracker.

### Records

| Record | What it holds |
|---|---|
| TrackingSettings (one row) | `Enabled` (default false), `AllowedHosts`, `CookieDomain`, `RetentionDays` (default 395), `RespectDoNotTrack` (default true), `MaxEventsPerVisitorPerMinute` (default 60). |
| Visitor (ledger) | The 22-character visitor id from the script, the contact it is bound to (if any), first and last seen times, the first touch, and when and how it was identified. |
| WebSession (ledger) | Session id, visitor id, start and last times, a daily-rotating hash of IP and user agent, the user agent (capped at 300 characters), landing path, referrer, UTM values, a bot flag, page-view count and ad click ids. |
| WebEvent (ledger) | Visitor id, contact id, session id, `Type` (PageView, FormView, FormSubmit, LinkClick, Download, EmailClick, Booking, Custom), name, URL, path, referrer, UTM values, properties (at most 2 KB), bot flag, `Source` (Script, Api, Link, Form, Email, Booking), and a unique event key. Web events are never updated. |
| TrackedLink | An 8-character code served at `/p/l/<code>` that redirects to a stored target or serves a stored file, appends UTM values and records a click. |

### The script and the consent requirement

The script is served at `/p/t/s.js` (`trackingScript` in `src/marketing/tracking.ts`). While tracking is off the route serves a script that does nothing. When tracking is on, the script still does nothing until the page calls `ops('consent', 'granted')`. The site's own consent banner is responsible for making that call. After consent the script:

- sets a visitor cookie `fo_vid` (395 days) and a session cookie `fo_sid` (30 minutes of inactivity) on the configured cookie domain;
- sends a page view, and further page views when the page calls `ops('page')`;
- sends custom events when the page calls `ops('event', name, properties)`;
- honours the browser's Do Not Track setting when `RespectDoNotTrack` is on;
- on `ops('consent', 'denied')` drops queued events and deletes both cookies.

The server enforces consent a second time. `collect`, which handles `POST /p/t/c`, refuses any payload that does not say `consent: 'granted'`, refuses when tracking is off, and refuses a request whose origin is not in `AllowedHosts`.

### What is stored and what is not

- The raw IP address is never stored. A session stores a keyed hash of IP and user agent whose key rotates every day (`clientHash`), which is enough to spot abuse within a day and useless for following a person across days.
- URLs are cleaned before storage (`cleanUrl`): the query string is dropped except for `utm_*` parameters, the identify parameter `fo_ct` and the ad click ids, the fragment is dropped, and the result is capped at 2 KB.
- Custom event names are capped at 64 characters and properties at 2 KB.
- A user agent that matches a list of bot patterns, an empty user agent, or a browser that reports it is automated marks the session and its events as bot traffic. Bot rows are stored but excluded from reports, scoring, triggers and touches.
- The browser may only report PageView, FormView, LinkClick, Download and Custom events. FormSubmit, EmailClick and Booking events are written by the server only.
- A visitor is limited to the configured number of events per minute; at most 100 events are read from one request.
- The daily job `web.retention` deletes web events and sessions older than `RetentionDays`.

### Identification

A visitor is anonymous until one of four things binds the visitor id to a contact (`identify` in `src/marketing/identity.ts`):

| How | When |
|---|---|
| Form | The visitor submits a form that carried the visitor id. |
| EmailClick | The visitor arrives from a marketing email link. The click route adds a signed `fo_ct` parameter (valid 30 days) only when the destination host is in `AllowedHosts`, so the token never leaves for other sites. |
| Booking | The visitor books a meeting on a booking page. |
| Api | The events API names both a visitor id and a known contact. |

The first binding wins. A visitor already bound to one contact is not moved to another; the call reports a conflict and changes nothing. On binding, the contact's `FirstSeenAt` and `FirstTouch` are filled from the visitor if they are blank. Events recorded before the binding stay attached to the visitor, and a contact's web activity is read as "events of this contact or of any visitor bound to it".

### The events API

Other systems can report events with `POST /api/v1/events` (`ingestEvents` and `handleEvents` in `src/marketing/web-events.ts`).

| Rule | Detail |
|---|---|
| Authentication | A REST API key in the `Authorization: Bearer` header whose owner holds the permission `marketing.sendEvents`. |
| Batch size | 1 to 100 events per call; a larger call records nothing. Body at most 512 KB. |
| Required | Each event needs an `eventKey` (1 to 128 characters). Keys are scoped to the key's owner, so two integrations cannot collide. |
| Types | Custom (the default, needs a name), PageView, FormView, LinkClick, Download. |
| Who it is about | An email address (matched, never created; two contacts with the same address match neither), an identify token, or an anonymous visitor id. An internal contact id is refused in any spelling. |
| Time | `occurredAt` may be up to 30 days in the past and five minutes in the future. |
| Rate | 600 events per key per minute. |
| Result | Counts of accepted, duplicate and unmatched events, plus per-event errors. An event whose person cannot be found and has no visitor id is unmatched and not stored. |

Every web event from any source goes through one function, `recordWebEvent`. It is idempotent on the event key. When the event belongs to a known contact and is not from a bot, it emits an `event.received` signal for automation and applies engagement scoring.

### Screens and tools

The website screen is `/marketing/website`: page views, sessions, top pages, sources, identified visitors and tracked links, with bots excluded. The MCP tools are `describe_tracking` (settings and the snippet), `web_activity` (one contact's events), `list_tracked_links` and `create_tracked_link`. Changing tracking settings needs `marketing.configure`.

## Lead scoring

### Purpose

Scoring turns what is known about a contact into two numbers and a label, so that people and automations can tell a promising lead from a cold one.

- **Fit** is who the contact is: a score from rules over contact and account fields.
- **Engagement** is what the contact does: a score from rules over events.

### Records

| Record | What it holds |
|---|---|
| ScoringModel | Name, optional service line, `IsDefault`, `FitCap` and `EngagementCap` (default 100 each), `Thresholds` (a list of `{ label, fitMin, engagementMin }`; the first match wins), and status. One model is the default. Setup creates it, named Default, with no rules and no thresholds. |
| ScoreRule | The model, the dimension (Fit or Engagement), the rule, the points (may be negative), `DecayDays` (0 means never), `MaxPointsPer30Days`, and whether it is active. |
| ScoreEvent (ledger, append-only) | One row per award: contact, model, rule, dimension, `Kind` (Rule, Decay, Reset, Cap), points, reason, the source event key, when it happened and when it expires. |
| ContactScore (ledger) | The current fit, engagement and label per contact and model. |

The default model's results are also copied onto the contact as `FitScore`, `EngagementScore` and `ScoreLabel`, so lists, segments and views can use them.

### How scores are computed

All of this is in `src/marketing/scoring.ts`.

**Fit.** A Fit rule is a segment rule (the same rule language audiences use). Fit is not event-based: it is recomputed from the rules. Each matching rule adds its points, and the total is clamped between 0 and `FitCap`. Saving a Fit rule queues a recompute of every contact.

**Engagement.** An Engagement rule is an event match: an event type plus optional name, path prefix, form, link or email. The event types are the web event types plus EmailOpen and EmailReply. When an event arrives for a contact, `applyEvent` finds the matching rules and writes one ScoreEvent per rule and source event. A replay of the same event writes nothing.

- `MaxPointsPer30Days` limits the positive points one rule may award a contact in any 30 days. When the limit is reached, a zero-point Cap event is recorded so the replay still counts as handled.
- `DecayDays` sets an expiry on the award. Expired points stop counting.
- The engagement total is the sum of live points since the last reset, clamped between 0 and `EngagementCap`. Individual events are never rewritten.
- Bot events never score.

**Label.** The label is the first threshold whose `fitMin` and `engagementMin` are both met, or none.

### Decay and reset

The daily job `score.decay` finds contacts with points that expired since their score was last written and recomputes them. `resetScores` writes Reset events and zeroes the contacts' scores in a model (or every active model). Engagement points before the reset stop counting. Fit comes back at the next recompute, because it is derived from the rules and the contact's current fields.

### How scores are used

- When the default model's label changes for a contact, a `record.changed` signal for `ScoreLabel` is emitted once. An automation can trigger on it, for example "when ScoreLabel becomes Hot, create a task for the owner".
- Only the default model's label is signalled. Labels of service-line models stay inside their model.
- The score columns on the contact can be used in segments, branch steps and reports.

### Screens and tools

The scoring screen is `/marketing/scoring`. The MCP tools are `list_scoring_models`, `contact_score` (current scores and history), `save_score_rule` and `reset_scores`. Editing rules needs `marketing.edit`; models need `marketing.configure`.

## Automation

### Purpose

Automation does things in response to events without a person doing them by hand. One engine runs three kinds of automation (`src/automation/objects.ts`):

| Kind | What it is for | Where it is edited |
|---|---|---|
| Rule | CRM housekeeping on contacts, deals and accounts: create a task, set a field, notify someone. | `/settings/automation` |
| Journey | Marketing messages over time to a contact, with waits and branches. | `/marketing/journeys` |
| AssetAction | One trigger and one step attached to a form, a tracked link or a page path. | On the form's screen, or through the MCP tool `set_asset_action` |

### Records

| Record | What it holds |
|---|---|
| Automation | Kind, subject type (Contact, Deal or Account), status (Draft, Active, Paused, Archived), triggers, entry policy, suppression lists and segments, goal, current version number, campaign, journey exits, send window, pause dates, who activated it and when, and counters of active, completed and exited runs. |
| AutomationVersion | One numbered copy of the graph, with an optional note. |
| AutomationSignal (ledger) | A fact that may start or wake runs: kind, subject, contact, a payload of at most 2 KB, the run that caused it, depth, status (Pending, Matched, Ignored) and a dedupe key. |
| AutomationRun (ledger) | One subject's passage through one automation: status (Active, Waiting, Completed, Exited, Failed), current step, wake time, what it is waiting for, entry number, exit reason, last error and attempt count. |
| AutomationStepLog (ledger, append-only) | One row per step executed: run, step id, version number, outcome (Done, Yes, No, Waiting, TimedOut, Blocked, Skipped, Failed), a detail sentence, and the send or record it produced. |

### The graph model

A graph is `{ start, steps }` where steps are keyed by stable ids (`src/automation/types.ts`). A linear step names its `next` step. A branch or a wait-for-event names a `yes` step and a `no` step. `validateGraph` in `src/automation/versions.ts` refuses a graph unless:

- every `next`, `yes` and `no` names a step that exists;
- there are no loops (the graph is a directed acyclic graph);
- every step can be reached from the start;
- it has at most 100 steps;
- steps that need a person (send email, send text, wait for event, list add and remove, sequence enrol and exit) appear only when the subject is a Contact;
- each step's configuration is valid, for example a `send_text` step names an approved text template.

### Triggers and signals

An automation has between 1 and 20 triggers. Features do not call the engine. They emit a signal, and the job `auto.signals` matches pending signals to active automations' triggers once a minute (`src/automation/signals.ts`).

| Trigger kind | Fires when | Signal comes from |
|---|---|---|
| `record.created` | A contact, account or deal is created, or an activity is linked to one. | A write listener, which only emits when an active automation watches that object. |
| `record.changed` | A named field of a contact, account or deal changes, optionally from or to a given value. | The same listener. Values of hidden or secret fields are never put in the payload. |
| `segment.entered`, `segment.exited` | A contact joins or leaves a segment. | The segment refresh. |
| `form.submitted` | A given form is submitted (and confirmed, for double opt-in). | Form submission. |
| `event.received` | A web event, an email open, click or reply, a text reply or a text link click matches the trigger's event match. | `recordWebEvent`, the message event ledger and the inbound text webhook. |
| `date.reached` | A date field of the subject, plus or minus an offset in days, falls today. | The hourly job `auto.dates`, once per subject per local day at the trigger's minute of day. |
| `manual` | A person enrols subjects. | `enrolManually`. |

A signal raised by a step carries the run that caused it and a depth one greater than that run's trigger. Signals deeper than 3 are ignored, and a run never restarts its own automation. These two rules stop automations from triggering each other in a loop.

### Step types

| Step | What it does | Notes |
|---|---|---|
| `wait` | Waits a number of minutes (1 to 525,600), or until a date field of the subject plus an offset. | |
| `wait_for_event` | Waits for a matching event up to a timeout, then goes to `yes` if it arrived or `no` if it timed out. | Contact only. |
| `branch` | Tests the contact against a segment rule and goes to `yes` or `no`. | The rule is compiled with the activator's field visibility. |
| `send_email` | Queues one marketing email through the gate. | Contact only. One send per run, entry and step. |
| `send_text` | Queues one text from an approved template through the gate. | Contact only. |
| `set_field` | Sets a field on the subject. | System, computed, secret and immutable fields are refused, as are fields the activator cannot see. |
| `create_task` | Creates a task with a title that may use merge tags, for an owner role or a named user. | |
| `create_deal` | Creates a deal in a pipeline and stage. | |
| `notify` | Sends an in-app notification to named users or an owner role. | |
| `webhook` | Posts JSON to an external address. | HTTPS only, no credentials in the address, and every address the host resolves to must be public. Checked when the step runs and again at delivery. Three tries, ten-second timeout. |
| `list_add`, `list_remove` | Adds or removes the contact from a static list. | Contact only. |
| `sequence_enroll`, `sequence_exit` | Enrols the contact in, or removes them from, a sequence. | Contact only. |
| `exit` | Ends the run. | |

Most step handlers are in `src/automation/steps.ts`. The two send steps are in `src/automation/send-step.ts`. A send step never delivers anything itself: it creates a Send row, the gate decides, and the normal dispatcher delivers. If the gate blocks the send, the step's outcome is Blocked with the reason and the run moves on to the next step.

### Versions

A Draft automation has one version that is overwritten on each save. Once an automation is Active, each save writes a new numbered version (`saveGraph`). Runs already in progress use the new version from their current step onward. If a run's current step no longer exists in the new graph, the run exits with reason StepRemoved. Every step log row records the version number that ran it, so history stays readable after edits.

### Enrolment

A run starts when a signal matches a trigger or when a person enrols subjects. `startRuns` in `src/automation/engine.ts` applies the entry rules in this order:

1. A subject already in the automation is skipped ("Already in this automation"). A database rule allows only one live run per subject and automation.
2. With entry policy Once (the default), a subject that has been through before is skipped. With ReEnter, a second run is allowed only when the trigger is one named in `ReEntryTriggerIds`.
3. A contact on any of the automation's suppression lists or segments is skipped.
4. A contact who already meets the goal is skipped.

Manual enrolment (`enrolManually`) needs the permission `automation.activate`, requires the automation to be Active, and accepts chosen subjects or the current members of one list or segment. More than 2,000 people in one call is refused, never truncated. Skipped subjects are returned with the reason.

### Running

The job `auto.tick` runs every minute (`tickAutomations`). It claims the runs that are due, using a row lock that skips rows another worker holds, and leases each for ten minutes. For each run it executes steps until the run waits, ends, or has taken 25 steps in this tick (the rest continue next tick).

Before each step the engine checks, in order, whether the contact is now suppressed, has left the triggering segment (when "leave when no longer matching" is on) or meets the goal. Any of these ends the run with the matching reason. Goals are also checked every tick for runs that are waiting.

Each step runs as the person who activated the automation, with that person's current permissions (`activatorCtx`). If that person is no longer an active user, or has lost a permission the step needs, the run fails with a plain sentence saying so. This means an automation can never do something its activator could not do by hand.

### Exits

A run ends with one of these reasons (`RUN_EXIT_REASONS`).

| Reason | Meaning |
|---|---|
| Completed | The run reached an exit step or the end of a path. |
| Goal | The contact matched the automation's goal rule. |
| Suppressed | The contact joined a suppression list or segment. |
| NoLongerMatching | The contact left the segment that triggered a segment-based journey. Queued sends are cancelled. |
| Replied, Booked, DealCreated | A journey exit fired: the person replied, a meeting was logged, or a deal was created. |
| Manual | A person exited the run. |
| StepRemoved | The run's current step was deleted from the graph. |
| Archived | The automation was archived, which exits every live run. |
| Failed | A step could not succeed. |

Journey exits are switches on the automation (`Exits`: reply, meeting, dealCreated, and companyWide to apply them to colleagues at the same account). Missing means all off. When one fires, `journeyExitSignal` in `src/automation/exits.ts` exits the live runs and cancels their queued sends. A new journey counts only replies to its own messages (`ReplyMatch` Thread); journeys created before that setting existed count any inbound message from the person.

A journey can also have a send window (days of the week and minutes of the day in the contact's time zone) and pause dates. A send step outside them waits, unlogged, and runs once when the window opens.

### Run history and explaining a run

The step log is the history. `explainRun` returns a run's status and its steps in order with the outcome and detail sentence of each, for example "Waiting until ...", "Email queued", "Blocked: the contact unsubscribed", or the reason for a failure. A caller who cannot see the run's subject gets "not found". Entered, exited and notable step outcomes also appear on the subject's timeline.

### Limits and safety

| Rule | Value | Source |
|---|---|---|
| Steps per graph | 100 (50 through the MCP tool) | `versions.ts`, `p3-tools.ts` |
| Triggers per automation | 20 | `versions.ts` |
| Steps per run per tick | 25 | `engine.ts` |
| Retries of an unexpected step error | 3 attempts, then Failed | `engine.ts` |
| Errors that fail at once | Permission denied, validation, not found, unsupported, conflict | `engine.ts` |
| Signal depth | Signals deeper than 3 are ignored | `signals.ts` |
| Manual enrolment | 2,000 people per call | `engine.ts` |
| Crash safety | Each step writes a log row with a unique key `<run>:<entry>:<step>:<visit>`. After a crash the engine reads the existing log row instead of running the step again. | `engine.ts` |
| Activation | Activating or resuming needs `automation.activate` and is a human step. The activator must be able to run every step and see everything the graph names. | `versions.ts` |
| Paused | No new entries, and runs do not advance. Waiting runs keep their wake time. | `versions.ts` |

Nothing is seeded: every automation is created as a Draft by a person or an agent, and only a person can activate it.

### Per-asset actions

`setAssetAction` in `src/automation/asset-actions.ts` creates a small automation with one trigger (a form submission, a tracked link click, or a page view under a path) and one step. It re-enters on every trigger event. Setting the same step type on the same asset replaces the earlier action. An action that sends or calls a webhook is left as a draft for a person to activate; other actions are activated at once if the caller may activate automations.

### Screens and tools

Journeys are at `/marketing/journeys` and rules at `/settings/automation`. The MCP tools are `list_automations`, `get_automation`, `automation_runs`, `explain_automation_run`, `create_automation`, `save_automation_graph`, `update_automation_settings`, `set_asset_action`, `pause_automation`, `exit_automation_run`, `enrol_in_automation`, `activate_automation` and `resume_automation`. Saving a graph on an Active automation needs a person's confirmation when the graph sends or calls out. Enrolling needs confirmation when the automation sends or when the number of people is above the agent send threshold in marketing settings.

## Booking pages

### Purpose

A booking page lets a prospect pick a free time on a staff member's calendar without email back-and-forth. The booking becomes a calendar event, a Meeting activity on the contact, and an event that scoring and automation can act on.

### Records

| Record | What it holds |
|---|---|
| BookingPage | Owner, the calendar connection, a slug, duration, buffer, minimum notice (default 240 minutes), how many days ahead (default 30), availability (a time zone and weekly windows), up to 10 questions, location, an optional confirmation email, status and service line. |
| Booking (ledger) | Page, owner, contact, `Source` (Page or Intake), `Status` (Held, Confirmed, Cancelled), start, end, time zone, answers (at most 4 KB), the calendar event id, the activity id, an external id, the hold expiry and a dedupe key. |

### Slots and the calendar source

`slots` in `src/marketing/booking.ts` builds the list a visitor sees:

1. Lay a grid of start times over the page's availability windows, stepping by the duration, in the page's time zone.
2. Drop times before the minimum notice or beyond the days-ahead horizon.
3. Ask the owner's calendar for busy intervals and drop any slot that clashes, allowing for the buffer on each side.
4. Drop slots that clash with the owner's confirmed bookings and live holds.
5. Return what is left in the visitor's time zone.

The calendar source is the owner's connected Google calendar, and the connection must have permission to write events. Microsoft 365 calendars are not supported for booking: the code in `src/integrations/mailbox/calendar.ts` records that Microsoft calendar write is not built. If the connection cannot write, or the free/busy call fails, the page shows no slots and the message "Bookings are not available on this page right now" instead of an error.

### Booking a slot

`book` runs these steps:

1. Check the rate limits: five attempts a minute per client across all pages, 30 attempts per page per hour, and one live booking per email address per page per day.
2. Check the bot defence (Turnstile when configured, otherwise the honeypot and two-second rule used by forms).
3. Under a lock on the page, re-check the slot and insert a Held booking. A hold lasts ten minutes. A unique index on page and start time is the backstop against two people taking the same slot.
4. Re-check the calendar's free/busy, then create the calendar event.
5. In one transaction: confirm the booking only if it is still Held, match the contact by email or create one with `Source` Booking, log a Meeting activity, bind the visitor to the contact, and record a `Booking` web event.
6. Send the page's confirmation email, if it has one, as an Operational email.

The visitor receives a signed manage link. Opening it shows the booking and a Cancel button; pressing the button cancels the booking and its calendar event once.

### Booking intake

A website with its own scheduling widget can report bookings to `/p/book/intake` (`ingestBooking` in `src/marketing/booking-intake.ts`). The request is signed the same way as form intake, with the secret in `OPS_BOOKING_INTAKE_SECRET` and a five-minute window. The body names an external id, email, name, start, end and time zone, and may mark the booking cancelled. The system matches or creates the contact, upserts the booking by its external id, logs a Meeting activity and records a Booking web event. A cancelled booking is kept on the timeline but is not scored or signalled.

### Failure handling

Any failure after the hold is placed cancels the hold and removes the calendar event, so a booking is never left half made. The visitor always gets the same plain answer when a slot cannot be booked. The job `booking.release` runs every five minutes and cancels holds that expired, including any calendar event an interrupted booking created. A failed confirmation email is logged and does not undo the booking.

### Screens and tools

Booking pages and upcoming bookings are at `/settings/booking`. A person with `booking.manage` manages their own pages; `booking.manageAll` covers everyone's. The public page is `/p/b/<slug>`. The MCP tools are `list_booking_pages`, `booking_slots` and `save_booking_page`.

## Text messages

### Purpose

The system can send marketing texts to people who have given written consent, and lets staff read and answer replies. Texts go through Twilio. Texting is off by default and stays off until the firm has registered with the carriers and a person has confirmed that registration.

### Records

| Record | What it holds |
|---|---|
| TextSettings (one row) | `Enabled` (default false), sender number, messaging service id, brand and campaign registration status (default Unregistered), quiet hours (default 21:00 to 08:00 in the recipient's local time), frequency cap (default 2 texts in 7 days), `MaxSegments` (default 4), texts per minute (default 60), brand prefix, opt-out text and how often it is appended, help text, consent wording, program description, confirmation text, who answers keywords, allowed countries (default US only) and the webhook base URL. |
| TextTemplate | Body with merge fields, campaign, status (Draft, Ready, Archived), version, check results, whether it may repeat, and who approved it. |
| TextConsentEvent (ledger, append-only) | Phone number, contact, action (OptIn, OptOut, Resubscribe), source (Form, Keyword, Manual, Carrier), the exact wording, evidence, and the confirmation text it queued. |
| NumberSuppression (ledger) | Phone number, reason (Stop, CarrierInvalid, Landline, CarrierBlocked, Manual, Erased), and when and by whom it was lifted. |
| InboundText (ledger) | From and to numbers, contact, body (at most 1,600 characters), detected keyword, a possible-opt-out flag, an ambiguous-match flag, inbox status (New, Read, Archived), assignee and the provider's message id. |

Outgoing texts are Send rows with medium Text, in the same Send ledger as email.

### Registration status

United States carriers require a business to register its brand and its messaging campaign before sending application texts (A2P 10DLC). The system does not perform that registration. A person completes it with Twilio and then records the outcome with `setRegistrationStatus` (`src/marketing/sms-send.ts`), which stores each status (Unregistered, Pending, Verified, Failed), the registration ids and who confirmed it. This is a human step. The gate blocks every non-keyword text until both statuses are Verified.

### Consent and opt-out

Text consent is recorded per phone number and is entirely separate from email consent (`src/marketing/sms-consent.ts`). The rules are:

- Only express written consent counts. There is no default and no implied consent, and email consent never counts for texts.
- An opt-in comes from a form's text consent checkbox (source Form) or is recorded by a person with the permission `texts.recordConsent`, who must give the wording and evidence of where the person agreed (source Manual). The second is a human step.
- An opt-out comes from the person texting a stop word (STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT), from the carrier reporting that it holds a STOP, or from a person recording it.
- After an opt-out the number stays out until the person texts START or UNSTOP. A later form or manual opt-in is recorded for the history but does not turn texts back on.
- START never creates first consent. If the number has no earlier opt-in, nothing is recorded.
- A STOP suppression cannot be lifted by staff. Other suppressions (carrier, manual) can be lifted by a person with `texts.liftSuppression`, with a note.
- A number's first opt-in queues one confirmation text. Marketing texts to that number wait until the confirmation has been sent.

### The text gate

Every text is checked when it is queued and again when it is dispatched. `decideText` in `src/marketing/gate.ts` applies these checks in order and stops at the first that fails.

| # | Check | Result when it fails |
|---|---|---|
| 1 | The number is a valid, textable number and is the contact's text number; the contact is live. | Block `invalid_number` or `contact_deleted` |
| 2 | The number's country is in the allowed list. | Block `country_not_allowed` |
| 3 | Texting is enabled, a sender number is set, and brand and campaign are both Verified. | Block `text_channel_unready` |
| 4 | The number has no live suppression. | Block `suppressed_stop`, `suppressed_carrier` or `suppressed_manual` |
| 5 | Consent. A marketing text needs an opt-in. A reply needs an opt-in or a text from the person in the last 24 hours. Nothing goes after an opt-out. | Block `text_opted_out`, `no_text_consent` or `no_conversation` |
| 5a | The opt-in confirmation text has been sent. | Block `awaiting_confirmation_text` |
| 6 | The rendered text is within `MaxSegments`. | Block `text_too_long` |
| 7 | The contact has not already received this template, sequence step or journey step. | Block `already_sent` |
| 8 | The number is under the frequency cap for marketing texts. Texts are never counted against the email cap. | Block `frequency_capped` |
| 9 | It is outside quiet hours in the recipient's time zone. If the zone is unknown, it must be outside quiet hours in every continental United States zone. | Defer `quiet_hours` |
| 10 | Fewer than the per-minute limit went out in the last minute. | Defer `text_rate` |

Replies to keywords (the automatic answer to STOP, START or HELP) skip the consent, quiet-hours and rate checks, and only the STOP confirmation may pass the suppression its own STOP created. A reply sent within 60 minutes of the person's text is exempt from quiet hours. The tool `explain_text_gate` runs the gate for one contact without sending and returns the answer in words.

### Templates

A marketing text is always sent from an approved template; a caller cannot supply a free-form body (`queueTexts`). A template starts as a Draft. `markTextReady` in `src/marketing/sms-content.ts` runs the checks at the worst case (long merge values), refuses if the text could exceed the segment limit, and freezes the body as Ready. A Ready template cannot be edited; copy it to change the words.

When a text is rendered, the system merges the fields, adds the brand prefix, replaces each link with a short tracked link on the links host (`/p/sms/l/<key>`), and appends the opt-out text when it is due. At most 36 links fit in one text.

### Segment counting

Carriers bill and limit texts in segments. `countSegments` in `src/marketing/sms-segments.ts` counts them the way carriers do: a text using only the basic GSM character set holds 160 characters in one segment or 153 per segment when split, with a few characters (such as braces and the euro sign) costing two. A text containing any other character, such as an emoji or a curly quote, is sent in a different encoding that holds 70 characters, or 67 per segment when split. The preview shows the encoding, the count and the characters that forced the smaller size.

### Sending

Marketing texts are queued from a broadcast, a sequence step or a journey `send_text` step. Each becomes a Send row, and the gate's first decision is stored on it. The dispatcher re-runs the gate and hands the text to the provider through one file, `src/integrations/outbound/text.ts`, which is the only path to Twilio. Outside the production deployment every text is redirected to a sandbox number and prefixed with the original number; if no sandbox number is configured the send is refused. The real Twilio channel is used only when the environment variable `MKT_SMS_PROVIDER` is `twilio`; otherwise a built-in fake provider is used.

Delivery results arrive at `/p/sms/status`. A delivered status marks the send delivered. A failed or undelivered status marks it failed with the error code, and certain codes suppress the number (invalid number, landline, blocked by the carrier, or a STOP held by the carrier). A send never moves backwards: a late "sent" cannot undo "delivered".

### Inbound and the inbox

Inbound texts arrive at `/p/sms/in` (`receiveInbound` in `src/marketing/sms-inbound.ts`).

- The request must carry Twilio's signature computed over the configured public URL, never the request's own host header, and the account id must match. A bad signature gets a 403 and nothing is stored.
- A replayed message id is a no-op.
- If the whole body is a keyword, the consent change is applied. By default Twilio sends the keyword reply itself; the firm can switch to having the system send it.
- Any other body is stored as a new inbox item, flagged if it looks like an opt-out request in other words, and matched to a contact by text number. A contact is never created from a text. If several contacts share the number, the item is flagged ambiguous for a person to link.
- A reply exits the contact's sequences and journeys according to their reply rules, marks the latest text to that number as replied, and emits a `TextReply` event for automation.

The inbox is at `/marketing/texts/inbox`. Staff with `texts.view` can read, assign, archive and link messages. Replying needs `texts.reply`, is written free-form, still passes the gate, and is a human step through the MCP tool `reply_to_text`.

### Screens and tools

Text settings are at `/settings/texts`; templates, the inbox and consent history are under `/marketing/texts`. The MCP tools are `describe_texting`, `list_text_templates`, `get_text_template`, `preview_text`, `text_inbox`, `text_thread`, `text_consent_history`, `explain_text_gate`, `create_text_template`, `update_text_template`, `mark_text_ready`, `set_inbox_status`, `link_inbound_text`, `suppress_number` and `update_text_settings`, plus four human steps: `reply_to_text`, `record_text_opt_in`, `lift_number_suppression` and `set_text_registration_status` (`src/mcp/p4-tools.ts`).

## Ads

### Purpose

Connecting an ad account lets the system import what was spent, tie that spend to the firm's campaigns, pull in leads from platform lead forms, and tell the platform which clicks became won deals. Three platforms have adapters: Google Ads, Meta and LinkedIn.

### Records

| Record | What it holds |
|---|---|
| AdAccount | Platform, the platform's account id, currency, time zone, status (Connected, Needs attention, Disconnected), the encrypted tokens, who connected it, conversion settings, and the last import date and error. |
| AdEntity | A campaign, ad group or ad seen in an import, with the firm's Campaign it is mapped to and how it was mapped (Utm, Name or Manual). |
| AdSpendDaily (ledger) | Cost in cents, impressions, clicks and platform-reported conversions per account, entity and day, in the account's time zone. |
| LeadGenForm | A platform lead form mapped to one of the firm's forms, with a field map, the consent wording copied from the platform form, and a sync cursor. |
| ConversionUpload (ledger) | One planned upload per account, deal and event (Won or Qualified), with its status, skip reason, a redacted payload preview and the platform's answer. |

### Connecting accounts

Connection is an OAuth sign-in started by a person with `ads.connect` (`src/marketing/ads.ts`).

1. `startConnect` returns the platform's consent address with a signed state valid for ten minutes and bound to the user and platform.
2. The platform redirects to `/api/ads/<platform>/callback`. The state is verified and can be used once.
3. If the sign-in covers one ad account, it is connected at once. If it covers several, the encrypted tokens wait on the server for up to 30 minutes and the person chooses accounts at `/marketing/ads/choose`.

Tokens are stored only as ciphertext in one secret field. They are opened only inside `withTokens`, refreshed when they are within five minutes of expiry, and never logged, audited, returned or put in an error. If a platform refuses the tokens, the account becomes Needs attention and whoever connected it is notified at most once a day. Disconnecting deletes the ciphertext, turns conversion uploads off, and keeps the spend and upload history.

A platform is available only when its application credentials are set in the environment (for example `GOOGLE_ADS_CLIENT_ID`, `META_APP_ID`, `LINKEDIN_CLIENT_ID` and their companions). The import and lead-gen jobs are registered only when at least one platform is configured.

### Spend import

`importSpend` in `src/marketing/ads-import.ts` fetches daily spend through the platform adapter. The first import covers 90 days. Routine imports re-fetch the last seven days through yesterday, because platforms restate recent days; restated rows update in place. The hourly schedule does the daily sweep in one fixed hour (07:00 UTC), once per account per day, and a person can run an import on demand. Amounts arrive in millionths of a currency unit and are converted to cents with half-to-even rounding.

### Campaign mapping

Each imported ad campaign is mapped to one of the firm's campaigns so that spend and results line up. Automatic mapping tries, in order: the `utm_campaign` from the ad's tracking template, then the ad campaign's own name, each compared with the firm's campaign `UtmCampaign`, and finally an exact match on campaign name. A match is used only when it is unique. A person can map or unmap by hand with `mapCampaign`; a manual choice, including a manual "not mapped", survives later imports.

`spendByCampaign` sums campaign-level rows only, so ad and ad-group rows are not counted twice. Amounts are summed as if they were US dollars, and a result that includes spend from an account in another currency is flagged. There is no currency conversion.

### Lead-gen forms

Lead forms are supported for LinkedIn (`src/marketing/ads-leadgen.ts`). A platform form is mapped to one of the firm's forms with a question-to-field map. Every 30 minutes the job `ads.leadgen` pulls new leads from the saved cursor and passes each through `submitExternal`, so a lead behaves like a form submission: the contact is matched or created, the form's list and campaign apply, and the `form.submitted` signal fires. An email opt-in is recorded only when the person ticked a consent box on the platform's form, with that form's wording, and never over an earlier opt-out. Answers that are not mapped are kept on the submission only. A replayed lead is a duplicate and changes nothing.

### Conversion uploads

When a deal is won, or enters a stage listed in `AttributionSettings.QualifiedStageIds`, the system can report a conversion to each connected platform so the platform can improve its targeting (`src/marketing/ads-conversions.ts`). This is the most privacy-sensitive part of ads, and the rules are strict.

| Rule | Detail |
|---|---|
| Off by default | `ConversionsEnabled` is false and `ConversionsDryRun` is true. Turning uploads on, leaving dry run, or sending deal values needs the permission `ads.sendConversions` and is a human step. |
| Dry run outside production | Outside the production deployment every upload is a dry run, whatever the settings say. |
| Consent provenance | A click id is sent only if it can be traced to consented collection: a non-bot web session of one of the contact's visitors (sessions exist only after tracking consent), or the page URL of a signed intake submission that recorded consent. A click id that reached the contact any other way is never sent. |
| Hashed email | A SHA-256 hash of the email is sent only when the contact has not opted out of all marketing and has a submission that recorded consent. |
| No phone | A phone number is never sent, hashed or not. |
| No value unless asked | The deal amount is sent only when the mapping's `sendValue` is on. |
| Click age | Google and LinkedIn clicks must be within 90 days of the conversion. |

`planConversions` writes one ConversionUpload per account and event, either Pending or Skipped with the first reason that applies: NotMapped (no conversion action is mapped for the event), NoConsent, NoIdentifier, OutsideWindow or Disabled. Consent is checked again each time an upload is about to be sent. A failed upload is retried up to five times with a doubling delay starting at five minutes. A stored preview keeps only eight characters of each hash and click id and withholds the amount.

### Screens and tools

The ads screen is `/marketing/ads`. The MCP tools are `list_ad_accounts`, `ad_connect_link`, `ad_spend`, `list_ad_campaigns`, `conversion_uploads`, `map_ad_campaign`, `save_lead_gen_form`, `import_ad_spend_now` and `disconnect_ad_account`, plus the human steps `set_conversion_uploads` and `send_conversion_now` (`src/mcp/p5-tools.ts`). Syncing audiences to ad platforms is not built; the adapter interface leaves room for it.

## Attribution

### Purpose

Attribution answers "which marketing brought in this deal?" It records each meaningful interaction a contact had, then divides the credit for each deal among those interactions.

### Touchpoints

A touchpoint is one interaction worth credit. The job `attr.touch` runs every five minutes and turns source rows into touchpoints (`collectTouchpoints` in `src/marketing/attribution-touch.ts`). It is idempotent on a key made of the source type and id.

| Kind | Source |
|---|---|
| AdClick | A non-bot web session of a known contact that carried an ad click id. |
| UtmVisit | A non-bot web session of a known contact that carried UTM values. A session with neither UTM values nor a click id is not a touchpoint. |
| KeyPageView | The first view per session of a page under a configured key path (by default the pricing and contact pages). |
| EmailClick | A click on a marketing email. |
| FormSubmit | An accepted or confirmed form submission. |
| Booking | A confirmed booking. |
| TextReply | An inbound text from a known contact that is not a keyword. |

Each touchpoint gets a channel from `channelOf`: PaidSearch, PaidSocial, Email, OrganicSearch, OrganicSocial, Referral, Direct, Text or Other. Google click ids or a paid medium with a search source mean PaidSearch; Meta or LinkedIn click ids or a paid medium with a social source mean PaidSocial; and so on down to Direct when nothing else applies. Each touchpoint also gets a campaign, resolved in order from its `utm_campaign`, then the mapped ad entity for an ad click, then the campaign of the email, form or text it came from.

### Models

Four models divide a deal's credit, which always totals 10,000 basis points (100 percent) per deal, moment and model (`weights` in `src/marketing/attribution.ts`).

| Model | How credit is divided |
|---|---|
| FirstTouch | All to the earliest touchpoint. |
| LastTouch | All to the latest touchpoint. |
| Linear | Equally among all touchpoints. |
| PositionBased | With three or more touchpoints: 40 percent to the first, 40 percent to the last and 20 percent shared among the middle ones (the default weights). With two, half each. With one, all of it. |

Any remainder from integer division goes to the last touchpoint, so the total is exact. A deal with no touchpoints gets one row with channel Unattributed.

### Settings

AttributionSettings is one row: the default model (PositionBased), the position weights, `LookbackDays` (default 90), the key page prefixes, and the deal stages that count as Qualified. Changing it needs `marketing.configure`.

### Deal attribution

Results are computed at two moments. When a deal is created, a job computes the Created results. When a deal's status becomes Won, a job computes the Won results. `attributeDeal` takes the touchpoints of the deal's primary contact and its other deal contacts, from `LookbackDays` before the deal was created up to the moment, and stores one AttributionResult row per model and touchpoint with its weight, campaign, channel and the deal amount at that moment. Recomputing a deal replaces its rows, so the result is the same on replay. `recomputeAll` rebuilds every deal in batches after a settings change.

Results follow the deal's visibility: a person who cannot see a deal cannot see its attribution, and the deal amount appears only with `money.viewRevenue`.

### Campaign revenue

`campaignRevenueReport` in `src/marketing/reports-revenue.ts` is the report that joins marketing to money. It shows one row per campaign, then "Unmapped spend" and "Unattributed", with these columns:

| Column | Definition | Permission needed |
|---|---|---|
| Spend | Imported ad spend mapped to the campaign. | `ads.view` |
| Leads | Contacts created in the range, by the campaign of their first touch. | |
| Deals created, deals won | The summed weights of deals created or won in the range under the chosen model. A deal split across two campaigns counts as a fraction for each. | |
| Won amount | Won weights times the deal amount at the win. | `money.viewRevenue` |
| Contract revenue | Revenue recognised in the range on projects of contracts that originated from a credited deal, times the deal's weight. This is recognised revenue, not contract value. | `money.viewRevenue` |
| Margin | Margin of closed periods overlapping the range, with the same weights. | `money.viewCost` |
| Cost per lead, return on spend | Spend over leads; contract revenue over spend. | |

A column the viewer may not see is left out and named, not shown as zero. Deals outside the viewer's row scope are excluded and counted in a footnote.

### Screens and tools

The attribution screen is `/marketing/attribution`. The MCP tools are `contact_touchpoints`, `deal_attribution`, `attribution_report`, `campaign_revenue_report` and `update_attribution_settings`.

## The report builder and dashboards

### Purpose

The report builder lets a person or an agent ask their own questions of CRM and marketing data without writing SQL, save the answer, share it and arrange saved reports on a dashboard.

### Records

| Record | What it holds |
|---|---|
| ReportDefinition | Owner, the report spec, visualization (Table, Bar, Line, Number, Funnel), whether it is shared, and a description. |
| Dashboard | Owner, up to 12 tiles (each a report and a width of 1 to 3), whether it is shared, and a default date range. |

### Fields and specs

A report spec (`ReportSpec` in `src/marketing/reports-types.ts`) names one object and what to do with it: columns for a list, or group-by fields and measures for a summary, plus filters, a date range, a sort and a limit. The reportable objects are Contact, Account, Deal, Campaign, Activity, FormSubmission, Touchpoint, AttributionResult, AdSpendDaily and Contract.

A spec may use only fields on an allow-list built from the registry: plain scalar fields of the object and fields one hop away through a reference, written like `AccountId.Name`. JSON fields, long text and secret fields are never reportable. Every identifier in the compiled query comes from the registry, never from the spec text, so a spec cannot inject SQL (`src/marketing/reports-compiler.ts`).

Date ranges are presets (last 7, 30 or 90 days, this or last quarter, this year) or explicit dates, evaluated in the viewer's time zone. Group-by dates can be bucketed by day, week, month or quarter.

### Running a report

`runSpec` always runs as the viewer:

- each object in the query keeps its own row scope, so a viewer sees only rows they could open;
- a column or measure the viewer cannot see is dropped and named in the result;
- a filter, group or sort on a field the viewer cannot see is refused, because honouring it would leak the hidden value;
- a list returns at most 10,000 rows and a summary at most 500 groups, and the result says when it was truncated.

A saved report is checked once as the person saving it. Anyone may open their own reports and shared ones; the owner role may open all. Only the person who made a report or dashboard, or the owner role, may change or delete it. A dashboard runs every tile as the viewer and leaves out tiles the viewer cannot open.

`exportCsv` needs the permission `crm.export`. Cells that a spreadsheet would run as a formula are quoted, and the export writes one audit event that records that an export happened, without the data.

### Funnel and velocity reports

Two fixed reports sit alongside attribution in `src/marketing/reports-revenue.ts`.

- **Funnel** (`funnelReport`): leads (contacts created in the range), deals created and deals won, by first-touch campaign or channel, with lead-to-deal and deal-to-won rates. A rate is blank when its denominator is zero.
- **Velocity** (`velocityReport`): the median days from the primary contact's creation to deal creation, from deal creation to the win, and the median days spent in each stage, in stage order, optionally for one pipeline.

### Daily rollups

Email and text delivery counts for dashboards come from a small summary table rebuilt every hour for the last three days by the job `p6.rollups` (`src/marketing/rollups.ts`). It counts sends by the day they went out and events by the day they occurred, per medium, campaign, broadcast, sequence and automation, leaving out bot and machine opens and clicks. The rebuild is idempotent.

### Screens and tools

The builder and dashboards are at `/marketing/analytics`. The screen at `/marketing/reports` is different: it shows the delivery report for one broadcast or sequence, which belongs to the email chapter. The MCP tools are `describe_report_fields`, `run_report_spec`, `list_reports`, `run_report`, `run_dashboard`, `save_report`, `save_dashboard`, `funnel_report` and `velocity_report`. Viewing needs `reports.view` and saving needs `reports.edit`.

## Data requests

### Purpose

A person can ask what the firm holds about them or ask for it to be deleted. A data request handles either for one contact across every table that can hold a person's data (`src/ops/privacy.ts` and `src/ops/person-data.ts`).

### Process

1. A person with `privacy.manage` opens a request of kind Export or Erase for a contact. The system returns how many rows each object holds for that contact: counts only, no data.
2. An export is built as a JSON file that only `privacy.manage` can download and that is removed after seven days.
3. An erase does nothing until a person with `privacy.confirm` confirms it on the privacy screen by typing a confirmation word. No MCP tool can confirm an erase.
4. A confirmed erase runs as a resumable job in batches of 500 rows. It first redacts the person's values in the audit log, replacing them with a marker and keeping the structure. It then deletes or blanks the person's rows object by object. Finally it anonymises the contact as "Deleted person" and writes one audit event that holds counts only.

### Rules

- Consent and suppression records are kept, because they are the proof that the firm must not contact the person again. At the end of an erase, each of the person's email addresses and phone numbers that is not already suppressed is suppressed with reason Erased, so a later contact with the same address or number is still blocked.
- A keyed hash of the person's email and phone is stored so a later request can be matched to this one without keeping either value.
- The append-only ledgers normally refuse deletes. They accept them only inside a transaction that has switched on a database setting reserved for erasure.
- A test fails the build if any object gains a field that can hold a person's data without a matching erase handler.
- A failed erase can be confirmed again and resumes where it stopped. Error text is reduced to an error class and code before it is stored, because a raw database error could contain the person's identifiers.

### Screens and tools

The privacy screen is `/settings/privacy`. The MCP tools are `open_data_request` and `get_data_request` (`src/mcp/p6-tools.ts`).

## Worked example: from a first visit to attributed revenue

This example follows one prospect through every feature in this chapter. The names and numbers are invented. Assume tracking is on, the firm's website has a consent banner, and a paid search campaign named "Spring audit" is running with the tracking parameter `utm_campaign=spring-audit`. The firm has a campaign record whose `UtmCampaign` is `spring-audit`.

**1. The visit.** A prospect clicks a search ad and lands on the firm's website. The address carries `utm_campaign=spring-audit` and a Google click id. The prospect accepts the consent banner, which calls `ops('consent', 'granted')`. The script sets the visitor and session cookies and sends a page view. The server creates a Visitor, a WebSession holding the UTM values and click id, and a WebEvent. The prospect then views the pricing page. All of this is anonymous: no contact exists yet.

**2. The form.** The prospect fills in a "Request an audit" form embedded on the site, giving a name, email and company, and ticks the consent box. `submitForm` checks the origin, the bot defence and the rate limits, finds no contact with that email, and creates one with source Form. In the same transaction it binds the visitor to the new contact, copies the first visit's UTM values and click id to the contact's first touch, records the email opt-in with the form's exact wording, writes the submission, records a FormSubmit web event and emits a `form.submitted` signal.

**3. The score.** The firm's default scoring model has two engagement rules, FormSubmit worth 20 points and Booking worth 30, and a threshold labelled Hot at 40 engagement points. The FormSubmit event matches the first rule, so a ScoreEvent of 20 points is written and the contact's engagement score becomes 20. No label yet.

**4. The journey.** A journey triggered by `form.submitted` for this form is Active. Within a minute the signal job matches the signal and starts a run. The run's steps are:

- `send_email`: queue a welcome email with a link to a booking page. The send goes through the gate like any marketing email (see the email chapter); here it passes, the contact having just opted in, and the dispatcher sends it.
- `wait_for_event`: wait up to seven days for a Booking event.
- on `yes`: `create_deal` in the sales pipeline, then `notify` the contact's owner, then `exit`.
- on `no`: `create_task` asking the owner to call, then `exit`.

**5. The booking.** The next day the prospect clicks the link in the email and picks a slot on the booking page. `book` holds the slot, creates the calendar event, confirms the booking, logs a Meeting activity on the contact and records a Booking web event. That event does three things. It matches the second scoring rule, taking engagement to 50, which meets the Hot threshold, so the label becomes Hot and a `record.changed` signal for `ScoreLabel` is emitted. It emits an `event.received` signal, which wakes the waiting journey run. And it will become a touchpoint.

**6. The deal.** On the next tick the run takes the `yes` path. The `create_deal` step creates a deal for the contact, running as the person who activated the journey, and the owner is notified. The run completes. Its step log reads, in order: email queued, waiting for the event, the event arrived, deal created, notification sent, done. Creating the deal queues the attribution job for the Created moment.

**7. The touchpoints.** By now the five-minute touchpoint job has written four touchpoints for the contact: an AdClick for the first session (channel PaidSearch), a KeyPageView for the pricing page, a FormSubmit and a Booking. In this example all four resolve to the Spring audit campaign.

**8. The win.** Three weeks later a salesperson marks the deal Won with an amount of 24,000 dollars. A job computes the Won results. Under the default PositionBased model with four touchpoints, the AdClick gets 40 percent, the Booking gets 40 percent and the two in the middle get 10 percent each. Because every touchpoint belongs to the same campaign, Spring audit is credited with the whole deal: one deal won and 24,000 dollars of won amount. If the Booking had come from a different campaign, Spring audit would show 0.6 of a deal and 14,400 dollars.

**9. The revenue.** The deal is converted to a contract, which records the deal it originated from. As work is delivered and revenue is recognised on the contract's projects, the campaign revenue report shows that recognised revenue against Spring audit, next to the imported ad spend for the mapped ad campaign, with cost per lead and return on spend.

**10. The conversion.** If a Google ad account is connected, a Won conversion is planned. It is sent only if a person has turned conversion uploads on for that account and left dry run. The click id qualifies because it came from a consented tracking session. Otherwise the upload is stored as Skipped or DryRun with the reason.

## Questions people ask

**Is website tracking on when the system is installed?**
No. `TrackingSettings.Enabled` starts false, and the script served while it is off does nothing. Even when it is on, nothing is collected for a visitor until the site calls `ops('consent', 'granted')`, and the server refuses any payload without that consent.

**Does the system store visitors' IP addresses?**
No. The IP address is used in memory for rate limiting and, for the bot check, passed to Cloudflare for that one request. What is stored is a keyed hash of IP and user agent whose key changes every day.

**What happens when someone submits a form with an email that already belongs to a contact?**
The existing contact is used. The submission fills only fields that are blank on the contact and never overwrites a value. The submission itself keeps everything the person typed.

**How do I post form submissions from our own website's server?**
Send them to `/p/f/intake` with the header `X-Ops-Signature: t=<unix time>,v1=<HMAC-SHA256 of "t.body">` using the secret in `OPS_FORM_INTAKE_SECRET`. The timestamp must be within five minutes, and repeating the same signed request is harmless.

**Why did a contact not enter an automation?**
Enrolment returns a reason for each skipped subject: already in the automation, already entered once (entry policy Once), on a suppression list or segment, or already meets the goal. Also check that the automation is Active and that the signal matched one of its triggers.

**Why did an automation step not run?**
Use `explain_automation_run` or open the run on the journey screen. The step log gives the outcome and a sentence. Common causes are a send blocked by the gate (the run moves on), a contact who left the journey before the send (Skipped), and the activator no longer having a permission the step needs (Failed).

**Can an agent activate an automation or enrol people on its own?**
An agent can create and edit drafts. Activating and resuming always need a person's confirmation. Enrolling needs confirmation when the automation sends email or when the number of people is above the agent send threshold.

**What happens to people already in a journey when I edit it?**
On an Active automation each save creates a new version, and runs in progress use it from their current step onward. A run whose current step was deleted exits with reason StepRemoved.

**Why are texts not going out?**
Run `explain_text_gate` for the contact. The usual reasons are that texting is not enabled, the brand or campaign registration is not Verified, the number has no written text consent, or the number replied STOP. Email consent does not count for texts.

**Can staff turn texts back on for someone who replied STOP?**
No. Only the person can, by texting START. A later opt-in from a form is recorded but does not lift the STOP.

**Which calendars work with booking pages?**
Google calendars whose connection has permission to write events. Microsoft 365 calendars are not supported for booking.

**Are deal amounts sent to ad platforms?**
Not unless a person turns that on. Conversion uploads are off by default and start in dry run. The amount is sent only when the conversion mapping's `sendValue` is on, and phone numbers are never sent.

**Why does a campaign show a fraction of a deal?**
Credit is divided among touchpoints. If a deal's touchpoints belong to two campaigns, each campaign is credited with its share of the weights, so the deal counts as a fraction for each. Across all campaigns and Unattributed the fractions add up to one deal.

**Why is a column missing from a report?**
Reports run as the viewer. A column the viewer has no permission to see is dropped and named in the result, not shown as zero. Money columns need `money.viewRevenue` or `money.viewCost`, and spend needs `ads.view`.

**Can an agent delete a person's data?**
An agent can open a data request and read its status. Confirming an erase is done by a person with `privacy.confirm` on the privacy screen, and no tool can do it. Consent and suppression records are kept so the person is not contacted again.
