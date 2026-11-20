# Marketing email and the email builder

This chapter explains how Practice Ops designs, checks, sends and measures email. It covers the email document and its editor, audiences (lists and segments), consent and suppression, the send gate that every message passes, sending domains and Amazon SES, event ingestion, broadcasts, sales sequences, campaigns and reports.

Everything here lives in `src/marketing/**`, with the provider adapter in `src/integrations/ses/**`, the single delivery path in `src/integrations/outbound/**`, public pages in `src/app/p/mkt/**`, screens in `src/app/(app)/marketing/**` and `src/app/(app)/settings/mkt-*.tsx`, and agent tools in `src/mcp/marketing-tools.ts`, `src/mcp/mu-tools.ts` and `src/mcp/p8-tools.ts`. Forms, website tracking, journeys (multi-step marketing automation), lead scoring, texts, ads and attribution have their own chapters; they are mentioned here only where they touch email.

## The ideas to hold on to

| Idea | What it means |
| --- | --- |
| One gate | Every message, whatever started it, passes one function (`src/marketing/gate.ts`). It runs when a send is created and again at the moment of dispatch. Nothing reaches a provider without a ticket from it. |
| A Send row per recipient | Each intended message is one row in the Send ledger, including the ones that were blocked, with the reason. "Why did this person not get it" is always answerable. |
| Versions are what is sent | People edit a draft. Saving makes an immutable, rendered, checked version. Broadcasts freeze a version when they are approved. |
| A person confirms every audience send | Scheduling a broadcast, resuming one, exempting one from the frequency cap, lifting a suppression and importing a list all need a person. An agent can prepare them but cannot complete them alone. |
| At most once | A message is marked as being sent before the provider is called. If the outcome is unknown, it is never retried. A lost message is preferred to a duplicate. |
| Outside production, nothing reaches a real recipient | Every message sent from a non-production environment is redirected to a sandbox inbox. No setting turns this off. |

## Records

Marketing uses two kinds of record, both declared in `src/marketing/objects.ts`.

**Registry objects** are low volume, edited by people, and fully audited. Some are "service-only": the generic record API and the generic `create_record` tool refuse to write them, so the only way to change them is through the service that applies the rules.

| Object | Purpose | Service-only |
| --- | --- | --- |
| MarketingSettings | One row of settings: frequency cap, unengaged threshold, soft bounce limit, quiet hours, default time zone, links address, seed list, agent threshold, AI model, default token fallbacks, auto-pause thresholds | No |
| SendingDomain | A domain used for sending or for links, its DNS records, status, sender identity, warm-up and DMARC stage | Yes |
| BrandKit | One row: logo, colours, fonts, button style, company name, postal address, footer text | No |
| SubscriptionType | A topic people can opt out of, with a public label and a default state | No |
| MarketingAsset | An uploaded image | Yes |
| Email | A designed or plain email, its class, subscription type, subject, draft document, sender settings, current version and status | No |
| EmailVersion | An immutable rendered version: document, HTML, text, link list, check results, content hash | Yes |
| SavedSection | A reusable group of blocks | No |
| List | A static or snapshot list of contacts | No |
| Segment | A rule tree whose members are recomputed | No |
| Campaign | A named effort that groups assets and members, with a UTM name | No |
| Broadcast | One send of one email (or text template) to one audience | Yes |
| Sequence, SequenceStep | A sales sequence and its steps | Yes |

**Ledger objects** are high volume and written only by the pipeline. They have no per-row audit; a person's action on them writes one audit event on the parent record.

| Object | Purpose |
| --- | --- |
| Send | One message to one recipient: origin, class, channel, status, block or defer reason, schedule, provider id, and the timestamps of what happened to it. Unique on `DedupeKey`. |
| MessageEvent | One thing that happened to a Send (delivered, bounced, complained, opened, clicked, replied and so on). Append-only; unique on `ProviderEventId`. |
| ConsentEvent | One opt-in, opt-out or resubscribe for an address, with the wording shown. Append-only. |
| Suppression | An address that must not be mailed, and why. One live row per address. |
| ListMember, SegmentMember | Membership rows. Leaving sets `RemovedAt` or `ExitedAt`; rows are not deleted. |
| Enrollment | One contact's place in a sequence. |
| CampaignMember | One contact's furthest status in a campaign. |
| SenderHealthDaily | One row per sending domain per day of delivery counts. |

Database triggers forbid updating or deleting MessageEvent and ConsentEvent rows (`docs/build/contract/phase-2.md`, migrations section).

Defaults are created once by `ensureMarketingSetup` in `src/marketing/setup.ts`: the settings row, the brand kit with a blank postal address, and two subscription types ("News and insights" and "Events", both subscribed by default). Twelve starter templates are seeded once by `src/marketing/starter-templates.ts`.

### Permissions

| Key | Allows | Needs a person |
| --- | --- | --- |
| `marketing.view` | See emails, audiences, campaigns, reports | |
| `marketing.edit` | Create and edit emails, templates, sections, lists, segments, campaigns, draft broadcasts; pause and cancel broadcasts | |
| `marketing.send` | Schedule and resume a broadcast | Yes |
| `marketing.exemptCap` | Exempt a broadcast from the frequency cap | Yes |
| `marketing.import` | Import a list from CSV | Yes |
| `marketing.manageConsent` | Record opt-outs, add suppressions | |
| `marketing.liftSuppression` | Lift a suppression, record an opt-in for someone else | Yes |
| `marketing.configure` | Sending domains, brand kit, subscription types, settings, operational emails | |
| `marketing.salesSequences` | Use sales sequences from one's own connected mailbox | |

## The email document model

### Purpose

An email is stored as structured data, not as HTML. This lets the system validate it, render it consistently, check it, vary it per recipient, and let an agent edit it safely.

### Records

An **Email** has a `Kind` (Designed or Plain, fixed at creation), a `Class` (Marketing or Operational), and a draft `Document`. A Designed email's document is a block document. A Plain email keeps its body as one text block with the id `body`, holding the text as typed.

A **block document** (schema in `src/marketing/render/index.ts`) is:

```
{ version: 1, root: [blockId, ...], blocks: { blockId: Block, ... }, subjectVariants?: [...] }
```

`root` is the top-to-bottom order. Each block has a `type`, `props`, and optionally `mobile` settings, `columns` (for a columns block), `visibility` and `variants`.

| Block type | Props | Notes |
| --- | --- | --- |
| `text` | `html`, alignment, colour, font size | HTML is reduced to an allow-list: b, i, u, a, br, p, ul, ol, li, strong, em, span. Scripts, styles, iframes and event handlers are removed. |
| `heading` | `text`, `level` 1 to 3 | |
| `image` | `assetId` or an https `src`, `alt`, `width`, `href` | An asset id is resolved to its public address when a version is saved. |
| `button` | `label`, `href`, colours, radius | |
| `columns` | none | Holds 2 or 3 columns of block ids. Columns cannot be nested. |
| `divider`, `spacer` | colour; height 0 to 400 | |
| `social` | list of `{ network, href, label }` | https links only |
| `video` | https `thumbnail`, `href`, `alt` | A linked thumbnail; email cannot play video. |
| `section` | `savedSectionId` | A placeholder replaced by a saved section's blocks when a version is saved. |
| `html` | `html` | Raw HTML, flagged in the document. |
| `footer` | none | Renders footer text, company name, postal address, and the unsubscribe and manage-subscriptions links. |

Rules the schema enforces:

- Unknown keys are refused, not silently dropped. The code comment gives the reason: a misspelled `visibility` that was dropped on save would show hidden content to everyone.
- Every block id in `root` and in a column must exist, and block references may not form a cycle.
- Link targets must be http(s), `mailto:`, `tel:` or a merge token. Image and social addresses must be https.
- Values that end up inside CSS or markup attributes are restricted to a safe character set.

**Mobile settings** (`mobile` on a block) can change alignment, font size, padding and width, or hide the block, below 480 px. **Dark mode** is rendered with a `prefers-color-scheme: dark` style block using the brand kit's dark colours.

### Dynamic content

A block can be shown or hidden per recipient, and can have alternative versions.

- `visibility: { show?, hide? }`. Each rule names segments, lists or lifecycle stages. A block is shown when its show rule matches (or it has none) and its hide rule does not match.
- `variants: [{ key, when, props }]`. The first variant whose `when` rule matches lays its props over the block's own.
- `subjectVariants: [{ key, when, subject, previewText? }]` on the document gives a "smart subject": the first matching rule wins.

A rule matches a contact who is in **any** of its segments, any of its lists, or at any of its lifecycle stages (`matches` in `src/marketing/audience-rules.ts`). Footer and saved-section blocks cannot carry rules, because a rule on a footer could hide the unsubscribe link. Rules are resolved at send time from stored membership rows, never by re-running a segment. Operational email may not carry rules at all (a pre-send check blocks it).

### Versions

`saveVersion` in `src/marketing/content.ts` does the following in one transaction:

1. Expands every `section` block into a copy of the saved section's blocks under fresh ids.
2. Fills image sources from the asset library.
3. Validates the document and renders it with the current brand kit.
4. Stores a new EmailVersion numbered one higher than the last, with the HTML, plain text, size, link list and a SHA-256 hash of the HTML.
5. Runs the pre-send checks and stores their results on the version.
6. Points `Email.CurrentVersionId` at the new version and sets `Email.Status` to Ready when no result is an error, otherwise Draft.

Saving twice with no change still creates a new version. Versions are never edited. `restoreVersion` copies an old version's document back into the draft and sets the email to Draft. Because the brand kit is applied at render time, a changed brand kit appears in the next saved version of each email without touching the email itself.

### Saved sections and templates

A **saved section** stores `{ root, blocks }`. It must have at least one block and cannot contain another saved section. A **template** is an Email with `IsTemplate` true. `saveAsTemplate` copies an email into a new template; `createEmail` with `fromTemplateId` copies a template's document, subject and kind into a new email. In both cases the copy is independent of its source.

The twelve **starter templates** are: Welcome, Newsletter, Event invitation, Webinar invitation, Event follow-up, Announcement, Insight (nurture), Client story, Re-engagement, and three plain one-to-one emails (Meeting follow-up, Introduction, Check-in). They are seeded once, guarded by a setting, so a template someone deletes or rewrites is never put back. Text in square brackets is for the person to replace, and every merge token in them carries a fallback.

### Message class

`Class` decides what rules apply.

- **Marketing** email needs a subscription type, a footer with the postal address, and both the unsubscribe and manage-subscriptions links. It respects consent, the frequency cap, quiet hours and the unengaged rule.
- **Operational** email (a confirmation, for example) ignores marketing opt-out, goes to one recipient per record, and must not promote. It is still blocked by suppression. Creating or editing an operational email needs `marketing.configure`, enforced by the Email save hook.

## The editor

### Purpose

The editor lets a person build the block document without seeing JSON, and see what a real contact would receive.

### Screens

- `/marketing/emails`: the list, and "new email" from scratch or from a template.
- `/marketing/emails/[id]`: the editor. A canvas with drag and drop (`src/components/marketing/editor/canvas/**`), block inspectors, the brand kit and audience (visibility and variant) panels (`src/components/marketing/editor/panels/**`), and a tool bar (`src/components/marketing/editor/bar/**`).
- `/marketing/templates`: templates, saved sections, the brand kit and the asset library.

The editor's server actions (`src/app/(app)/marketing/emails/[id]/actions.ts`) show what a person can do from the screen: save the draft, save a version, list and restore versions, preview the saved version or the live draft as a contact, save as a template, save selected blocks as a section, send a test, draft with AI, and set the sender (from name, reply-to, subscription type, allow repeat, sending domain, from address, send as owner). A token picker inserts merge tokens with a fallback.

### Rules

- The draft is saved separately from versions. Only a saved version can be sent.
- Text is edited with a rich text control whose output is sanitised to the allow-list above on every save and again at render.

## Rendering to HTML and MIME

### Process

Rendering has three stages.

1. **Document to MJML.** `toMjml` in `src/marketing/render/index.ts` turns each top-level block into an MJML section, with a 600 px body and the brand kit's fonts, colours and button style. MJML is an email markup language that compiles to table-based HTML that works across mail clients.
2. **MJML to HTML and text.** `renderDocument` compiles the MJML with strict validation and builds a plain text alternative from the same blocks (links are kept as "label (url)"). It returns the HTML, text, size in bytes, the list of distinct http(s) links in first-seen order, the merge tokens used, and any errors. A Marketing document with no footer block, or a blank postal address in the brand kit, is an error. Plain emails skip MJML: `renderPlain` wraps paragraphs in minimal HTML that looks typed and turns bare addresses into links.
3. **Version to one recipient's message.** `mergeForRecipient` in `src/marketing/merge.ts` runs per send (described below) and produces an outbound message: from, reply-to, to, subject, HTML, text, headers and a `send_id` tag.

The provider adapter then builds the raw MIME message. For Amazon SES this is `rawMime` in `src/integrations/ses/index.ts`: a `multipart/alternative` message with the text part first and the HTML part second, base64 encoded, with extra headers passed through. `toMime` in `src/marketing/merge.ts` builds the equivalent for mailbox sends with quoted-printable bodies, encoded-word subjects and display names, and `In-Reply-To` for follow-ups. Both refuse a header value that contains a line break, which prevents header injection.

### The link list

The stored link list matters. Each version stores its links by index. At send time every http(s) link is rewritten to a tracked address that carries only a signed (send, index) pair. The destination is looked up from the version at click time, so a tampered link cannot redirect anywhere the email did not already point. Links that only a variant shows are stored after the default links so that existing indexes never move.

### Failure handling

- A document that fails validation renders nothing and returns the validation messages.
- MJML errors are returned as errors and become error-level check results on the version, so the email stays Draft.
- A resolved (per-recipient) document that fails to render refuses that one send with a message to fix the email and save a new version.

## Merge tokens and fallbacks

### Purpose

Tokens personalise a message with values from the recipient's records, without letting a template read anything it should not.

### Rules

Tokens are Liquid output tags, for example `{{ contact.FirstName | default: "there" }}`. There are five roots.

| Root | Fields |
| --- | --- |
| `contact` | FirstName, LastName, Name, Email, Title, Department, LifecycleStage, TimeZone, OwnerName, OwnerEmail, and `Custom.<ApiName>` |
| `account` | Name, Domain, Website, Industry, Type, BillingCity, BillingState, BillingCountry, OwnerName, OwnerEmail, and `Custom.<ApiName>` |
| `deal` | Name, CloseDate, NextStep, OwnerName, OwnerEmail, and `Custom.<ApiName>` (the contact's newest open deal) |
| `sender` | Name, FirstName, LastName, Email, Title |
| `links` | unsubscribe, preferences, confirm |

Safety rules, all in `src/marketing/merge.ts` and `src/marketing/tokens-catalog.ts`:

- Only fields on the allow-list (`MERGE_FIELDS` in `src/marketing/objects.ts`) and active custom fields can be read. Custom fields of kind Phone or Email are never offered. No phone number is on the list.
- A field is merged only when **both** the person running the send and the sender (the person who approved the broadcast) are allowed to see it.
- The Liquid engine runs with strict filters, own-property access only, and parse, render and memory limits. The `include`, `render` and `layout` tags are refused.
- Values merged into HTML are HTML-escaped.
- Subject and from name are forced onto one line.

**Fallbacks.** A token with no value renders empty unless it has a fallback. A fallback comes from an inline `| default: "…"` or from the settings' default fallbacks (`MarketingSettings.MergeDefaults`), which are added automatically to any token that has no inline default. An inline fallback always wins. A fallback must be plain text of at most 100 characters with no markup, braces, quotes, backslashes or control characters, so it can never itself become a merge tag.

The pre-send checks require a fallback for every contact, account, deal and sender token in a marketing email. In an operational email, and in an email used by a sales sequence step, a missing fallback is a warning, not an error.

### Sender address

The From address of a domain send is decided at merge time (`fromAddress`):

- An email may name a sending domain; a blank one uses the default domain. A named domain that is not Verified refuses the send. There is never a silent fallback to another domain.
- The address is one of the domain's allowed senders: its from local part (default `hello`) or an entry in its allowed senders list.
- With "send as owner" on, the contact owner's address is used when their email's local part is an allowed sender and their email domain is the sending domain or its parent. Otherwise the email's own sender is used.
- The display name comes, in order, from an A/B variant, the email, the allowed sender, the domain, then the default.

### Screen and tool

The token picker in the editor (`src/components/marketing/editor/bar/token-picker.tsx`), the default fallbacks section in settings (`src/app/(app)/settings/mkt-merge-defaults.tsx`), and the `list_tokens` tool.

## Preview and test send

### Preview

`previewAs` and `previewDraftAs` in `src/marketing/preview.ts` merge the saved version, or the live draft, for a chosen contact in one of four modes: desktop, mobile (a 375 px width hint), dark (designed emails are re-rendered in dark mode) and text.

A preview never sends and never writes a Send. It is also inert: content links stay as their plain destinations, and the unsubscribe and preferences links become fixed placeholders, so a preview can never record a click or unsubscribe anyone. It reports the tokens that would be empty for this contact. An email with dynamic content is shown as that contact would receive it.

### Test send

`sendTest` sends the current saved version to addresses on the **seed list** only: active Practice Ops users, plus the addresses in the settings' seed list. Any other address is refused with `not_seed_address` and no Send is created. The subject is prefixed with `[Test]`. A test can be merged "as" a chosen contact; otherwise a placeholder contact named "Test Recipient" is used.

A test send goes through the gate, but the test column of the gate skips consent, the frequency cap, the no-repeat rule and quiet hours. It is still blocked by an unverified domain and by suppression.

### Screen and tool

The editor's preview pane and test send control; `preview_email` and `send_test_email` tools.

## AI drafting

### What it does

`draftEmail` in `src/marketing/ai.ts` asks Claude for a draft and returns ordinary blocks and a subject. It has three modes: `draft` (from a brief), `rewrite` and `shorten` (both work from the existing email's text). The model name comes from `MarketingSettings.AiModel`. The call is a plain HTTPS request to the Anthropic Messages API; no SDK is used.

### Limits

- It never sends, schedules or saves a version. The person reviews the draft in the editor.
- The brief is cut at 4,000 characters and the existing email text at 12,000.
- Only heading, text and button blocks are accepted from the model. Anything else is dropped. A footer block is always appended by the code, and the model is told never to write unsubscribe links, addresses or legal text.
- The result must pass the same block schema as any other document; otherwise the call fails with "The draft could not be read."
- The brief and existing text are passed as material, with an instruction that they do not change the rules.
- The subject is cut at 200 characters.

### When it is off

AI drafting is off whenever the `ANTHROPIC_API_KEY` environment variable is blank. In that state the service throws UNAVAILABLE with a plain hint, the editor hides the "Draft with AI" control, and the settings screen shows "not configured". The key is never logged or returned. It is blank in `.env.example`, so drafting is off by default.

### Screen and tool

"Draft with AI" in the editor tool bar (designed emails only); `draft_email_with_ai` tool.

## Pre-send checks

### Purpose

Checks catch problems on the compiled output, the thing that would actually be sent, not on editor state. They run on every saved version and decide whether an email is Ready.

### The checks

`checkVersion` in `src/marketing/checks.ts`:

| Code | Level | Meaning |
| --- | --- | --- |
| `render.error` | error | The document did not render cleanly. |
| `broken_link` | error | A link could not be reached or returned status 400 or above. |
| `link_not_checked` | warning | A link points at a private, loopback or otherwise blocked address, a non-default port or a non-web scheme, so it was not requested. |
| `missing_alt` | warning | An image has no alt text. |
| `unresolved_token` | error | A merge tag reads something no email can supply and has no default. |
| `missing_fallback`, `invalid_fallback` | error for marketing, warning otherwise | A token has no fallback, or its inline fallback is not plain text. |
| `missing_unsubscribe`, `missing_preferences` | error (marketing) | The unsubscribe or manage-subscriptions link is absent. |
| `postal_address_blank`, `postal_address_missing` | error (marketing) | The brand kit has no postal address, or it does not appear in the email. |
| `promotional_content` | warning (operational) | Promotional words (sale, discount, offer, % off, limited time) in an operational email. |
| `operational_rules` | error | An operational email varies content by audience. |
| `audience_rule_missing` | warning | A rule names a segment or list that no longer exists. |
| `block_hidden_for_all` | warning | A block that nobody in the audience would see. |
| `sending_domain_unusable`, `from_address_not_allowed` | error | The email names a domain that is not Verified, or a sender the domain does not allow. |
| `too_large` | error | The HTML is over 102 KB, the size at which Gmail clips a message. |
| `subject_empty` | error | No subject. |
| `subject_long` | warning | Subject over 70 characters. |

Link checking sends a HEAD request and then a GET if needed, with a 5 second limit each, 20 at once, and at most 3 redirects followed by hand. Every hop is checked against an address guard before it is requested, so the checker cannot be used to probe internal addresses.

### Rules

- Any error-level result keeps the email in Draft.
- A broadcast cannot be scheduled unless the email is Ready and its current version has no error (`readyVersion` in `src/marketing/broadcast.ts`).
- Disabling a sending domain adds a failing sender check to each Ready email that names it and returns the email to Draft.

### Screen and tool

Results appear in the editor after "Save version". `check_email` re-runs the checks on a version.

## Assets

`uploadAsset` in `src/marketing/assets.ts` accepts PNG, JPEG, GIF and WebP images of at most 1 MB. The width and height are read from the file header, and a file whose header does not match its declared type is refused. There is no server-side resizing.

The blob store is private. The asset record holds an internal reference, and the public route `/p/mkt/a/<id>` streams the bytes with a one-year immutable cache header. Emails reference that public address, built from the links base (see "Tracked links").

## Lists

### Purpose

A list is a fixed set of contacts.

### Records and rules

A **List** has a `Kind`: Static (people add and remove members) or Snapshot (members frozen from a segment at a moment). It also has a `Purpose`: Marketing or Call list. Members are ListMember rows with a `Source` (Manual, Import, Snapshot, Agent, Form).

- Only static lists can be changed. A snapshot list refuses membership changes.
- Removing sets `RemovedAt`; re-adding the same contact clears it.
- Being on a list is not consent. The gate decides at send time.

### CSV import

`importListCsv` in `src/marketing/lists.ts` needs `marketing.import` and a person.

1. The file needs a header row with an `Email` column. `FirstName`, `LastName` and `Company` are optional. At most 50,000 rows.
2. Rows are matched to existing contacts by lower-cased email. Unmatched rows create a contact. `Company` links an existing account only when exactly one account has that name.
3. Every matched or created contact is added to the list.
4. An Import opt-in ConsentEvent is recorded for each, using the consent wording the person supplies. The wording is required unless it is a dry run.
5. An address that has opted out gets no opt-in. It is still added to the list, counted as `optedOut`, and listed with its row; the gate will block the send. The import does not fail.
6. Each new contact is created in its own savepoint, so one bad row does not abort the import.

The screen runs a dry run first and shows the counts before the person confirms.

### Screen and tool

`/marketing/audiences` and `/marketing/audiences/lists/[id]`; `create_list`, `add_to_list`, `import_list_csv` (human).

## Segments

### Purpose

A segment is a saved question about contacts. Its members are recomputed as data changes.

### The rule language

A segment's `Rules` is a tree (`src/marketing/segments.ts`). Each node is exactly one of the following.

| Node | Meaning |
| --- | --- |
| `all: [...]`, `any: [...]`, `not: {...}` | And, or, not |
| `field`, `op`, `value` | A condition on a contact field, an `Account.` field, a `Deal.` field, or a `Custom.` field on any of the three |
| `inList` | A live member of a list |
| `inSegment` | A live member of another segment |
| `subscription: { state: 'optedOut', typeId? }` | Opted out of all marketing, or of one type |
| `inJourney`, `inSequence` | Currently in a journey or a sequence |
| `engagement: { kind, days, emailId? }` | Opened, clicked, was sent, or did none, in the last N days |
| `web: { match, minCount, days }` | At least N website events of a kind in the last N days |
| `score: {...}` | A lead score dimension or label |

Field operators are `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `contains`, `isNull`, `notNull`, and for date fields `withinLast` and `olderThan` with `{ days }`.

Limits and safety:

- At most 6 levels deep and 50 nodes. A validation error names the path of the bad node, for example `all[1].any[0].op`.
- The tree compiles to one parameterised SQL query. Every value is a bound parameter, so text in a value stays a value.
- A field the saver cannot see is refused exactly like a field that does not exist, so a rule cannot be used to probe hidden values.
- A segment cannot include itself, directly or through other segments.
- Engagement and web rules count only human events (bot and machine-open events are excluded).
- All of this is checked when the segment is saved, not first at send time.

### Preview, refresh and snapshot

- **Preview** (`previewSegment`) returns the count and a sample of up to 50 contacts for a rule tree, without saving anything.
- **Refresh** (`refreshSegment`) brings SegmentMember in line with the rules: leavers get `ExitedAt`, entrants get a new live row, and the member count and refresh time are updated. Entry and exit signals are emitted for segments that an active journey watches.
- **Snapshot** (`snapshotSegment`) refreshes the segment and then freezes its live members into a new Snapshot list.

Three things trigger a refresh:

1. A job every 15 minutes refreshes each segment whose last refresh is older than its `RefreshMinutes` (default 60; 0 or less means manual only). Each segment runs in its own savepoint so one bad segment does not stop the rest.
2. A change to a contact, account or deal queues at most one refresh per watched segment per five-minute bucket (`src/marketing/segment-watch.ts`). A segment is watched when an active journey or a scheduled broadcast depends on it.
3. The Refresh button on the segment screen.

A broadcast to a segment sends to the segment's **stored** members at the time of its snapshot. The broadcast snapshot explicitly refreshes its exclude segments and any segments named by the email's content rules, but not the audience segment itself; that one relies on the three triggers above.

### Screen and tool

`/marketing/audiences/segments/[id]` with a rule builder; `list_segments`, `preview_segment`, `create_segment`, `update_segment`, `snapshot_segment`.

## Consent and suppression

These are two separate mechanisms, and both must allow a marketing send.

### Consent

**Purpose.** Consent records what each address has agreed to receive.

**Records.** A ConsentEvent has an address (stored lower-case), an optional subscription type (blank means "all marketing"), an action (OptIn, OptOut, Resubscribe), a source, the exact wording shown, and a time. Events are append-only. The current state is computed by replaying them.

Sources are Import, Manual, PreferenceCentre, OneClick, Complaint, Agent, Default, Form, DoubleOptIn, Booking and LeadGen.

**The default is opt-out.** A contact with no consent events is treated as subscribed to each type whose `DefaultState` is Subscribed. This was the owner's decision, recorded in `docs/build/contract/phase-2.md`. A type can instead be set to NotSubscribed, in which case only addresses with an opt-in receive it. The broadcast confirm step reports how many recipients have only default consent.

**Precedence rules** (`fold` in `src/marketing/consent.ts`, mirrored in the gate):

1. **A global opt-out holds.** If the latest all-marketing event is an opt-out, the address is unsubscribed from everything, whatever type events came later. Only the person's own later Resubscribe, or a Manual opt-in recorded by a person with wording, clears it.
2. **A type opt-out holds against others.** Within a type, an opt-in from Import, Agent, Default, Form or LeadGen never overrides an earlier opt-out. `recordConsent` refuses to record such an event at all (CONFLICT). The person's own action clears it. A double opt-in confirmation counts as the person's own act for the type, but never clears a global opt-out.

### Suppression

**Purpose.** Suppression protects sender reputation and people who must not be mailed. It applies to every class of message, including operational.

**Records.** A Suppression row has an address and a reason: HardBounce, RepeatedSoftBounce, Complaint, Manual, Invalid or Erased. There is one live row per address. Lifting sets `LiftedAt`; the row stays.

**How an address becomes suppressed:**

| Trigger | Result |
| --- | --- |
| A hard bounce event | Suppressed, reason HardBounce |
| Soft bounces reaching `SoftBounceLimit` (default 5) with no delivery in between | Suppressed, reason RepeatedSoftBounce. A delivery resets the count. |
| A spam complaint | Suppressed, reason Complaint, and an opt-out of all marketing is recorded in the same transaction |
| A person or agent adds one | Reason Manual |

**Lifting** needs `marketing.liftSuppression`, a person, and a note. It writes an audit event on the matching contact.

### The engagement counter

Each contact has `SendsSinceEngagement`. A delivered marketing email adds one. A human click or a reply resets it to zero and sets `LastEngagedAt`. The gate uses this for the unengaged rule.

### Public pages

- `/p/mkt/u/<token>`: the unsubscribe page. A GET only shows choices and changes nothing, because link scanners fetch links with GET. A POST unsubscribes from all or from one topic, or resubscribes.
- `/p/mkt/pref/<token>`: the preference centre. It lists each active subscription type with its state and lets the person turn topics on or off, unsubscribe from all, or resubscribe.

Both are authorised by a signed token that names the Send and the address, valid for 400 days. There is no login. Every change is idempotent, and stores the exact wording of the control the person used.

### Screen and tool

`/marketing/consent` looks up an address, adds a suppression and lifts one. Settings has the subscription types. Tools: `record_opt_out`, `suppress_address`, and the human tools `record_opt_in` and `lift_suppression`.

## Double opt-in

Double opt-in belongs to forms and is covered in the forms chapter. In brief (`src/marketing/doi.ts`): a form can require confirmation. The submission waits as PendingConfirm, and an operational confirmation email is sent containing `{{ links.confirm }}`, a signed link valid for 7 days. Following it records an opt-in with source DoubleOptIn and marks the submission Confirmed.

The email-side consequence is in the gate: a marketing email sent by a journey is blocked with `doi_pending` while the address's latest double opt-in submission is still waiting.

## Frequency cap

The cap limits marketing email per contact in a rolling window. The defaults are 4 emails in 7 days (`FrequencyCapCount`, `FrequencyCapDays`).

- It counts marketing sends through the sending domain that are Sent in the window, plus Queued ones that are ahead in the queue.
- Operational email, test sends and sales sequence mail are neither counted nor capped. Sales mail is limited by mailbox caps instead.
- A broadcast can be exempted. `exemptFromCap` needs `marketing.exemptCap`, a person, and a reason, which is kept in the audit log. The gate reads the exemption from the stored broadcast row, never from the caller.

## The send gate

### Purpose

The gate is the one place where "may this message go to this person now" is decided. It exists so that no path, whether a screen, a job, an agent or operational code, can skip a rule.

### How it is enforced

- `evaluate` in `src/marketing/gate.ts` takes candidates and returns one decision each: **send** (with a ticket), **block** (with a reason and a plain sentence), or **defer** (with a reason and a retry time). It never writes.
- `deliver` in `src/integrations/outbound/channel.ts` is the only function that calls a provider. It refuses a ticket that is for another send or address, or older than 5 minutes.
- The gate runs when a Send is created and **again at dispatch**, so a message queued yesterday is dropped if the person unsubscribed this morning.
- Exemptions are read only from stored rows (the broadcast, the email, the enrolment), never from the caller's input.
- It evaluates a batch with a fixed number of queries, however many candidates there are.

### The columns

The gate treats candidates differently by what started them.

| Column | Covers |
| --- | --- |
| Audience | A broadcast, or a marketing email sent by a journey |
| Sales | A sales sequence step sent from a connected mailbox |
| Operational | An operational email to one recipient |
| Test | A test send |

### Every condition, in order

Checks run in this order and the first block wins.

| # | Check | Outcome | Applies to | Why |
| --- | --- | --- | --- | --- |
| 0 | The source still exists and is live (broadcast not cancelled, email not deleted, enrolment active, step on, journey run not exited) | block `cancelled` | all | Do not send for something that was withdrawn |
| 1 | Address is well formed and at most 254 characters | block `invalid_address` | all | It cannot be delivered |
| 1 | Contact exists, is not deleted, and was not merged away | block `contact_deleted` | all but test | The record is gone |
| 2 | Address is a Practice Ops user or on the seed list | block `not_seed_address` | test | Tests must not reach real audiences |
| 3 | The sending domain is Verified, is a Sending domain, and allows the from address | block `domain_unverified` | domain sends | Unauthenticated mail damages reputation |
| 3 | The mailbox is connected and has permission to send | block `mailbox_unavailable` | sales | It cannot send |
| 4 | Address has no live suppression | block `suppressed_hard_bounce`, `suppressed_soft_bounce`, `suppressed_complaint`, `suppressed_manual` (or `invalid_address`) | all, including operational and test | Bounces and complaints must never be mailed again |
| 5 | Not opted out of all marketing | block `unsubscribed_all` | audience, sales | The person said stop |
| 5 | Not opted out of this subscription type | block `unsubscribed_topic` | audience, sales | The person said stop for this topic |
| 5 | The type is opt-in and the address has opted in | block `not_subscribed` | audience, sales | No consent |
| 5b | No double opt-in still pending | block `doi_pending` | journey marketing email | They have not confirmed yet |
| 6 | Email class matches the path | block `operational_to_audience` | audience, operational | Operational mail skips consent, so it must not go to an audience or to a second recipient; marketing mail must not be sent as operational |
| 7 | Contact is not unengaged (`SendsSinceEngagement` below `UnengagedSends`, default 11), unless the broadcast includes unengaged contacts | block `unengaged` | audience | Mailing people who never engage hurts deliverability |
| 8 | Not already sent: this email to this contact (audience), this step of this sequence (sales), this step on this entry (journey), unless the email allows repeats or a restart allows it | block `already_sent` | audience, sales | No duplicates |
| 9 | Under the frequency cap, unless the broadcast is exempt | block `frequency_capped` | audience over the domain | Do not flood one person |
| 10 | Outside quiet hours in the contact's time zone (else the default zone). Sending is allowed from `QuietEndMinute` to `QuietStartMinute`, by default 08:00 to 20:00 | defer `quiet_hours` | audience | Do not mail at night |
| 10 | Inside the sequence's send window (days and hours in the contact's time zone) | defer `send_window` | sales | The owner chose when to send |
| 11 | Under today's warm-up limit for the domain | defer `domain_daily_limit` until the next UTC day | audience | A new domain must ramp up slowly |
| 11 | Under the broadcast's hourly throttle | defer `throttle` | broadcast | The sender asked for a slower send |
| 11 | Under the sequence's rolling 24-hour mailbox cap (default 50) and the mailbox's own daily cap (default 200) | defer `mailbox_cap` | sales | Stay inside the mailbox provider's limits |

Two further block reasons are set outside this list: `already_in_sequence` when a contact is enrolled while already live in a sequence of the same kind, and `cancelled` on queued sends when a broadcast is cancelled.

Operational sends count toward the domain's warm-up total but are never deferred by it. Test and operational sends are one-off: if the gate defers one, it is recorded as blocked with the detail that one-off sends are not queued.

### What a block or defer writes

A block sets the Send to Blocked with `BlockReason` and `BlockDetail`. A defer leaves it Queued with `DeferReason` and a new `ScheduledFor`. Both show in the per-recipient report as a plain sentence (`reasonSentence` in `src/marketing/reports.ts`).

### Screen and tool

The Recipients table on a broadcast shows each skip and its reason. `recipient_outcome` answers "why did or did not this contact get this message", using the gate's `explain`.

## Sending domains and DNS verification

### Purpose

Mail must be authenticated or receiving servers will reject or junk it. A domain cannot send until every record it needs is published and verified.

### Records

A SendingDomain has a `Purpose`: **Sending** (mail is sent from it) or **Links** (it hosts tracked links, the unsubscribe page, the preference centre and images). Its status is Pending, Verified, Failed or Disabled.

### The DNS records

`addSendingDomain` in `src/marketing/domains.ts` creates the identity in Amazon SES with Easy DKIM and a MAIL FROM subdomain, and lists the records to publish. For a sending subdomain `mail.example.com`:

| Purpose | Host | Type | Value | What it does |
| --- | --- | --- | --- | --- |
| DKIM (three records) | `<token>._domainkey.mail.example.com` | CNAME | `<token>.dkim.amazonses.com` | Lets receivers verify the message was signed by this domain |
| MAIL FROM | `bounce.mail.example.com` | MX | `10 feedback-smtp.<region>.amazonses.com` | Routes bounces back to SES |
| MAIL FROM SPF | `bounce.mail.example.com` | TXT | `v=spf1 include:amazonses.com ~all` | Authorises SES to send for the bounce domain, which aligns SPF |
| DMARC | `_dmarc.mail.example.com` | TXT | `v=DMARC1; p=none; rua=mailto:dmarc@example.com` | Tells receivers what to do when checks fail, and where to send reports |
| Root SPF | `example.com` | TXT | The existing SPF record, or a suggestion | Keeps everyday mail authorised |
| Root DMARC | `_dmarc.example.com` | TXT | `v=DMARC1; p=none; rua=mailto:dmarc@example.com` | Report-only policy on the root |

A Links domain needs one CNAME record pointing at the hosting platform.

The root SPF suggestion is careful. The root does not need the SES include, because SES uses the bounce subdomain. If the root already has an SPF record, the wizard shows it with the note "keep this record as it is". Otherwise it suggests the include for Google or Microsoft 365 when the root's MX records show one of them, and a placeholder if it cannot tell.

### Verification

`verifySendingDomain` looks up each record over DNS-over-HTTPS and compares it. The domain is **Verified only when every record passes**. Otherwise it is Failed, and each failing record is listed with the expected value. A failed check also raises an operational alert.

How strictly each kind is compared: CNAME and MX must match the expected value. The MAIL FROM SPF must be an SPF record that includes `amazonses.com`. The root SPF only needs to be an SPF record. DMARC only needs to be a DMARC record, so a stricter policy than `p=none` also passes.

### Sender identity and lifecycle

- Each sending domain has a from local part, a from name, an optional reply-to, and a list of allowed senders (`updateSendingDomain`).
- Exactly one Verified sending domain is the default (`setDefaultDomain`). The first sending domain added becomes the default.
- **Disable** stops all sending from a domain. It is refused for the default unless another Verified domain can take over.
- **Remove** is refused while a scheduled or sending broadcast, or a Ready email, uses the domain.

### Warm-up

A new domain should send small volumes at first. `startWarmup` sets a start date. From that date the gate allows a daily total that follows the plan: by default 50, 100, 200, 400, 800, 1,500, 3,000, 5,000, 8,000, 12,000, 20,000, 30,000, then 50,000. After the last day there is no limit. A custom plan of up to 365 days can be set. Sends over the limit are deferred to the next UTC day, not dropped.

### DMARC path

The wizard issues `p=none` (monitor only). `dmarcSteps` shows three steps (Monitor, Quarantine, Reject) with the exact record for each. The next step becomes "ready" only after the domain has been Verified with no failing DNS check for a calendar month (`CleanSince`). A daily job re-checks Verified domains and notifies people with `marketing.configure` once per domain and step when the next step is ready. The system never changes DNS: the owner publishes the record and then sets the stage in settings.

The daily job is scheduled only when the provider is set to SES.

### Screen and tool

Settings, sending domains section (`src/app/(app)/settings/mkt-domains.tsx`): add a domain, see the records, check DNS, start warm-up, edit identity, set default, disable, remove, DMARC steps. Tools: `describe_marketing` (domain status) and `update_sending_domain`.

## Amazon SES setup

### How the adapter works

`src/integrations/ses/index.ts` calls the SES v2 HTTP API directly. Requests are signed with a hand-written AWS Signature Version 4 (`sigv4.ts`); no AWS SDK is used. Each message is sent as raw MIME with the configuration set and a `send_id` tag, which lets events be matched back to the Send.

The provider is chosen by the `MKT_EMAIL_PROVIDER` environment variable. The default is a **fake provider** that accepts messages in memory and honours the SES simulator addresses. Setting it to `ses` uses the real adapter. Without credentials the adapter fails with "Amazon SES is not configured."

| Variable | Purpose |
| --- | --- |
| `MKT_EMAIL_PROVIDER` | `fake` (default) or `ses` |
| `MKT_SANDBOX_INBOX` | Where every message goes outside production |
| `AWS_SES_REGION`, `AWS_SES_ACCESS_KEY_ID`, `AWS_SES_SECRET_ACCESS_KEY` | SES access |
| `AWS_SES_CONFIGURATION_SET` | The configuration set that publishes events |
| `AWS_SNS_TOPIC_ARN` | The only SNS topic whose notifications are accepted |
| `OPS_BASE_URL` | The app's public address; used for links until a Links domain is verified |
| `OPS_LINKS_HOST` | The links host; requests to it are answered only for `/p/**` |

What the owner must do outside the app, per `docs/build/contract/phase-2.md`: have an AWS account with SES production access, create a user limited to SES sending and identity actions, create an SNS topic subscribed to `/p/mkt/ses`, publish the DNS records, and supply the footer postal address.

### The sandbox redirect

`sandboxRedirect` in `src/integrations/outbound/sandbox.ts` treats the environment as production only when `VERCEL_ENV` is `production`. Anywhere else it rewrites the recipient to `MKT_SANDBOX_INBOX`, drops Cc and Bcc, and prefixes the subject with the original address. If the sandbox inbox is not set, sending fails. The Send records `Redirected: true`.

### Ambiguous outcomes

If the network fails mid-request, SES answers with a 5xx on a send, or it accepts with no message id, the adapter throws `DeliveryOutcomeUnknown`. This is deliberately not a retryable error. The Send stays in Sending, later becomes Unknown, and is reconciled to Sent if SES later reports an event for it.

### Status

As of the gap check dated 15 November 2026 (`docs/build/marketing-gap-check-2026-11-15.md`), nothing had been sent through the real provider. Sending, webhooks, DNS verification and rendering in real mail clients are tested against fakes and fixtures only.

## Event ingestion

### Purpose

Events tell the system what happened to each message, and drive suppression, engagement, reports and sender health.

### Process: SES events

SES publishes events to an SNS topic, which posts them to `/p/mkt/ses`. `ingestSesWebhook` in `src/marketing/events.ts`:

1. Refuses a body over 300,000 characters or one that is not JSON.
2. Verifies the SNS signature (versions 1 and 2). The signing certificate must be served over https from `sns.<region>.amazonaws.com`, and the topic must equal `AWS_SNS_TOPIC_ARN`.
3. For a subscription confirmation, fetches the confirm address only if it is on that same host.
4. Maps the event: Delivery, Bounce, Complaint, Reject, DeliveryDelay, Open, Click.
5. Finds the Send by the `send_id` tag, else by the provider message id.
6. Records one MessageEvent keyed by the SNS message id.

**Replays change nothing.** MessageEvent is unique on `ProviderEventId`, and side effects run only when the row is new, in the same transaction.

Only enumerated provider values and validated status codes are stored in the event detail. Free text such as diagnostics and subjects is never stored.

### What each event does

| Event | Effect |
| --- | --- |
| Delivered | Sets `DeliveredAt`; adds one to the contact's `SendsSinceEngagement` for marketing mail |
| Bounced, hard (permanent) | Sets `BouncedAt`; suppresses the address |
| Bounced, soft (transient) | Counts toward the repeated soft bounce limit |
| Complained | Sets `ComplainedAt`; suppresses the address and opts it out of all marketing |
| Clicked (own, human) | Sets `FirstClickAt`; resets the engagement counter |
| Opened (own, human) | Sets `FirstOpenAt`; resets the engagement counter |
| Replied | Sets `RepliedAt`; resets the engagement counter |
| Any SES event except Reject, for a Send in Sending or Unknown | The Send becomes Sent: the provider plainly accepted it |

Broadcast counters are incremented when the first event of each kind arrives for a send.

### Bots and machine opens

`classifyEngagement` flags events so that only people count:

- `IsMachineOpen`: an open from an Apple Mail Privacy Protection proxy address with a bare user agent, or any open within 2 seconds of delivery.
- `IsBot`: a known scanner user agent (Barracuda, Mimecast, Proofpoint, Microsoft Defender or SafeLinks, Google Safety), a HEAD request, or a click within 5 seconds of delivery.

Flagged events are stored but excluded from engagement, reports, A/B winners and segment rules.

### Opens and clicks: what is actually tracked

Clicks are tracked by the system's own redirect (next section). SES's own open and click tracking is treated as off: SES-sourced Open and Click events are recorded but change nothing.

Opens are tracked by the system's own pixel. When a marketing email is merged for a recipient, `src/marketing/merge.ts` adds a 1x1 image as the last thing in the body, pointing at `/p/mkt/o/<token>` with a signed token for that send; the route records an Opened event. Operational mail, one-to-one sales mail, previews and test sends carry no pixel. Mail clients that fetch images on the recipient's behalf (Apple Mail Privacy Protection) and link scanners are flagged as machine opens and do not count as engagement, so an open figure is a lower bound on people who saw the email, and clicks remain the stronger signal.

### Replies

Replies are seen by mailbox sync, not by SES. `noteReplies` credits a reply from a contact to that contact's most recent domain send in the previous 14 days, once per send.

### Failure handling

An unverified notification is refused with PERMISSION_DENIED. SNS retries anything that is not answered with a 2xx status, and because ingestion is idempotent a retry is safe.

## Tracked links and unsubscribe

### The links base

Every public address in an email is built from the **links base** (`linksBase` in `src/marketing/tokens.ts`). It is the settings' `LinksBaseUrl` only once a Links domain with that host is Verified. Until then it is the app's own address. This lets email work before the links DNS is in place.

### Signed tokens

| Token | Carries | Used by |
| --- | --- | --- |
| Unsubscribe | Send id and address | `/p/mkt/u/`, `/p/mkt/pref/` |
| Click | Send id and link index | `/p/mkt/c/` |
| Open | Send id | `/p/mkt/o/` |

All are signed and valid for 400 days, long enough for an unsubscribe link in an old email to keep working. A tampered, expired or wrong-purpose token is refused.

### Click tracking

At merge, each http(s) link in the HTML is rewritten to `<links base>/p/mkt/c/<token>`. `mailto:` and `tel:` links, and the system's own unsubscribe and preference links, are left alone.

When a link is clicked, the route reads the token, loads the Send's email version, takes the stored link at that index, appends UTM values, records a Clicked event, and redirects. The UTM values are `utm_source=practice-ops`, `utm_medium=email`, the campaign's UTM name as `utm_campaign`, and the A/B variant as `utm_content`. A UTM value the destination already has is never replaced.

If anything cannot be resolved to a stored link, the route returns a plain "This link is not available" page with status 404. It is never an open redirect.

### Unsubscribe headers

Every Marketing message carries two headers (`listUnsubscribeHeaders`):

```
List-Unsubscribe: <https://…/p/mkt/u/<token>>
List-Unsubscribe-Post: List-Unsubscribe=One-Click
```

These implement one-click unsubscribe (RFC 8058). A mail client can POST to the address with no login, and the address is unsubscribed from all marketing with source OneClick. It is idempotent. Operational messages do not carry these headers.

Every marketing email also has the visible "Unsubscribe" and "Manage subscriptions" links from the footer block; operational emails show "Manage subscriptions" only.

### Other tracked links

Standalone short links (`/p/l/<code>`, `src/marketing/links.ts`) for use outside email are covered in the website tracking chapter. `src/marketing/clicks.ts` is about ad click ids, not email clicks.

### View in browser

There is no view-in-browser link or route. The `links` root has only `unsubscribe`, `preferences` and `confirm`.

## Broadcasts

### Purpose

A broadcast sends one email, once, to one audience.

### Records

A Broadcast names an email, exactly one segment or one list, optional exclude lists and exclude segments, an optional campaign, a schedule, and options: recipient time zone, hourly throttle, an A/B test, and whether to include unengaged contacts. It carries counters (Recipients, Queued, Blocked, Sent, Delivered, Bounced, Complained, Opened, Clicked, Unsubscribed). A broadcast can also send a text template instead of an email; that is covered in the texts chapter.

### States

| State | Meaning | How it is entered |
| --- | --- | --- |
| Draft | Being set up. Email and audience can change. | Created |
| Scheduled | Approved; waiting for its time | A person confirms the schedule |
| Snapshotting | The audience is being turned into Send rows. Nothing is dispatched yet. | The snapshot job starts |
| Sending | Sends are being dispatched | The snapshot finishes |
| Paused | Queued sends wait | A person pauses, or auto-pause |
| Sent | Nothing is left Queued or Sending | Settlement after dispatch |
| Cancelled | Queued sends were cancelled | A person cancels |

Sent and Cancelled are final. Schedule, time zone mode, throttle, A/B test and unengaged inclusion can be edited only in Draft or Paused. The email and audience can be changed only in Draft.

### The confirm step

Scheduling is two steps, on the screen and for agents alike.

1. **Review.** `prepareSchedule` produces a deterministic summary: the email, version and subject; the audience size and how many each exclusion removed; expected skips by reason; about how many would be sent; how many of those have only default consent; the send time; throttle, unengaged and cap settings; the A/B test; and the approver. The skip counts come from one set-based query per audience chunk that applies the gate's rules in the gate's order. They are display counts only. The gate itself still decides every send.
2. **Confirm.** `scheduleBroadcast` needs `marketing.send` and a person. It refuses unless the email is Ready with no check errors. It freezes the email version on the broadcast, records the approver and time, sets Scheduled, and queues the snapshot job at the scheduled time. Confirming an already Scheduled broadcast changes nothing.

Because the version is frozen at approval, editing the email afterwards does not change what this broadcast sends.

### Snapshot

The snapshot job (`snapshotBroadcast`) turns the audience into Send rows.

- It refreshes the exclude segments first. If one cannot be refreshed, or was deleted since scheduling, the broadcast is paused with the reason and nothing is sent. This is fail-closed: it will not send on stale exclusion data.
- It refreshes any segments named by the email's content rules.
- It writes one Send per audience contact that has an email address, with `DedupeKey` `b:<broadcast>:<contact>`. A retried or racing snapshot can never create a second Send for the same person.
- Each Send is either Blocked with the gate's reason, or Queued with a `ScheduledFor`.
- With **recipient time zone** on, each contact's `ScheduledFor` is the same local clock time in their own zone (their `TimeZone`, else the default). The snapshot then runs 14 hours before the scheduled time so the earliest zones are not late.

The audience is written in committed chunks of 2,000 contacts, and one job commits at most 10,000 before continuing in a follow-up job. A crash keeps the chunks already written and the next run resumes. The broadcast stays Snapshotting throughout, so nothing is dispatched until the whole snapshot is done.

### A/B test

An A/B test has 2 to 5 variants, a sample percent and a wait in minutes. A variant can change the subject, the from name, or point at a different email version. At the end of the snapshot the queued sends are shuffled deterministically, the sample is split evenly across variants, and the rest are held until the wait has passed.

`pickWinner` then chooses the variant with the most unique **human clicks**. A tie goes to the earliest listed variant. The held sends get the winner. Once a winner is set it does not change.

### Dispatch, batching and jobs

Dispatch (`src/marketing/dispatch.ts`) is driven by a job that runs every minute. A platform cron endpoint ticks the job runner each minute.

1. Sends left in Sending for more than 15 minutes become **Unknown** and are never sent again.
2. Every Sending broadcast is checked for auto-pause.
3. Up to 500 due Queued sends are claimed with `FOR UPDATE SKIP LOCKED`, so two runs cannot claim the same send. Only sends of a broadcast in Sending are eligible, and A/B held sends wait for the winner.
4. **The gate runs again.** A block marks the Send Blocked. A defer moves its `ScheduledFor`. A pass marks it Sending with `SendingAt`, and this is committed **before** the provider is called.
5. Delivery runs in separate jobs of 100 sends. Each send is merged and delivered, then marked Sent with the provider id.
6. Counters are refreshed, auto-pause is checked again, and a broadcast with nothing left Queued or Sending becomes Sent.

One dispatch run loads contacts, accounts, open deals and sender permissions in batches rather than per send.

### Failure handling

| Situation | What happens |
| --- | --- |
| The provider refuses the message, or it cannot be merged | Re-queued with a growing delay (5, 10, 15 minutes); Failed after 3 retries |
| The outcome is unknown (crash, lost response, 5xx) | Left in Sending, becomes Unknown after 15 minutes, never resent; reconciled to Sent if a provider event arrives |
| A delivery job is retried | It delivers nothing; its sends stay Sending and become Unknown |
| Complaints exceed `PauseComplaintPermille` per thousand sent (default 1), or hard bounces exceed `PauseHardBouncePercent` (default 2), once at least `PauseMinSample` (default 500) have been sent | The broadcast is paused automatically with the reason and an alert is raised. After a person resumes, only sends since the resume count. |
| A person pauses | Queued sends wait. A pause during the snapshot lets the snapshot finish but dispatches nothing. |
| A person resumes (`marketing.send`, human) | Back to Sending, or to Scheduled if the snapshot had not run |
| A person cancels | Queued sends become Cancelled. Sends already handed to the provider are not recalled. |

### Resend to people who did not open

`prepareResend` creates a new Draft broadcast for the original's recipients who did not open (no human open or click) or did not click. It is allowed once per original, only when the original is Sent and its last send is at least 24 hours old. The resend must use a different email or a new subject, because the no-repeat rule is per email. It is never scheduled automatically; a person reviews and confirms it like any broadcast, and the gate judges every recipient again. Given that opens are not currently recorded (see above), "did not open" in practice means "did not click".

### Scale

`docs/build/reports/load-test-send.md` records a 100,000-send acceptance run against the fake provider on a local in-memory database, with injected crashes: it completed in about 28.6 minutes with each Send accepted once and one Send per contact. Dispatch cost about 10.8 ms per send there, most of it one database write per send. These are local figures, not production measurements.

### Screen and tool

`/marketing/broadcasts` and `/marketing/broadcasts/[id]`: setup, exclusions, A/B test, review and confirm dialog, pause, resume, cancel, resend, and the Recipients table. Tools: `create_broadcast`, `update_broadcast`, `pause_broadcast`, `cancel_broadcast`, `prepare_resend`, `broadcast_report`, and the human tools `schedule_broadcast`, `resume_broadcast` and `exempt_from_frequency_cap`.

## Sequences

### What exists today

A sequence is a fixed series of steps for one contact at a time. The code originally supported two kinds, Marketing and Sales. **Marketing sequences are retired.** `src/marketing/sequences.ts` refuses every change to one with the code `MARKETING_SEQUENCES_RETIRED`, keeps existing ones as read-only history, and never sends for a marketing enrolment. Multi-step marketing email is now done with journeys, described in the automation chapter. The engine runs **sales sequences** only.

A sales sequence sends one-to-one mail from the enrolling user's own connected mailbox (Google or Microsoft 365), not from the sending domain. It needs `marketing.salesSequences`.

### Steps

| Step type | What happens when it is due |
| --- | --- |
| AutoEmail | A plain email with Liquid tokens is sent through the gate from the owner's mailbox. Follow-ups stay on the same thread. |
| ManualEmail, Task, LinkedInTask | An open task is created for the sequence owner |
| AutoText | A text template is sent through the gate (texts chapter) |

Each step has a delay in minutes after the previous one, and can be turned off. A step can carry subject variants; the variant for an enrolment is chosen deterministically from a hash, so it is stable.

Steps can be edited only while the sequence is Draft or Paused. Step content is read when the step fires, so an edit affects only people who reach that step later.

### Enrolment

`enroll` creates one Enrollment per contact.

- A contact can have one live (Active or Paused) enrolment per kind. A second is skipped with `already_in_sequence`.
- First sends are staggered by `PaceMinutes` (default 5) and pushed past the sequence's rolling 24-hour cap (default 50), counting sends already scheduled.
- The `ReEnrol` setting decides whether a contact who finished may be enrolled again (AfterEnd, the default) or never.
- An agent enrolling more contacts than `AgentSendThreshold` (default 0) must wait for a person to confirm.

An enrolment can be paused, restarted from a step (which lets those steps repeat), or ended by hand.

### The tick

A job every minute (`tickSequences`) claims due enrolments with `SKIP LOCKED` and a 10 minute lease, checks the mailbox for replies first, and runs each one's current step. After the last step the enrolment is Completed.

### Exit rules

An enrolment ends early, with an `ExitReason`, when:

| Reason | Trigger |
| --- | --- |
| Replied | The contact replies, on the thread or at all. A follow-up task is created for the owner. `ExitRules.onReply` can limit this to email replies, text replies, or either (the default). |
| CompanyReplied | A colleague at the same account replied, when "end for company on reply" is on |
| Booked | A meeting is booked |
| DealCreated | A deal is created or moved |
| Goal | The contact matches the sequence's goal, a segment rule tree checked each tick |
| Unsubscribed | The gate blocked a step for an opt-out, a complaint or a manual suppression |
| Bounced | The gate blocked a step for a bounce suppression or an invalid address |
| Manual | A person ended it, or the contact was deleted |
| Completed | The last step ran |

Any other gate block (for example `already_sent`) skips that step and moves to the next. Replies are detected by a mailbox poll every minute for mailboxes with active enrolments.

### Settings

`updateSequenceSettings` sets the send window (days and hours in the contact's time zone), the sequence's daily cap, the pace, the campaign and the re-enrol rule. Each mailbox also has its own daily cap across all its sequences (default 200, set by `setMailboxDailyCap`). The lower of the two caps binds.

### Screen and tool

`/marketing/sequences` ("Sales sequences" in the navigation) and `/marketing/sequences/[id]`: steps editor, settings, exit rules, enrol panel, enrolments table. Tools: `create_sequence`, `save_sequence_step`, `set_sequence_exit_rules`, `update_sequence_settings`, `pause_sequence`, `enroll_in_sequence` (confirm above the threshold), `activate_sequence` (human), `sequence_report`.

## Campaigns and the calendar

### Purpose

A campaign groups the assets and people of one marketing effort, so results can be read together and links can be attributed.

### Records and rules

A Campaign has a status (Planned, Active, Completed, Cancelled), a goal, a goal metric (Contacts, Replies, Meetings, Deals) and target, a budget, start and end dates, and a `UtmCampaign`. The UTM name is a slug of the campaign name made unique at creation. It never changes afterwards, so links already sent keep working.

**Assets.** Six kinds can be tied to a campaign with `attachAsset`: emails, broadcasts, journeys, forms, tracked links and sales sequences. A broadcast that is sending or sent keeps its campaign.

**Members.** A CampaignMember records one contact's furthest status, and statuses only move forward: Targeted, Sent, Engaged, Responded, Converted. Members are created automatically (Targeted when a broadcast queues a send to them, Sent when it is delivered to the provider, Responded on a form fill) or added by hand. A member moves to Engaged when the person opens, clicks or replies to mail sent under the campaign (machine opens do not count), and to Converted when a deal they are on is won and the campaign touched them inside the deal's attribution window. Adding by hand takes contacts, a list or a segment, up to 2,000 at once; a larger add is refused whole. Adding someone is not consent and sends nothing. Only a member added by hand who is still Targeted can be removed.

### The calendar

`campaignCalendar` returns what is planned in a date range: broadcasts by scheduled time, active sequences, journeys by activation date, and forms by the date they first went live, each with its campaign.

### Screen and tool

`/marketing/campaigns` and `/marketing/campaigns/[id]` (assets, members, calendar). Tools: `create_campaign`, `update_campaign`, `attach_to_campaign`, `add_to_campaign`, `remove_from_campaign`, `campaign_calendar`.

## Reports and sender health

### Principle

Reports are counted from the Send and MessageEvent ledgers, never from the counters on the broadcast. Opens and clicks are unique sends with a human event. Bot and machine events are always excluded.

### The reports

| Report | Returns |
| --- | --- |
| `broadcastReport` | Totals for one broadcast, the same totals per A/B variant, and skips by block reason |
| `campaignReport` | Every broadcast of a campaign with its totals |
| `sequenceReport` | Per step: sent, replied, bounced, unsubscribed, clicked |
| `recipientOutcomes` | One row per Send with its status, the reason as a plain sentence, and the latest human event. Filter by broadcast, sequence, contact or status. |
| `rangeReport` | Daily counts for a date range grouped by campaign, broadcast, sequence, automation or day. Ranges of 31 days or fewer are counted live; longer ranges read hourly rollups (`src/marketing/rollups.ts`), and a footnote says the latest figures can lag by up to an hour. |
| `senderHealth` | Daily rows for a sending domain |

Marketing sends also appear on the contact, account and deal timeline as a timeline source.

### Sender health

A job every hour (`rollupSenderHealth`) recomputes one SenderHealthDaily row per sending domain for today and yesterday: Sent, Delivered, HardBounced, SoftBounced, Complained, HumanOpened and HumanClicked. It recomputes from source rows, so running it again gives the same result. Yesterday is included because late events land on earlier days.

Sender health is how the owner watches bounce and complaint rates, which is what decides whether mail keeps reaching inboxes.

### Screen and tool

`/marketing/reports`, the report section of each broadcast and sequence, and the sender health section in settings (`src/app/(app)/settings/mkt-health.tsx`). Tools: `broadcast_report`, `sequence_report`, `recipient_outcome`, `sender_health`.

## Agent tools in summary

Agents reach all of this through the MCP server. Each tool calls one service, so an agent is bound by the same rules as a screen.

| Kind | Tools |
| --- | --- |
| Read | `describe_marketing`, `list_emails`, `get_email`, `preview_email`, `list_segments`, `preview_segment`, `broadcast_report`, `sequence_report`, `recipient_outcome`, `sender_health`, `campaign_calendar`, `list_tokens` |
| Write | `create_email`, `update_email_blocks`, `draft_email_with_ai`, `save_email_version`, `check_email`, `create_segment`, `update_segment`, `snapshot_segment`, `create_list`, `add_to_list`, `create_campaign`, `update_campaign`, `attach_to_campaign`, `add_to_campaign`, `remove_from_campaign`, `create_sequence`, `save_sequence_step`, `set_sequence_exit_rules`, `update_sequence_settings`, `pause_sequence`, `create_broadcast`, `update_broadcast`, `pause_broadcast`, `cancel_broadcast`, `prepare_resend`, `record_opt_out`, `suppress_address`, `send_test_email`, `update_sending_domain` |
| Write, confirm above a threshold | `enroll_in_sequence` |
| Human (a person must confirm) | `schedule_broadcast`, `resume_broadcast`, `activate_sequence`, `exempt_from_frequency_cap`, `lift_suppression`, `record_opt_in`, `import_list_csv` |

A human tool first returns a summary and a confirmation token. Nothing changes until a person confirms.

## Scheduled jobs

| Job | Every | Does |
| --- | --- | --- |
| `mkt.dispatch` | 1 minute | Claims and gates due sends; queues delivery jobs |
| `mkt.dispatch.deliver` | on demand | Delivers a chunk of sends already marked Sending |
| `mkt.broadcast.snapshot` | on demand | Turns a scheduled broadcast's audience into Sends |
| `mkt.broadcast.winner` | on demand | Picks the A/B winner after the wait |
| `mkt.segment.refresh` | 15 minutes | Refreshes segments that are due |
| `mkt.segment.watch-refresh` | on demand | Refreshes a watched segment after a record change |
| `mkt.sequence.tick` | 1 minute | Runs due sequence steps |
| `mkt.reply.poll` | 1 minute | Syncs mailboxes with active sales enrolments |
| `mkt.health.rollup` | 60 minutes | Rebuilds sender health for today and yesterday |
| `mkt.domain.daily` | daily, SES only | Re-checks domains and DMARC readiness |

## Worked example: design, check, send and read the report

A firm wants to invite its retainer clients to a webinar.

**1. Prepare the ground (once).** In Settings, the owner fills in the brand kit's postal address, adds the sending domain, publishes the DNS records, and presses "Check DNS" until the domain is Verified. They add their own address to the seed list. Without the postal address, every marketing version fails its checks. Without a Verified domain, the gate blocks every send with `domain_unverified`.

**2. Build the audience.** In Audiences, they create a segment "Retainer clients" with the rule:

```json
{ "all": [
  { "field": "LifecycleStage", "op": "eq", "value": "Customer" },
  { "field": "Account.Type", "op": "eq", "value": "Retainer" }
] }
```

The builder's preview shows 180 contacts and a sample. They save it; the save validates the tree and confirms they may see every field it names.

**3. Design the email.** In Emails they choose "new from template" and pick "Starter: Webinar invitation". The copy is a Designed, Marketing email on the "Events" subscription type. They replace the bracketed text, set the subject to `{{ contact.FirstName | default: "Hello" }}, join our webinar on pricing`, and add a button linking to the registration page. They mark one paragraph visible only to the "Retainer clients" segment.

**4. Preview.** In the preview pane they choose a real contact and step through desktop, mobile, dark and text. The subject shows the contact's first name. For a contact with no first name it shows "Hello". Nothing is sent and no click can be recorded from the preview.

**5. Save a version and read the checks.** "Save version" renders the email, stores version 1 and runs the checks. Suppose the registration link returns 404: the result is `broken_link` (error) and the email stays Draft. They fix the address and save again. Version 2 has only a `missing_alt` warning, so the email becomes **Ready**.

**6. Test.** They send a test to themselves. It arrives with `[Test]` in the subject. A test to a colleague outside the seed list would be refused with `not_seed_address`.

**7. Create the broadcast.** In Broadcasts they create "Pricing webinar invite" with that email and the segment, add an exclude list "Do not invite", attach the campaign "Pricing webinar", and set the time to Tuesday 10:00 with recipient time zone on.

**8. Review and confirm.** The review dialog reads, in substance:

- Audience: 176 contacts in segment "Retainer clients" (180 before exclusions: 4 left out by 1 exclude list).
- Expected skips: `frequency_capped` 3, `suppressed_hard_bounce` 2, `unsubscribed_topic` 5. About 166 would be sent.
- 140 of those recipients have only default consent.
- Sends at 10:00 local time in each recipient's time zone.
- Throttle: none. Unengaged contacts: skipped. Frequency cap: applies.

They confirm. The broadcast is **Scheduled**, version 2 is frozen on it, and they are recorded as approver. Editing the email now would not change this send.

**9. Snapshot.** Fourteen hours before 10:00, the snapshot job refreshes the exclude data and the content-rule segment, then writes 176 Send rows: 10 Blocked with reasons and 166 Queued, each at 10:00 in its contact's zone. The broadcast becomes **Sending**. Campaign members are created as Targeted.

**10. Dispatch.** Each minute the dispatch job claims the sends that are due. The gate runs again. One contact unsubscribed overnight, so their send is now Blocked with `unsubscribed_topic` instead of going out. The rest are marked Sending, merged, and handed to SES. Each message has its links rewritten, its first-name token filled, the paragraph shown or hidden for that recipient, and the one-click unsubscribe headers. When the last zone's sends are done the broadcast becomes **Sent**.

**11. Events arrive.** SES posts delivery, bounce and complaint events. One address hard bounces and is suppressed. Clicks come through the system's own redirect; a scanner's click three seconds after delivery is flagged as a bot and not counted.

**12. Read the report.** The broadcast's report shows Sent 165, Delivered 164, Bounced 1, Clicked 41, Unsubscribed 2, and skips by reason. The Recipients table lists every contact. Filtering to Blocked shows, for example, "has unsubscribed from Events" against the contact who opted out overnight. The campaign page shows the same broadcast and its members moving from Targeted to Sent. In Settings, sender health shows the day's bounce and complaint rate for the domain.

**13. Follow up.** A day later they can prepare a resend to those who did not click, with a new subject. It is a new Draft that they review and confirm in the same way.

## Questions people ask

**Why did a contact not receive a broadcast?**
Open the broadcast's Recipients table, or ask an agent to call `recipient_outcome`. Every audience member has a Send row. If it is Blocked, the row carries the reason as a plain sentence, such as an opt-out, a suppression, the frequency cap, or the contact already having received that email.

**Can an AI agent send email to a list on its own?**
No. An agent can draft the email, build the segment and create the broadcast, but scheduling and resuming are human tools: the agent gets a summary and a token, and nothing is sent until a person confirms. Enrolling contacts in a sales sequence above the agent threshold (default 0) also waits for a person.

**What is the difference between unsubscribed and suppressed?**
Unsubscribed is the person's choice about marketing, recorded as consent events, and it does not stop operational email. Suppressed means the address must not be mailed at all, for a bounce, a complaint or a manual block, and it stops every class of message.

**If someone has never opted in, can we email them?**
By default, yes: a subscription type whose default state is Subscribed treats an address with no consent record as subscribed. The confirm step shows how many recipients are in that position. Set a type's default to NotSubscribed to require an opt-in. Whether default consent is appropriate for a given audience is a legal question for the owner.

**Does importing a list override someone's earlier unsubscribe?**
No. An Import opt-in is never recorded for an address that has opted out. The contact is still added to the list, and the gate blocks the send.

**What happens if the server crashes in the middle of a send?**
Each send is marked Sending before the provider is called. If the outcome is unknown, the send becomes Unknown after 15 minutes and is never retried, so nobody gets a duplicate. If the provider later reports an event for it, it is corrected to Sent.

**Why is the email stuck in Draft?**
Its current version has at least one error-level check result. The common ones are a blank postal address in the brand kit, a broken link, a merge token without a fallback, or an empty subject. Fix it and save a new version.

**Are opens tracked?**
Yes, for marketing email: each one carries the system's own open pixel. Opens fetched by a mail client on the recipient's behalf or by a scanner are flagged and left out of engagement. Operational and one-to-one sales mail are not open-tracked. Clicks and replies are tracked for all of them.

**How are bot clicks kept out of the numbers?**
Events are flagged when they come from a known scanner, use a HEAD request, or happen within seconds of delivery. Flagged events are stored but excluded from reports, engagement, segment rules and A/B winners.

**Can we send from a development or staging environment by mistake?**
Not to real recipients. Outside production every message is rewritten to the sandbox inbox, and if no sandbox inbox is configured, sending fails. No setting disables this.

**When is AI drafting unavailable?**
Whenever no Anthropic API key is configured, which is the default. The editor hides the control and the service returns "AI drafting is not set up." Even when available, it only produces a draft for a person to edit and never sends.

**Why can a domain not send yet?**
A sending domain must be Verified, which requires every one of its DNS records (three DKIM, the MAIL FROM pair, DMARC, and the root SPF and DMARC) to pass. The settings screen lists each failing record with the value it expects. A new domain is also limited by its warm-up plan once warm-up is started.

**What happened to marketing sequences?**
They are retired. Existing ones are read-only history. Multi-step marketing email is built as a journey. The Sequences screen now holds sales sequences, which send one-to-one mail from a user's own mailbox.

**Has this sent real email through Amazon SES?**
As of the gap check dated 15 November 2026, no. The adapter, webhook verification and DNS checks are tested against a fake provider and fixtures. The first real send needs the owner's AWS account, DNS records and go-ahead.

**Does a person's unsubscribe link ever expire?**
The signed token is valid for 400 days from the send. After that the link is refused and the person would use the link in a more recent email.
