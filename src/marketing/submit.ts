/** Public form submit: browser and signed intake paths, contact match, consent (package 3.2). */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { emitSignal } from '../automation/signals';
import { findDuplicates } from '../crm/data';
import { registerTimelineSource, type TimelineItem } from '../crm/timeline';
import { botVerifier, honeypotCheck, HONEYPOT_FIELD } from '../integrations/turnstile';
import { has, withTx, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { systemCtx } from '../platform/jobs';
import { notify } from '../platform/collab/notifications';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import * as rec from '../platform/records';
import { hit } from '../public/ratelimit';
import { consentState, recordConsent } from './consent';
import { noteFormResponse } from './campaigns';
import { formForRender, textConsentWording, validateFields } from './forms';
import { identify } from './identity';
import { addToList } from './lists';
import type { ClickIds, Touch } from './ads-types';
import { applyTouch, clickIdsFrom, clickIdsFromUrl } from './clicks'; // P5 5.K
import type { FormField } from './p3-types';
import { sendOperational } from './preview';
import { parsePhone } from './sms-phone';
import { recordTextConsent } from './sms-consent';
import { recordWebEvent } from './web-events';
import { enroll } from './sequences';
import { linksBase } from './tokens';
import { cleanUrl, clientHash } from './tracking';

const VALUE_MAX = 2000;
const VALUES_MAX_BYTES = 8 * 1024;
const URL_MAX = 2048;
const PATH_MAX = 512;
const BODY_MAX = 64 * 1024;
const INTAKE_WINDOW_S = 300;
const VISITOR_RE = /^[A-Za-z0-9_-]{22}$/;
const CLIENT_KEY_RE = /^[A-Za-z0-9_.:-]{8,64}$/;
const EMAIL_RE = /^[^\s@<>()",;]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/;
const PHONE_RE = /^[+()\d\s./-]{5,40}$/;
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;
const TRUE = new Set(['true', 'on', '1', 'yes']);
/** Contact field kinds a submission may fill (picklists, lookups and computed fields are kept on the submission only). */
const FILLABLE = new Set(['Text', 'LongText', 'Email', 'Phone', 'Url']);
const SKIP_CONTACT = new Set(['ImportKey', 'Source']);
/** Per IP hash (Ruling 2: the IP itself is never stored) and per form, per minute. */
const IP_LIMIT = 10;
const FORM_LIMIT = 300;
const iso = (d: Date) => d.toISOString();
const ISO = (c: string) => `to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const ctl = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
const blank = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

type Channel = 'Hosted' | 'Embed' | 'Intake';
type Status = 'Accepted' | 'PendingConfirm' | 'Confirmed' | 'Spam' | 'Rejected';
type SpamReason = 'Honeypot' | 'Turnstile' | 'TooFast' | 'RateLimited';

// ── Values ───────────────────────────────────────────────────────────────────────────────────────

function utmFrom(url: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!url) return out;
  try {
    const p = new URL(url).searchParams;
    for (const k of UTM_KEYS) { const v = p.get(k); if (v) out[k] = ctl(v).slice(0, 200); }
  } catch { /* not a URL */ }
  return out;
}

function utmOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const k of UTM_KEYS) { const x = (v as Record<string, unknown>)[k]; if (typeof x === 'string' && x.trim()) out[k] = ctl(x).slice(0, 200); }
  return out;
}

const pathOf = (url: string) => { try { return new URL(url).pathname.slice(0, PATH_MAX); } catch { return ''; } };

/**
 * Keeps only the form's own fields, capped and stripped of control characters. Strict mode throws VALIDATION for a bad
 * email, an unknown select option or an oversize payload; lenient mode (spam) never throws.
 */
function sanitize(fields: FormField[], raw: Record<string, unknown>, ctx: { utm: Record<string, string>; pageUrl: string; referrer: string }, strict: boolean): Row {
  const out: Row = {};
  for (const f of fields) {
    let v = raw[f.id];
    if (f.type === 'checkbox' || f.type === 'consent' || f.type === 'text_consent') {
      out[f.id] = v === true || (typeof v === 'string' && TRUE.has(v.trim().toLowerCase())) || v === 1;
      continue;
    }
    if (Array.isArray(v)) v = v[0];
    let s = v === null || v === undefined ? '' : typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
    s = ctl(s).trim().slice(0, Math.min(f.maxLength ?? VALUE_MAX, VALUE_MAX));
    if (!s && f.type === 'hidden' && f.hiddenSource) {
      s = f.hiddenSource === 'page_url' ? ctx.pageUrl : f.hiddenSource === 'referrer' ? ctx.referrer : ctx.utm[f.hiddenSource] ?? '';
      s = s.slice(0, VALUE_MAX);
    }
    if (!s) continue;
    if (f.type === 'email') {
      s = s.toLowerCase();
      if (!EMAIL_RE.test(s)) {
        if (strict) throw invalid(`"${f.label}" is not a valid email address.`, 'Check the address and submit again.', { field: f.id });
        continue;
      }
    }
    if (f.type === 'select' && f.options && !f.options.includes(s)) {
      if (strict) throw invalid(`"${f.label}" must be one of the listed options.`, 'Choose one of the options and submit again.', { field: f.id });
      continue;
    }
    out[f.id] = s;
  }
  if (strict && JSON.stringify(out).length > VALUES_MAX_BYTES) throw invalid('This submission is too long.', 'Shorten your answers and submit again.');
  return out;
}

const emailField = (fields: FormField[]) => fields.find((f) => f.type === 'email' && !f.progressive) ?? fields.find((f) => f.type === 'email');
const consentField = (fields: FormField[]) => fields.find((f) => f.type === 'consent');

function checkRequired(shown: FormField[], values: Row, form: Row): void {
  for (const f of shown) {
    const v = values[f.id];
    const missing = f.type === 'checkbox' || f.type === 'consent' || f.type === 'text_consent' ? v !== true : blank(v);
    if ((f.required || f.type === 'email' || (f.type === 'consent' && form.ConsentRequired === true)) && missing) {
      throw invalid(`"${f.label}" is required.`, 'Fill it in and submit again.', { field: f.id });
    }
  }
}

const textConsentField = (fields: FormField[]) => fields.find((f) => f.type === 'text_consent');

/** What a ticked text consent box resolves to: the E.164 number and the wording shown, or a plain note on why nothing is recorded. */
async function textConsentPlan(db: Db, fields: FormField[], values: Row): Promise<{ phone: string; wording: string } | { note: string } | null> {
  const tf = textConsentField(fields);
  if (!tf || values[tf.id] !== true) return null;
  const raw = fields.filter((f) => f.type === 'phone').map((f) => values[f.id]).find((v) => typeof v === 'string' && v.trim());
  if (typeof raw !== 'string') return { note: 'Text consent was ticked but no phone number was given, so no text consent was recorded.' };
  const parsed = parsePhone(raw);
  if ('error' in parsed) return { note: `Text consent was ticked but the phone number is not valid (${parsed.error}), so no text consent was recorded.` };
  const wording = await textConsentWording(db, tf);
  if (!wording.trim()) return { note: 'Text consent was ticked but the form had no wording to record, so no text consent was recorded.' };
  return { phone: parsed.e164, wording };
}

// ── Contact match ────────────────────────────────────────────────────────────────────────────────

function contactValues(values: Record<string, unknown>, fields: FormField[]): Row {
  const co = OBJECTS.Contact!;
  const out: Row = {};
  for (const f of fields) {
    const name = f.maps;
    const fd = name ? co.fields[name] : undefined;
    if (!name || !fd || fd.system || fd.computed || fd.secret || !FILLABLE.has(fd.kind) || SKIP_CONTACT.has(name)) continue;
    const v = values[f.id];
    if (typeof v !== 'string' || !v.trim()) continue;
    let s = v.trim().slice(0, fd.kind === 'LongText' ? VALUE_MAX : Math.min(fd.maxLength ?? 500, 500));
    if (fd.kind === 'Email') { s = s.toLowerCase(); if (!EMAIL_RE.test(s)) continue; }
    if (fd.kind === 'Phone' && !PHONE_RE.test(s)) continue;
    if (fd.kind === 'Url' && !/^https?:\/\/\S+$/i.test(s)) continue;
    if (out[name] === undefined) out[name] = s;
  }
  return out;
}

/** P5 5.K: a Touch from either a Touch or the flat Phase 3 record (UTM keys, referrer, landingPath, click id keys). */
function touchOf(touch: Record<string, string> | Touch, at: Date): Touch {
  if (touch && (typeof touch.at === 'string' || (typeof touch.utm === 'object' && touch.utm) || typeof touch.clickIds === 'object')) return touch as Touch;
  const flat = (touch ?? {}) as Record<string, string>;
  return { utm: utmOf(flat), referrer: flat.referrer, landingPath: flat.landingPath, clickIds: clickIdsFrom(flat, at) ?? undefined, at: at.toISOString() };
}

/** Match by lower-case email, then crm/data findDuplicates; one strong match updates only blank fields; else create.
 *  Never overwrites a non-blank contact field from a submission. Sets Contact.Source/FirstTouch only when blank. */
export async function matchOrCreateContact(ctx: Ctx, values: Record<string, unknown>, form: Row, touch: Record<string, string> | Touch): Promise<{ contactId: string; created: boolean }> {
  const fields = validateFields(form.Fields);
  const mapped = contactValues(values, fields);
  const ef = emailField(fields);
  const email = typeof values[ef?.id ?? ''] === 'string' ? String(values[ef!.id]).trim().toLowerCase() : String(mapped.Email ?? '').toLowerCase();
  if (!EMAIL_RE.test(email)) throw invalid('A form submission needs a valid email address.', 'Check the address and submit again.');
  mapped.Email = email;
  return withTx(ctx, async (tx) => {
    let id: string | null = null;
    const [byEmail] = await rows<{ id: string }>(tx.db, sql`select "id" from "contact" where lower("email") = ${email} and not "is_deleted"
      order by "created_date", "id" limit 1`);
    id = byEmail?.id ?? null;
    if (!id) {
      const strong = (await findDuplicates(tx, { object: 'Contact', values: mapped })).filter((c) => c.score >= 0.97);
      if (strong.length === 1) id = strong[0]!.id;
    }
    let created = false;
    if (id) {
      const cur = await rec.loadRaw(tx, OBJECTS.Contact!, id, { unscoped: true });
      const patch: Row = {};
      for (const [k, v] of Object.entries(mapped)) if (blank(cur?.[k])) patch[k] = v;
      if (blank(cur?.Source)) patch.Source = 'Form';
      if (Object.keys(patch).length) await rec.update(tx, 'Contact', id, patch, { system: true });
    } else {
      const local = email.split('@')[0]!.slice(0, 80);
      const row = await rec.create(tx, 'Contact', { ...mapped, LastName: mapped.LastName ?? (mapped.FirstName ? '-' : local), Source: 'Form' }, { system: true });
      id = row.Id as string;
      created = true;
    }
    await applyTouch(tx, id!, touchOf(touch, tx.now)); // P5 5.K: FirstTouch once, LatestTouch when it carries UTM or click ids
    return { contactId: id!, created };
  });
}

// ── Shared processing ────────────────────────────────────────────────────────────────────────────

interface Meta {
  channel: Channel; values: Row; visitorId: string | null; pageUrl: string; referrer: string; utm: Record<string, string>;
  submittedAt: Date; dedupeKey: string; now: Date; clickIds?: ClickIds | null; // P5 5.K
}

async function existing(db: Db, dedupeKey: string): Promise<{ id: string; status: string } | null> {
  const [r] = await rows<{ id: string; status: string }>(db, sql`select "id", "status" from "form_submission" where "dedupe_key" = ${dedupeKey} limit 1`);
  return r ?? null;
}

function isUnique(e: unknown): boolean {
  const err = e as { code?: string; cause?: { code?: string } };
  return (err.code ?? err.cause?.code) === '23505';
}

async function recordSpam(db: Db, form: Row, meta: Meta, reason: SpamReason): Promise<{ id: string; status: string }> {
  const sys = await systemCtx(db, meta.now);
  try {
    const [id] = await ledger.append(sys, 'FormSubmission', [{
      FormId: form.Id, ContactId: null, VisitorId: meta.visitorId, Values: meta.values, Utm: Object.keys(meta.utm).length ? meta.utm : null,
      PageUrl: meta.pageUrl || null, Referrer: meta.referrer || null, Channel: meta.channel, Status: 'Spam', SpamReason: reason,
      ConsentGiven: false, SubmittedAt: iso(meta.submittedAt), DedupeKey: meta.dedupeKey,
    }]);
    return { id: id!, status: 'Spam' };
  } catch (e) {
    if (!isUnique(e)) throw e;
    return (await existing(db, meta.dedupeKey))!;
  }
}

/**
 * Emits form.submitted once per submission (dedupe key `form:<submissionId>`); call inside the writing transaction. A
 * form tied to a campaign also makes the contact a member there, Responded with Source Form, in the same transaction
 * (#40); a member already further along keeps their status and how they joined, so a replay changes nothing. That
 * write runs in a savepoint: if it fails, the fill still commits and a job retries the membership (B.1b).
 */
export async function formSubmittedSignal(ctx: Ctx, form: Row, submissionId: string, contactId: string): Promise<void> {
  if (typeof form.CampaignId === 'string' && form.CampaignId) await noteFormResponse(ctx, { campaignId: form.CampaignId, contactId });
  await emitSignal(ctx, {
    kind: 'form.submitted', subjectType: 'Contact', subjectId: contactId, contactId,
    payload: { formId: form.Id, formName: String(form.Name ?? '').slice(0, 200), submissionId }, dedupeKey: `form:${submissionId}`, at: ctx.now,
  });
}

/** After an Accepted or Confirmed submission: the form's list, sequence and notifications (sequence sends still pass the gate). Never throws. */
export async function applyFormActions(ctx: Ctx, form: Row, contactId: string): Promise<void> {
  if (typeof form.ListId === 'string' && form.ListId) {
    try { await addToList(ctx, form.ListId, [contactId], 'Form'); } catch (e) { console.error('[submit] list add failed', (e as Error).message); }
  }
  if (typeof form.SequenceId === 'string' && form.SequenceId) {
    try {
      // Marketing sequences are retired (#42): a form still pointing at one enrols nobody and logs nothing; the journey on form.submitted is the path.
      const [seq] = await rows<{ kind: string }>(ctx.db, sql`select "kind" from "sequence" where "id" = ${form.SequenceId}`);
      if (seq && seq.kind !== 'Marketing') await enroll(ctx, { sequenceId: form.SequenceId, contactIds: [contactId], now: ctx.now });
    } catch (e) { console.error('[submit] enroll failed', (e as Error).message); }
  }
  // The form's "notify" users get an in-app notice that opens the contact. Only active users; a removed user is skipped.
  const notifyIds = Array.isArray(form.NotifyUserIds) ? [...new Set(form.NotifyUserIds.filter((x): x is string => typeof x === 'string' && !!x))].slice(0, 25) : [];
  if (notifyIds.length) {
    try {
      const users = await rows<{ id: string }>(ctx.db, sql`select "id" from "app_user" where "id" in (${sql.join(notifyIds.map((x) => sql`${x}`), sql`, `)}) and "is_active" and not "is_deleted"`);
      for (const u of users) {
        await notify(ctx, u.id, { kind: 'System', title: `New submission: ${String(form.Name ?? 'form')}`.slice(0, 200), targetType: 'Contact', targetId: contactId });
      }
    } catch (e) { console.error('[submit] notify failed', (e as Error).message); }
  }
}

/** Accepts a clean, non-spam submission: contact, visitor, consent, submission row, FormSubmit event, signal. */
async function accept(db: Db, form: Row, meta: Meta): Promise<{ id: string; status: string }> {
  const prior = await existing(db, meta.dedupeKey);
  if (prior) return prior;
  const sys = await systemCtx(db, meta.now);
  const fields = validateFields(form.Fields);
  const cf = consentField(fields);
  const consentGiven = !!cf && meta.values[cf.id] === true;
  const pending = form.DoubleOptIn === true && (consentGiven || !cf);
  const address = String(meta.values[emailField(fields)!.id] ?? '');
  const typeId = typeof form.SubscriptionTypeId === 'string' && form.SubscriptionTypeId ? form.SubscriptionTypeId : undefined;
  const touch: Touch = { utm: meta.utm, referrer: meta.referrer, landingPath: meta.pageUrl ? pathOf(meta.pageUrl) : '', clickIds: meta.clickIds ?? undefined, at: iso(meta.submittedAt) }; // P5 5.K
  let out: { id: string; status: Status; contactId: string };
  try {
    out = await withTx(sys, async (tx) => {
      // The visitor is identified before the form's own touch is applied, so a known visitor's first visit wins FirstTouch.
      const { contactId } = await matchOrCreateContact(tx, meta.values, form, {});
      if (meta.visitorId) await identify(tx, { visitorId: meta.visitorId, contactId, by: 'Form', at: meta.now });
      await applyTouch(tx, contactId, touch); // P5 5.K: FirstTouch once, LatestTouch when it carries UTM or click ids
      const textPlan = await textConsentPlan(tx.db, fields, meta.values);
      const stored: Row = textPlan && 'note' in textPlan ? { ...meta.values, _textConsent: textPlan.note } : meta.values;
      let consentEventId: string | null = null;
      if (consentGiven && !pending) {
        // Ruling 1: a form opt-in never overrides an earlier opt-out of the type or of all; nothing is recorded then.
        const st = (await consentState(tx, [address]))[address];
        const optedOut = st?.all === 'out' || (!!typeId && st?.types[typeId] === 'out');
        if (!optedOut) {
          const ev = await recordConsent(tx, { address, contactId, subscriptionTypeId: typeId, action: 'OptIn', source: 'Form', wording: String(form.ConsentWording) });
          consentEventId = ev.Id as string;
        }
      }
      const status: Status = pending ? 'PendingConfirm' : 'Accepted';
      const [id] = await ledger.append(tx, 'FormSubmission', [{
        FormId: form.Id, ContactId: contactId, VisitorId: meta.visitorId, Values: stored, Utm: Object.keys(meta.utm).length ? meta.utm : null,
        PageUrl: meta.pageUrl || null, Referrer: meta.referrer || null, Channel: meta.channel, Status: status,
        ConsentGiven: consentGiven, ConsentWording: consentGiven ? form.ConsentWording ?? null : null, ConsentEventId: consentEventId,
        SubmittedAt: iso(meta.submittedAt), DedupeKey: meta.dedupeKey,
      }]);
      // Text consent is its own channel: the ticked box is the express written consent, recorded now, even on a double opt-in form.
      if (textPlan && 'phone' in textPlan) {
        await recordTextConsent(tx, {
          phone: textPlan.phone, contactId, action: 'OptIn', source: 'Form', wording: textPlan.wording,
          evidence: `FormSubmission ${id!}${meta.pageUrl ? ` ${meta.pageUrl}` : ''}`.slice(0, 500),
        });
      }
      await recordWebEvent(tx, {
        VisitorId: meta.visitorId, ContactId: contactId, SessionId: null, Type: 'FormSubmit', Name: 'FormSubmit',
        Url: meta.pageUrl || null, Path: meta.pageUrl ? pathOf(meta.pageUrl) || null : null, Referrer: meta.referrer || null,
        Utm: Object.keys(meta.utm).length ? meta.utm : null, Properties: { formId: form.Id, submissionId: id }, IsBot: false, Source: 'Form',
        EventKey: `form:${id!}`, OccurredAt: iso(meta.submittedAt), ReceivedAt: iso(meta.now),
      });
      // Computed bookkeeping counter (no audit).
      await tx.db.execute(sql`update ${sql.raw(`"${OBJECTS.Form!.table}"`)} set "submissions" = coalesce("submissions", 0) + 1 where "id" = ${form.Id}`);
      if (status === 'Accepted') await formSubmittedSignal(tx, form, id!, contactId);
      return { id: id!, status, contactId };
    });
  } catch (e) {
    if (!isUnique(e)) throw e;
    const again = await existing(db, meta.dedupeKey);
    if (!again) throw e;
    return again;
  }
  if (out.status === 'Accepted') await applyFormActions(sys, form, out.contactId);
  else if (typeof form.ConfirmEmailId === 'string' && form.ConfirmEmailId) {
    try {
      await sendOperational(sys, { emailId: form.ConfirmEmailId, contactId: out.contactId, recordType: 'FormSubmission', recordId: out.id });
    } catch (e) {
      console.error('[submit] confirmation send failed', (e as Error).message);
    }
  } else {
    console.error('[submit] double opt-in form has no confirmation email', String(form.Id));
  }
  return { id: out.id, status: out.status };
}

// ── Browser path ─────────────────────────────────────────────────────────────────────────────────

const hostOf = (s: string): string | null => {
  try { return new URL(s.includes('://') ? s : `https://${s}`).hostname.toLowerCase(); } catch { return null; }
};

/** The form's allowed embed hosts (AllowedOrigins holds hosts or origins). */
export function allowedHosts(form: Row): string[] {
  return Array.isArray(form.AllowedOrigins) ? form.AllowedOrigins.filter((h: unknown): h is string => typeof h === 'string').map(hostOf).filter((h): h is string => !!h) : [];
}

/** 'Hosted' when the origin is the links host, 'Embed' when it is one of the form's AllowedOrigins, else null. */
export async function originChannel(db: Db, form: Row, origin: string | null | undefined): Promise<'Hosted' | 'Embed' | null> {
  const host = origin ? hostOf(origin) : null;
  if (!host || !/^https?:\/\//i.test(String(origin))) return null;
  let links: string | null = null;
  try { links = hostOf(await linksBase(await systemCtx(db))); } catch { links = null; }
  if (links && host === links) return 'Hosted';
  return allowedHosts(form).includes(host) ? 'Embed' : null;
}

function result(form: Row, status: string): { status: string; redirect?: string; message?: string } {
  const out: { status: string; redirect?: string; message?: string } = { status };
  if (typeof form.SuccessMessage === 'string' && form.SuccessMessage) out.message = form.SuccessMessage;
  if (typeof form.RedirectUrl === 'string' && /^https?:\/\//i.test(form.RedirectUrl)) out.redirect = form.RedirectUrl;
  return out;
}

/** Browser path (hosted page, embed). Origin must be in AllowedOrigins or the links host; Turnstile when configured,
 *  else honeypot; rate limited per IP hash and per form. Idempotent on the client key. */
export async function submitForm(db: Db, input: { key: string; values: Record<string, unknown>; visitorId?: string; pageUrl?: string;
  referrer?: string; renderedAt: string; botToken?: string; clientKey: string; ip: string; origin: string; now?: Date }): Promise<{ status: string; redirect?: string; message?: string }> {
  const now = input.now ?? new Date();
  const visitorId = typeof input.visitorId === 'string' && VISITOR_RE.test(input.visitorId) ? input.visitorId : null;
  const { form, fields: shown } = await formForRender(db, input.key, { visitorId: visitorId ?? undefined });
  const channel = await originChannel(db, form, input.origin);
  if (!channel) throw new OpsError('PERMISSION_DENIED', 'This site may not submit this form.', 'Add the site to the form\'s allowed origins.');
  if (typeof input.clientKey !== 'string' || !CLIENT_KEY_RE.test(input.clientKey)) throw invalid('The form submission is missing its key.', 'Reload the page and submit again.');
  const dedupeKey = `c:${String(form.Id)}:${input.clientKey}`;
  const prior = await existing(db, dedupeKey);
  if (prior) return result(form, prior.status);

  const ipKey = clientHash(String(input.ip ?? ''), 'form', now).slice(0, 32);
  const [byIp, byForm] = [await hit(db, `form:ip:${ipKey}`, IP_LIMIT, 60, now), await hit(db, `form:f:${String(form.Id)}`, FORM_LIMIT, 60, now)];
  if (!byIp.allowed || !byForm.allowed) throw new OpsError('RATE_LIMITED', 'Too many submissions.', 'Wait a minute and try again.');

  const raw = input.values && typeof input.values === 'object' && !Array.isArray(input.values) ? input.values : {};
  const pageUrl = cleanUrl(String(input.pageUrl ?? ''));
  const referrer = cleanUrl(String(input.referrer ?? ''));
  const utm = utmFrom(input.pageUrl);
  const all = validateFields(form.Fields);
  const clickIds = clickIdsFromUrl(String(input.pageUrl ?? ''), now); // P5 5.K
  const meta = (values: Row): Meta => ({ channel, values, visitorId, pageUrl, referrer, utm, submittedAt: now, dedupeKey, now, clickIds });

  const verifier = form.UseTurnstile === false ? null : botVerifier();
  let spam: SpamReason | null = null;
  if (verifier) {
    const r = await verifier.verify(String(input.botToken ?? ''), String(input.ip ?? ''));
    if (!r.ok) spam = 'Turnstile';
  } else {
    const r = honeypotCheck(raw, String(input.renderedAt ?? ''), now);
    if (!r.ok) spam = r.reason ?? 'Honeypot';
  }
  if (spam) {
    const s = await recordSpam(db, form, meta(sanitize(all, raw, { utm, pageUrl, referrer }, false)), spam);
    return result(form, s.status);
  }
  const values = sanitize(all, raw, { utm, pageUrl, referrer }, true);
  delete values[HONEYPOT_FIELD];
  checkRequired(shown, values, form);
  const r = await accept(db, form, meta(values));
  return result(form, r.status);
}

// ── Signed intake ────────────────────────────────────────────────────────────────────────────────

const unauth = () => new OpsError('UNAUTHENTICATED', 'The intake signature is not valid.', 'Sign the body with OPS_FORM_INTAKE_SECRET and send it within five minutes.');

/** Server path for the website intake worker: header `X-Ops-Signature: t=<unix>,v1=<hex HMAC-SHA256(OPS_FORM_INTAKE_SECRET, t + '.' + body)>`,
 *  5-minute window, replay of the same signature is a no-op. Body `{ formKey, values, utm?, pageUrl?, visitorId?, submittedAt?, clickIds? }`
 *  (clickIds: P5 5.K, unknown keys dropped). */
export async function submitIntake(db: Db, rawBody: string, signature: string | null, opts?: { now?: Date }): Promise<{ status: string; submissionId: string }> {
  const now = opts?.now ?? new Date();
  const secret = process.env.OPS_FORM_INTAKE_SECRET?.trim();
  if (!secret) throw new OpsError('UNAVAILABLE', 'Form intake is not configured.', 'Set OPS_FORM_INTAKE_SECRET.');
  if (typeof rawBody !== 'string' || rawBody.length > BODY_MAX) throw invalid('The intake body is too large.');
  const m = typeof signature === 'string' ? /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(signature.trim()) : null;
  if (!m) throw unauth();
  const t = Number(m[1]);
  if (!Number.isFinite(t) || Math.abs(now.getTime() / 1000 - t) > INTAKE_WINDOW_S) throw unauth();
  const expected = createHmac('sha256', secret).update(`${m[1]}.${rawBody}`, 'utf8').digest();
  const given = Buffer.from(m[2]!, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw unauth();

  const dedupeKey = `i:${m[2]}`;
  const prior = await existing(db, dedupeKey);
  if (prior) return { status: prior.status, submissionId: prior.id };

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    body = parsed as Record<string, unknown>;
  } catch {
    throw invalid('The intake body is not valid JSON.');
  }
  const visitorId = typeof body.visitorId === 'string' && VISITOR_RE.test(body.visitorId) ? body.visitorId : null;
  const { form, fields: shown } = await formForRender(db, String(body.formKey ?? ''), { visitorId: visitorId ?? undefined });
  const rawValues = body.values && typeof body.values === 'object' && !Array.isArray(body.values) ? body.values as Record<string, unknown> : {};
  const rawPage = typeof body.pageUrl === 'string' ? body.pageUrl : '';
  const pageUrl = cleanUrl(rawPage);
  const referrer = cleanUrl(typeof body.referrer === 'string' ? body.referrer : '');
  const utm = { ...utmFrom(rawPage), ...utmOf(body.utm) };
  let submittedAt = now;
  if (typeof body.submittedAt === 'string') {
    const d = new Date(body.submittedAt);
    if (Number.isFinite(d.getTime()) && d.getTime() <= now.getTime() + 300_000 && d.getTime() >= now.getTime() - 7 * 86_400_000) submittedAt = d;
  }
  const values = sanitize(validateFields(form.Fields), rawValues, { utm, pageUrl, referrer }, true);
  checkRequired(shown, values, form);
  const clickIds = clickIdsFrom({ ...clickIdsFromUrl(rawPage, submittedAt), ...clickIdsFrom(body.clickIds, submittedAt), capturedAt: undefined }, submittedAt); // P5 5.K
  const r = await accept(db, form, { channel: 'Intake', values, visitorId, pageUrl, referrer, utm, submittedAt, dedupeKey, now, clickIds });
  return { status: r.status, submissionId: r.id };
}

// ── Timeline source `forms` ──────────────────────────────────────────────────────────────────────

/** Timeline source `forms`: a contact's form submissions (spam and rejected excluded) with form name, UTM, page, referrer, consent. */
registerTimelineSource('forms', async (ctx, input): Promise<TimelineItem[]> => {
  if (!has(ctx, 'marketing.view')) return [];
  const co = OBJECTS.Contact!;
  if (!rec.canRead(ctx, co)) return [];
  const scope = [sql`not "is_deleted"`, ...rec.rowScope(ctx, co)];
  const who = input.type === 'Contact' ? sql`"id" = ${input.id}`
    : input.type === 'Account' ? sql`"account_id" = ${input.id}`
    : sql`"id" = (select "primary_contact_id" from "deal" where "id" = ${input.id} and not "is_deleted")`;
  const contacts = sql`select "id" from "contact" where ${sql.join([...scope, who], sql` and `)}`;
  const cur = input.before;
  const found = await rows<Row>(ctx.db, sql`select s."id" as "Id", s."form_id" as "FormId", f."name" as "FormName", s."contact_id" as "ContactId",
      s."status" as "Status", s."channel" as "Channel", s."utm"->>'utm_source' as "UtmSource", s."utm"->>'utm_medium' as "UtmMedium",
      s."utm"->>'utm_campaign' as "UtmCampaign", s."page_url" as "PageUrl", s."referrer" as "Referrer", coalesce(s."consent_given", false) as "ConsentGiven",
      ${sql.raw(ISO('s."submitted_at"'))} as "at"
    from "form_submission" s left join ${sql.raw(`"${OBJECTS.Form!.table}"`)} f on f."id" = s."form_id"
    where s."contact_id" in (${contacts}) and s."status" in ('Accepted', 'PendingConfirm', 'Confirmed')
      ${cur ? sql`and (s."submitted_at", s."id" collate "C") < (${cur.at}::timestamptz, ${cur.id})` : sql``}
    order by s."submitted_at" desc, s."id" collate "C" desc limit ${input.limit}`);
  return found.map((r) => {
    const { at, ...record } = r;
    return { kind: 'form-submission', id: String(r.Id), at: String(at), record: { ...record, SubmittedAt: at } };
  });
});

/** Server-side submission from a trusted integration (no browser checks). Idempotent on externalId. Body: package 5.LG. */
export async function submitExternal(ctx: Ctx, input: { formId: string; externalId: string; values: Record<string, unknown>;
  touch: Touch; consents: { wording: string; granted: boolean }[]; submittedAt: Date }): Promise<{ status: string; submissionId: string; contactId: string }> {
  const externalId = typeof input.externalId === 'string' ? ctl(input.externalId).trim().slice(0, 200) : '';
  if (!externalId) throw invalid('An external submission needs its id from the platform.');
  const dedupeKey = `x:${externalId}`;
  const priorOf = async () => {
    const [r] = await rows<{ id: string; status: string; contact_id: string }>(ctx.db, sql`select "id", "status", "contact_id" from "form_submission" where "dedupe_key" = ${dedupeKey} limit 1`);
    return r ? { status: r.status, submissionId: r.id, contactId: r.contact_id } : null;
  };
  const prior = await priorOf();
  if (prior) return prior;
  const sys = await systemCtx(ctx.db, ctx.now);
  const form = await rec.loadRaw(sys, OBJECTS.Form!, String(input.formId ?? ''), { unscoped: true });
  if (!form) throw new OpsError('NOT_FOUND', 'That form does not exist.', 'Pick a form from the forms list.');
  const fields = validateFields(form.Fields);
  const now = ctx.now;
  const at = input.submittedAt instanceof Date && Number.isFinite(input.submittedAt.getTime()) && input.submittedAt.getTime() <= now.getTime() + 300_000 ? input.submittedAt : now;
  const utm = utmOf(input.touch?.utm);
  const touch: Touch = { ...(input.touch ?? {}), utm, at: iso(at) };
  // Answers: the form's own fields are capped like form values; any other key is kept on the submission only (capped, never on the contact).
  const raw = input.values && typeof input.values === 'object' && !Array.isArray(input.values) ? input.values : {};
  const values = sanitize(fields, raw, { utm, pageUrl: '', referrer: '' }, false);
  const own = new Set(fields.map((f) => f.id));
  let extras = 0;
  for (const [k, v] of Object.entries(raw)) {
    const key = ctl(k).trim().slice(0, 100);
    const text = typeof v === 'string' ? ctl(v).trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
    if (!key || !text || own.has(k) || own.has(key) || key in values || extras >= 40) continue;
    values[key] = text.slice(0, VALUE_MAX);
    extras += 1;
    if (JSON.stringify(values).length > VALUES_MAX_BYTES) { delete values[key]; break; }
  }
  const wordings = (Array.isArray(input.consents) ? input.consents : [])
    .filter((c) => c && c.granted === true && typeof c.wording === 'string' && c.wording.trim())
    .map((c) => ctl(c.wording).trim().slice(0, 1000));
  const typeId = typeof form.SubscriptionTypeId === 'string' && form.SubscriptionTypeId ? form.SubscriptionTypeId : undefined;
  let out: { id: string; status: string; contactId: string };
  try {
    out = await withTx(sys, async (tx) => {
      const { contactId, created } = await matchOrCreateContact(tx, values, form, touch);
      if (created) await rec.update(tx, 'Contact', contactId, { Source: 'LinkedIn Lead Gen' }, { system: true });
      // Ruling 6: only a ticked consent on the platform form records an opt-in, with its wording; it never overrides an opt-out.
      const address = String(values[emailField(fields)!.id] ?? '').toLowerCase();
      let consentEventId: string | null = null;
      if (wordings.length) {
        const st = (await consentState(tx, [address]))[address];
        const optedOut = st?.all === 'out' || (!!typeId && st?.types[typeId] === 'out');
        if (!optedOut) {
          for (const wording of wordings) {
            const ev = await recordConsent(tx, { address, contactId, subscriptionTypeId: typeId, action: 'OptIn', source: 'LeadGen', wording });
            consentEventId ??= ev.Id as string;
          }
        }
      }
      const given = consentEventId !== null;
      const [id] = await ledger.append(tx, 'FormSubmission', [{
        FormId: form.Id, ContactId: contactId, VisitorId: null, Values: values, Utm: Object.keys(utm).length ? utm : null, PageUrl: null, Referrer: null,
        Channel: 'LeadGen', ExternalId: externalId, Status: 'Accepted', ConsentGiven: given, ConsentWording: given ? wordings.join(' | ').slice(0, 2000) : null,
        ConsentEventId: consentEventId, SubmittedAt: iso(at), DedupeKey: dedupeKey,
      }]);
      await recordWebEvent(tx, {
        VisitorId: null, ContactId: contactId, SessionId: null, Type: 'FormSubmit', Name: 'FormSubmit', Url: null, Path: null, Referrer: null,
        Utm: Object.keys(utm).length ? utm : null, Properties: { formId: form.Id, submissionId: id }, IsBot: false, Source: 'Form',
        EventKey: `form:${id!}`, OccurredAt: iso(at), ReceivedAt: iso(now),
      });
      await tx.db.execute(sql`update ${sql.raw(`"${OBJECTS.Form!.table}"`)} set "submissions" = coalesce("submissions", 0) + 1 where "id" = ${form.Id}`);
      await formSubmittedSignal(tx, form, id!, contactId);
      return { id: id!, status: 'Accepted', contactId };
    });
  } catch (e) {
    if (!isUnique(e)) throw e;
    const again = await priorOf();
    if (!again) throw e;
    return again;
  }
  await applyFormActions(sys, form, out.contactId);
  return { status: out.status, submissionId: out.id, contactId: out.contactId };
}
