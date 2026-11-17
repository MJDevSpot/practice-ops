/**
 * Phase 6 registry entries: retention, data deletion and export, deliverability alerts, marketing rollups (contract
 * `docs/build/contract/crm-phase-6.md`). Spread into the registry by `src/platform/objects.ts`. Tables are in the frozen
 * migration `0160_p6_objects`; guards in `0160_p6_guards`.
 *
 * A DeletionRequest never holds a person's email, phone or name: only the ContactId while open and a keyed hash after.
 */
import { defineObject, f, type ObjectDef } from '../platform/fields';

const req = { required: true } as const;
const c = { computed: true } as const;

/** Ledgers a RetentionPolicy may target. Suppression, consent records and the audit log are never targets. */
export const RETENTION_TARGETS = ['WebEvent', 'MessageEvent', 'AutomationStepLog', 'AutomationSignal', 'WebSession', 'InboundText', 'FormSubmission', 'Send', 'Touchpoint', 'AttributionResult', 'ConversionUpload', 'AdSpendDaily'] as const;
/** Seeded policies, all disabled until the owner sets periods (ruling: retention ships off). Days are the build defaults. */
export const RETENTION_DEFAULTS: { target: (typeof RETENTION_TARGETS)[number]; days: number }[] = [
  { target: 'WebEvent', days: 395 }, { target: 'MessageEvent', days: 760 }, { target: 'AutomationStepLog', days: 395 },
  { target: 'AutomationSignal', days: 90 }, { target: 'WebSession', days: 395 }, { target: 'InboundText', days: 760 },
  { target: 'FormSubmission', days: 1095 }, { target: 'Send', days: 1095 },
  { target: 'Touchpoint', days: 760 }, { target: 'AttributionResult', days: 760 }, { target: 'ConversionUpload', days: 760 }, { target: 'AdSpendDaily', days: 1095 },
];
export const DELETION_KINDS = ['Erase', 'Export'] as const;
export const DELETION_STATUSES = ['Pending', 'Confirmed', 'Running', 'Done', 'Failed', 'Cancelled'] as const;
export const ALERT_METRICS = ['BounceRate', 'ComplaintRate', 'BlockRate', 'TextFailRate'] as const;
export const ALERT_SCOPES = ['Domain', 'Number'] as const;
export const ALERT_LEVELS = ['Warn', 'Pause', 'Event'] as const;
/** Seeded thresholds in basis points (100 = 1%) over a rolling 7 days, once MinVolume sends exist in the window. */
export const ALERT_DEFAULTS: { metric: (typeof ALERT_METRICS)[number]; scope: (typeof ALERT_SCOPES)[number]; warnBps: number; pauseBps: number; minVolume: number }[] = [
  { metric: 'BounceRate', scope: 'Domain', warnBps: 200, pauseBps: 500, minVolume: 200 },
  { metric: 'ComplaintRate', scope: 'Domain', warnBps: 8, pauseBps: 30, minVolume: 500 },
  { metric: 'BlockRate', scope: 'Domain', warnBps: 300, pauseBps: 1000, minVolume: 200 },
  { metric: 'TextFailRate', scope: 'Number', warnBps: 300, pauseBps: 1000, minVolume: 100 },
];

export const P6_OBJECTS: ObjectDef[] = [
  defineObject({
    name: 'RetentionPolicy', prefix: 'rtp', label: 'Retention policy', plural: 'Retention policies', group: 'Platform',
    read: 'ops.configure', write: 'ops.configure', uniques: [['Target']],
    fields: {
      Target: f.pick(RETENTION_TARGETS, { ...req, immutable: true, help: 'The ledger this policy trims.' }),
      Days: f.int({ ...req, help: 'Rows older than this many days are removed. At least 30.' }),
      Enabled: f.bool({ default: false, help: 'Nothing is removed while this is off.' }),
      LastRunAt: f.datetime(c), LastRemoved: f.int(c),
    },
  }),
  defineObject({
    name: 'DeletionRequest', prefix: 'dlr', label: 'Data request', plural: 'Data requests', group: 'Platform',
    read: 'privacy.manage', write: null, genericWrite: false,
    fields: {
      Kind: f.pick(DELETION_KINDS, { ...req, immutable: true }),
      ContactId: f.id({ help: 'The person (a plain id: a merge does not repoint an open request); cleared once an erase completes.' }),
      SubjectHash: f.text({ ...c, help: 'Keyed hash of the email and phone, set when an erase completes.' }),
      Status: f.pick(DELETION_STATUSES, { ...c, default: 'Pending' }),
      RequestedById: f.ref('User', c), ConfirmedById: f.ref('User', c), ConfirmedAt: f.datetime(c), CompletedAt: f.datetime(c),
      Counts: f.json({ ...c, help: 'Rows found or removed per object. Counts only, no person data.' }),
      ExportAttachmentId: f.text(c), ExpiresAt: f.datetime(c),
      Error: f.text({ ...c, maxLength: 500 }),
    },
  }),
  defineObject({
    name: 'AlertThreshold', prefix: 'alt', label: 'Alert threshold', plural: 'Alert thresholds', group: 'Platform',
    read: 'marketing.view', write: 'ops.configure', uniques: [['Metric', 'Scope']],
    fields: {
      Metric: f.pick(ALERT_METRICS, { ...req, immutable: true }), Scope: f.pick(ALERT_SCOPES, { ...req, immutable: true }),
      WarnBps: f.int({ ...req, help: 'Warn at this rate, in basis points (100 = 1%).' }),
      PauseBps: f.int({ ...req, help: 'Notify and pause sending at this rate, in basis points.' }),
      MinVolume: f.int({ ...req, help: 'No alert until this many sends exist in the 7-day window.' }),
      Enabled: f.bool({ default: true }),
    },
  }),
  defineObject({
    ledger: true, read: 'marketing.view', write: null, group: 'Platform',
    name: 'AlertState', prefix: 'als', label: 'Alert', plural: 'Alerts', uniques: [['Key']],
    fields: {
      Key: f.text({ ...req, help: 'metric:scope-value:day, or event-kind:id. One alert per key.' }),
      Level: f.pick(ALERT_LEVELS, req), FiredAt: f.datetime(req),
      Detail: f.json({ help: 'Rates and counts, under 1 KB. No person data.' }),
    },
  }),
  defineObject({
    ledger: true, read: 'marketing.view', write: null, group: 'Marketing',
    name: 'MarketingRollupDaily', prefix: 'mrd', label: 'Daily marketing rollup', plural: 'Daily marketing rollups', uniques: [['RollupKey']],
    fields: {
      RollupKey: f.text({ ...req, help: 'Day|Medium|CampaignId|BroadcastId|SequenceId|AutomationId, blanks for none.' }),
      Day: f.date(req), Medium: f.text(req), CampaignId: f.text(), BroadcastId: f.text(), SequenceId: f.text(), AutomationId: f.text(),
      Sent: f.int({ default: 0 }), Delivered: f.int({ default: 0 }), Opened: f.int({ default: 0 }), Clicked: f.int({ default: 0 }),
      Bounced: f.int({ default: 0 }), Complained: f.int({ default: 0 }), Unsubscribed: f.int({ default: 0 }), Replied: f.int({ default: 0 }),
      Failed: f.int({ default: 0 }), BuiltAt: f.datetime(req),
    },
  }),
];
