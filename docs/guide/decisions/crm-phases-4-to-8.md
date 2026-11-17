# CRM build decisions, phases 4 to 8

This record covers the five later phases of the CRM and marketing build: text messages (Phase 4), ads, attribution and reports (Phase 5), hardening (Phase 6), marketing usability (Phase 7) and closeout (Phase 8). For each phase it says what the phase set out to deliver, what was delivered, what was cut or deferred, the decisions that were made and why, the problems found and how they were resolved, and what remains open. Each decision was checked against the code on `main`; where the code now differs from the decision, the entry says so.

## How to read this record

**Sources.** The phase contracts in `docs/build/contract/` (`phase-4.md`, `crm-phase-5.md`, `crm-phase-6.md`, `marketing-usability.md`, `crm-phase-8.md`), the builder rules beside them, the handoffs `docs/build/HANDOFF-phase-4.md` to `HANDOFF-phase-8.md`, `docs/build/STATUS.md`, the reports in `docs/build/reports/`, the transcripts of the four project manager sessions, and the code.

**Who decided.** The build used four roles. The entries below name them as follows.

| Name used here | Who it is |
|---|---|
| Owner | The person who owns the product. The owner approved the overall plan and made the product decisions recorded in `docs/build/DECISIONS.md`. The owner did not type in any of the four project manager sessions; owner decisions reached them through the advisor. |
| Advisor | A build agent session that wrote each handoff, approved each contract, reviewed every risk-marked change and merged each phase. |
| PM | The project manager, a build agent session that wrote the contract for its phase, did the shared-file work, dispatched builders and checkers, and merged their work. |
| Builder, checker | Build agent sub-sessions. A builder wrote one package, tests first. A checker, with a fresh context, passed or failed it. |

So "Advisor", "PM" and "Builder" all mean the build agent; only "Owner" means a person.

**Terms.** A *contract* is the written specification of a phase, approved before any code. A *package* is one unit of work in a contract with one owner and one test file. A *wave* is a group of packages built at the same time. *Risk-marked* means the change was sent to the advisor for review after its checker passed. The *send gate* is the single function that decides whether a message may go to a person (`src/marketing/gate.ts`); the *deliver path* is the single route to a provider. A *ledger* is a high-volume table written only through `src/platform/ledger.ts`.

**Dates.** All five phases were built on 15 and 16 November 2026. Contract approval dates come from the contracts. Rulings made mid-build are not individually dated in the transcripts; they fall on those two days.

**A note on file names.** `docs/build/contract/phase-6.md` is not the CRM Phase 6 contract. It is the contract for the read-only Basecamp sync from the operations build, which numbered its own phases. The CRM contracts for Phases 5, 6 and 8 carry a `crm-` prefix for that reason; Phase 4's is plain `phase-4.md`, and Phase 7's is `marketing-usability.md`.

## Rules that held across all five phases

These were settled before Phase 4 and every contract repeats them. They explain many of the individual decisions below.

| Rule | Where it is enforced |
|---|---|
| Every message passes the send gate and one deliver path; nothing adds a second path. | `src/marketing/gate.ts`, `src/marketing/dispatch.ts`; source-scan test `tests/acceptance/no-path-to-suppressed.test.ts` |
| A person's opt-out holds against any opt-in recorded by someone else. | `src/marketing/consent.ts` |
| Sending to an audience, activating a journey or sequence, lifting a suppression and exempting a send from the cap are human decisions. An agent prepares; a person confirms. | Tool kinds `human` in `src/mcp/*-tools.ts` |
| Text written by a visitor or a third party is data: length-capped, never written to the audit log, never treated as instructions. | Builder rules 6 and 11 in `docs/build/contract/phase4-builder-rules.md` and its successors |
| No raw IP address is stored. | Same |
| No new dependencies; third-party services are called through an injected `fetch`, with no vendor SDK. | Each adapter under `src/integrations/` |
| The contract's stub files are the authoritative signatures. A builder writes its failing tests first and commits them, then makes them pass. | Builder rules 3 and 5 |
| Migrations are frozen once pushed; a fix is a new migration file. | `src/db/migrations/` |

## Phase 4: text messages

### What it set out to deliver

The handoff's test of done: a consented contact receives a text step, and a STOP reply suppresses that number on every path. The scope was a Twilio adapter built against a fake provider (no Twilio account existed), phone numbers normalised to E.164, consent recorded per number and separate from email consent, a text column in the send gate, inbound and delivery-status webhooks, keyword handling (STOP, START, HELP), text steps in sequences, broadcasts and journeys, a two-way inbox, settings screens and agent tools.

### What was delivered

All 14 packages merged (pull requests #29 and #31), each passed by an independent checker.

| Area | Delivered | Code |
|---|---|---|
| Provider adapter | Twilio REST adapter over injected `fetch`, signature verifier, fake provider that follows Twilio's request and webhook shapes | `src/integrations/twilio/`, `src/integrations/outbound/text.ts` |
| Phone numbers | E.164 parsing for North American numbers, area code to time zone map, `Contact.TextNumber` kept current by a write listener, segment counter for GSM-7 and UCS-2 | `src/marketing/sms-phone.ts`, `src/marketing/sms-segments.ts` |
| Consent | Append-only `TextConsentEvent`, `NumberSuppression`, keyword effects, the opt-in confirmation text | `src/marketing/sms-consent.ts`, `src/marketing/p4-objects.ts` |
| Content | Text templates with merge fields, brand prefix, opt-out text, tracked short links | `src/marketing/sms-content.ts`, `src/app/p/sms/l/` |
| Gate and sending | Text column of the gate, queueing, replies, keyword replies, the Text branch of dispatch | `src/marketing/gate.ts`, `src/marketing/sms-send.ts`, `src/marketing/dispatch.ts` |
| Inbound | Inbound and status webhooks, inbox, timeline source, reply exits, journey signals | `src/marketing/sms-inbound.ts`, `src/app/p/sms/in/`, `src/app/p/sms/status/` |
| Forms | A `text_consent` checkbox field that records consent with the exact wording | `src/marketing/forms.ts`, `src/marketing/submit.ts` |
| Screens and tools | Inbox, consent and suppression views, templates, settings, 19 agent tools | `src/app/(app)/marketing/texts/`, `src/mcp/p4-tools.ts` |

Final check: typecheck and lint clean, 1,706 of 1,706 tests in 112 files, 8 acceptance tests covering the contract's six checks (`tests/acceptance/p4-*.test.ts`), production build green.

### What was cut or deferred, and why

| Item | Why |
|---|---|
| MMS, WhatsApp, voice, short codes, toll-free numbers, more than one sender number, numbers outside North America, carrier lookup before sending, importing text consent from a file, operational texts such as booking reminders, AI-drafted texts | Out of scope in the contract ("Not in Phase 4"). Inbound media is counted but never fetched. |
| Any real send through Twilio | No Twilio account, sender number or carrier registration existed. Every path ran against the fake provider. The channel stays inert until the owner supplies them. |
| A keyword reply sent by the application to a number that matches no contact | A `Send` row needs a contact. In the default mode Twilio itself answers keywords, so the gap only exists in the optional mode. Recorded as accepted in Phase 6 (`docs/build/reports/followups.md`, item 5). |
| A shape for sequence exit rules | Phase 4 ended every live enrolment on any text reply because `Sequence.ExitRules` had no defined shape. Fixed in Phase 6 (decision 6.18). |

### Decision log

| # | Decision | Alternatives considered | Reason | Decided by, date | Where it shows |
|---|---|---|---|---|---|
| 4.1 | Texts are rows in the existing `Send` ledger with a `Medium` column. `ToAddress` on a send and `EmailId` on a broadcast became optional, with database checks that keep them required for email. | A separate ledger for texts. | One ledger means one gate, one dispatch loop, one ticket check and one place for reports and no-repeat rules. | PM proposed, Advisor approved, 2026-11-15 | `src/marketing/objects.ts`; checks in `src/db/migrations/0140_p4_guards.ts` |
| 4.2 | Twilio answers STOP, START and HELP by default (`KeywordReplies` = `Provider`). A second mode in which the application sends those replies is built and tested. | Application always replies. | The provider's opt-out handling is the carrier-accepted default; the second mode exists for accounts without it. | PM proposed, Advisor approved, 2026-11-15 | `src/marketing/p4-objects.ts` (default `Provider`), `queueKeywordReply` in `src/marketing/sms-send.ts` |
| 4.3 | START never creates first consent. It only restores a number that had opted in before and then sent STOP. | START counts as an opt-in. | Only express written consent opens the gate: a ticked form box showing the wording, or a person recording consent with wording and evidence. | PM proposed, Advisor approved, 2026-11-15 | `applyKeyword` and `recordTextConsent` in `src/marketing/sms-consent.ts` |
| 4.4 | Staff may reply for 24 hours to a person who texted in, without text consent. An opt-out still blocks. | No reply without consent. | A reply to a conversation the person started is not marketing; the 24-hour window keeps it a conversation. | PM proposed, Advisor approved, 2026-11-15 | Block reason `no_conversation` in `src/marketing/gate.ts` |
| 4.5 | When a contact's time zone is unknown, a text goes only at a time that is outside quiet hours in every continental US zone. | Assume the firm's zone; block the send. | The safe window never reaches anyone at night, and the send still goes. | PM proposed, Advisor approved, 2026-11-15 | Quiet-hours check in `src/marketing/gate.ts`; `zoneForAreaCode` in `src/marketing/sms-phone.ts` |
| 4.6 | Addition A: a number's first opt-in queues exactly one confirmation text (brand, what they signed up for, frequency, rates notice, STOP and HELP). Marketing texts to that number are blocked `awaiting_confirmation_text` until it is sent. | None recorded; the PM's draft had no confirmation. | The advisor added it as a condition of approval so that the first message a person receives states the programme and how to stop. | Advisor, 2026-11-15 | `queueConfirmation` in `src/marketing/sms-consent.ts`; unique index `ux_send_live_confirmation` in `0140_p4_guards.ts`; gate reason in `gate.ts` |
| 4.7 | A STOP holds against everything except the person's own START. A later form tick is recorded, but the gate keeps blocking. | A new form opt-in clears a STOP. | The carrier also refuses such a send; matching it avoids failed sends and respects the person's last direct instruction. | PM (contract), approved by Advisor | `text_opted_out` in `gate.ts`; `liftNumberSuppression` refuses a Stop row |
| 4.8 | Consent and suppression are per number, not per contact. Two contacts sharing a number share its state; a contact whose number changes has no consent on the new one. | Per contact. | Carriers and the law attach consent to the number. | PM (contract) | `textConsentState`, `liveNumberSuppressions` in `sms-consent.ts` |
| 4.9 | Outside production every text is redirected to a sandbox number, and the redirect cannot be switched off. It refuses to send if the sandbox number is unset. | A setting to disable it. | The same rule as the email sandbox: a preview or development environment can never text a real person. | Advisor (handoff) | `sandboxRedirectText` in `src/integrations/outbound/text.ts` |
| 4.10 | The webhook signature is checked against the URL built from the configured base URL, never from the request's Host header. | Use the request URL. | A spoofed Host header would otherwise let a forged request verify. | PM (contract) | `receiveInbound`, `receiveStatus` in `src/marketing/sms-inbound.ts` |
| 4.11 | An ambiguous provider result (network failure, a 5xx, or success with no message id) marks the send Unknown and is never retried. | Retry. | A retry could text a person twice. Email already behaved this way. | Builder, accepted by PM | `DeliveryOutcomeUnknown` in `src/integrations/twilio/` |
| 4.12 | `Send.Medium` stays nullable and a database trigger fills `Email`. | A not-null column. | Ledger inserts send nulls for unset columns, so a not-null column would have broken every existing email insert. | PM (wave 0 deviation) | `0140_p4_guards.ts`; builder rule 12 |
| 4.13 | Two checker FAILs (packages 4.2 and 4.3) were overridden by the PM. | Send both back to their builders. | The only flags were a `STATUS.md` difference caused by when the worktree was cut, and a test change explained by the platform trimming outer whitespace on text fields. | PM | `docs/build/STATUS.md`, Phase 4 notes |
| 4.14 | Package 4.M (agent tools) was accepted although it skipped the tests-first commit. | Send it back. | The checker was asked to judge whether the tests would catch a removed protection, and judged that they would. | PM | `tests/p4-tools.test.ts` |
| 4.15 | The builder limit rose from three to four at once. | Stay at three. | Free disk space rose to about 30 GB; each builder still shares one `node_modules` through a directory junction. | Advisor, 2026-11-16 | `docs/build/STATUS.md` |

### Problems found and how they were resolved

| Problem | Resolution |
|---|---|
| The full check ran out of memory when it overlapped another test run. | Run alone. This became a standing rule: `npm run check` is never run beside another test run. |
| A machine restart on 2026-11-16 lost two running builders (4.5 and 4.6). | 4.6 had its implementation committed and a follow-up builder finished it. 4.5 had only its tests; a fresh builder completed it. The rule "push after every merge" was already in force, so no merged work was lost. |
| Checker FAIL on 4.4: an assertion on the campaign tracking parameter had been weakened from an exact match to a pattern. | The builder restored the exact check. |
| Checker FAIL on 4.S1: one combined permission test and a weak reply assertion. | Split into one test per permission, with the queued and blocked outcomes asserted. |
| The acceptance suite found that an agent could not draft a text broadcast, because the broadcast tool required an email. | Fixed in 4.M; the expected-failure marker was removed. |
| Checker FAIL on 4.X: the test that the confirmation precedes the first marketing text used a non-strict comparison. | Made strict, with a check that the journey text was unsent at that point. |
| Browser pass: the settings checklist counted the shipped draft consent wording as written. | Fixed by the PM (pull request #31). |
| The example number in the contract's own test list fell in the fictional range the same list said to reject. | Noted by the checker; the tests use numbers outside that range. |

### What remains open

- Nothing has been sent through Twilio. The owner needs an account, a sender number, a messaging service and carrier brand and campaign registration, then marks both registrations verified in settings.
- The consent wording and help text ship as drafts for the owner to set.
- When a form's consent box has no label of its own, the wording is read from settings at submit time, so an edit to settings between page load and submit could store wording that differs from what the person saw. Raised to the advisor; no change recorded.
- The acceptance suite calls the webhook code directly rather than through the HTTP routes; the signature refusal is covered by the package's own tests (`tests/p4-inbound.test.ts`).
- The area code to time zone map was written from memory and spot-checked, not compared with a reference list.

### Differences between the Phase 4 contract and the code today

| Contract | Code now | Changed by |
|---|---|---|
| The fake provider's token is refused in production only. | It is trusted only when the process runs under test (`NODE_ENV` is `test` or the test runner is present). No deployed environment accepts it. | Phase 6 security fix SR-5, `src/marketing/sms-inbound.ts` |
| `NumberSuppression.Reason` has five values. | A sixth, `Erased`, exists and blocks at the gate. | Phase 6 ruling R11, `src/marketing/p4-objects.ts` |
| Any text reply ends every live enrolment. | A sequence's `ExitRules.onReply` (email, text or any) chooses which replies end it. | Phase 6, `replyExitChannel` in `src/marketing/sequences.ts` |
| `AutoText` steps in marketing sequences. | Marketing sequences were retired in Phase 7 and their engine removed in Phase 8. Text steps remain in sales sequences, broadcasts and journeys. | Decisions 7.2 and 8.9 |
| Alerts for numbers go to holders of `texts.configure`. | That permission was never created; `marketing.configure` holders receive them. | `src/ops/alerts.ts` |

## Phase 5: ads, attribution and reports

### What it set out to deliver

The handoff's test of done: one report shows spend, leads, deals, contract revenue and margin by campaign. The scope was connections to Google Ads, Meta and LinkedIn behind adapters, a daily spend import, capture of ad click identifiers, offline conversion uploads when a deal is won, LinkedIn lead form sync, a touchpoint model with four attribution models, fixed reports, a report builder with saved reports and dashboards, and agent tools. Phase 4 was being built at the same time on another branch.

### What was delivered

All packages merged (pull request #30, with a closeout in #45).

| Area | Delivered | Code |
|---|---|---|
| Connections | OAuth connect, token sealing and refresh, disconnect, campaign mapping | `src/marketing/ads.ts`, `src/app/api/ads/` |
| Adapters | Google (Ads API v26 for spend, Data Manager API v1 for conversions), Meta (Graph v27.0), LinkedIn (version 202610, including lead forms) | `src/integrations/google-ads/`, `src/integrations/meta/`, `src/integrations/linkedin/` |
| Spend | Import job and ledger, idempotent per day | `src/marketing/ads-import.ts` |
| Click identifiers | Five identifiers kept by the tracking collector and stored on the session and on the contact's first and latest touch | `src/marketing/clicks.ts`, `src/marketing/tracking.ts` |
| Offline conversions | Planning, consent checks, hashing, dry run, sending, retries | `src/marketing/ads-conversions.ts` |
| Lead forms | LinkedIn lead sync through the form submission path | `src/marketing/ads-leadgen.ts`, `submitExternal` in `src/marketing/submit.ts` |
| Attribution | Touchpoints from every source; first touch, last touch, linear and position-based models, stored per deal at creation and at win | `src/marketing/attribution-touch.ts`, `src/marketing/attribution.ts` |
| Reports | Query compiler, saved reports, dashboards, CSV export, four fixed reports | `src/marketing/reports-compiler.ts`, `reports-builder.ts`, `reports-revenue.ts` |
| Screens and tools | Ads, analytics and attribution screens; agent tools | `src/app/(app)/marketing/{ads,analytics,attribution}/`, `src/mcp/p5-tools.ts` |

Final check on the phase head: 2,055 tests passed and 47 skipped; four test files failed only on a 60-second setup timeout under machine load and passed 80 of 80 when rerun alone. The acceptance suite (`tests/acceptance/p5-*.test.ts`) passed 31 of 31 across seven checks, including the campaign revenue report reproducing hand-computed values under all four models.

### What was cut or deferred, and why

| Item | Why |
|---|---|
| Audience sync from segments to ad platforms | Marked "Later" in the plan. Only a seam was left: a comment in the `AdAdapter` interface in `src/marketing/ads-types.ts`. |
| Landing pages, multi-currency conversion, other ad platforms, algorithmic attribution, emailed reports | Out of scope in the contract. Reports assume US dollars and flag an account in another currency. |
| A hashed phone number in conversion uploads | Ruling 5 (decision 5.6). The hashing helper is kept and tested for later. |
| Any call to a real ad platform | No ad accounts or developer approvals existed. Everything is built to each platform's documented shapes and tested against fakes. |
| Committing a conversion as "sending" before calling the platform; pruning parked sign-in rows; retention for the new ledgers | Parked for Phase 6 and done there (decisions 6.15 and 6.16). |
| A local browser pass of the new screens | The advisor merged first and checked that the three screens load in production instead. |

### Decision log

| # | Decision | Alternatives considered | Reason | Decided by, date | Where it shows |
|---|---|---|---|---|---|
| 5.1 | Google offline conversions go through the Data Manager API; spend still comes from the Google Ads API. | The older Ads API conversion upload. | The handoff told the PM to confirm the current API before building; the PM's check found Data Manager to be Google's 2026 path. | PM, approved by Advisor, 2026-11-15 | `DATA_MANAGER_INGEST_URL` in `src/integrations/google-ads/index.ts` |
| 5.2 | Ruling 1: a conversion is sent only for an identifier that arrived with consent. There is no setting that widens this. | The PM's draft had a per-account consent mode with an "All" option that also sent click identifiers captured without tracking consent. | Data that leaves the system for an ad platform must rest on the person's consent, and a setting would make that negotiable. | Advisor, 2026-11-15 | `evidence` and skip reason `NoConsent` in `src/marketing/ads-conversions.ts`; no consent-mode field exists anywhere in `src/` |
| 5.3 | Ruling 2: leads are counted by the contact's first-touch campaign, whatever attribution model the report uses, and the report footnote says so. | Split leads by the chosen model. | A lead is one person; splitting people across campaigns by weight gives fractional leads. | PM proposed, Advisor accepted, 2026-11-15 | `campaignRevenueReport` in `src/marketing/reports-revenue.ts` |
| 5.4 | Ruling 3: "contract revenue" is revenue already recognised, and margin comes from closed-period financials, each credited by the deal's attribution weight. The footnote says recognised, not contract value. | Contract value. | Recognised revenue and closed-period margin are the figures the operations side stands behind. | PM proposed, Advisor accepted, 2026-11-15 | `src/marketing/reports-revenue.ts` |
| 5.5 | Ruling 4: a conversion carries the deal value only when the mapping's `sendValue` is on; it defaults to off. Turning it on is part of the human confirmation, whose text states that deal amounts will be sent to that platform. | Always send the value. | Deal amounts leave the system only by an explicit choice. | Advisor, 2026-11-15 | `ConversionMap` in `src/marketing/ads-types.ts`; `setConversionSettings` in `src/marketing/ads.ts` |
| 5.6 | Ruling 5: a hashed email is sent only when the platform accepts it, the contact has no global opt-out and consent exists. No hashed phone is sent. | The draft included phone in payloads. | Keep the identifiers that leave to the minimum that works. | Advisor, 2026-11-15 | `hashIdentifier` in `ads-conversions.ts` (the phone branch is tested and unused) |
| 5.7 | Ruling 6: consent from a LinkedIn lead comes only from the lead form's own consent fields, with the platform's wording stored. A lead with no consent field becomes a contact with no opt-in. | Treat a submitted lead form as consent. | Filling in a lead form is not agreement to marketing email. | Advisor, 2026-11-15 | `syncLeadGen` in `src/marketing/ads-leadgen.ts`; source `LeadGen` in `src/marketing/consent.ts` |
| 5.8 | Outside production every conversion upload is a dry run, whatever the settings say. Each account also ships with uploads off and dry run on. | Honour the settings everywhere. | The same rule as the email and text sandboxes. | PM (contract), endorsed by Advisor | `isProduction` in `ads-conversions.ts`; `ConversionsEnabled` and `ConversionsDryRun` defaults in `src/marketing/ads-objects.ts` |
| 5.9 | No agent tool can turn uploads on, leave dry run, turn `sendValue` on or send a conversion. The two tools always refuse and point to the Ads screen. An agent may still turn uploads off or dry run on. | The contract allowed these as tools that wait for a person's confirmation. | The advisor tightened it at review: data leaving for an ad platform is decided on a screen by a person. | Advisor, mid-build | `set_conversion_uploads` and `send_conversion_now` in `src/mcp/p5-tools.ts` |
| 5.10 | Sign-in tokens waiting for the user to choose accounts are parked in the database, sealed, in chunked internal rows found by a keyed hash of a random id. The browser cookie holds only that id. They are single use and expire after 30 minutes. | First version: the sealed tokens themselves in the cookie. | The checker flagged the roughly 4 KB cookie limit against real token sizes. | Builder after checker FAIL, merged by PM | `src/marketing/ads.ts` |
| 5.11 | Ad platform tokens are sealed the same way mailbox tokens are, and a database check refuses a value that looks like a plain token. | None recorded. | A token must never be readable at rest, and a guard catches a coding mistake. | Advisor (handoff), PM (contract) | `src/marketing/ads.ts`; `src/db/migrations/0150_p5_guards.ts` |
| 5.12 | A Meta conversion mapping is written `<datasetId>[:<eventName>]`. | The adapter first took the event name from the end of the upload key. | The advisor's review found the mapped action was being ignored. | Advisor requested, PM made package 5.AM2 | `src/integrations/meta/index.ts` |
| 5.13 | Attribution results for a deal are replaced by one scoped raw delete inside the recompute transaction. | A delete verb on the ledger (requested by the builder, not added then). | The ledger had no delete; the recompute had to be atomic. | Builder, passed by checker | `src/marketing/attribution.ts` |
| 5.14 | Position-based is the default attribution model, weighted 40, 20, 40, with a 90-day lookback. | The other three models. | A build default; the owner chooses the model to show. | PM (contract) | `AttributionSettings` in `src/marketing/ads-objects.ts` |
| 5.15 | Shared files that both Phase 4 and Phase 5 edit take one-line additions only, and the PM itself merged `main` when Phase 4 landed. | Wait for Phase 4 to finish. | Keeps the merge mechanical so the two phases could run in parallel. | Advisor (handoff) | `docs/build/contract/crm-phase-5.md`, "Phase 4 runs in parallel" |
| 5.16 | Push before running the local full suite. | Run the suite first. | Unpushed work is the bigger risk, and continuous integration runs the same suite. | Advisor, mid-build | Process rule in later handoffs |

### Problems found and how they were resolved

| Problem | Resolution |
|---|---|
| The acceptance suite found that job dedupe keys were unique across all job kinds. The attribution job and the conversion job both used `<deal>:Won`, so on a win one of the two jobs was silently dropped. | Fixed before merge by prefixing the attribution key (`attr:<deal>:<moment>` in `src/marketing/attribution.ts`). The underlying cause was fixed in Phase 6 (decision 6.14). |
| The builder rules file lost rules 5 to 10 through a faulty edit, so three builders ran the full suite at once. | The PM stopped them and restored the file. |
| Checker FAIL on 5.1: no token scan after disconnect, no failed-refresh case, a weak assertion that the pending id is not in the URL. | Tests added; second check passed. |
| Screens: the account chooser took typed ids; revenue footnotes did not follow hidden columns. | Package 5.F: `pendingAccounts` lists accounts by name; footnotes follow the columns the viewer can see. |
| Several test files timed out in setup under machine load. | They pass alone. Timeouts were raised in Phase 6 (`docs/build/reports/followups.md`, item 7). |

### What remains open

- Nothing has run against a real ad platform. The owner needs developer access and an application for each platform, then connects each account.
- The owner chooses which conversions to send back, whether deal values go with them, and turns uploads on after reviewing the dry-run rows.
- The LinkedIn identifier is captured only if LinkedIn's own tag is on the website.
- Disconnecting an account wipes the stored token but does not revoke the grant at the platform (security finding SR-17, accepted).

### Differences between the Phase 5 contract and the code today

| Contract | Code now | Changed by |
|---|---|---|
| The import job runs daily at 07:00 UTC. | The schedule ticks hourly and does its work only in the 07:00 UTC hour. | Builder, `src/marketing/ads-import.ts` |
| A form submission with consent ticked counts as consent evidence for the email hash and for click identifiers in its page URL. | Only submissions with status Accepted or Confirmed count, and a page URL's click identifiers count only on the signed intake channel. Browser forms take click identifiers from the visitor's consented tracking session. | Phase 6 security fixes SR-15 and SR-20, `evidence` in `ads-conversions.ts` |
| The upload preview shortens hashes only. | The preview also withholds any value and cuts click identifiers to eight characters. | SR-14 |
| `AttributionResult`, `ConversionUpload`, saved reports and dashboards are readable by anyone with the read permission. | Attribution results and uploads follow the row scope of their deal (and contact); private reports and dashboards are visible to their owner only unless shared. | SR-13 and SR-16, `scopeVia` and `ownerScope.sharedField` in `src/platform/fields.ts` |
| Two human tools enable or send conversions after a confirmation. | Both always refuse (decision 5.9). | Advisor |

## Phase 6: hardening

### What it set out to deliver

The handoff's test of done: a restore drill and an external-style security review both pass, with their reports in the repository. The scope was scale work (the handoff asked for monthly partitioning of the high-volume tables, rollup tables and a load test at the design ceiling of 250,000 contacts, 1 million sends a month and 10 million tracked events), retention and a deletion and export flow for one person, deliverability alerts, a backup and restore drill, a security review of the whole public surface, the follow-ups parked by earlier phases, and an accessibility and phone-width pass.

### What was delivered

All packages merged (pull request #44). The final full check ran 2,344 tests in 164 files, all passing, with 32 acceptance tests (`tests/acceptance/p6-*.test.ts`).

| Area | Delivered | Code and report |
|---|---|---|
| Erase and export | One person removed or anonymised across every table; an export file; requests opened by staff and confirmed by a person | `src/ops/privacy.ts`, `src/ops/person-data.ts` |
| Retention | A policy per ledger, a daily batched job; all policies ship disabled | `src/ops/retention.ts`, `src/ops/p6-objects.ts` |
| Alerts | Bounce, complaint, block and text-failure rates per domain and number; operational events | `src/ops/alerts.ts` |
| Rollups | A daily rollup table and readers; reports read it for long ranges | `src/marketing/rollups.ts`, `rangeReport` in `src/marketing/reports.ts` |
| Security | Two independent reviews (20 findings) and three fix packages | `docs/build/reports/security-review.md` |
| Load | Load scripts, five indexes, eight service fixes | `scripts/load/`, `docs/build/reports/load-test.md`, `load-test-send.md` |
| Restore | A drill on a point-in-time branch and a runbook section | `docs/build/reports/restore-drill.md`, `docs/runbook.md` |
| Accessibility | A static pass over CRM, marketing and ads screens with fixes | `docs/build/reports/accessibility.md` |
| Follow-ups | Eight parked items resolved or recorded; test time in continuous integration cut | `docs/build/reports/followups.md` |

### What was cut or deferred, and why

| Item | Why |
|---|---|
| Monthly partitioning of the high-volume tables | Ruling R1 (decision 6.1). No table was partitioned. |
| The load test on a hosted database at full scale | The PM's tools could not create a schema-only branch, and a branch of production would have carried production rows. It ran at one tenth scale on a local database. The advisor ran the full-scale test on 16 November 2026 (see "Load test" below). |
| A deep health check against the restored branch | Skipped so that no connection string for a copy of production left the database console. The advisor accepted an equal migration list in its place. |
| A public self-service deletion form, database roles per surface, enforcing the content security policy, multi-region, third-party penetration testing | Out of scope in the contract. |
| Batching journey steps | Recorded as a follow-up, then measured and declined in Phase 8 (decision 8.8). |
| A ledger verb that updates many rows with different values in one statement | Proposed by the load fix builder; it needs a change to a shared file and was recorded, not built. It is not in `src/platform/ledger.ts`. |
| Reply exits on journeys | A journey had no exit-rules field in Phase 6. Added in Phase 7. |
| Six low-severity security findings | Accepted with reasons (table below). |

### Decision log

| # | Decision | Alternatives considered | Reason | Decided by, date | Where it shows |
|---|---|---|---|---|---|
| 6.1 | R1: no table is partitioned. Retention is done by batched deletes instead. | The handoff asked for monthly partitions. The advisor's test: partition a table only if its dedupe key can move to a small unpartitioned key table written in the same transaction. | A partitioned table cannot hold a unique index that leaves out the time column, and every candidate table rejects duplicate provider events, tracking events, journey steps or signals through such an index. "Duplicate protection outranks partitioning." The load test later showed a daily retention run takes seconds, so partitioning was not needed. | Advisor set the test; PM applied it; 2026-11-15 | No partitioned table in `src/db/migrations/`; batched job in `src/ops/retention.ts` |
| 6.2 | R2: if a table were partitioned, the old table would be renamed and kept, never dropped in the same migration. | Drop it. | Data movement must be reversible until production is checked. Moot once nothing was partitioned. | Advisor | Not applicable |
| 6.3 | R3: append-only tables can be changed only under a database setting, `ops.erasure`, set locally inside one transaction and only in two files. It never applies to the audit log or to suppression rows. Consent rows can never be deleted; only their non-identifying fields can be blanked. | A general bypass. | Erase and retention need to change guarded tables, but the bypass must be narrow, short-lived and testable. A test searches the source for any other use. | Advisor, 2026-11-15 | `src/db/migrations/0160_p6_guards.ts`; set only in `src/ops/privacy.ts` and `src/ops/retention.ts` |
| 6.4 | Erase keeps suppression rows and consent rows, with the address or number in clear, and anonymises the contact in place rather than deleting it. | Delete everything. | The address must stay suppressed, the consent record is the legal record, and deals and quotes must keep their numbers. | PM proposed, Advisor accepted, 2026-11-15 | Handler modes in `src/ops/person-data.ts` (12 delete, 8 anonymise, 4 keep, 5 with no person data) |
| 6.5 | R7: erase also covers synced mailbox email, calendar and booking records, and free text on rows that are kept, such as a subject line. A test that scans every text column of every table is the judge. | Cover only the obvious tables. | A name left in a kept row is still the person's data. | Advisor, 2026-11-15 | `tests/p6-privacy.test.ts`, `tests/acceptance/p6-erase-everywhere.test.ts` |
| 6.6 | R10: erase redacts the person's earlier values in the audit log. Audit rows are never deleted; a second local setting, `ops.audit_redact`, lets an update replace only the record name and the before and after values, and only with a fixed marker. | The PM's default was to accept and record that the audit log keeps the old values. | "An erase that leaves the person's old name, email and phone readable in audit diffs is not an erase." | Advisor | `src/db/migrations/0160_p6_guards2.ts`; `src/ops/privacy.ts` |
| 6.7 | R11: before anonymising, erase writes a suppression for each email and each number with the reason `Erased`. | Rely on the existing suppression rows. | A person who is imported again later must never be contacted. | Advisor | `SUPPRESSION_REASONS` in `src/marketing/objects.ts`, `NUMBER_SUPPRESSION_REASONS` in `p4-objects.ts`, gate check in `gate.ts` |
| 6.8 | R12 to R14: erase removes a stored file as well as its row, and the export file when it expires; the person's portal access is revoked; a failed erase can be confirmed again. | For R14, tell the user to open a new request. | The handlers are resumable, so retrying is safe and simpler for the user. | Advisor | `src/ops/privacy.ts` (`EXPORT_EXPIRE_JOB`, 7-day expiry) |
| 6.9 | Confirming an erase is a human-only permission that no preset role holds. An agent can open a request and read it, never confirm it. | Give it to an administrator preset. | Erasure is permanent. | PM (contract) | `privacy.confirm` in `src/platform/permissions.ts`; `src/mcp/p6-tools.ts` has only `open_data_request` and `get_data_request` |
| 6.10 | Retention ships disabled; the owner sets each period and turns each policy on. | Ship with defaults on. | Deleting history is the owner's decision. | PM proposed, Advisor accepted, 2026-11-15 | `Enabled` default false in `src/ops/p6-objects.ts` |
| 6.11 | R9: sends and form submissions cannot be kept for less than 365 days; other targets have a 30-day floor. A send is removed with its events only when those are past their own window. | The first version had a 30-day floor for every target. | Send rows back the no-repeat and frequency-cap checks and are the proof of what was sent; form submissions hold consent evidence. | Advisor, at review | `MIN_DAYS` and `FLOORS` in `src/ops/retention.ts` |
| 6.12 | R4: build the rollup table at once, but do not edit the report files until Phase 5 is merged. Reports then read rollups for ranges over 31 days and live rows otherwise. | Edit the reports immediately. | Phase 5 owned those files and was still building. | Advisor, 2026-11-15 | `src/marketing/rollups.ts`; `RANGE_DAYS_LIVE = 31` in `src/marketing/reports.ts` |
| 6.13 | R5: a load test may run only on a database branch the run itself created, with synthetic data, and may delete only that branch. The restore drill is run by the PM personally, or by the advisor if the PM cannot; only aggregate counts are recorded and no connection string is written anywhere. | Use a branch of production for the load test. | Production rows must never be load-test data, and a builder must not hold a production connection. | Advisor, 2026-11-15 | `scripts/load/ceiling.mts` refuses to run if any contact row is not synthetic |
| 6.14 | Job dedupe keys are scoped by job kind. The new unique index was added in Phase 6 and the old global one was dropped one deploy later. | Prefix keys internally (it would have broken about eight test files that read the key); drop the old index in the same migration. | Migrations run while the previous deployment is still serving, and its insert would have failed without the index it named. | Advisor requested; PM split the migration; Advisor confirmed | `0160_p6_3_jobs.ts` (adds), `0170_mu_1_job_dedupe_drop.ts` (drops) |
| 6.15 | A conversion upload is committed as Sending before the platform is called, and a stuck one is re-sent after 15 minutes with the same key. | Hold row locks across the call (the Phase 5 behaviour). | Locks must not be held across a network call; email already worked this way. | Advisor (parked in Phase 5), built as 6.F5 | `src/marketing/ads-conversions.ts` |
| 6.16 | Phase 5 ledgers became retention targets with a 365-day floor and gained person-data handlers; unused parked sign-in rows are pruned. | Leave them out. | A drift test fails when any column holding a person's data has no handler. | PM (contract), built as 6.P5 | `RETENTION_TARGETS` in `p6-objects.ts`; `person-data.ts` |
| 6.17 | Security findings SR-13 and SR-16 were fixed in the record layer, not only on screens: a row can follow the row scope of the record it points to, and an owned row can be shared by a flag. | Filter only in the report code and make the objects unreadable through generic reads. | The advisor's conditions: additive (objects with no declaration behave as before), enforced in the record read path and the report compiler, and tested through screen, REST and agent tool. | Advisor approved as risk-marked | `scopeVia`, `ownerScope.sharedField` in `src/platform/fields.ts`; `rowScope` in `src/platform/records.ts` |
| 6.18 | Sequence exit rules got a shape: `onReply` is email, text or any. Missing or old values read as any, so existing rows behave as before. | A new field. | It fits inside the existing JSON field and needs no migration. | Builder (6.F), reviewed by Advisor | `replyExitChannel` in `src/marketing/sequences.ts` |
| 6.19 | R8: the test step in continuous integration runs as four parallel shards beside a static job, behind a final job that keeps the name `check`. | Drop tests; rename the job. | The single step took 10.5 to 13.9 minutes and was being cancelled at a 15-minute limit; branch protection requires the name `check`. | Advisor | `.github/workflows/ci.yml` |
| 6.20 | The 30-minute limit on the 100,000-send acceptance run was not relaxed. | Raise the limit. | "Do not relax the limit silently": profile each send, and if one cause dominates and the fix is contained, fix it. | Advisor | `tests/acceptance/scale.full.test.ts` still asserts under 30 minutes |
| 6.21 | After a checker FAIL, the fix always goes back to a checker. A PM fix verified by the PM is not a pass. | PM verification. | The advisor refused a PM-verified result on the first load-fix package. | Advisor | Process rule in `docs/build/HANDOFF-phase-8.md` |

### Problems found: security review

Two independent reviews by a reviewer with a fresh context; a different builder fixed each finding. The review passes when no High or Medium finding is open. Counts: first review (Phases 0 to 4 surface) 0 High, 2 Medium, 10 Low; second review (Phase 5 surface) 0 High, 3 Medium, 5 Low. A third Medium was found by the advisor during review of the erase flow.

| Finding | Severity | What it was | Outcome |
|---|---|---|---|
| SR-1 | Medium | The pre-send link check fetched any URL in an email from the server, following redirects, with no guard against private addresses; it also wrote results while needing only view permission. | Fixed: every hop is resolved and checked, redirects are manual and capped at three, and the check now needs edit permission (`src/marketing/checks.ts`, `src/integrations/net.ts`). |
| SR-2 | Medium | A public booking page had no bot or volume control unless the bot check was configured, and each booking sends invitations from the host's calendar account. | Fixed: a honeypot and signed render time without the bot check, 5 attempts a minute per client, 30 an hour per page, one live booking per email per page per day. Not done: refusing to publish a booking page in production with no bot check configured. |
| SR-3 | Low | The public rate limiter's bucket was the full path, so routes with a token in the path got a new bucket per value. | Fixed: a fixed bucket per route. |
| SR-4 | Low | The outbound webhook address check and the request resolve DNS separately. | Accepted: needs a pinned-address connection; creating a webhook needs a staff permission and the result is a status code only. |
| SR-5 | Low | Text webhooks accepted the public fake token outside production. | Fixed: trusted only under test. |
| SR-6 | Low | The email address travels in clear inside unsubscribe and opt-in link tokens. | Accepted: changing token payloads touches several pages and old tokens must keep working for up to 400 days. |
| SR-7 | Low, unconfirmed | Unexpected errors are logged as whole objects, which may carry bound values. | Accepted: unconfirmed, and the fix spans six files with different owners. |
| SR-8 | Low | The events API had no limit on failed authentication. | Fixed; the failure bucket is now keyed by a hash of the client address in both APIs. |
| SR-9 | Low | Some size caps were checked only after the whole body was read. | Accepted: bounded by the host's 4.5 MB request limit. |
| SR-10 | Low | An automation run could be read by id without the row scope of its subject. | Fixed. |
| SR-11 | Low, unconfirmed | The client address for limiters is the first forwarded-for entry. | Accepted until the proxy chain for each host is confirmed. |
| SR-12 | Low | Cookie-authenticated POST route handlers did not check the request origin. | Fixed (`src/auth/origin.ts`). |
| SR-13 | Medium | Attribution results were not row-scoped, so deal ids and amounts of deals a viewer cannot see were readable. | Fixed (decision 6.17). |
| SR-14 | Medium | The conversion upload preview stored the deal value and the full click identifier in a field with no revenue permission. | Fixed: the preview withholds values and shortens click identifiers. |
| SR-15 | Medium | An unconfirmed double opt-in submission counted as consent for sending a hashed email. | Fixed: only Accepted or Confirmed submissions count. |
| SR-16 | Low | Private saved reports and dashboards were readable through generic record reads. | Fixed (decision 6.17). A consequence the advisor accepted: through generic reads even the owner role sees only its own and shared definitions; the report screens still show all. |
| SR-17 | Low | Abandoned parked sign-ins kept sealed tokens indefinitely, and disconnect does not revoke the grant at the platform. | Pruning done (6.P5). Revocation accepted: it needs a new method on the adapter interface. |
| SR-18 | Low | Report export and report runs were outside the export limiter, and export was a cross-site-reachable GET. | Fixed: shared 30-a-minute export bucket, same-origin check, 60 runs a minute per user. Not done: a per-query statement timeout (none exists in `src/`). |
| SR-19 | Low, unconfirmed | Platform error text reached agent callers inside error messages. | Fixed: it is placed under an untrusted-text field. |
| SR-20 | Low | Click identifiers from a browser-supplied page URL counted as consented. | Fixed by ruling (PM proposed, Advisor adopted): browser forms take them only from the consented tracking session. A hosted form on a page without the tracking script therefore sends no click identifier. |
| (advisor) | Medium | Erase left the contact's latest-touch field intact. | Package 6.D3, which also added a column-level drift test built from the database's own schema and found three more unscrubbed columns. |

### Problems found: load test

The first run was at one tenth of the ceiling on a local in-process database (25,000 contacts, 100,400 sends, 1,005,000 web events), with timings extrapolated. Figures are from `docs/build/reports/load-test.md` and `load-test-send.md`.

| Finding | Before | After | Fix |
|---|---|---|---|
| P1: a segment rule on web activity ran one subquery per contact. | 441 s at one tenth scale, about 12 hours at the ceiling | About 1 s | One set-based query (`src/marketing/segments.ts`) |
| P2: engagement rules joined every send. | About 15 s estimated at the ceiling | Reads only the window's events | Contact taken from the event row; new index |
| P3: contact-or-visitor lookups could not use an index. | 4.4 s (web activity) | 0.22 s | Query rewritten (`src/marketing/identity.ts`, `src/ops/person-data.ts`) |
| P4: the broadcast confirm step ran the full gate over the whole audience. | 2.8 s and 45 statements for 5,000 | 1.4 s and 11 statements | Display counts from one set-based query; the gate alone still decides every send, at snapshot and again at dispatch |
| P5: the audience snapshot was one transaction. | One transaction for the whole audience | Committed chunks of 2,000, at most 10,000 per job | `snapshotBroadcast` in `src/marketing/broadcast.ts` |
| P6: dispatch issued about eight statements per send. | 41.3 ms and 8.0 statements per send | 10.8 ms and 1.01 statements per send | Batched record loads and memoised lookups (`src/marketing/dispatch.ts`) |
| P7: broadcast and campaign reports probed events per send. | 15 s and 140 s estimated at the ceiling | See the full-scale run below | Single-pass join, later one grouped statement |
| P8: erase looked up sends by address without an index. | 2.4 s per batch | Uses an index | `0160_p6_2_index_send_address.ts` |
| The 100,000-send acceptance run was correct but too slow. | 5,384 s, failing its 1,800 s limit | 1,717 s, passing | P6 |
| The 10,000-contact journey run issues 28 statements per run. | About 290 s on a quiet machine | Unchanged | Recorded; batching declined in Phase 8 |
| Daily retention at the ceiling. | Not measured | About 25,000 rows in five batches, seconds; the first run after enabling about 1 to 2 minutes | None needed; this closed the partitioning question |

Correctness held throughout the 100,000-send run: 99,996 sent and 4 unknown (the four injected crashes after the provider accepted), every send accepted exactly once, no duplicate per contact.

The advisor ran the full-scale test on 16 November 2026 against a throwaway hosted database holding synthetic rows only (250,000 contacts, 1,000,000 sends, 10,000,000 web events). It was driven from a laptop over the internet, so times dominated by statement count measure network distance. It found three more defects, fixed under Phase 8 migration numbers:

| Defect | Before | After | Fix |
|---|---|---|---|
| Erase find for web events walked the primary key and filtered 10 million rows. | 123,062 ms | 61 ms | One query per arm, merged; `0180_p8_4_index_form_submission_person.ts` |
| The gate's frequency-cap read had no index by contact for queued sends. | 68.5 s over a 100,000 snapshot's 50 chunks | 4.5 s | `0180_p8_3_index_send_contact_queued.ts`; the snapshot analyses the table once 10,000 sends are queued; `0180_p8_5_send_autoanalyze.ts` |
| The confirm step's skip counts ran as one statement over 100,000 ids. | 64,006 ms | 14,090 ms | One statement per 2,000 contacts |
| The gate's mailbox cap reads scanned the send table. | Sequential scan | Index scan, 0.4 ms | `0180_p8_6_index_send_mailbox.ts` |
| Live campaign report over 1.1 million sends. | 23,178 ms | 973 to 1,809 ms | One statement for all broadcasts; old and new results compared in `tests/p8-7-report-speed.test.ts` |

### Problems found: restore drill, alerts, accessibility and others

| Problem | Resolution |
|---|---|
| The PM's database tool had no point-in-time branch option. | Under R5 the advisor ran the drill on 2026-11-15: a branch one hour back was usable in about 11 seconds; 22 migrations on both sides; row counts of five tables matched production at the restore point. Result: pass. |
| The drill found the database keeps only 6 hours of history. | Recorded for the owner: a longer window or scheduled snapshots. |
| Checker FAIL on alerts: the hourly job paused sending before its once-a-day check, so it re-paused a broadcast a user had resumed. | Pause now fires only when the day's key is first written. |
| Retention: a continuation job added to the previous run's removed count. | Fixed in the same package as R9. |
| Erase: the text gate did not block a number suppressed as `Erased`. | Fixed by the PM in `gate.ts`, passed by the advisor. |
| The PM merged one package before its checker ran. | Backed out, checked, then merged. |
| Accessibility (static pass): tables without header cells, unlabeled row buttons, charts with no text alternative, a load error shown as "Loading" forever, a dialog that did not take focus. | Fixed in packages 6.U and 6.U5. Items that need a browser were left for Phase 8. |
| Continuous integration: test step 10.5 to 13.9 minutes. | After sharding: static job 2 min 36 s; shards 3 min 42 s to 5 min 10 s; `check` complete 5 min 15 s after start. |

### What remains open

- The owner sets retention periods and turns policies on, names who receives alerts, and supplies privacy policy wording.
- Accepted low findings SR-4, SR-6, SR-7, SR-9, SR-11 and SR-17; not done: SR-2's refusal to publish without a bot check, and SR-18's statement timeout.
- Not verified: round-trip times from the hosting region, lock contention between dispatch, rollups and retention, and a deep health check on a restored branch.

### Differences between the Phase 6 contract and the code today

| Contract | Code now |
|---|---|
| The header says rulings R1 to R7. | Rulings ran to R14; R8 to R14 were made during the build and live in `docs/build/STATUS.md`. |
| Retention runs daily at 03:00 UTC. | The job is scheduled every 1,440 minutes with no clock offset (`schedule(JOB, 1440, JOB)` in `src/ops/retention.ts`). |
| Default policies: form submissions and sends "off". | Every policy is seeded disabled; form submissions, sends and ad spend carry a default of 1,095 days, the Phase 5 ledgers 760 (`RETENTION_DEFAULTS`). |
| `Days` has a minimum of 30. | 30 in general, 365 for six targets (decision 6.11). |
| A person-data handler deletes, anonymises or keeps. | A fourth mode, `none`, marks an object checked and found to hold no person data. |
| Number alerts go to `texts.configure` holders. | `marketing.configure` holders (the other permission does not exist). |
| `docs/build/START-HERE.md` still describes Phase 6 as including partitioning. | No table is partitioned (decision 6.1). |

## Phase 7: marketing usability

### What it set out to deliver

The owner asked for a gap check of the marketing suite against the commercial marketing platform the firm had used as its benchmark. The gaps were logged as issues #32 to #42 under tracking issue #43. Phase 7's test of done: a person, using screens only, can build a segment, build an email from a template, create a campaign that ties together a form, emails and a journey with people assigned, start the journey, and see people leave it automatically; and every issue except #39 is closed or recorded with a reason.

### What was delivered

All packages merged (pull request #46). Continuous integration and the preview build were green on the final head; the local full check was stopped in favour of the four shards, so no local whole-suite total was recorded for this phase.

| Issue | Delivered | Code |
|---|---|---|
| #32 | The segment builder keeps rules it cannot show (website and score rules) and shows them read-only. The bug was reproduced first. | `src/app/(app)/marketing/audiences/segments/` |
| #33 | Sales sequence settings: send window, caps, pacing, campaign, re-enrolment | `updateSequenceSettings` in `src/marketing/sequences.ts` |
| #34 | Marketing tabs and a "Start here" row | `src/components/marketing/tabs.tsx` |
| #35 | Dynamic content: show or hide a block, alternative content and subject by segment, list or lifecycle stage | `src/marketing/audience-rules.ts`, `src/marketing/render/index.ts` |
| #36 | Token picker with required fallbacks | `src/marketing/tokens-catalog.ts` |
| #37 | Editor screens: save as template, sections, test send, sender, subscription type, content A/B | `src/components/marketing/editor/` |
| #38 | Segment filters: deal fields, website, score, member of another segment, subscription, in a journey or sequence, relative dates | `src/marketing/segments.ts` |
| #40 | Campaigns as the hub: edit, assets, members with their source, form fills join, bulk add, calendar | `src/marketing/campaigns.ts`, `src/marketing/memberships.ts` |
| #41 | Broadcast exclude-segments; a consent and suppression screen | `src/marketing/broadcast.ts`, `src/app/(app)/marketing/consent/` |
| #42 | Journeys as the one tool: a simple cadence starting point, exits, send window, pause dates, enrol from a list or segment; marketing sequences retired | `src/automation/engine.ts`, `src/automation/exits.ts` |

Wave 0 also merged the CRM record pages branch (relationships between companies and contacts, migration `0111_crm_relations`), classified its new person-data columns, and dropped the old job dedupe index.

### What was cut or deferred, and why

| Item | Why |
|---|---|
| #39 sender identity, domains and Microsoft 365 sending | Waited for a real sending account. Built in Phase 8 against fakes. |
| Segment refresh when a record changes | Ruling Q3: the 15-minute timer stays. Built in Phase 8 with a bound. |
| Resend to non-openers | Left out of #41 and recorded. Built in Phase 8. |
| Removing the marketing branch of the sequence engine | Deferred until a second production count showed no live rows. Done in Phase 8. |
| Converting existing marketing sequences to journeys | Ruling Q1: none existed. |

### Decision log

| # | Decision | Alternatives considered | Reason | Decided by, date | Where it shows |
|---|---|---|---|---|---|
| 7.1 | Journeys are the one tool for marketing email over time. Sales sequences sent from a person's own mailbox stay. | Keep both marketing sequences and journeys. | Two tools that both send marketing email in steps were confusing. | Owner, 2026-11-15 | `docs/build/DECISIONS.md`; `createSequence` refuses the marketing kind |
| 7.2 | Match the benchmark product in what a person can do, not in its object model. The model changes only where issue #42 requires. | Rebuild the model to mirror the benchmark. | The model was live with data; rebuilding costs far more than closing the gaps. | Owner, 2026-11-15 | `docs/build/DECISIONS.md` |
| 7.3 | Q1: leave existing marketing sequences to finish and convert nothing. New ones are refused; one with live enrolments keeps running until each ends. | Migrate enrolments into journeys. | A read-only count of production found no sequences, enrolments, journeys, campaigns or forms, so there was nothing to convert and no risk of a duplicate or missed send. | PM proposed, Advisor accepted, 2026-11-16 | Error code `MARKETING_SEQUENCES_RETIRED` in `src/marketing/sequences.ts` |
| 7.4 | Q2: a per-mailbox daily send cap (default 200). The engine enforces the lower of the mailbox cap and the sequence cap; the screen shows both and which one binds. | The PM's draft kept only the sequence's own cap. | A mailbox shared by several sequences needs one ceiling. Risk-marked because it changes when a send happens. | Advisor, 2026-11-16 | `MailboxConnection.DailySendCap` in `src/crm/objects.ts`; mailbox cap check in `src/marketing/gate.ts` |
| 7.5 | The mailbox cap counts the owner's calendar day and includes queued and sending messages; the sequence cap stays a rolling 24 hours. | Make both the same. | An existing gate test pins the rolling window; a calendar day is what a mailbox owner expects. | Builder, accepted by checker and Advisor | `gate.ts` |
| 7.6 | Q3: no segment refresh on record change in this phase. | Build it. | Unbounded, one bulk edit could start thousands of refreshes. | PM proposed, Advisor accepted, 2026-11-16 | Built with a bound in Phase 8 (decision 8.6) |
| 7.7 | R2: dynamic content reads stored segment membership at send time and never re-runs a segment. The editor says it uses the segment as of its last refresh; segments a broadcast's rules name are refreshed at snapshot. A contact in no variant gets the default. | Evaluate the rule per recipient. | Membership rows make a sent email reproducible and let 10,000 recipients in three audiences render three times. | PM (contract), Advisor added the refresh and the wording | `audienceFacts`, `resolveDocument`, `refreshContentSegments` in `src/marketing/audience-rules.ts` |
| 7.8 | An unknown or misspelled key in a content rule is refused on save, never silently dropped. | Strip unknown keys. | A stripped rule would show hidden content to everyone. | Advisor, at review | Strict schema in `src/marketing/render/index.ts` |
| 7.9 | R3: a token fallback is plain text of at most 100 characters, never markup or template code. A marketing email with a token that has no fallback fails its pre-send check; a sales step only warns. | Allow empty output. | "Hi ," is a visible defect in bulk mail; a one-to-one sales email is reviewed by its sender. | Advisor, 2026-11-16 | `fallbackProblem`, `fallbackChecks`, `stepFallbackWarnings` in `src/marketing/tokens-catalog.ts`; `MergeDefaults` in `src/marketing/objects.ts` |
| 7.10 | R4: adding more than 2,000 people to a campaign in one action is refused with a plain message, never truncated. | Add the first 2,000. | A silent partial add misleads. | Advisor, 2026-11-16 | `addToCampaign` in `src/marketing/memberships.ts` |
| 7.11 | Adding someone to a campaign is not consent and sends nothing. Only members added by hand, with no campaign activity, can be removed. | Allow removing any member. | Removing a member created by a send or a form fill would erase history that reports and attribution read. | PM (contract); Advisor set the removal rule | `removeFromCampaign` in `memberships.ts` |
| 7.12 | A delete verb was added to the ledger with a fixed allow-list of one object. | A raw delete in the service (failed by the checker against the write rule). | The write rule says only the ledger verbs write ledger tables; the allow-list keeps deletion exceptional. | PM built, Advisor approved | `REMOVABLE_LEDGERS` and `remove` in `src/platform/ledger.ts` |
| 7.13 | A form fill is never lost to campaign bookkeeping: the membership write runs in a savepoint; if it fails the fill still commits and a retry job creates the member. A double opt-in fill joins the campaign on confirmation. | Same transaction with no savepoint (a failed membership write would roll back the fill). | The fill is the person's action and the legal record; membership is bookkeeping. | Advisor, at review | `noteFormResponse` and job `mkt.campaign.formMember` in `src/marketing/campaigns.ts` |
| 7.14 | R5: a journey's window, pause dates and exits are evaluated before the gate; the gate still runs on every send; a run that exits between gate and dispatch does not send. | Fold them into the gate. | Journey rules decide when; the gate decides whether. Neither may skip the other. | Advisor, 2026-11-16 | `inWindow`, `journeyExitSignal` in `src/automation/exits.ts` |
| 7.15 | An exclude segment fails closed: if its refresh fails, the broadcast pauses before any audience read; if it has been deleted, scheduling is blocked. | Log the failure and continue (the first version, failed by the checker). | Sending on stale membership could reach the very people the segment excludes. | PM, passed by Advisor | `src/marketing/broadcast.ts` |
| 7.16 | A form's "enrol in sequence" setting was replaced by "start a journey"; an old setting shows a warning with a one-click change, and the fill is still stored. | Leave the old setting, which now enrols nobody. | Marketing sequences were retired, and a public form has no mailbox to send a sales sequence from. | Advisor | `src/app/(app)/marketing/forms/` |
| 7.17 | A journey's reply exit counts any inbound email or text from the person after they entered. | Count only replies to the journey's own messages. | It was what the existing signal could support; the advisor had it shown as help text and recorded for the owner. | Advisor accepted, recorded | Changed for new journeys in Phase 8 (decision 8.7) |
| 7.18 | Two checker FAILs on the segment builder were ruled on by the PM: a Remove button on a read-only node stays, and a case of non-object nodes was ruled unreachable. | Fix both. | Removing a rule is a deliberate act; the save path already refuses the malformed input. | PM, accepted by Advisor | `validateRules` in `src/marketing/segments.ts` |
| 7.19 | A second checker FAIL moves a package to a stronger model. | Same builder again. | Two packages failed twice on test strength. | PM | `docs/build/STATUS.md`, Phase 8 notes |
| 7.20 | Builders run the client-edition leak check before reporting. | Leave it to continuous integration. | One run failed on an upper-case brand name in a test. | PM | Rule 15 in `docs/build/contract/phase7-builder-rules.md`; `tests/client-edition.test.ts` |

### Problems found and how they were resolved

| Problem | Resolution |
|---|---|
| Two dependency installs collided in one worktree and left it corrupt. | A clean install; rule: never start an install while another runs. |
| Public pages: a builder loosened the image policy to any secure host. | The PM ordered it back to same-origin plus only the stored logo's own host, with hostile-input tests. |
| A Phase 6 acceptance test failed because the new relationship table was not seeded. | Seeded; checker passed. |
| Saving an email dropped its subject variants. | One-line fix in `src/marketing/content.ts`. |
| The acceptance suite found that a reply arriving after a journey's last send was queued did not cancel that send. | Fixed: the queued send is cancelled and the run stays completed. Passed by the advisor. |
| A dynamic-content test could straddle a one-second token tick. | The clock is frozen in that test. |
| Browser pass: waits displayed as thousands of minutes; one lead text still named sequences. | Fixed (package X2). |
| Browser actions stopped being approved partway through the PM's pass. | The email editor's token picker and bar were left to unit tests, then checked in Phase 8. |

### What remains open

- The owner sets default fallback wording and decides which lifecycle stages drive dynamic content.
- Turning A/B off after saving is not offered on the screen.
- The content A/B rule (variants must be ready and of the same class) is checked in the screen action, not in the service.

### Differences between the Phase 7 contract and the code today

| Contract | Code now |
|---|---|
| A marketing sequence with live enrolments keeps running on the unchanged engine. | The marketing engine paths were removed in Phase 8. A historic marketing sequence is read-only; a stray live enrolment is ended without sending. |
| Resend to non-openers and refresh on record change are "not built (recorded)". | Both were built in Phase 8. |
| Journey reply exits count any inbound message. | New journeys default to thread matching (decision 8.7). |

## Phase 8: closeout

### What it set out to deliver

Finish what earlier phases recorded as not built or not verified: issue #39 (sender identity and domains, Microsoft 365 sending), resend to non-openers, a bounded segment refresh on record change, removal of the marketing branch of the sequence engine, stricter reply matching for journey exits, the browser verification that earlier phases could not do, and one summary of the whole build. Anything that needs a real outside account was excluded.

### What was delivered

All packages merged (pull request #47). The final local full check ran 2,782 tests in 198 files; the only two failures were format checks on the rewritten build summary, fixed and rerun green.

| Item | Delivered | Code |
|---|---|---|
| Microsoft 365 | A mailbox provider behind the existing interface, chosen per connection; send and delta sync | `src/integrations/mailbox/microsoft.ts`, `config.ts`, `send.ts`, `sync.ts` |
| Sender identity | From address per email with allowed senders, default domain, disable and remove, DMARC steps with the record for each, warm-up edit, send as the contact's owner | `src/marketing/domains.ts`, `fromAddress` in `src/marketing/merge.ts` |
| Resend | A new draft broadcast to people who did not open or click | `prepareResend` in `src/marketing/broadcast.ts` |
| Segment refresh | At most one refresh per watched segment per five minutes | `src/marketing/segment-watch.ts` |
| Reply matching | A journey can count only replies to its own messages | `src/automation/exits.ts`; `Automation.ReplyMatch` |
| Engine removal | The marketing paths of the sequence engine | `src/marketing/sequences.ts` |
| Verification | A browser pass, six accessibility fixes | `docs/build/reports/accessibility.md` |
| Summary | One page for Phases 0 to 8 | `docs/build/reports/build-summary.md` |

### What was cut or deferred, and why

| Item | Why |
|---|---|
| Microsoft calendar (free and busy times, booking writes) | Ruling Q2. Booking pages need calendar write, which needs the owner's Azure application consent first. Booking stays on Google. |
| A List-Unsubscribe header from a Microsoft mailbox | Microsoft Graph accepts only custom headers whose names start with `x-`. Acceptable because a mailbox sends one-to-one sales mail, not bulk mail. |
| Journey step batching | Measured and declined (decision 8.8). |
| Real sends, DNS changes, text provider, ad platforms | Each needs an outside account that is the owner's to create. |
| Four browser checks | Each needs an outside account: creating a booking page, the editor's sender bar with a verified domain, the conversions grid at phone width, charts with real spend data. Left to the advisor. |

### Decision log

| # | Decision | Alternatives considered | Reason | Decided by, date | Where it shows |
|---|---|---|---|---|---|
| 8.1 | Q1: "send as the contact's owner" is built with sender identity: the owner's allowed sender address on the email's verified domain, otherwise the email's own sender, never an unverified address. | The PM's draft recorded it as not built because the handoff did not list it. | So that issue #39 closes whole. | Advisor, 2026-11-16 | `Email.SendAsOwner` in `src/marketing/objects.ts`; `fromAddress` in `merge.ts` |
| 8.2 | An email that names an unverified, disabled or removed domain is refused by the gate. It is never silently sent from the default domain. Warm-up is counted per domain actually used. | Fall back to the default domain. | A silent fallback sends from an address the author did not choose. | Advisor, at review | Block reason `domain_unverified` in `src/marketing/gate.ts` |
| 8.3 | C1: Microsoft tokens use the same sealing and the same long secret field as Gmail, with a test that seals and reopens a token of over 2,000 characters. The Graph facts are confirmed against Microsoft's current documentation before building. | Trust memory of the API. | An earlier phase had truncated a token at 500 characters; an API built from memory may be out of date. | Advisor, 2026-11-16 | `tests/p8-microsoft.test.ts`; header comment in `microsoft.ts` |
| 8.4 | An ambiguous Microsoft send is recorded Unknown and never retried. | Retry. | The same rule as the email provider, Gmail and texts: a retry could deliver twice. | Advisor | `DeliveryOutcomeUnknown` in `microsoft.ts` |
| 8.5 | C2: a resend is a new broadcast with its own human schedule step. The no-repeat rule is satisfied by design (a different email), never by skipping the gate. One resend per original, none of a resend, at least 24 hours after the original. | Exempt the resend from no-repeat. | The gate must not grow a bypass. | Advisor (condition); Builder (design, accepted) | `prepareResend` and `RESEND_WAIT_MS` in `src/marketing/broadcast.ts` |
| 8.6 | A record change queues at most one refresh per watched segment per five-minute bucket; unwatched segments are never refreshed this way; the 15-minute timer stays. The listener works inside a savepoint so it can never roll back an ordinary save. | Refresh on every change. | One bulk edit of 10,000 contacts must not start thousands of refreshes. | Advisor (handoff); savepoint after a checker FAIL | `BUCKET_MINUTES`, `noteRecordChange`, `onRecordWrite` in `src/marketing/segment-watch.ts` |
| 8.7 | Q3: new journeys count only replies to their own messages (`Thread`); existing journeys keep counting any inbound message (`AnyInbound`). | Move existing journeys to the stricter rule. | Changing live behaviour silently is worse than a documented default for new ones; production had no journeys. | PM proposed, Advisor accepted, 2026-11-16 | `ReplyMatch` in `src/automation/objects.ts`; `exits.ts` |
| 8.8 | Journey step batching was not built. | Batch the gate call per group of runs. | Measured: 1,000 send steps took 22.7 s (about 23 ms each). A batch would share the warm-up budget and so change per-recipient gate decisions. | Builder measured, PM recorded | `docs/build/reports/build-summary.md` |
| 8.9 | C3: the marketing engine branch is removed only after a recorded read-only production count of zero. | Remove it at once. | Removing engine code under a live enrolment would strand a send. The count on 2026-11-16 was zero marketing sequences and zero live enrolments. | Advisor (condition); PM ran the count | `src/marketing/sequences.ts` header comment |
| 8.10 | C4: if browser actions stop being approved, the PM lists the screens left and the advisor does them. | Skip them. | It had happened in Phase 7. | Advisor, 2026-11-16 | "Left for the advisor" in `accessibility.md` |
| 8.11 | A red `check` on the phase branch is fixed before the next merge and recorded. | Fix it later. | Five packages had merged on top of a red check. | Advisor | `docs/build/STATUS.md`, Phase 8 notes |

### Problems found and how they were resolved

| Problem | Resolution |
|---|---|
| Thread matching would almost never have fired: mailbox sync did not store reply headers, and journey emails sent through the email provider have no thread id. | The PM blocked the merge. A second round captured the headers in both mailbox syncs and added one field (`Activity.InReplyTo`, migration `0180_p8_2_reply_headers.ts`). |
| The gate accepted only Gmail's send permission. | It now checks either provider's (`hasSendScope`). |
| Checker FAIL on Microsoft sync: the delta link check rejected documented link forms, and the fake used the same single form. | Fixed and limited to the Graph host and the same folder. |
| Checker FAIL on segment refresh: a listener error could roll back an ordinary save. | Savepoint, an ids-only log line and a 30-second stand-down. |
| The gate, broadcast and journey step still checked the default domain after sender identity landed. | The package's ownership was widened and decision 8.2 applied. |
| An email with no domain whose sender was not allowed on the default domain passed the gate and failed later. | The gate now refuses it; closed in the acceptance package. |
| Continuous integration was red from the Microsoft merge until the engine removal: the source-scan guard on send channels did not recognise the generalised mailbox channel. | The guard was fixed and made stricter. Known blind spot, recorded: a send written in an unusual form would evade the scan. |
| Browser verification found six defects: chart colours below 3:1 contrast (2.41:1 and 1.46:1) and 11 px axis text; the journey activation dialog and the shared confirm box lacked a focus trap; journey tabs lacked keyboard behaviour; error toasts were not announced assertively; scoring rules showed raw JSON; a refused deal save showed its message only behind the dialog. | All six fixed (package P8.7F). The advisor re-checked in a browser: chart colours 3.58:1 to 4.38:1, axis text 12 px at 11.12:1 or better, dialog and tab behaviour pass. |

### What remains open

- Microsoft 365 has not run against a real tenant; in particular it is unconfirmed that delta sync returns message headers there. The owner needs an Azure application registration.
- Each DMARC step is a DNS change the owner makes when the settings panel says the domain is ready.
- Four browser checks wait for outside accounts.
- `docs/build/STATUS.md` still lists package P8.6 as in review and `docs/build/START-HERE.md` lists Phase 8 as "merged pending advisor". The Phase 8 code is on `main` (later pull requests build on it), so those two rows are out of date.

## What remains open across all five phases

The single list for the owner is in `docs/build/reports/build-summary.md`. In short: every feature that needs an outside account is built, tested against a fake that follows the provider's documented shapes, and inert until the account exists. That covers the email provider, the text provider and its carrier registration, the three ad platforms, Microsoft 365 and the bot check. Retention ships disabled. Conversion uploads ship off and in dry run. The recorded engineering follow-ups are the accepted low security findings, a per-query statement timeout for report runs, refusing to publish a booking page without a bot check, journey step batching, and a dispatch timing check from the hosting region after the first real sends.

## Questions people ask

**Why are texts stored in the same table as emails?**
So that one gate, one dispatch loop and one set of reports cover both. A `Medium` column tells them apart, and database checks require an address for email and a number for text (decision 4.1).

**Can someone start receiving texts by replying START?**
No. START only restores a number that had opted in before and then sent STOP. First consent must be express and written: a ticked form box showing the wording, or a person recording it with evidence (decision 4.3).

**What is the opt-in confirmation text, and why can no marketing text go before it?**
The first opt-in for a number queues one message stating the brand, the programme, the frequency, that rates may apply and how to stop. Marketing texts to that number are blocked until it is sent. The advisor added this as a condition of approving Phase 4 (decision 4.6).

**Can an agent turn on conversion uploads to an ad platform?**
No. The two agent tools always refuse and point to the Ads screen. A person turns uploads on there, after reviewing the dry-run rows (decision 5.9).

**Does the system send phone numbers or deal values to ad platforms?**
No phone number, hashed or otherwise, is sent. A deal value is sent only if a person turns on `sendValue` for that conversion mapping, and the confirmation text says deal amounts will be sent (decisions 5.5 and 5.6).

**Why were the big tables not partitioned, when the plan said they would be?**
Each of them rejects duplicate events through a table-wide unique index, and a partitioned table cannot hold one that omits the time column. The advisor ruled that duplicate protection outranks partitioning. The load test then showed batched retention takes seconds a day (decision 6.1).

**What does erasing a person keep?**
Suppression rows and consent rows, with the address or number, so the person stays suppressed and the legal record survives; and the contact row itself, anonymised, so deals and quotes keep their numbers. The person's earlier values in the audit log are replaced with a marker (decisions 6.4 and 6.6).

**Is anything deleted automatically today?**
No. Every retention policy ships disabled. When the owner enables one, sends and form submissions cannot be kept for less than 365 days (decisions 6.10 and 6.11).

**Did the security review pass?**
Yes, by its own rule: no High or Medium finding is open. Five Medium findings from the two reviews and one found by the advisor were fixed. Six Low findings were accepted with reasons, and two partial items are recorded as not done.

**How fast is sending at scale?**
On a local in-process database, dispatch fell from 41.3 ms to 10.8 ms per send and the 100,000-send run from 5,384 s to 1,717 s. The full-scale run on a hosted database was driven from a laptop, so its per-send time measured network distance; a timing check from the hosting region is still to do.

**What happened to marketing sequences?**
The owner decided journeys are the one tool for marketing email over time. New marketing sequences were refused from Phase 7, and after a production count of zero the engine paths were removed in Phase 8. Sales sequences from a person's own mailbox are unchanged (decisions 7.1, 7.3 and 8.9).

**Why does a marketing email fail its check when a token has no fallback?**
Because an empty token is a visible defect in bulk mail. A fallback is plain text of at most 100 characters, set inline or as a default in settings. A sales step only warns (decision 7.9).

**Can a Microsoft 365 mailbox send?**
The provider is built and tested against a fake that follows Microsoft Graph's documented shapes. It cannot connect until the owner registers an Azure application. It has no calendar support, and it cannot add a List-Unsubscribe header, which is acceptable for one-to-one sales mail.

**Which reply ends a journey for a person?**
For a journey created since Phase 8, only a reply to one of that journey's own messages. Journeys created earlier count any inbound email or text from the person. The journey settings show the switch (decision 8.7).

**Who made these decisions?**
The owner made the product decisions (one tool for marketing email, match the benchmark's behaviour). The advisor, a build agent session, approved each contract and made the rulings numbered in each contract. The project manager and builders, also build agent sessions, made the implementation choices, each passed by an independent checker.
