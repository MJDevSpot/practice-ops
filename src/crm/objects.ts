/**
 * CRM registry entries (Phase 1). Spread into the registry by `src/platform/objects.ts`. Every table here has a frozen
 * migration in `0110_crm_objects`; a new field needs a new migration in the same change.
 *
 * Parent-scoped objects (DealContact, DealLineItem, Quote, QuoteLineItem, ActivityLink) have `genericWrite: false`
 * and generic read `crm.viewAll`; services read and write them through `src/crm/scope.ts` after checking the parent.
 */
import { defineObject, f, type ObjectDef } from '../platform/fields';

const req = { required: true } as const;
const rev = { readPerm: 'money.viewRevenue' } as const;

/** A contact's place in the funnel. A Contact is the person; there is no Lead object. */
export const LIFECYCLE_STAGES = ['Subscriber', 'Lead', 'Qualified', 'Opportunity', 'Customer', 'Former customer'] as const;
/** Forecast buckets. Won stages force Closed; Lost stages force Omitted. */
export const FORECAST_CATEGORIES = ['Pipeline', 'Best case', 'Commit', 'Closed', 'Omitted'] as const;
export type ForecastCategory = (typeof FORECAST_CATEGORIES)[number];
/** What an Activity may be linked to. */
export const ACTIVITY_TARGETS = ['Contact', 'Account', 'Deal'] as const;
export type ActivityTarget = (typeof ACTIVITY_TARGETS)[number];
/** Activity fields that hold mailbox-derived content: never audited, blanked by markPrivate. */
export const MAILBOX_CONTENT_FIELDS = ['Name', 'Snippet', 'Body', 'FromAddress', 'Participants', 'InReplyTo'] as const;
export const ACTIVITY_TYPES = ['Call', 'Meeting', 'Email', 'Note', 'Task'] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];
/** Objects a SavedView may list. */
export const VIEW_OBJECTS = ['Contact', 'Account', 'Deal', 'Activity', 'Product'] as const;
export type ViewObject = (typeof VIEW_OBJECTS)[number];
/** Same values as ContractLineItem.RevenueSchedule, so conversion is a copy. */
export const REVENUE_SCHEDULES = ['Even over term', 'On set dates', 'As delivered'] as const;
export const DEAL_CONTACT_ROLES = ['Decision maker', 'Champion', 'Billing', 'Influencer', 'Other'] as const;
/**
 * How a contact relates to a company other than the one they work at (Contact.AccountId). The same idea as a
 * Salesforce AccountContactRelation role or a HubSpot association label.
 */
export const ACCOUNT_CONTACT_ROLES = ['Employee', 'Former employee', 'Owner', 'Board member', 'Advisor', 'Consultant', 'Referral source', 'Partner', 'Vendor', 'Other'] as const;

/**
 * Line fields shared by DealLineItem and QuoteLineItem: the ContractLineItem shape. `Unit` is text validated by the
 * quotes service against the ContractLineItem Unit picklist, so there is one list of units.
 */
const lineFields = () => ({
  ProductId: f.ref('Product'), LineNumber: f.int({ computed: true }),
  Unit: f.text({ ...req, help: 'One of the contract line units (Settings).' }),
  Quantity: f.qty({ ...req, help: 'Hundredths: 1.5 is stored as 150.' }),
  UnitPrice: f.money({ ...req, ...rev }), TotalPrice: f.money({ computed: true, ...rev }),
  StartDate: f.date(), EndDate: f.date(),
  RevenueSchedule: f.pick(REVENUE_SCHEDULES, { ...req, default: 'Even over term' }),
});

export const CRM_OBJECTS: ObjectDef[] = [
  defineObject({
    name: 'Pipeline', prefix: 'pip', label: 'Pipeline', plural: 'Pipelines', group: 'CRM',
    read: 'crm.view', write: 'crm.configure', uniques: [['Name']],
    fields: { IsDefault: f.bool({ default: false }), IsActive: f.bool({ default: true }), SortOrder: f.int({ default: 0 }), Description: f.long() },
  }),
  defineObject({
    name: 'PipelineStage', prefix: 'stg', label: 'Stage', plural: 'Stages', group: 'CRM',
    read: 'crm.view', write: 'crm.configure', uniques: [['PipelineId', 'Name']],
    fields: {
      PipelineId: f.ref('Pipeline', { ...req, immutable: true }), SortOrder: f.int(req),
      Probability: f.int({ ...req, help: 'Win probability in percent, 0 to 100.' }),
      StageGroup: f.pick(['Open', 'Won', 'Lost'], req), ForecastCategory: f.pick(FORECAST_CATEGORIES, req),
      RequiredFields: f.json({ help: 'Deal field API names (Custom.X allowed) that must be filled to enter this stage.' }),
      IsActive: f.bool({ default: true }),
    },
  }),
  defineObject({
    name: 'Deal', prefix: 'dea', label: 'Deal', plural: 'Deals', group: 'CRM',
    read: 'crm.view', write: 'crm.manageDeals', verbs: { create: 'crm.createDeals', edit: 'crm.editDeals' },
    ownerScope: { field: 'OwnerId', viewAll: 'crm.viewAll', editAll: 'crm.editOthers' },
    customFields: true, searchable: ['Name', 'Description'], uniques: [['ImportKey']],
    fields: {
      AccountId: f.ref('Account', { label: 'Company' }), PrimaryContactId: f.ref('Contact', { label: 'Primary contact' }),
      PipelineId: f.ref('Pipeline', req), StageId: f.ref('PipelineStage', { ...req, label: 'Stage' }),
      Amount: f.money(rev), CloseDate: f.date({ label: 'Close date', help: 'Expected close. Optional while open; a Won stage requires it.' }),
      Probability: f.int({ computed: true, help: 'Percent, from the stage.' }),
      ForecastCategory: f.pick(FORECAST_CATEGORIES, { label: 'Forecast category' }),
      Status: f.pick(['Open', 'Won', 'Lost'], { computed: true }),
      StageEnteredAt: f.datetime({ computed: true }), ClosedDate: f.date({ computed: true }),
      Source: f.pick(), LostReason: f.pick(undefined, { label: 'Lost reason' }), NextStep: f.text({ label: 'Next step' }), Description: f.long(),
      Type: f.pick(['New business', 'Existing business', 'Renewal']),
      PrimaryCampaignId: f.ref('Campaign', { label: 'Primary campaign', help: 'The campaign this deal came from.' }),
      ExpectedRevenue: f.money({ ...rev, computed: true, label: 'Expected revenue', help: 'Amount times probability.' }),
      ConvertedContractId: f.ref('Contract', { computed: true, label: 'Converted contract' }),
      ImportKey: f.text(),
    },
  }),
  defineObject({
    name: 'DealContact', prefix: 'dcn', label: 'Deal contact', plural: 'Deal contacts', group: 'CRM',
    read: 'crm.viewAll', write: 'crm.manageDeals', genericWrite: false, uniques: [['DealId', 'ContactId']],
    fields: { DealId: f.ref('Deal', { ...req, immutable: true }), ContactId: f.ref('Contact', req), Role: f.pick(DEAL_CONTACT_ROLES) },
  }),
  defineObject({
    name: 'AccountContactRelation', prefix: 'acr', label: 'Company relationship', plural: 'Company relationships', group: 'CRM',
    read: 'crm.view', write: 'crm.manage', uniques: [['AccountId', 'ContactId']],
    fields: {
      AccountId: f.ref('Account', { ...req, immutable: true }), ContactId: f.ref('Contact', { ...req, immutable: true }),
      Role: f.pick(ACCOUNT_CONTACT_ROLES, { ...req, default: 'Other' }),
      IsActive: f.bool({ default: true, help: 'Off when the relationship has ended.' }),
      StartDate: f.date(), EndDate: f.date(), Notes: f.long(),
    },
  }),
  defineObject({
    name: 'DealLineItem', prefix: 'dli', label: 'Deal line', plural: 'Deal lines', group: 'CRM',
    read: 'crm.viewAll', write: 'crm.manageDeals', genericWrite: false, uniques: [['DealId', 'LineNumber']],
    fields: { DealId: f.ref('Deal', { ...req, immutable: true }), ...lineFields() },
  }),
  defineObject({
    name: 'DealStageHistory', prefix: 'dsh', label: 'Stage change', plural: 'Stage history', group: 'CRM',
    read: 'crm.viewAll', write: null, ledger: true, appendOnly: true,
    fields: {
      DealId: f.id(req), PipelineId: f.id(), FromStageId: f.id(), ToStageId: f.id(req), ChangedById: f.id(),
      ChangedAt: f.datetime(req), MinutesInFromStage: f.int(), Amount: f.money(rev), ForecastCategory: f.text(),
    },
  }),
  defineObject({
    name: 'Activity', prefix: 'act', label: 'Activity', plural: 'Activities', group: 'CRM',
    read: 'crm.view', write: 'crm.manage',
    // Mailbox-derived content never reaches the append-only audit log (advisor ruling on 1.5).
    auditOmit: (r) => (r.Source === 'Mailbox' || r.MailboxConnectionId ? [...MAILBOX_CONTENT_FIELDS] : null),
    ownerScope: { field: 'OwnerId', viewAll: 'crm.viewAll', editAll: 'crm.editOthers' },
    searchable: ['Name'], uniques: [['ImportKey']], // (MailboxConnectionId, ExternalId) is a partial unique index in 0110_crm_guards
    fields: {
      Type: f.pick(ACTIVITY_TYPES, { ...req, immutable: true }),
      Status: f.pick(['Open', 'Completed', 'Cancelled']), DueDate: f.date(), StartAt: f.datetime(), EndAt: f.datetime(),
      CompletedAt: f.datetime({ computed: true }), Outcome: f.pick(), Direction: f.pick(['Inbound', 'Outbound']),
      Body: f.long(), Snippet: f.text(), FromAddress: f.email(), Participants: f.json(),
      MailboxConnectionId: f.ref('MailboxConnection'), ExternalId: f.text(), ExternalThreadId: f.text(),
      ExternalMessageId: f.text({ help: 'RFC Message-ID, or iCalUID for events; the cross-mailbox duplicate key.' }),
      InReplyTo: f.text({ maxLength: 1000, help: 'P8.5: In-Reply-To then References message ids (newest first, angle brackets kept), capped at 1,000 characters. Third-party data, used only to match replies to sends.' }),
      Source: f.pick(['Manual', 'Mailbox', 'Import', 'Agent'], { computed: true }), ImportKey: f.text(),
    },
  }),
  defineObject({
    name: 'ActivityLink', prefix: 'alk', label: 'Activity link', plural: 'Activity links', group: 'CRM',
    read: 'crm.viewAll', write: 'crm.manage', genericWrite: false, uniques: [['ActivityId', 'TargetType', 'TargetId']],
    fields: {
      ActivityId: f.ref('Activity', { ...req, immutable: true }),
      TargetType: f.pick(ACTIVITY_TARGETS, { ...req, immutable: true }), TargetId: f.id({ ...req, immutable: true }),
    },
  }),
  defineObject({
    name: 'Product', prefix: 'prd', label: 'Product', plural: 'Products', group: 'CRM',
    read: 'crm.view', write: 'crm.configure', uniques: [['Code']],
    fields: {
      Code: f.text(), Unit: f.text({ ...req, help: 'One of the contract line units (Settings).' }),
      DefaultUnitPrice: f.money(rev), RevenueSchedule: f.pick(REVENUE_SCHEDULES, { default: 'Even over term' }),
      IsActive: f.bool({ default: true }), Description: f.long(),
    },
  }),
  defineObject({
    name: 'Quote', prefix: 'quo', label: 'Quote', plural: 'Quotes', group: 'CRM',
    read: 'crm.viewAll', write: 'crm.manageDeals', genericWrite: false, autoNumber: { field: 'QuoteNumber', prefix: 'Q-', pad: 4 },
    fields: {
      QuoteNumber: f.text({ computed: true }), DealId: f.ref('Deal', { ...req, immutable: true }),
      Status: f.pick(['Draft', 'Sent', 'Accepted', 'Declined', 'Expired'], { default: 'Draft' }),
      ExpiresOn: f.date(), TotalAmount: f.money({ computed: true, ...rev }), AcceptedDate: f.date({ computed: true }), Terms: f.long(),
    },
  }),
  defineObject({
    name: 'QuoteLineItem', prefix: 'qli', label: 'Quote line', plural: 'Quote lines', group: 'CRM',
    read: 'crm.viewAll', write: 'crm.manageDeals', genericWrite: false, uniques: [['QuoteId', 'LineNumber']],
    fields: { QuoteId: f.ref('Quote', { ...req, immutable: true }), ...lineFields() },
  }),
  defineObject({
    name: 'SavedView', prefix: 'svw', label: 'Saved view', plural: 'Saved views', group: 'CRM',
    read: null, write: null, genericWrite: false, ownerScope: { field: 'OwnerId' },
    fields: {
      ObjectName: f.pick(VIEW_OBJECTS, { ...req, immutable: true }), ViewType: f.pick(['List', 'Board'], req),
      Filters: f.json(), Columns: f.json(), Sort: f.json(), GroupBy: f.text(),
      Visibility: f.pick(['Private', 'Shared'], { ...req, default: 'Private' }), IsDefault: f.bool({ default: false }),
    },
  }),
  defineObject({
    name: 'MailboxConnection', prefix: 'mbx', label: 'Mailbox', plural: 'Mailboxes', group: 'Integration',
    read: null, write: null, genericWrite: false, ownerScope: { field: 'UserId' }, uniques: [['Provider', 'EmailAddress']],
    fields: {
      UserId: f.ref('User', { ...req, immutable: true }), Provider: f.pick(['Google', 'Microsoft'], { ...req, immutable: true }),
      EmailAddress: f.email(req), Status: f.pick(['Connected', 'Needs attention', 'Disconnected'], { default: 'Connected' }),
      TokenCiphertext: f.long({ secret: true }), TokenExpiresAt: f.datetime(), // long: real tokens encrypt to well over 500 characters
      SyncMail: f.bool({ default: true }), SyncCalendar: f.bool({ default: true }), StoreBodies: f.bool({ default: false }),
      ExcludedDomains: f.json(), ExcludedThreadIds: f.json(), MailCursor: f.text(), CalendarCursor: f.text(),
      LastSyncAt: f.datetime(), LastError: f.text(),
      GrantedScopes: f.text({ help: 'Space-separated OAuth scopes granted at the last connect; sending needs gmail.send.' }),
      DailySendCap: f.int({ default: 200, help: 'Sequence sends per day from this mailbox, across all its sequences (Phase 7).' }),
    },
  }),
];
