/**
 * Marketing registry entries (Phase 2, contract `docs/build/contract/phase-2.md`). Spread into the registry by
 * `src/platform/objects.ts`. Every table here has a frozen migration in `0120_mkt_objects`; a new field needs a new
 * migration in the same change.
 *
 * Registry lane: low volume, edited by people. "Service-only" objects have `genericWrite: false`: the REST API and
 * `create_record` refuse writes; services write with `{ system: true }` after their own checks.
 * Ledger lane: high volume, written by pipeline services through `ledger.append/update/upsert`, no per-row audit.
 */
import { defineObject, f, type ObjectDef } from '../platform/fields';
import { TEXT_BLOCK_REASONS, TEXT_DEFER_REASONS } from './p4-objects';

const req = { required: true } as const;
const c = { computed: true } as const;

export const MESSAGE_CLASSES = ['Marketing', 'Operational'] as const;
export const CHANNELS = ['Ses', 'Gmail', 'Twilio'] as const;
/** Why the send gate blocked a message. Shown in the per-recipient report. */
export const BLOCK_REASONS = [
  'invalid_address', 'contact_deleted', 'domain_unverified', 'mailbox_unavailable', 'suppressed_hard_bounce', 'suppressed_soft_bounce',
  'suppressed_complaint', 'suppressed_manual', 'unsubscribed_all', 'unsubscribed_topic', 'not_subscribed', 'operational_to_audience',
  'unengaged', 'already_sent', 'frequency_capped', 'already_in_sequence', 'not_seed_address', 'cancelled',
  'doi_pending', ...TEXT_BLOCK_REASONS,
] as const;
/** Why the send gate postponed a message; it stays Queued with a new ScheduledFor. */
export const DEFER_REASONS = ['quiet_hours', 'send_window', 'mailbox_cap', 'domain_daily_limit', 'throttle', ...TEXT_DEFER_REASONS] as const;
export const SUPPRESSION_REASONS = ['HardBounce', 'RepeatedSoftBounce', 'Complaint', 'Manual', 'Invalid', 'Erased'] as const;
export const SEQUENCE_KINDS = ['Marketing', 'Sales'] as const;
export const EXIT_REASONS = ['Replied', 'CompanyReplied', 'Booked', 'DealCreated', 'Unsubscribed', 'Bounced', 'Goal', 'Manual', 'Completed'] as const;
export const EVENT_TYPES = ['Delivered', 'Bounced', 'Complained', 'Rejected', 'Delayed', 'Opened', 'Clicked', 'Unsubscribed', 'Replied', 'Undelivered'] as const;
export const CONSENT_SOURCES = ['Import', 'Manual', 'PreferenceCentre', 'OneClick', 'Complaint', 'Agent', 'Default', 'Form', 'DoubleOptIn', 'Booking',
  'LeadGen'] as const;
/**
 * Fields a merge token may read, per root. Never secret or hidden fields; 2.6 also re-applies the sender's visibility.
 * `links` holds the generated unsubscribe, preferences and view URLs.
 */
export const MERGE_FIELDS = {
  // Phase 7 (#36): OwnerName and OwnerEmail are the record owner's (a User), not columns; custom fields are added per
  // object as `Custom.<ApiName>` (never Phone or Email kinds). No phone number and no other person's address is listed.
  contact: ['FirstName', 'LastName', 'Name', 'Email', 'Title', 'Department', 'LifecycleStage', 'TimeZone', 'OwnerName', 'OwnerEmail'],
  account: ['Name', 'Domain', 'Website', 'Industry', 'Type', 'BillingCity', 'BillingState', 'BillingCountry', 'OwnerName', 'OwnerEmail'],
  deal: ['Name', 'CloseDate', 'NextStep', 'OwnerName', 'OwnerEmail'],
  sender: ['Name', 'FirstName', 'LastName', 'Email', 'Title'],
  links: ['unsubscribe', 'preferences', 'confirm'],
} as const;
/** Daily send limit by day of warm-up (index 0 = first day). Past the end: no warm-up limit. */
export const DEFAULT_WARMUP = [50, 100, 200, 400, 800, 1500, 3000, 5000, 8000, 12000, 20000, 30000, 50000] as const;
/** Default model for AI drafting (amendment 4); held in MarketingSettings.AiModel. */
export const DEFAULT_AI_MODEL = 'claude-sonnet-5-5';

const ledger = { ledger: true, read: 'marketing.view', write: null, group: 'Marketing' } as const;

export const MKT_OBJECTS: ObjectDef[] = [
  defineObject({
    name: 'MarketingSettings', prefix: 'mks', label: 'Marketing settings', plural: 'Marketing settings', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.configure', uniques: [['Name']],
    fields: {
      FrequencyCapCount: f.int({ default: 4, help: 'Marketing sends per contact allowed in the rolling window.' }),
      FrequencyCapDays: f.int({ default: 7, help: 'Rolling window in days.' }),
      UnengagedSends: f.int({ default: 11, help: 'Skip contacts with this many delivered marketing sends since their last human open or click.' }),
      SoftBounceLimit: f.int({ default: 5, help: 'Soft bounces in a row (no delivery between) before suppression.' }),
      QuietStartMinute: f.int({ default: 1200, help: 'Minutes after local midnight when quiet hours start (1200 = 20:00).' }),
      QuietEndMinute: f.int({ default: 480, help: 'Minutes after local midnight when quiet hours end (480 = 08:00).' }),
      DefaultTimeZone: f.text({ default: 'America/Chicago' }),
      SendingSubdomain: f.text({ default: 'mail.example.com' }),
      LinksBaseUrl: f.url({ default: 'https://go.example.com', help: 'Used only once its Links domain is Verified; until then the app address.' }),
      SeedList: f.json({ help: 'Extra addresses allowed for test sends (Practice Ops users are always allowed).' }),
      AgentSendThreshold: f.int({ default: 0, help: 'An agent enrolling more contacts than this waits for a person to confirm.' }),
      AiModel: f.text({ default: DEFAULT_AI_MODEL }),
      MergeDefaults: f.json({ help: 'Default fallback per token path, plain text, at most 100 characters each (Phase 7).' }),
      PauseComplaintPermille: f.int({ default: 1, help: 'Pause a broadcast when complaints pass this many per thousand sent.' }),
      PauseHardBouncePercent: f.int({ default: 2, help: 'Pause a broadcast when hard bounces pass this percent of sent.' }),
      PauseMinSample: f.int({ default: 500, help: 'Sends needed before the pause thresholds apply.' }),
    },
  }),
  defineObject({
    name: 'SendingDomain', prefix: 'sdm', label: 'Sending domain', plural: 'Sending domains', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.configure', genericWrite: false, uniques: [['Name']],
    fields: {
      Purpose: f.pick(['Sending', 'Links'], { ...req, immutable: true }),
      Status: f.pick(['Pending', 'Verified', 'Failed', 'Disabled'], { ...c, default: 'Pending' }),
      DnsRecords: f.json(c), CheckResults: f.json(c), LastCheckedAt: f.datetime(c), VerifiedAt: f.datetime(c),
      FromLocalPart: f.text({ default: 'hello' }), FromName: f.text({ default: 'Example Co' }), ReplyTo: f.email(),
      WarmupStartedOn: f.date(), WarmupPlan: f.json({ help: 'Daily limits by warm-up day; empty uses the default plan.' }),
      IsDefault: f.bool({ default: false }),
      // Phase 8 (#39): allowed senders and the DMARC path.
      AllowedSenders: f.json({ help: '[{ localPart, name? }] addresses an email may send from; empty means only FromLocalPart.' }),
      DmarcStage: f.pick(['None', 'Quarantine', 'Reject'], { default: 'None', help: 'The DMARC policy the owner has published, by their say.' }),
      CleanSince: f.date({ help: 'Set by the daily check: no DMARC-relevant failure since this day.' }),
    },
  }),
  defineObject({
    name: 'BrandKit', prefix: 'brk', label: 'Brand kit', plural: 'Brand kits', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.configure', uniques: [['Name']],
    fields: {
      LogoAssetId: f.ref('MarketingAsset', { label: 'Logo' }), Colors: f.json(), Fonts: f.json(), ButtonStyle: f.json(),
      CompanyName: f.text(req), PostalAddress: f.long({ help: 'Required in every marketing email footer (CAN-SPAM).' }), FooterText: f.long(),
    },
  }),
  defineObject({
    name: 'SubscriptionType', prefix: 'sub', label: 'Subscription type', plural: 'Subscription types', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.configure', uniques: [['Name']],
    fields: {
      Description: f.long(), PublicLabel: f.text(req),
      DefaultState: f.pick(['Subscribed', 'NotSubscribed'], { ...req, default: 'Subscribed', help: 'State for an address with no recorded consent.' }),
      IsActive: f.bool({ default: true }), SortOrder: f.int({ default: 0 }),
    },
  }),
  defineObject({
    name: 'MarketingAsset', prefix: 'mas', label: 'Asset', plural: 'Assets', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.edit', genericWrite: false,
    fields: {
      BlobUrl: f.url({ ...req, ...c }), ContentType: f.text(req), SizeBytes: f.int(req), Width: f.int(), Height: f.int(), AltText: f.text(),
    },
  }),
  defineObject({
    name: 'Email', prefix: 'eml', label: 'Email', plural: 'Emails', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.edit', searchable: ['Name', 'Subject'],
    fields: {
      Kind: f.pick(['Designed', 'Plain'], { ...req, immutable: true }),
      Class: f.pick(MESSAGE_CLASSES, { ...req, default: 'Marketing', help: 'Operational mail ignores marketing opt-out and must never promote.' }),
      SubscriptionTypeId: f.ref('SubscriptionType', { label: 'Subscription type', help: 'Required for Marketing class.' }),
      Subject: f.text(), PreviewText: f.text(), FromName: f.text(), ReplyTo: f.email(),
      Document: f.json({ help: 'Block document (draft). Saved versions are what is sent.' }),
      IsTemplate: f.bool({ default: false }), TemplateCategory: f.pick(), CampaignId: f.ref('Campaign'),
      CurrentVersionId: f.ref('EmailVersion', { ...c, label: 'Current version' }),
      Status: f.pick(['Draft', 'Ready', 'Archived'], { ...c, default: 'Draft' }),
      AllowRepeat: f.bool({ default: false, help: 'Allow sending this email to a contact who already received it.' }),
      // Phase 8 (#39): sender per email.
      SendingDomainId: f.ref('SendingDomain', { label: 'Sending domain', help: 'Blank: the default sending domain.' }),
      FromLocalPart: f.text({ help: 'An allowed sender on the domain; blank: the domain\'s FromLocalPart.' }),
      SendAsOwner: f.bool({ default: false, help: 'Send from the contact owner\'s allowed sender address when they have one.' }),
    },
  }),
  defineObject({
    name: 'EmailVersion', prefix: 'emv', label: 'Email version', plural: 'Email versions', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.edit', genericWrite: false, uniques: [['EmailId', 'VersionNumber']],
    fields: {
      EmailId: f.ref('Email', { ...req, immutable: true }), VersionNumber: f.int(req), Document: f.json(req),
      Subject: f.text(), PreviewText: f.text(), Html: f.long({ maxLength: 1_000_000 }), Text: f.long({ maxLength: 500_000 }), SizeBytes: f.int(),
      Links: f.json({ help: 'Link index to URL; click redirects only to these.' }), CheckResults: f.json(), ContentHash: f.text(),
      ApprovedById: f.ref('User'), ApprovedAt: f.datetime(),
    },
  }),
  defineObject({
    name: 'SavedSection', prefix: 'sec', label: 'Saved section', plural: 'Saved sections', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.edit',
    fields: { Blocks: f.json(req), Category: f.pick(), Description: f.long() },
  }),
  defineObject({
    name: 'List', prefix: 'lst', label: 'List', plural: 'Lists', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.edit', uniques: [['Name']],
    fields: {
      Kind: f.pick(['Static', 'Snapshot'], { ...req, immutable: true, default: 'Static' }),
      Purpose: f.pick(['Marketing', 'Call list'], { default: 'Marketing', help: 'A call list is worked by phone from the contact pages; a marketing list is an audience for sends.' }),
      SourceSegmentId: f.ref('Segment', { immutable: true }), Description: f.long(), MemberCount: f.int(c),
    },
  }),
  defineObject({
    name: 'Segment', prefix: 'seg', label: 'Segment', plural: 'Segments', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.edit', uniques: [['Name']],
    fields: {
      Rules: f.json({ ...req, help: 'Rule tree: { all | any | not | field, op, value | inList | engagement }.' }), Description: f.long(),
      MemberCount: f.int(c), LastRefreshedAt: f.datetime(c), RefreshMinutes: f.int({ default: 60 }),
    },
  }),
  defineObject({
    name: 'Campaign', prefix: 'cmp', label: 'Campaign', plural: 'Campaigns', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.edit', uniques: [['UtmCampaign']],
    fields: {
      Status: f.pick(['Planned', 'Active', 'Completed', 'Cancelled'], { default: 'Planned' }), Goal: f.long(),
      GoalMetric: f.pick(['Contacts', 'Replies', 'Meetings', 'Deals']), GoalTarget: f.int(), Budget: f.money(),
      StartDate: f.date(), EndDate: f.date(), UtmCampaign: f.text(c),
    },
  }),
  defineObject({
    name: 'Broadcast', prefix: 'bct', label: 'Broadcast', plural: 'Broadcasts', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.edit', genericWrite: false,
    fields: {
      EmailId: f.ref('Email', { help: 'Required for email broadcasts (database check).' }), EmailVersionId: f.ref('EmailVersion', c),
      Medium: f.pick(['Email', 'Text'], { immutable: true, default: 'Email' }), TextTemplateId: f.ref('TextTemplate', { label: 'Text template' }), CampaignId: f.ref('Campaign'),
      SegmentId: f.ref('Segment'), ListId: f.ref('List'), ExcludeListIds: f.json(), ExcludeSegmentIds: f.json({ help: 'Segments whose members are left out at snapshot (Phase 7).' }),
      ResendOfId: f.ref('Broadcast', { label: 'Resend of', help: 'Phase 8: this broadcast resends to those who did not open or click the original.' }),
      ResendRule: f.pick(['NotOpened', 'NotClicked']),
      Status: f.pick(['Draft', 'Scheduled', 'Snapshotting', 'Sending', 'Paused', 'Sent', 'Cancelled'], { ...c, default: 'Draft' }),
      ScheduledAt: f.datetime(), RecipientTimeZone: f.bool({ default: false }), ThrottlePerHour: f.int(),
      AbTest: f.json({ help: '{ variants: [{ key, subject?, fromName?, emailVersionId? }], samplePercent, waitMinutes }' }),
      WinnerVariant: f.text(c), IncludeUnengaged: f.bool({ default: false }), CapExempt: f.bool({ ...c, default: false }),
      PausedReason: f.text(c), ApprovedById: f.ref('User', c), ApprovedAt: f.datetime(c),
      Recipients: f.int(c), Queued: f.int(c), Blocked: f.int(c), Sent: f.int(c), Delivered: f.int(c), Bounced: f.int(c),
      Complained: f.int(c), Opened: f.int(c), Clicked: f.int(c), Unsubscribed: f.int(c),
    },
  }),
  defineObject({
    name: 'Sequence', prefix: 'sqn', label: 'Sequence', plural: 'Sequences', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.edit', genericWrite: false,
    fields: {
      Kind: f.pick(SEQUENCE_KINDS, { ...req, immutable: true }),
      Status: f.pick(['Draft', 'Active', 'Paused', 'Archived'], { ...c, default: 'Draft' }),
      CampaignId: f.ref('Campaign'), SubscriptionTypeId: f.ref('SubscriptionType'),
      ExitRules: f.json(), Goal: f.json({ help: 'Segment rule tree; a contact who matches leaves with reason Goal.' }),
      EndForCompanyOnReply: f.bool({ default: false }),
      SendWindow: f.json({ help: '{ days: [1..7], startMinute, endMinute } in the contact time zone.' }),
      MailboxDailyCap: f.int({ default: 50 }), PaceMinutes: f.int({ default: 5 }),
      ReEnrol: f.pick(['Never', 'AfterEnd'], { default: 'AfterEnd', help: 'Whether a contact who finished may be enrolled again (Phase 7).' }),
    },
  }),
  defineObject({
    name: 'SequenceStep', prefix: 'sqs', label: 'Sequence step', plural: 'Sequence steps', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.edit', genericWrite: false, uniques: [['SequenceId', 'StepNumber']],
    fields: {
      SequenceId: f.ref('Sequence', { ...req, immutable: true }), StepNumber: f.int(req),
      Type: f.pick(['AutoEmail', 'ManualEmail', 'Task', 'LinkedInTask', 'AutoText'], req),
      DelayMinutes: f.int({ ...req, default: 0 }), EmailId: f.ref('Email'), Subject: f.text(), Body: f.long(),
      TaskTitle: f.text(), Variants: f.json(), IsActive: f.bool({ default: true }),
      TextTemplateId: f.ref('TextTemplate', { label: 'Text template' }),
    },
  }),

  // Ledger lane.
  defineObject({
    ...ledger, name: 'Send', prefix: 'snd', label: 'Send', plural: 'Sends', uniques: [['DedupeKey']],
    fields: {
      ContactId: f.id(req), ToAddress: f.email({ help: 'Required for email (database check).' }),
      Origin: f.pick(['Broadcast', 'Sequence', 'Test', 'Operational', 'Journey', 'Reply', 'Keyword', 'Confirmation'], req),
      BroadcastId: f.id(), EnrollmentId: f.id(), StepNumber: f.int(), EmailId: f.id(), EmailVersionId: f.id(), Variant: f.text(),
      Class: f.pick(MESSAGE_CLASSES, req), Channel: f.pick(CHANNELS, req), SubscriptionTypeId: f.id(), SendingDomainId: f.id(),
      MailboxConnectionId: f.id(),
      Status: f.pick(['Queued', 'Blocked', 'Sending', 'Sent', 'Unknown', 'Failed', 'Cancelled'], req),
      BlockReason: f.pick(BLOCK_REASONS), BlockDetail: f.text(), DeferReason: f.pick(DEFER_REASONS),
      ScheduledFor: f.datetime(), SendingAt: f.datetime(), SentAt: f.datetime(), ProviderMessageId: f.text(), ThreadId: f.text(),
      Redirected: f.bool(), DeliveredAt: f.datetime(), FirstOpenAt: f.datetime(), FirstClickAt: f.datetime(),
      BouncedAt: f.datetime(), BounceType: f.pick(['Hard', 'Soft']), ComplainedAt: f.datetime(), UnsubscribedAt: f.datetime(),
      RepliedAt: f.datetime(), DedupeKey: f.text(req),
      AutomationRunId: f.id({ help: 'Journey sends: the AutomationRun.' }), AutomationStepId: f.text({ help: 'Journey sends: the step id in the graph.' }),
      Medium: f.pick(['Email', 'Text'], { default: 'Email' }), ToPhone: f.text({ help: 'Texts: E.164.' }), FromPhone: f.text(),
      TextTemplateId: f.id(), TextVersion: f.int(), TextBody: f.long({ help: 'Texts: the final body as sent.' }), Segments: f.int(),
      Encoding: f.pick(['Gsm7', 'Ucs2']), ShortKey: f.text({ help: 'Texts: 7-character key used in short links.' }), ErrorCode: f.text(),
      InboundTextId: f.id(),
    },
  }),
  defineObject({
    ...ledger, name: 'MessageEvent', prefix: 'mev', label: 'Message event', plural: 'Message events', appendOnly: true,
    uniques: [['ProviderEventId']],
    fields: {
      SendId: f.id(req), ContactId: f.id(), Type: f.pick(EVENT_TYPES, req), BounceType: f.pick(['Hard', 'Soft']),
      LinkIndex: f.int(), IsBot: f.bool(), IsMachineOpen: f.bool(), Source: f.pick(['Ses', 'Own', 'Mailbox', 'Twilio'], req),
      ProviderEventId: f.text(req), OccurredAt: f.datetime(req), Detail: f.json({ help: 'Sanitised provider fields, under 2 KB.' }),
    },
  }),
  defineObject({
    ...ledger, name: 'ConsentEvent', prefix: 'cev', label: 'Consent event', plural: 'Consent events', appendOnly: true,
    fields: {
      ContactId: f.id(), EmailAddress: f.email(req), SubscriptionTypeId: f.id({ help: 'Empty means all marketing.' }),
      Action: f.pick(['OptIn', 'OptOut', 'Resubscribe'], req), Source: f.pick(CONSENT_SOURCES, req),
      Wording: f.long({ ...req, help: 'The exact words shown to the person, or why it was recorded.' }),
      ActorId: f.id(), OccurredAt: f.datetime(req),
    },
  }),
  defineObject({
    ...ledger, name: 'Suppression', prefix: 'spr', label: 'Suppression', plural: 'Suppressions', // live unique in 0120_mkt_guards
    fields: {
      EmailAddress: f.email(req), Reason: f.pick(SUPPRESSION_REASONS, req), SourceEventId: f.id(), Note: f.text(),
      LiftedAt: f.datetime(), LiftedById: f.id(),
    },
  }),
  defineObject({
    ...ledger, name: 'ListMember', prefix: 'lsm', label: 'List member', plural: 'List members', uniques: [['ListId', 'ContactId']],
    fields: {
      ListId: f.id(req), ContactId: f.id(req), AddedAt: f.datetime(req), RemovedAt: f.datetime(),
      Source: f.pick(['Manual', 'Import', 'Snapshot', 'Agent', 'Form']),
    },
  }),
  defineObject({
    ...ledger, name: 'SegmentMember', prefix: 'sgm', label: 'Segment member', plural: 'Segment members', // live unique in 0120_mkt_guards
    fields: { SegmentId: f.id(req), ContactId: f.id(req), EnteredAt: f.datetime(req), ExitedAt: f.datetime() },
  }),
  defineObject({
    ...ledger, name: 'Enrollment', prefix: 'enr', label: 'Enrollment', plural: 'Enrollments', // (ContactId, Kind) live unique in 0120_mkt_guards
    fields: {
      SequenceId: f.id(req), ContactId: f.id(req), Kind: f.pick(SEQUENCE_KINDS, req),
      Status: f.pick(['Active', 'Paused', 'Completed', 'Exited'], req), StepNumber: f.int(req), NextStepAt: f.datetime(),
      MailboxConnectionId: f.id(), ThreadId: f.text(), Variants: f.json(), EnrolledById: f.id(), EnrolledAt: f.datetime(req),
      ExitReason: f.pick(EXIT_REASONS), ExitedAt: f.datetime(),
    },
  }),
  defineObject({
    ...ledger, name: 'CampaignMember', prefix: 'cmm', label: 'Campaign member', plural: 'Campaign members', uniques: [['CampaignId', 'ContactId']],
    fields: {
      CampaignId: f.id(req), ContactId: f.id(req), Status: f.pick(['Targeted', 'Sent', 'Engaged', 'Responded', 'Converted'], req),
      FirstAt: f.datetime(), UpdatedAt: f.datetime(),
      Source: f.pick(['Manual', 'Send', 'Form', 'Journey', 'Import'], { help: 'How the member was added; only Manual can be removed. Null on rows before Phase 7.' }),
    },
  }),
  defineObject({
    ...ledger, name: 'SenderHealthDaily', prefix: 'shd', label: 'Sender health day', plural: 'Sender health', uniques: [['SendingDomainId', 'Day']],
    fields: {
      SendingDomainId: f.id(req), Day: f.date(req), Sent: f.int(), Delivered: f.int(), HardBounced: f.int(), SoftBounced: f.int(),
      Complained: f.int(), HumanOpened: f.int(), HumanClicked: f.int(),
    },
  }),
];
