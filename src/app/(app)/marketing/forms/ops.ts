import { automation, marketing, records, OpsError, type Ctx } from '../../../../services';
import type { FormField } from '../../../../marketing/p3-types';
import { simpleCadenceGraph } from '../../../../components/automation/graph';

/**
 * What the forms screens do, with the caller's context passed in. Kept apart from the 'use server' file so tests can call it
 * with a world() context. Each function calls one service (or the record verbs), which check permissions again.
 */

type Row = Record<string, unknown>;
export const PAGE_SIZE = 25;

/** The only Form columns the settings screen may write. Key, Status, Fields and Submissions have their own paths. */
const SETTING_KEYS = [
  'Name', 'SubmitLabel', 'SuccessMessage', 'RedirectUrl', 'AllowedOrigins', 'SubscriptionTypeId', 'ConsentWording', 'ConsentRequired',
  'DoubleOptIn', 'ConfirmEmailId', 'ProgressiveFields', 'ListId', 'SequenceId', 'CampaignId', 'NotifyUserIds', 'UseTurnstile',
] as const;

/** Creates a Draft form with the default email field (marketing.edit). */
export async function createFormFor(ctx: Ctx, input: { name: string; fields?: FormField[] }): Promise<Row> {
  return marketing.forms.createForm(ctx, input);
}

/** Forms newest first, with status and submission count. */
export async function listFormsFor(ctx: Ctx): Promise<Row[]> {
  const r = await records.query(ctx, 'Form', { orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 200 });
  return r.records as Row[];
}

/** One form as the caller may see it. */
export async function formFor(ctx: Ctx, id: string): Promise<Row> {
  return records.get(ctx, 'Form', id);
}

/** Replaces the field list; the order given is the order saved. Invalid fields are refused with the path. */
export async function saveFormFields(ctx: Ctx, id: string, fields: FormField[]): Promise<Row> {
  return marketing.forms.updateForm(ctx, id, { Fields: fields });
}

/** Saves settings only; any key outside the allow-list is dropped. Consent wording is stored exactly as typed. */
export async function saveFormSettings(ctx: Ctx, id: string, patch: Row): Promise<Row> {
  const clean: Row = {};
  for (const k of SETTING_KEYS) if (Object.hasOwn(patch, k)) clean[k] = patch[k];
  if (Array.isArray(clean.AllowedOrigins)) clean.AllowedOrigins = (clean.AllowedOrigins as unknown[]).map((h) => String(h).trim().toLowerCase()).filter(Boolean);
  if (clean.Name !== undefined && !String(clean.Name).trim()) throw new OpsError('VALIDATION', 'A form needs a name.', 'Give the form a name and try again.');
  return marketing.forms.updateForm(ctx, id, clean);
}

/** Makes the form Live; refused when a consent field has no wording. */
export async function publishFormFor(ctx: Ctx, id: string): Promise<Row> {
  return marketing.forms.publishForm(ctx, id);
}

/** Archives the form. */
export async function archiveFormFor(ctx: Ctx, id: string): Promise<Row> {
  return marketing.forms.archiveForm(ctx, id);
}

/** Script and iframe snippets plus the hosted link. `baseMissing` is true when no links address is set up yet (links are then relative). */
export async function embedFor(ctx: Ctx, id: string): Promise<{ script: string; iframe: string; hostedUrl: string; baseMissing: boolean }> {
  const form = await records.get(ctx, 'Form', id);
  let base = '';
  let baseMissing = false;
  try {
    base = await marketing.tokens.linksBase(ctx);
  } catch {
    baseMissing = true;
  }
  const snip = marketing.forms.embedSnippet(form, base);
  return { ...snip, hostedUrl: `${base}/p/f/${String(form.Key)}`, baseMissing };
}

const EXCLUDED = new Set(['Id', 'ImportKey', 'MergedIntoId', 'Name', 'Description', 'AccountId', 'ParentId', 'ReferredByContactId']);
type Opt = { id: string; name: string };

/** Everything the builder and settings screens pick from. A list the caller may not read comes back empty. */
export async function builderOptions(ctx: Ctx): Promise<{
  contactFields: { name: string; label: string }[]; accountFields: { name: string; label: string }[];
  lists: Opt[]; sequences: Opt[]; campaigns: Opt[]; subscriptionTypes: Opt[]; operationalEmails: Opt[]; users: Opt[];
}> {
  const fieldsOf = async (object: string) => {
    const d = await records.describeObject(ctx, object);
    return d.fields.filter((f) => !f.readOnly && !f.referenceTo && !EXCLUDED.has(f.name)).map((f) => ({ name: f.name, label: f.label ?? f.name }));
  };
  const pick = async (object: string, where: { field: string; value: unknown }[] = []): Promise<Opt[]> => {
    const r = await records.query(ctx, object, { fields: ['Name'], where: where.map((w) => ({ ...w, op: 'eq' as const })), orderBy: [{ field: 'Name' }], limit: 200 });
    return (r.records as Row[]).map((x) => ({ id: String(x.Id), name: String(x.Name) }));
  };
  const safe = <T>(p: Promise<T>, empty: T): Promise<T> => p.catch(() => empty);
  const [contactFields, accountFields, lists, sequences, campaigns, subscriptionTypes, operationalEmails, users] = await Promise.all([
    safe(fieldsOf('Contact'), []), safe(fieldsOf('Account'), []), safe(pick('List'), []), safe(pick('Sequence'), []), safe(pick('Campaign'), []),
    safe(pick('SubscriptionType'), []), safe(pick('Email', [{ field: 'Class', value: 'Operational' }]), []), safe(pick('User'), []),
  ]);
  return { contactFields, accountFields, lists, sequences, campaigns, subscriptionTypes, operationalEmails, users };
}

export interface SubmissionRow {
  Id: string; SubmittedAt: string; ContactId: string | null; Status: string; SpamReason: string | null;
  UtmSource: string | null; UtmMedium: string | null; UtmCampaign: string | null; ConsentGiven: boolean; Channel: string;
}

/** One page of a form's submissions, newest first. Spam and rejected rows are left out unless `includeSpam`. */
export async function submissionsFor(ctx: Ctx, formId: string, opts: { page?: number; includeSpam?: boolean }): Promise<{ rows: SubmissionRow[]; hasMore: boolean }> {
  await records.get(ctx, 'Form', formId);
  const page = Math.max(0, Math.floor(opts.page ?? 0));
  const where: records.Filter[] = [{ field: 'FormId', op: 'eq', value: formId }];
  if (!opts.includeSpam) where.push({ field: 'Status', op: 'in', value: ['Accepted', 'PendingConfirm', 'Confirmed'] });
  const r = await records.query(ctx, 'FormSubmission', {
    fields: ['SubmittedAt', 'ContactId', 'Status', 'SpamReason', 'Utm', 'ConsentGiven', 'Channel'], where,
    orderBy: [{ field: 'SubmittedAt', dir: 'desc' }], limit: PAGE_SIZE + 1, cursor: page ? Buffer.from(String(page * PAGE_SIZE)).toString('base64url') : undefined,
  });
  const list = r.records as Row[];
  const text = (v: unknown) => (typeof v === 'string' && v ? v.slice(0, 200) : null);
  return {
    hasMore: list.length > PAGE_SIZE,
    rows: list.slice(0, PAGE_SIZE).map((s) => {
      const utm = (s.Utm ?? {}) as Row;
      return {
        Id: String(s.Id), SubmittedAt: new Date(String(s.SubmittedAt)).toISOString(), ContactId: (s.ContactId as string | null) ?? null, Status: String(s.Status),
        SpamReason: (s.SpamReason as string | null) ?? null, UtmSource: text(utm.utm_source), UtmMedium: text(utm.utm_medium), UtmCampaign: text(utm.utm_campaign),
        ConsentGiven: s.ConsentGiven === true, Channel: String(s.Channel),
      };
    }),
  };
}

/** The per-asset actions attached to this form. */
export async function assetActionsFor(ctx: Ctx, formId: string): Promise<Row[]> {
  return automation.assetActions.assetActions(ctx, { formId });
}

/** Adds one action for the form. The result carries `Notice` when it stayed Draft, saying why. */
export async function addAssetActionFor(ctx: Ctx, formId: string, step: { type: string; config: Row }): Promise<Row> {
  return automation.assetActions.setAssetAction(ctx, { asset: { formId }, step: step as never });
}

/** The journeys that start when this form is filled: Contact journeys (not archived) with a form.submitted trigger naming this form. */
export async function journeysForFormFor(ctx: Ctx, formId: string): Promise<Row[]> {
  const list = await records.query(ctx, 'Automation', {
    fields: ['Name', 'Status', 'Triggers'], where: [{ field: 'Kind', op: 'eq', value: 'Journey' }, { field: 'SubjectType', op: 'eq', value: 'Contact' }],
    orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 200,
  });
  return (list.records as Row[]).filter((a) => a.Status !== 'Archived'
    && ((a.Triggers as { kind?: string; formId?: string }[] | null) ?? []).some((t) => t.kind === 'form.submitted' && t.formId === formId));
}

/**
 * Replaces the old "enrol in sequence" setting: picks the form's journey (the given one, which must be triggered by this form, or the
 * newest it has) or creates a Draft journey triggered by this form's submissions, then clears the form's old SequenceId. Creating needs
 * automation.edit, clearing needs marketing.edit; if either is refused nothing is changed.
 */
export async function startJourneyForFormFor(ctx: Ctx, formId: string, input: { journeyId?: string }): Promise<{ journeyId: string; created: boolean }> {
  const form = await records.get(ctx, 'Form', formId);
  const mine = await journeysForFormFor(ctx, formId);
  let journeyId: string;
  let created = false;
  if (input.journeyId) {
    if (!mine.some((j) => j.Id === input.journeyId)) {
      throw new OpsError('VALIDATION', 'That journey does not start from this form.', 'Pick a journey whose trigger is this form being filled in, or create one.');
    }
    journeyId = input.journeyId;
  } else if (mine[0]) {
    journeyId = String(mine[0].Id);
  } else {
    const name = `${String(form.Name)} journey`.slice(0, 200);
    const a = await automation.versions.createAutomation(ctx, {
      name, kind: 'Journey', subjectType: 'Contact', triggers: [{ id: 't1', kind: 'form.submitted', formId }], graph: simpleCadenceGraph({ emails: 2, gapDays: 3 }),
    });
    journeyId = String(a.Id);
    created = true;
  }
  if (form.SequenceId) await marketing.forms.updateForm(ctx, formId, { SequenceId: null });
  return { journeyId, created };
}
