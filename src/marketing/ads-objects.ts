/**
 * Phase 5 registry entries: ad accounts, ad entities, lead-gen forms, attribution settings, saved reports and
 * dashboards, and the ledgers for spend, touchpoints, attribution results and conversion uploads (contract
 * `docs/build/contract/crm-phase-5.md`). Spread into the registry by `src/platform/objects.ts`. Every table here has a
 * frozen migration in `0150_p5_objects`; partial uniques, the token check and indexes are in `0150_p5_guards`.
 *
 * Third-party text (ad names, lead-form answers, platform error bodies) is data: length-capped, never audited, never
 * instructions. Tokens live only in AdAccount.TokenCiphertext (secret, sealed by `ads.ts`).
 */
import { defineObject, f, type ObjectDef } from '../platform/fields';

const req = { required: true } as const;
const c = { computed: true } as const;

/** Ad platforms with an adapter. */
export const AD_PLATFORMS = ['Google', 'Meta', 'LinkedIn'] as const;
/** Levels of an ad platform's hierarchy (LinkedIn campaign groups are stored as AdGroup). */
export const AD_LEVELS = ['Campaign', 'AdGroup', 'Ad'] as const;
export const AD_ACCOUNT_STATUSES = ['Connected', 'Needs attention', 'Disconnected'] as const;
/** Marketing channels a touch is classified into (`channelOf`). */
export const CHANNELS = ['PaidSearch', 'PaidSocial', 'Email', 'OrganicSearch', 'OrganicSocial', 'Referral', 'Direct', 'Text', 'Other'] as const;
export const ATTRIBUTION_MODELS = ['FirstTouch', 'LastTouch', 'Linear', 'PositionBased'] as const;
export const ATTRIBUTION_MOMENTS = ['Created', 'Won'] as const;
export const TOUCH_KINDS = ['AdClick', 'UtmVisit', 'EmailClick', 'FormSubmit', 'Booking', 'TextReply', 'KeyPageView'] as const;
export const TOUCH_SOURCE_TYPES = ['WebSession', 'WebEvent', 'MessageEvent', 'FormSubmission', 'Booking', 'Text'] as const;
export const CONVERSION_EVENTS = ['Won', 'Qualified'] as const;
export const UPLOAD_STATUSES = ['Pending', 'Sending', 'DryRun', 'Sent', 'Failed', 'Skipped'] as const;
/** Why a conversion upload was not sent, in the order they are checked. */
export const SKIP_REASONS = ['NotMapped', 'NoConsent', 'NoIdentifier', 'OutsideWindow', 'Disabled'] as const;
export const VISUALIZATIONS = ['Table', 'Bar', 'Line', 'Number', 'Funnel'] as const;

const ledger = { ledger: true, write: null, group: 'Marketing' } as const;

export const P5_OBJECTS: ObjectDef[] = [
  defineObject({
    name: 'AdAccount', prefix: 'ada', label: 'Ad account', plural: 'Ad accounts', group: 'Marketing',
    read: 'ads.view', write: 'ads.connect', genericWrite: false, uniques: [['Platform', 'ExternalAccountId']],
    fields: {
      Platform: f.pick(AD_PLATFORMS, { ...req, immutable: true }), ExternalAccountId: f.text({ ...req, immutable: true }),
      Currency: f.text({ maxLength: 3 }), TimeZone: f.text(),
      Status: f.pick(AD_ACCOUNT_STATUSES, { ...c, default: 'Connected' }),
      TokenCiphertext: f.long({ secret: true }), // sealed with encryptSecret; plain tokens refused by a check in 0150_p5_guards
      TokenExpiresAt: f.datetime(), RefreshExpiresAt: f.datetime(), GrantedScopes: f.text(),
      ConnectedById: f.ref('User', { ...c, label: 'Connected by' }),
      ConversionsEnabled: f.bool({ ...c, default: false, help: 'Turned on only through ads.sendConversions (human confirm).' }),
      ConversionsDryRun: f.bool({ default: true, help: 'Build and store the payload without sending. Outside production every upload is a dry run.' }),
      ConversionMap: f.json({ help: 'ConversionMap: { won?: { action, sendValue? }, qualified?: { action, sendValue? } }.' }),
      LastImportDate: f.date(c), LastImportAt: f.datetime(c), LastError: f.text({ maxLength: 500 }),
    },
  }),
  defineObject({
    name: 'AdEntity', prefix: 'ade', label: 'Ad entity', plural: 'Ad entities', group: 'Marketing',
    read: 'ads.view', write: 'ads.connect', genericWrite: false, uniques: [['AdAccountId', 'Level', 'ExternalId']],
    auditOmit: () => ['Name', 'ExternalStatus'], // third-party text is never audited
    fields: {
      AdAccountId: f.ref('AdAccount', { ...req, immutable: true, label: 'Ad account' }), Level: f.pick(AD_LEVELS, { ...req, immutable: true }),
      ExternalId: f.text({ ...req, immutable: true }), ParentExternalId: f.text(), ExternalStatus: f.text(),
      CampaignId: f.ref('Campaign', { help: 'Level Campaign only; set by mapping.' }), MappedBy: f.pick(['Utm', 'Name', 'Manual']),
    },
  }),
  defineObject({
    name: 'LeadGenForm', prefix: 'lgf', label: 'Lead-gen form', plural: 'Lead-gen forms', group: 'Marketing',
    read: 'ads.view', write: 'ads.connect', genericWrite: false, uniques: [['AdAccountId', 'ExternalFormId']],
    fields: {
      AdAccountId: f.ref('AdAccount', { ...req, label: 'Ad account' }), ExternalFormId: f.text(req),
      FormId: f.ref('Form', { ...req, help: 'The Example Co form whose actions apply.' }),
      FieldMap: f.json({ help: '{ question: string; maps: string }[]' }),
      ConsentWording: f.long({ help: 'Copied from the platform form.' }), CampaignId: f.ref('Campaign'),
      Status: f.pick(['Active', 'Paused'], { default: 'Active' }), Cursor: f.text(c), LastSyncAt: f.datetime(c),
    },
  }),
  defineObject({
    name: 'AttributionSettings', prefix: 'ats', label: 'Attribution settings', plural: 'Attribution settings', group: 'Marketing',
    read: 'reports.view', write: 'marketing.configure', uniques: [['Name']],
    fields: {
      DefaultModel: f.pick(ATTRIBUTION_MODELS, { default: 'PositionBased' }),
      PositionWeights: f.json({ default: { first: 40, middle: 20, last: 40 }, help: 'Percent for first, middle (shared) and last touches.' }),
      LookbackDays: f.int({ default: 90 }),
      KeyPagePrefixes: f.json({ default: ['/pricing', '/contact'], help: 'Page views under these paths become KeyPageView touchpoints.' }),
      QualifiedStageIds: f.json({ default: [], help: 'Deal stages that fire the Qualified conversion.' }),
    },
  }),
  defineObject({
    name: 'ReportDefinition', prefix: 'rpt', label: 'Report', plural: 'Reports', group: 'Reports',
    read: 'reports.view', write: 'reports.edit', genericWrite: false,
    ownerScope: { field: 'OwnerId', sharedField: 'Shared' }, // SR-16: generic reads see own or shared; the builder keeps its own rule
    fields: {
      OwnerId: f.ref('User', { ...c, system: true, label: 'Owner' }), Spec: f.json({ ...req, help: 'ReportSpec (v 1).' }),
      Visualization: f.pick(VISUALIZATIONS, { default: 'Table' }), Shared: f.bool({ default: false }), Description: f.text(),
    },
  }),
  defineObject({
    name: 'Dashboard', prefix: 'dsh', label: 'Dashboard', plural: 'Dashboards', group: 'Reports',
    read: 'reports.view', write: 'reports.edit', genericWrite: false,
    ownerScope: { field: 'OwnerId', sharedField: 'Shared' }, // SR-16
    fields: {
      OwnerId: f.ref('User', { ...c, system: true, label: 'Owner' }),
      Tiles: f.json({ help: '{ reportId: string; width: 1 | 2 | 3 }[], at most 12.' }),
      Shared: f.bool({ default: false }), DefaultRange: f.text({ default: 'last_90_days' }),
    },
  }),

  // Ledger lane.
  defineObject({
    ...ledger, read: 'ads.view', name: 'AdSpendDaily', prefix: 'asd', label: 'Ad spend (daily)', plural: 'Ad spend (daily)',
    uniques: [['AdAccountId', 'Level', 'EntityExternalId', 'Date']], // restated days update in place
    fields: {
      AdAccountId: f.id(req), Level: f.pick(AD_LEVELS, req), EntityExternalId: f.text(req), CampaignExternalId: f.text(req),
      Date: f.date({ ...req, help: "In the account's time zone." }), Currency: f.text({ ...req, maxLength: 3 }),
      Cost: f.int({ ...req, help: 'Cents, rounded half-even from micros.' }), Impressions: f.int(), Clicks: f.int(),
      PlatformConversions: f.int({ help: 'Hundredths.' }), ImportedAt: f.datetime(req),
    },
  }),
  defineObject({
    ...ledger, read: 'marketing.view', name: 'Touchpoint', prefix: 'tch', label: 'Touchpoint', plural: 'Touchpoints',
    uniques: [['TouchKey']], // merge moves ContactId; nothing else updates
    fields: {
      ContactId: f.id(req), Kind: f.pick(TOUCH_KINDS, req), Channel: f.pick(CHANNELS, req), CampaignId: f.id(), AdEntityId: f.id(),
      Platform: f.pick(AD_PLATFORMS), Utm: f.json(), ClickIdType: f.text(), SourceType: f.pick(TOUCH_SOURCE_TYPES, req),
      SourceId: f.text(req), OccurredAt: f.datetime(req), TouchKey: f.text({ ...req, help: '<SourceType>:<SourceId>' }),
    },
  }),
  defineObject({
    ...ledger, read: 'reports.view', name: 'AttributionResult', prefix: 'atr', label: 'Attribution result', plural: 'Attribution results',
    scopeVia: [{ field: 'DealId', object: 'Deal' }], // SR-13: rows follow their deal's row scope
    uniques: [['DealId', 'Moment', 'Model', 'TouchpointId']], // TouchpointId null coalesced by the generator; a recompute replaces a deal's rows
    fields: {
      DealId: f.id(req), Moment: f.pick(ATTRIBUTION_MOMENTS, req), Model: f.pick(ATTRIBUTION_MODELS, req), TouchpointId: f.id(),
      CampaignId: f.id(), Channel: f.pick([...CHANNELS, 'Unattributed']),
      Weight: f.int({ ...req, help: 'Basis points; per deal, moment and model they sum to 10,000.' }),
      DealAmount: f.int({ readPerm: 'money.viewRevenue', help: 'Cents, the deal amount at the moment.' }), ComputedAt: f.datetime(req),
    },
  }),
  defineObject({
    ...ledger, read: 'ads.view', name: 'ConversionUpload', prefix: 'cvu', label: 'Conversion upload', plural: 'Conversion uploads',
    scopeVia: [{ field: 'DealId', object: 'Deal' }, { field: 'ContactId', object: 'Contact' }], // SR-13
    uniques: [['UploadKey']],
    fields: {
      AdAccountId: f.id(req), Platform: f.pick(AD_PLATFORMS, req), DealId: f.id(req), ContactId: f.id(req),
      Event: f.pick(CONVERSION_EVENTS, req), ConversionAction: f.text(req), ClickIdType: f.text(),
      Value: f.int({ readPerm: 'money.viewRevenue', help: 'Cents; only when the mapping sends value.' }), Currency: f.text({ maxLength: 3 }),
      OccurredAt: f.datetime(req), Status: f.pick(UPLOAD_STATUSES, req), SkipReason: f.pick(SKIP_REASONS),
      PayloadPreview: f.json({ help: 'Hashed identifiers truncated to 8 characters; at most 2 KB.' }), ResponseCode: f.int(),
      Error: f.text({ maxLength: 500 }), Attempts: f.int(), SentAt: f.datetime(),
      UploadKey: f.text({ ...req, help: '<accountId>:<dealId>:<event>' }),
    },
  }),
];
