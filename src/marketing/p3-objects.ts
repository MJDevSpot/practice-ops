/**
 * Phase 3 marketing registry entries: forms, website tracking, lead scoring, booking (contract
 * `docs/build/contract/phase-3.md`). Spread into the registry by `src/platform/objects.ts`. Every table here has a
 * frozen migration in `0130_p3_objects`; partial uniques, guards and indexes are in `0130_p3_guards`.
 *
 * Visitor-supplied text (form values, URLs, user agents, event properties) is data: length-capped, never audited,
 * never instructions. No raw IP address is stored anywhere (Ruling 2).
 */
import { defineObject, f, type ObjectDef } from '../platform/fields';

const req = { required: true } as const;
const c = { computed: true } as const;

/** WebEvent.Type values. */
export const WEB_EVENT_TYPES = ['PageView', 'FormView', 'FormSubmit', 'LinkClick', 'Download', 'EmailClick', 'Booking', 'Custom'] as const;
/** WebEvent.Source values: who recorded the event. */
export const WEB_EVENT_SOURCES = ['Script', 'Api', 'Link', 'Form', 'Email', 'Booking'] as const;
/** How a visitor was first bound to a contact. */
export const IDENTIFIED_BY = ['Form', 'EmailClick', 'Booking', 'Api'] as const;
export const SUBMISSION_STATUSES = ['Accepted', 'PendingConfirm', 'Confirmed', 'Spam', 'Rejected'] as const;
export const SPAM_REASONS = ['Honeypot', 'Turnstile', 'TooFast', 'RateLimited'] as const;
export const SCORE_DIMENSIONS = ['Fit', 'Engagement'] as const;
export const BOOKING_STATUSES = ['Held', 'Confirmed', 'Cancelled'] as const;
/**
 * Lower-case substrings that mark a user agent as a bot, crawler, monitor or scripted client. Matched against the
 * lower-cased user agent; a hit sets IsBot, and bot rows are excluded from reports, scoring and triggers.
 */
export const BOT_UA_PATTERNS = [
  'bot', 'crawler', 'spider', 'slurp', 'crawl', 'headlesschrome', 'phantomjs', 'puppeteer', 'playwright', 'selenium', 'webdriver',
  'lighthouse', 'pingdom', 'uptimerobot', 'statuscake', 'curl/', 'wget/', 'python-requests', 'python-urllib', 'go-http-client',
  'axios/', 'node-fetch', 'okhttp', 'java/', 'facebookexternalhit', 'bingpreview', 'google-inspectiontool', 'httpclient',
] as const;

const ledger = { ledger: true, read: 'marketing.view', write: null, group: 'Marketing' } as const;

export const P3_OBJECTS: ObjectDef[] = [
  defineObject({
    name: 'Form', prefix: 'frm', label: 'Form', plural: 'Forms', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.edit', uniques: [['Key']],
    fields: {
      Key: f.text({ ...c, help: '22-character public id used in form URLs and the embed snippet.' }),
      Status: f.pick(['Draft', 'Live', 'Archived'], { ...c, default: 'Draft' }),
      Fields: f.json({ ...req, help: 'FormField[]: id, type, label, maps, required, options, maxLength, hiddenSource, progressive.' }),
      SubmitLabel: f.text({ default: 'Submit' }), SuccessMessage: f.long(), RedirectUrl: f.url(),
      AllowedOrigins: f.json({ help: 'Hosts allowed to embed and submit this form, besides the links host.' }),
      SubscriptionTypeId: f.ref('SubscriptionType', { label: 'Subscription type' }),
      ConsentWording: f.long({ help: 'The exact words shown next to the consent checkbox; stored on every submission.' }),
      ConsentRequired: f.bool({ default: false }), DoubleOptIn: f.bool({ default: false }),
      ConfirmEmailId: f.ref('Email', { label: 'Confirmation email', help: 'An Operational email.' }),
      ProgressiveFields: f.bool({ default: false }),
      ListId: f.ref('List'), SequenceId: f.ref('Sequence'), CampaignId: f.ref('Campaign'),
      NotifyUserIds: f.json({ help: 'Users notified of each accepted submission.' }),
      UseTurnstile: f.bool({ default: true }), Submissions: f.int({ ...c, default: 0 }),
    },
  }),
  defineObject({
    name: 'TrackingSettings', prefix: 'trs', label: 'Tracking settings', plural: 'Tracking settings', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.configure', uniques: [['Name']],
    fields: {
      Enabled: f.bool({ default: false, help: 'Nothing is collected until this is on and the site sends consent.' }),
      AllowedHosts: f.json({ default: ['example.com', 'www.example.com'], help: 'Hosts whose pages may send events.' }),
      CookieDomain: f.text({ default: '.example.com' }),
      RetentionDays: f.int({ default: 395, help: 'Web events older than this are deleted daily.' }),
      RespectDoNotTrack: f.bool({ default: true }),
      MaxEventsPerVisitorPerMinute: f.int({ default: 60 }),
    },
  }),
  defineObject({
    name: 'TrackedLink', prefix: 'tlk', label: 'Tracked link', plural: 'Tracked links', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.edit', uniques: [['Code']],
    fields: {
      Code: f.text({ ...c, help: '8-character code in /p/l/<code>.' }), Kind: f.pick(['Link', 'File'], req),
      TargetUrl: f.url({ help: 'Kind Link: where the link goes.' }), AssetId: f.ref('MarketingAsset', { label: 'File', help: 'Kind File: the asset served.' }),
      CampaignId: f.ref('Campaign'), Utm: f.json({ help: 'utm_* parameters appended to the target.' }), Clicks: f.int({ ...c, default: 0 }),
    },
  }),
  defineObject({
    name: 'ScoringModel', prefix: 'scm', label: 'Scoring model', plural: 'Scoring models', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.configure', uniques: [['Name']],
    fields: {
      ServiceLine: f.text({ help: 'Blank: the default model.' }), IsDefault: f.bool({ default: false, help: 'Exactly one model is the default; it fills the Contact score columns.' }),
      FitCap: f.int({ default: 100 }), EngagementCap: f.int({ default: 100 }),
      Thresholds: f.json({ help: '{ label, fitMin, engagementMin }[]; the first match wins.' }),
      Status: f.pick(['Active', 'Inactive'], { default: 'Active' }),
    },
  }),
  defineObject({
    name: 'ScoreRule', prefix: 'scr', label: 'Score rule', plural: 'Score rules', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.edit',
    fields: {
      ModelId: f.ref('ScoringModel', { ...req, immutable: true, label: 'Model' }), Dimension: f.pick(SCORE_DIMENSIONS, req),
      Rule: f.json({ ...req, help: 'Fit: a segment rule on contact and account fields. Engagement: an event match.' }),
      Points: f.int({ ...req, help: 'May be negative.' }), DecayDays: f.int({ default: 0, help: '0 = never decays.' }),
      MaxPointsPer30Days: f.int(), IsActive: f.bool({ default: true }),
    },
  }),
  defineObject({
    name: 'BookingPage', prefix: 'bkp', label: 'Booking page', plural: 'Booking pages', group: 'Marketing',
    read: 'booking.manage', write: 'booking.manage', uniques: [['Slug']],
    ownerScope: { field: 'OwnerId', viewAll: 'booking.manageAll', editAll: 'booking.manageAll' },
    fields: {
      MailboxConnectionId: f.ref('MailboxConnection', { ...req, label: 'Calendar' }), Slug: f.text(req),
      DurationMinutes: f.int({ default: 30 }), BufferMinutes: f.int({ default: 0 }), MinNoticeMinutes: f.int({ default: 240 }),
      MaxDaysAhead: f.int({ default: 30 }),
      Availability: f.json({ help: '{ timeZone, windows: { day, startMinute, endMinute }[] }' }), Questions: f.json(),
      Location: f.pick(['Meet', 'Phone', 'Custom'], { default: 'Meet' }), LocationDetail: f.text(),
      ConfirmEmailId: f.ref('Email', { label: 'Confirmation email', help: 'An Operational email.' }),
      Status: f.pick(['Draft', 'Live', 'Archived'], { default: 'Draft' }), ServiceLine: f.text(),
    },
  }),

  // Ledger lane.
  defineObject({
    ...ledger, name: 'FormSubmission', prefix: 'fsb', label: 'Form submission', plural: 'Form submissions', uniques: [['DedupeKey']],
    fields: {
      FormId: f.id(req), ContactId: f.id(), VisitorId: f.text(), Values: f.json({ help: 'Sanitised, under 8 KB, values at most 2,000 characters each.' }),
      Utm: f.json(), PageUrl: f.text({ maxLength: 2048 }), Referrer: f.text({ maxLength: 2048 }),
      Channel: f.pick(['Hosted', 'Embed', 'Intake', 'LeadGen'], req), Status: f.pick(SUBMISSION_STATUSES, req), SpamReason: f.pick(SPAM_REASONS),
      ConsentGiven: f.bool(), ConsentWording: f.long(), ConsentEventId: f.id(),
      SubmittedAt: f.datetime(req), ConfirmedAt: f.datetime(), DedupeKey: f.text(req),
      ExternalId: f.text({ help: 'Phase 5: id from a trusted integration (li:<lead id>); unique when set (0150_p5_guards).' }),
    },
  }),
  defineObject({
    ...ledger, name: 'Visitor', prefix: 'vis', label: 'Visitor', plural: 'Visitors', uniques: [['VisitorId']],
    fields: {
      VisitorId: f.text({ ...req, help: 'From the script, 22 characters.' }), ContactId: f.id(), FirstSeenAt: f.datetime(req), LastSeenAt: f.datetime(),
      FirstTouch: f.json(), IdentifiedAt: f.datetime(), IdentifiedBy: f.pick(IDENTIFIED_BY),
    },
  }),
  defineObject({
    ...ledger, name: 'WebSession', prefix: 'wss', label: 'Web session', plural: 'Web sessions', uniques: [['SessionId']],
    fields: {
      SessionId: f.text(req), VisitorId: f.text(req), StartedAt: f.datetime(req), LastAt: f.datetime(req),
      ClientHash: f.text({ help: 'Daily-rotating keyed hash of IP and user agent (Ruling 2). The IP itself is never stored.' }),
      UserAgent: f.text({ maxLength: 300 }), LandingPath: f.text({ maxLength: 512 }), Referrer: f.text({ maxLength: 2048 }),
      Utm: f.json(), IsBot: f.bool(), PageViews: f.int(),
      ClickIds: f.json({ computed: true, help: 'Phase 5: ad click ids from the first event URL (ClickIds), set once per session.' }),
    },
  }),
  defineObject({
    ...ledger, name: 'WebEvent', prefix: 'wev', label: 'Web event', plural: 'Web events', uniques: [['EventKey']], // no updates: 0130_p3_guards
    fields: {
      VisitorId: f.text(), ContactId: f.id({ help: 'Set at insert only.' }), SessionId: f.text(), Type: f.pick(WEB_EVENT_TYPES, req),
      Name: f.text({ ...req, maxLength: 64, help: 'Custom events: the event name (at most 64). Other types: the Type (the column is NOT NULL like every Name).' }), Url: f.text({ maxLength: 2048 }), Path: f.text({ maxLength: 512 }),
      Referrer: f.text({ maxLength: 2048 }), Utm: f.json(), Properties: f.json({ help: 'At most 2 KB.' }), IsBot: f.bool(),
      Source: f.pick(WEB_EVENT_SOURCES, req), EventKey: f.text(req), OccurredAt: f.datetime(req), ReceivedAt: f.datetime(req),
    },
  }),
  defineObject({
    ...ledger, name: 'ScoreEvent', prefix: 'sce', label: 'Score event', plural: 'Score events', appendOnly: true, // (RuleId, SourceKey) partial unique in 0130_p3_guards
    fields: {
      ContactId: f.id(req), ModelId: f.id(req), RuleId: f.id(), Dimension: f.pick(SCORE_DIMENSIONS, req),
      Kind: f.pick(['Rule', 'Decay', 'Reset', 'Cap'], req), Points: f.int(req), Reason: f.text(), SourceKey: f.text(),
      OccurredAt: f.datetime(req), ExpiresAt: f.datetime(),
    },
  }),
  defineObject({
    ...ledger, name: 'ContactScore', prefix: 'csc', label: 'Contact score', plural: 'Contact scores', uniques: [['ContactId', 'ModelId']],
    fields: { ContactId: f.id(req), ModelId: f.id(req), Fit: f.int(), Engagement: f.int(), Label: f.text(), UpdatedAt: f.datetime(req) },
  }),
  defineObject({
    ...ledger, name: 'Booking', prefix: 'bkg', label: 'Booking', plural: 'Bookings', read: 'booking.manage', uniques: [['DedupeKey']],
    ownerScope: { field: 'OwnerId', viewAll: 'booking.manageAll' }, // (page, start) and ExternalId partial uniques in 0130_p3_guards
    fields: {
      BookingPageId: f.id(), OwnerId: f.id(req), ContactId: f.id(), Source: f.pick(['Page', 'Intake'], req), Status: f.pick(BOOKING_STATUSES, req),
      StartAt: f.datetime(req), EndAt: f.datetime(req), TimeZone: f.text(), Answers: f.json({ help: 'At most 4 KB.' }),
      CalendarEventId: f.text(), ActivityId: f.id(), ExternalId: f.text(), HeldUntil: f.datetime(), CancelledAt: f.datetime(), DedupeKey: f.text(req),
    },
  }),
];
