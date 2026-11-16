/**
 * LinkedIn lead-gen forms: mapping and sync through `submitExternal` (package 5.LG). Lead answers are third-party text:
 * capped, kept on the submission, never audited or interpreted. Job `ads.leadgen` registers only when LinkedIn is configured.
 */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { need, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { register, schedule } from '../platform/jobs';
import { OBJECTS } from '../platform/objects';
import { create, loadRaw, update } from '../platform/records';
import { withTokens } from './ads';
import { adAdapter, type LeadRow, type Touch } from './ads-types';
import { validateFields } from './forms';
import { submitExternal } from './submit';

const QUESTION_MAX = 200;
const MAPS_MAX = 100;
const MAP_ENTRIES_MAX = 100;
const ANSWER_MAX = 2000;
const PAGES_MAX = 100;
const ctl = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
const text = (v: unknown, n: number): string => (typeof v === 'string' ? ctl(v).trim().slice(0, n) : '');

/** Creates or updates the LeadGenForm for an account's platform form, mapped to a Example Co form. */
export async function saveLeadGenForm(ctx: Ctx, input: { accountId: string; externalFormId: string; formId: string; fieldMap: { question: string; maps: string }[]; campaignId?: string }): Promise<Row> {
  need(ctx, 'ads.connect', 'map a lead-gen form');
  const account = await loadRaw(ctx, OBJECTS.AdAccount!, String(input.accountId ?? ''));
  if (!account) throw notFound('ad account', String(input.accountId ?? ''));
  if (account.Platform !== 'LinkedIn') throw invalid('Lead-gen forms are only synced from LinkedIn ad accounts.', 'Pick a LinkedIn ad account.');
  const externalFormId = text(input.externalFormId, 200);
  if (!externalFormId) throw invalid('A lead-gen form needs its LinkedIn form id.', 'Copy the form id from LinkedIn Campaign Manager.');
  const form = await loadRaw(ctx, OBJECTS.Form!, String(input.formId ?? ''));
  if (!form) throw notFound('form', String(input.formId ?? ''));
  if (!Array.isArray(input.fieldMap) || input.fieldMap.length > MAP_ENTRIES_MAX) {
    throw invalid('The field map must be a list of questions and the form fields they fill.', 'Give each LinkedIn question and the id of the form field it maps to.');
  }
  const ids = new Set(validateFields(form.Fields).map((f) => f.id));
  const fieldMap = input.fieldMap.map((e) => {
    const question = text(e?.question, QUESTION_MAX);
    const maps = text(e?.maps, MAPS_MAX);
    if (!question) throw invalid('Every mapped question needs its LinkedIn question text.');
    if (maps && !ids.has(maps)) throw invalid(`"${maps}" is not a field on that form.`, 'Map each question to one of the form fields, or leave it empty to keep the answer on the submission only.');
    return { question, maps };
  });
  if (input.campaignId && !(await loadRaw(ctx, OBJECTS.Campaign!, input.campaignId))) throw notFound('campaign', input.campaignId);
  const values: Row = { FormId: form.Id, FieldMap: fieldMap, CampaignId: input.campaignId || null };
  const [found] = await rows<{ id: string }>(ctx.db, sql`select "id" from "lead_gen_form" where "ad_account_id" = ${account.Id} and "external_form_id" = ${externalFormId} and not "is_deleted"`);
  if (found) return update(ctx, 'LeadGenForm', found.id, values, { system: true });
  return create(ctx, 'LeadGenForm', { ...values, Name: `LinkedIn form ${externalFormId}`.slice(0, 200), AdAccountId: account.Id, ExternalFormId: externalFormId, Status: 'Active' }, { system: true });
}

/** Answers keyed by the mapped form field id; every other question is kept under `q:<question>` (submission only). */
function valuesOf(lead: LeadRow, map: { question: string; maps: string }[], fieldIds: Set<string>): Record<string, unknown> {
  const by = new Map(map.map((m) => [m.question, m.maps]));
  const out: Record<string, unknown> = {};
  for (const a of Array.isArray(lead.answers) ? lead.answers : []) {
    const question = text(a?.question, QUESTION_MAX);
    const value = text(a?.value, ANSWER_MAX);
    if (!question || !value) continue;
    const maps = by.get(question);
    const key = maps && fieldIds.has(maps) ? maps : `q:${question}`;
    if (!(key in out)) out[key] = value;
  }
  return out;
}

/** Pulls new leads from the form's cursor; a replayed lead is a duplicate and changes nothing. */
export async function syncLeadGen(ctx: Ctx, leadGenFormId: string, opts?: { now?: Date }): Promise<{ created: number; duplicate: number }> {
  const c: Ctx = { ...ctx, now: opts?.now ?? ctx.now };
  need(c, 'ads.view', 'sync lead-gen forms');
  const lgf = await loadRaw(c, OBJECTS.LeadGenForm!, leadGenFormId);
  if (!lgf) throw notFound('lead-gen form', leadGenFormId);
  const result = { created: 0, duplicate: 0 };
  if (lgf.Status !== 'Active') return result;
  const account = await loadRaw(c, OBJECTS.AdAccount!, lgf.AdAccountId as string);
  if (!account) throw notFound('ad account', String(lgf.AdAccountId));
  const adapter = adAdapter('LinkedIn');
  if (!adapter.fetchLeads) throw new OpsError('UNAVAILABLE', 'LinkedIn lead sync is not available.', 'Ask whoever looks after Practice Ops.');
  const form = await loadRaw(c, OBJECTS.Form!, lgf.FormId as string, { unscoped: true });
  if (!form) throw notFound('form', String(lgf.FormId));
  const fieldIds = new Set(validateFields(form.Fields).map((f) => f.id));
  const map = Array.isArray(lgf.FieldMap) ? (lgf.FieldMap as { question: string; maps: string }[]) : [];
  let utmCampaign: string | undefined;
  if (typeof lgf.CampaignId === 'string' && lgf.CampaignId) {
    const camp = await loadRaw(c, OBJECTS.Campaign!, lgf.CampaignId, { unscoped: true });
    if (typeof camp?.UtmCampaign === 'string' && camp.UtmCampaign) utmCampaign = camp.UtmCampaign.slice(0, 200);
  }
  let cursor = typeof lgf.Cursor === 'string' && lgf.Cursor ? lgf.Cursor : undefined;
  await withTokens(c, account.Id as string, async (t) => {
    for (let page = 0; page < PAGES_MAX; page++) {
      const res = await adapter.fetchLeads!(t, String(account.ExternalAccountId), String(lgf.ExternalFormId), cursor);
      for (const lead of res.leads) {
        const externalId = `li:${text(lead.externalId, 190)}`;
        if (externalId === 'li:') continue;
        const [seen] = await rows(c.db, sql`select 1 from "form_submission" where "external_id" = ${externalId}`);
        if (seen) { result.duplicate += 1; continue; }
        const when = new Date(lead.submittedAt);
        const submittedAt = Number.isFinite(when.getTime()) ? when : c.now;
        const touch: Touch = { utm: { utm_source: 'linkedin', utm_medium: 'paid_social', ...(utmCampaign ? { utm_campaign: utmCampaign } : {}) }, at: submittedAt.toISOString() };
        try {
          await submitExternal(c, {
            formId: form.Id as string, externalId, values: valuesOf(lead, map, fieldIds), touch, submittedAt,
            consents: (Array.isArray(lead.consents) ? lead.consents : []).map((x) => ({ wording: text(x?.text, 1000), granted: x?.granted === true })),
          });
          result.created += 1;
        } catch (e) {
          if (!(e instanceof OpsError) || e.code !== 'VALIDATION') throw e;
          console.error('[ads.leadgen]', 'a lead was skipped: it has no usable email', String(lgf.Id)); // never the lead's text
        }
      }
      const next = res.cursor;
      const more = res.leads.length > 0 && !!next && next !== cursor;
      if (next) cursor = next;
      await update(c, 'LeadGenForm', leadGenFormId, { Cursor: cursor ?? null, LastSyncAt: c.now.toISOString() }, { system: true });
      if (!more) break;
    }
  });
  return result;
}

/** `ads.leadgen`: with `{ leadGenFormId }` syncs that form; with none, every Active form on a connected ad account. */
async function runLeadGen(ctx: Ctx, payload: { leadGenFormId?: unknown } | null): Promise<void> {
  const one = payload?.leadGenFormId;
  const ids = typeof one === 'string' ? [one] : (await rows<{ id: string }>(ctx.db, sql`select "g"."id" from "lead_gen_form" "g"
    join "ad_account" "a" on "a"."id" = "g"."ad_account_id" and not "a"."is_deleted" and "a"."token_ciphertext" is not null and "a"."status" <> 'Disconnected'
    where not "g"."is_deleted" and "g"."status" = 'Active' order by "g"."id"`)).map((r) => r.id);
  for (const id of ids) {
    try {
      await syncLeadGen(ctx, id);
    } catch (e) {
      console.error('[ads.leadgen]', e instanceof OpsError ? e.code : 'failed', id); // the next run resumes from the saved cursor
    }
  }
}

let registered = false;
/**
 * Registers job `ads.leadgen` and its 30-minute schedule `ads-leadgen` when the LinkedIn adapter is registered, configured
 * and can fetch leads; otherwise does nothing. Idempotent; returns whether the job is registered.
 */
export function registerLeadGenJob(): boolean {
  if (registered) return true;
  try {
    if (!adAdapter('LinkedIn').fetchLeads) return false;
  } catch {
    return false;
  }
  register<{ leadGenFormId?: unknown } | null>('ads.leadgen', runLeadGen);
  schedule('ads-leadgen', 30, 'ads.leadgen');
  registered = true;
  return true;
}
registerLeadGenJob();
