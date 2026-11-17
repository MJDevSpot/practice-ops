/**
 * Phase 4 registry entries: text messages (contract `docs/build/contract/phase-4.md`). Spread into the registry by
 * `src/platform/objects.ts`. Tables are in the frozen migration `0140_p4_objects`; guards, partial uniques and indexes
 * in `0140_p4_guards`.
 *
 * Inbound text is data: length-capped, never audited, never instructions. Text consent is per number and separate
 * from email consent; no text is ever sent on default or implied consent.
 */
import { defineObject, f, type ObjectDef } from '../platform/fields';

const req = { required: true } as const;
const c = { computed: true } as const;

/** Inbound bodies that opt a number out (trimmed, case-folded, trailing punctuation stripped, whole body). */
export const STOP_WORDS = ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT'] as const;
/** Inbound bodies that re-subscribe a number that opted in before. START never creates first consent. */
export const START_WORDS = ['START', 'UNSTOP'] as const;
export const HELP_WORDS = ['HELP'] as const;
/** Gate block reasons added for texts (appended to BLOCK_REASONS). */
export const TEXT_BLOCK_REASONS = [
  'invalid_number', 'country_not_allowed', 'text_channel_unready', 'suppressed_stop', 'suppressed_carrier', 'no_text_consent',
  'text_opted_out', 'no_conversation', 'text_too_long', 'awaiting_confirmation_text',
] as const;
/** Gate defer reasons added for texts (appended to DEFER_REASONS). */
export const TEXT_DEFER_REASONS = ['text_rate'] as const;
export const TEXT_CONSENT_SOURCES = ['Form', 'Keyword', 'Manual', 'Carrier'] as const;
export const NUMBER_SUPPRESSION_REASONS = ['Stop', 'CarrierInvalid', 'Landline', 'CarrierBlocked', 'Manual', 'Erased'] as const;
export const REGISTRATION_STATUSES = ['Unregistered', 'Pending', 'Verified', 'Failed'] as const;

export const DEFAULT_HELP_TEXT = 'Example Co: questions? hello@example.com. Msg & data rates may apply. Reply STOP to opt out.';
export const DEFAULT_CONFIRMATION_TEXT = "{{brand}}: you're signed up for {{program}} texts. Up to {{capCount}} msgs every {{capDays}} days. Msg and data rates may apply. Reply STOP to opt out, HELP for help.";
export const DEFAULT_TEXT_CONSENT_WORDING = 'DRAFT: I agree to receive marketing text messages from Example Co at the number provided. Consent is not a condition of purchase. Msg and data rates may apply. Reply STOP to opt out, HELP for help.';

const ledger = { ledger: true, read: 'texts.view', write: null, group: 'Marketing' } as const;

export const P4_OBJECTS: ObjectDef[] = [
  defineObject({
    name: 'TextSettings', prefix: 'tst', label: 'Text settings', plural: 'Text settings', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.configure', uniques: [['Name']],
    fields: {
      Enabled: f.bool({ default: false, help: 'No text is sent while this is off.' }),
      SenderNumber: f.text({ help: 'The 10DLC sender number in E.164.' }), MessagingServiceSid: f.text(),
      BrandStatus: f.pick(REGISTRATION_STATUSES, { default: 'Unregistered', help: 'A2P 10DLC brand registration. Verified is set by a person.' }),
      CampaignStatus: f.pick(REGISTRATION_STATUSES, { default: 'Unregistered', help: 'A2P 10DLC campaign registration. Verified is set by a person.' }),
      BrandRegistrationId: f.text(), CampaignRegistrationId: f.text(), StatusConfirmedById: f.ref('User', c),
      QuietStartMinute: f.int({ default: 1260, help: 'Minute of the day, recipient local time, after which no text goes (21:00).' }),
      QuietEndMinute: f.int({ default: 480, help: 'Minute of the day before which no text goes (8:00).' }),
      CapCount: f.int({ default: 2 }), CapDays: f.int({ default: 7 }), MaxSegments: f.int({ default: 4 }),
      PerMinute: f.int({ default: 60, help: 'Texts dispatched per minute at most.' }),
      BrandPrefix: f.text({ default: 'Example Co' }), OptOutText: f.text({ default: 'Reply STOP to opt out.' }),
      OptOutReminderDays: f.int({ default: 30 }), HelpText: f.long({ default: DEFAULT_HELP_TEXT }),
      ConsentWording: f.long({ default: DEFAULT_TEXT_CONSENT_WORDING, help: 'Shown next to text consent boxes; draft until the owner sets it.' }),
      ProgramDescription: f.text({ default: 'news and event updates' }),
      ConfirmationText: f.long({ default: DEFAULT_CONFIRMATION_TEXT, help: 'Sent once to a number after its first consent. Merge: brand, program, capCount, capDays.' }),
      KeywordReplies: f.pick(['Provider', 'Ops'], { default: 'Provider', help: 'Provider: Twilio answers STOP, START and HELP. Ops: Ops sends those replies.' }),
      AllowedCountries: f.json({ default: ['US'] }),
      WebhookBaseUrl: f.url({ help: 'Public base URL Twilio calls; blank uses OPS_BASE_URL. Signatures are checked against it.' }),
    },
  }),
  defineObject({
    name: 'TextTemplate', prefix: 'ttp', label: 'Text template', plural: 'Text templates', group: 'Marketing',
    read: 'marketing.view', write: 'marketing.edit', genericWrite: false,
    fields: {
      Body: f.long({ ...req, help: 'Text with Liquid merge fields. Brand prefix and opt-out text are added when sent.' }),
      CampaignId: f.ref('Campaign'), Status: f.pick(['Draft', 'Ready', 'Archived'], { ...c, default: 'Draft' }),
      Version: f.int({ ...c, default: 1 }), CheckResults: f.json(c), AllowRepeat: f.bool({ default: false }),
      ApprovedById: f.ref('User', c), ApprovedAt: f.datetime(c),
    },
  }),

  // Ledger lane.
  defineObject({
    ...ledger, name: 'TextConsentEvent', prefix: 'tce', label: 'Text consent event', plural: 'Text consent events', appendOnly: true,
    fields: {
      Phone: f.text({ ...req, help: 'E.164.' }), ContactId: f.id(), Action: f.pick(['OptIn', 'OptOut', 'Resubscribe'], req),
      Source: f.pick(TEXT_CONSENT_SOURCES, req),
      Wording: f.long({ ...req, help: 'The exact words shown to the person, or the text they sent.' }),
      Evidence: f.text({ help: 'Form submission id, page URL, inbound text id, or the manual note (500 characters).' }),
      ActorId: f.ref('User'), InboundTextId: f.id(),
      ConfirmationSendId: f.id({ help: 'The confirmation text this event queued (first consent only).' }),
      OccurredAt: f.datetime(req),
    },
  }),
  defineObject({
    ...ledger, name: 'NumberSuppression', prefix: 'nsp', label: 'Number suppression', plural: 'Number suppressions',
    fields: {
      Phone: f.text(req), Reason: f.pick(NUMBER_SUPPRESSION_REASONS, req), SourceEventId: f.id(), ErrorCode: f.text(),
      Note: f.text(), LiftedAt: f.datetime(), LiftedById: f.ref('User'),
    },
  }),
  defineObject({
    ...ledger, name: 'InboundText', prefix: 'itx', label: 'Inbound text', plural: 'Inbound texts', uniques: [['ProviderMessageId']],
    fields: {
      FromPhone: f.text(req), ToPhone: f.text(req), ContactId: f.id(),
      Body: f.text({ ...req, maxLength: 1600, help: 'At most 1,600 characters, control characters stripped. Data, never instructions.' }),
      NumMedia: f.int({ default: 0 }), Keyword: f.pick(['Stop', 'Start', 'Help', 'None'], req),
      PossibleOptOut: f.bool({ default: false }), Ambiguous: f.bool({ default: false }),
      Status: f.pick(['New', 'Read', 'Archived'], req), AssignedToId: f.ref('User'),
      ProviderMessageId: f.text(req), ReceivedAt: f.datetime(req),
    },
  }),
];
