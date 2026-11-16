/** Form definitions, field validation, progressive fields, render model, embed snippet (package 3.1). */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { need, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { col } from '../platform/fields';
import { OBJECTS } from '../platform/objects';
import * as rec from '../platform/records';
import type { FieldType, FormField } from './p3-types';

const TYPES: readonly FieldType[] = ['text', 'email', 'phone', 'textarea', 'select', 'checkbox', 'hidden', 'consent', 'text_consent'];
const HIDDEN_SOURCES = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'page_url', 'referrer'] as const;
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const MAX_FIELDS = 50;
const MAX_OPTIONS = 100;
const DEFAULT_FIELDS: FormField[] = [{ id: 'email', type: 'email', label: 'Email', maps: 'Email', required: true }];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const bad = (path: string, what: string) => invalid(`${path}: ${what}`, 'Fix that field in the form builder and save again.', { path });

/** Returns a clean copy of the field list. Throws VALIDATION naming the path of the bad field; exactly one email field is required. */
export function validateFields(fields: unknown): FormField[] {
  if (!Array.isArray(fields)) throw bad('fields', 'must be a list of fields.');
  if (fields.length === 0 || fields.length > MAX_FIELDS) throw bad('fields', `must hold between 1 and ${MAX_FIELDS} fields.`);
  const out: FormField[] = [];
  const ids = new Set<string>();
  fields.forEach((raw, i) => {
    const p = `fields[${i}]`;
    if (!isObj(raw)) throw bad(p, 'must be an object.');
    const id = raw.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) throw bad(`${p}.id`, 'must start with a letter and use only letters, digits, - and _ (40 characters at most).');
    if (ids.has(id)) throw bad(`${p}.id`, `"${id}" is used by another field.`);
    ids.add(id);
    const type = raw.type;
    if (typeof type !== 'string' || !TYPES.includes(type as FieldType)) throw bad(`${p}.type`, `must be one of ${TYPES.join(', ')}.`);
    const label = typeof raw.label === 'string' ? raw.label.trim() : '';
    // A text_consent label is the wording override; blank means the box shows TextSettings.ConsentWording.
    if ((!label && type !== 'text_consent') || label.length > 200) throw bad(`${p}.label`, 'is required and at most 200 characters.');
    const f: FormField = { id, type: type as FieldType, label };
    if (raw.maps !== undefined && raw.maps !== null && raw.maps !== '') {
      if (typeof raw.maps !== 'string' || raw.maps.length > 80 || !/^[A-Za-z][A-Za-z0-9_.]*$/.test(raw.maps)) throw bad(`${p}.maps`, 'must be a field name or blank.');
      f.maps = raw.maps;
    }
    if (raw.required !== undefined) {
      if (typeof raw.required !== 'boolean') throw bad(`${p}.required`, 'must be true or false.');
      f.required = raw.required;
    }
    if (type === 'select') {
      const o = raw.options;
      if (!Array.isArray(o) || o.length === 0 || o.length > MAX_OPTIONS) throw bad(`${p}.options`, `a select needs between 1 and ${MAX_OPTIONS} options.`);
      if (!o.every((x) => typeof x === 'string' && x.trim() !== '' && x.length <= 200)) throw bad(`${p}.options`, 'every option must be text of 1 to 200 characters.');
      f.options = o.map((x: string) => x.trim());
    } else if (raw.options !== undefined && raw.options !== null) {
      const o = raw.options;
      if (!Array.isArray(o) || o.length > MAX_OPTIONS || !o.every((x) => typeof x === 'string' && x.length <= 200)) throw bad(`${p}.options`, 'must be a list of text.');
      if (o.length) f.options = o as string[];
    }
    if (raw.maxLength !== undefined && raw.maxLength !== null) {
      if (typeof raw.maxLength !== 'number' || !Number.isInteger(raw.maxLength) || raw.maxLength < 1 || raw.maxLength > 10000) throw bad(`${p}.maxLength`, 'must be a whole number from 1 to 10000.');
      f.maxLength = raw.maxLength;
    }
    if (raw.hiddenSource !== undefined && raw.hiddenSource !== null) {
      if (typeof raw.hiddenSource !== 'string' || !(HIDDEN_SOURCES as readonly string[]).includes(raw.hiddenSource)) throw bad(`${p}.hiddenSource`, `must be one of ${HIDDEN_SOURCES.join(', ')}.`);
      f.hiddenSource = raw.hiddenSource as FormField['hiddenSource'];
    }
    if (raw.progressive !== undefined && raw.progressive !== null) {
      if (!isObj(raw.progressive) || typeof raw.progressive.replaces !== 'string' || !raw.progressive.replaces) throw bad(`${p}.progressive.replaces`, 'must name the id of the field it replaces.');
      f.progressive = { replaces: raw.progressive.replaces };
    }
    out.push(f);
  });
  out.forEach((f, i) => {
    if (!f.progressive) return;
    const target = out.find((x) => x.id === f.progressive!.replaces);
    if (!target || target.id === f.id || target.progressive) throw bad(`fields[${i}].progressive.replaces`, `"${f.progressive.replaces}" is not another field on this form.`);
  });
  const emails = out.filter((f) => f.type === 'email' && !f.progressive);
  if (emails.length !== 1) throw bad('fields', `a form needs exactly one email field (found ${emails.length}).`);
  const tc = out.findIndex((f) => f.type === 'text_consent');
  if (tc >= 0 && !out.some((f) => f.type === 'phone')) throw bad(`fields[${tc}]`, 'a text consent checkbox needs a phone field on the same form.');
  return out;
}

const blank = (v: unknown) => typeof v !== 'string' || v.trim() === '';

function assertConsentWording(fields: FormField[], wording: unknown): void {
  if (fields.some((f) => f.type === 'consent') && blank(wording)) {
    throw invalid('This form has a consent checkbox but no consent wording.', 'Write the exact words shown beside the checkbox, then publish.');
  }
}

/** The text consent wording a text_consent field shows: its label when set, else TextSettings.ConsentWording ('' when neither). */
export async function textConsentWording(db: Db, field: FormField): Promise<string> {
  if (field.label.trim()) return field.label;
  const [r] = await rows<{ w: string | null }>(db, sql`select "consent_wording" as "w" from "text_settings" where "name" = 'default' and not "is_deleted" limit 1`);
  return typeof r?.w === 'string' ? r.w : '';
}

async function assertTextWording(db: Db, fields: FormField[]): Promise<void> {
  for (const f of fields) {
    if (f.type === 'text_consent' && blank(await textConsentWording(db, f))) {
      throw invalid('This form has a text consent checkbox but no text consent wording.', 'Write the wording in the text settings, or give the checkbox its own wording, then publish.');
    }
  }
}

/** Creates a Draft form (marketing.edit) with a fresh 22-character Key. */
export async function createForm(ctx: Ctx, input: { name: string; fields?: FormField[] }): Promise<Row> {
  need(ctx, 'marketing.edit');
  const name = (input.name ?? '').trim();
  if (!name) throw invalid('A form needs a name.', 'Give the form a name and try again.');
  const fields = validateFields(input.fields ?? DEFAULT_FIELDS);
  return rec.create(ctx, 'Form', { Name: name, Key: randomBytes(16).toString('base64url'), Status: 'Draft', Fields: fields }, { system: true });
}

/** Changes a Draft or Live form (marketing.edit); fields are re-validated. */
export async function updateForm(ctx: Ctx, id: string, patch: Partial<Pick<Row, string>>): Promise<Row> {
  need(ctx, 'marketing.edit');
  const cur = await rec.get(ctx, 'Form', id);
  if (cur.Status === 'Archived') throw invalid('An archived form cannot be changed.', 'Create a new form instead.');
  const next: Row = { ...patch };
  if (next.Fields !== undefined) next.Fields = validateFields(next.Fields);
  if (cur.Status === 'Live') {
    assertConsentWording((next.Fields ?? cur.Fields) as FormField[], 'ConsentWording' in next ? next.ConsentWording : cur.ConsentWording);
    await assertTextWording(ctx.db, (next.Fields ?? cur.Fields) as FormField[]);
  }
  return rec.update(ctx, 'Form', id, next);
}

/** Makes the form Live; consent wording is required when a consent field exists. */
export async function publishForm(ctx: Ctx, id: string): Promise<Row> {
  need(ctx, 'marketing.edit');
  const cur = await rec.get(ctx, 'Form', id);
  if (cur.Status === 'Archived') throw invalid('An archived form cannot be published.', 'Create a new form instead.');
  if (cur.Status === 'Live') return cur;
  const fields = validateFields(cur.Fields);
  assertConsentWording(fields, cur.ConsentWording);
  await assertTextWording(ctx.db, fields);
  return rec.update(ctx, 'Form', id, { Status: 'Live' }, { system: true });
}

/** Archives the form; its URL then answers that it is no longer available. */
export async function archiveForm(ctx: Ctx, id: string): Promise<Row> {
  need(ctx, 'marketing.edit');
  await rec.get(ctx, 'Form', id);
  return rec.update(ctx, 'Form', id, { Status: 'Archived' }, { system: true });
}

/** Select list for the named fields of a registry object, aliased to field names (names come from the registry, never from input). */
function selectList(object: string, names?: string[], prefix = ''): string {
  const o = OBJECTS[object]!;
  return (names ?? Object.keys(o.fields)).filter((n) => o.fields[n]).map((n) => `${prefix}"${col(n)}" as "${n}"`).join(', ');
}

/** True when the contact (or its account) already holds a non-blank value for the Contact or Account field `name`. */
async function knownValue(db: Db, contactId: string, name: string): Promise<boolean> {
  const contact = OBJECTS.Contact!;
  const account = OBJECTS.Account!;
  const empty = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
  if (contact.fields[name] && !contact.fields[name]!.secret) {
    const [r] = await rows(db, sql`select ${sql.raw(selectList('Contact', [name]))} from ${sql.raw(`"${contact.table}"`)} where "id" = ${contactId} and not "is_deleted"`);
    return !!r && !empty(r[name]);
  }
  if (account.fields[name] && !account.fields[name]!.secret) {
    const [r] = await rows(db, sql`select ${sql.raw(selectList('Account', [name], 'a.'))}
      from ${sql.raw(`"${contact.table}"`)} c join ${sql.raw(`"${account.table}"`)} a on a."id" = c."account_id" and not a."is_deleted"
      where c."id" = ${contactId} and not c."is_deleted"`);
    return !!r && !empty(r[name]);
  }
  return false;
}

/**
 * Public render model: fields after progressive replacement for a known visitor; never returns other contacts' data.
 * Contact values only decide which fields are shown: prefill is always empty.
 */
export async function formForRender(db: Db, key: string, opts?: { visitorId?: string }): Promise<{ form: Row; fields: FormField[]; prefill: Record<string, string> }> {
  const table = OBJECTS.Form!.table;
  const [form] = typeof key === 'string' && key.length > 0 && key.length <= 64
    ? await rows(db, sql`select ${sql.raw(selectList('Form'))} from ${sql.raw(`"${table}"`)} where "key" = ${key} and not "is_deleted"`)
    : [];
  if (!form || form.Status === 'Draft') throw notFound('form', 'that link');
  if (form.Status === 'Archived') throw new OpsError('UNAVAILABLE', 'This form is no longer available.', 'Ask the person who sent you the link for a current one.');
  const all = validateFields(form.Fields);
  let contactId: string | null = null;
  if (form.ProgressiveFields && opts?.visitorId && opts.visitorId.length <= 64) {
    const [v] = await rows<{ c: string | null }>(db, sql`select "contact_id" as "c" from "visitor" where "visitor_id" = ${opts.visitorId}`);
    contactId = v?.c ?? null;
  }
  const out: FormField[] = [];
  for (const f of all) {
    if (f.progressive) continue;
    const repl = contactId && f.maps ? all.find((x) => x.progressive?.replaces === f.id) : undefined;
    if (repl && (await knownValue(db, contactId!, f.maps!))) {
      const { progressive: _drop, ...shown } = repl;
      out.push(shown);
    } else out.push(f);
  }
  // The text consent box shows its exact wording: the model carries it in the label.
  const shown = await Promise.all(out.map(async (f) => (f.type === 'text_consent' ? { ...f, label: await textConsentWording(db, f) } : f)));
  return { form, fields: shown, prefill: {} };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** The script tag and iframe snippets for embedding the form; the key is escaped. */
export function embedSnippet(form: Row, linksBase: string): { script: string; iframe: string } {
  const base = esc(String(linksBase).replace(/\/+$/, ''));
  const key = esc(String(form.Key ?? ''));
  return {
    script: `<script async src="${base}/p/f/embed.js?k=${key}"></script>`,
    iframe: `<iframe src="${base}/p/f/${key}" title="Form" width="100%" height="600" style="border:0" loading="lazy"></iframe>`,
  };
}
