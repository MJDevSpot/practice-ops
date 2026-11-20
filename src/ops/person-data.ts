/**
 * Person-data handlers (package 6.D): one per object that can hold a person's email, phone, name or ContactId. The drift
 * test fails when an object has such a field and no handler, which is how Phase 5 tables are caught when they land.
 *
 * Handlers write with plain SQL on the caller's transaction. `src/ops/privacy.ts` calls `erase` only inside a
 * transaction that has set the erasure setting locally (append-only ledgers and consent rows refuse otherwise), and
 * writes the single audit event itself: a per-row audit would copy the person's data into the append-only audit log,
 * and a record-verb delete is a soft delete that leaves the row in place.
 */
import { sql, type SQL } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import type { Ctx } from '../platform/context';
import { blobStore } from '../platform/collab/blob';
import { col, type ObjectDef } from '../platform/fields';
import { OBJECT_LIST, OBJECTS } from '../platform/objects';
import type { PersonHandler, PersonKeys } from './p6-types';

/** What an erase writes into a person's name fields and over their name in kept free text. */
export const DELETED_NAME = 'Deleted person';

// ── SQL helpers (bound values only; table and column names come from the registry or literals here) ───────────────
const ident = (name: string) => sql.raw(`"${name}"`);
const list = (xs: string[]): SQL => sql`(select jsonb_array_elements_text(${JSON.stringify(xs)}::jsonb))`;
/** `expr in (values)`, false for an empty list. */
const inList = (expr: SQL, xs: string[]): SQL => (xs.length ? sql`${expr} in ${list(xs)}` : sql`false`);
const lowerIn = (column: string, xs: string[]): SQL => inList(sql`lower(${ident(column)})`, xs.map((x) => x.toLowerCase()));
/** True when the column's text (any type, cast) contains any needle, case-insensitively. */
const mentions = (column: string, needles: string[]): SQL => (needles.length
  ? sql`exists (select 1 from jsonb_array_elements_text(${JSON.stringify(needles.map((x) => x.toLowerCase()))}::jsonb) n where position(n in lower(coalesce(${ident(column)}::text, ''))) > 0)`
  : sql`false`);
const anyOf = (conds: SQL[]): SQL => sql`(${sql.join(conds, sql` or `)})`;
const notNull = (cols: string[]): SQL => anyOf(cols.map((c) => sql`${ident(c)} is not null`));
const count = (r: unknown): number => {
  const x = r as { rowCount?: number; affectedRows?: number; rows?: unknown[] };
  return x.rowCount ?? x.affectedRows ?? 0;
};

/** Everything that identifies the person in free text: emails, phones (as stored and as digits) and names. */
export function needlesOf(p: PersonKeys): string[] {
  const digits = p.phones.map((x) => x.replace(/\D/g, '')).filter((x) => x.length >= 7).map((x) => x.slice(-10));
  return [...new Set([...p.emails, ...p.phones, ...digits, ...p.names].map((x) => x.trim()).filter((x) => x.length >= 2))];
}

const reEscape = (s: string) => s.replace(/[\\.^$|?*+()[\]{}-]/g, '\\$&');
/** A Postgres regular expression matching the person's names (whole words), emails and phones. null: nothing to match. */
function pattern(p: PersonKeys): string | null {
  const names = p.names.filter((x) => x.trim().length >= 2).map((x) => `\\m${reEscape(x.trim())}\\M`);
  const other = [...p.emails, ...p.phones].filter(Boolean).map(reEscape);
  const all = [...names, ...other];
  return all.length ? all.join('|') : null;
}

// ── Handler construction ───────────────────────────────────────────────────────────────────────────────────────────
interface Spec {
  object: string;
  mode: PersonHandler['mode'];
  reason?: string;
  /** Rows of this object that still hold this person's data (so a finished erase finds nothing). */
  where?: (p: PersonKeys) => SQL;
  /**
   * The same rows as `where`, as independently indexed alternatives (`where` is their OR). Finds and counts run one query
   * per arm joined by union, because Postgres plans an OR with `order by "id" limit` as a walk of the primary key.
   */
  arms?: (p: PersonKeys) => SQL[];
  erase?: (ctx: Ctx, ids: string[], p: PersonKeys) => Promise<number>;
  /** Rows whose audit history may hold the person, when wider than `where` (kept rows linked to them). */
  auditWhere?: (p: PersonKeys) => SQL;
}

const BATCH_FINDERS = new WeakMap<PersonHandler, (ctx: Ctx, p: PersonKeys, limit: number) => Promise<string[]>>();

/** Up to `limit` ids `h.find` would return, in id order; the erase job uses it so it never loads more than one batch. */
export async function findBatch(h: PersonHandler, ctx: Ctx, p: PersonKeys, limit: number): Promise<string[]> {
  const f = BATCH_FINDERS.get(h);
  return f ? f(ctx, p, limit) : (await h.find(ctx, p)).slice(0, limit);
}

/** How many rows `h.find` would return, without loading them. */
export async function countRows(h: PersonHandler, ctx: Ctx, p: PersonKeys): Promise<number> {
  const s = SPECS.get(h);
  if (!s?.where) return 0;
  const o = OBJECTS[h.object]!;
  const [r] = await rows<{ n: string }>(ctx.db, s.arms
    ? sql`select count(*) as n from (${unionIds(o.table, s.arms(p))}) c`
    : sql`select count(*) as n from ${ident(o.table)} where ${s.where(p)}`);
  return Number(r?.n ?? 0);
}

const SPECS = new WeakMap<PersonHandler, Spec>();

/**
 * Distinct ids of `table` matching any arm, one select per arm joined by union. With `limit`, each arm keeps its first
 * `limit` ids: the arm's rows are fenced (`offset 0`) so its own index finds them, then sorted, rather than the planner
 * walking the primary key in id order and filtering every row.
 */
function unionIds(table: string, arms: SQL[], limit?: number): SQL {
  const one = (a: SQL) => (limit
    ? sql`(select "id" from (select "id" from ${ident(table)} where ${a} offset 0) a order by "id" limit ${limit})`
    : sql`select "id" from ${ident(table)} where ${a}`);
  return sql`select "id" from (${sql.join(arms.map(one), sql` union `)}) u`;
}

/** Registry columns as field names (secret fields left out), for exports. */
async function exportRows(ctx: Ctx, o: ObjectDef, ids: string[]): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  const cols = Object.entries(o.fields).filter(([, d]) => !d.secret).map(([n]) => `"${col(n)}" as "${n}"`).join(', ');
  for (let i = 0; i < ids.length; i += 500) {
    out.push(...await rows<Row>(ctx.db, sql`select ${sql.raw(cols)} from ${ident(o.table)} where ${inList(sql`"id"`, ids.slice(i, i + 500))} order by "id"`));
  }
  return out;
}

function handler(s: Spec): PersonHandler {
  const o = OBJECTS[s.object];
  if (!o) throw new Error(`Person handler for unknown object ${s.object}`);
  const find = async (ctx: Ctx, p: PersonKeys, limit?: number): Promise<string[]> => {
    if (!s.where) return [];
    const cut = limit ? sql`limit ${limit}` : sql``;
    const r = await rows<{ id: string }>(ctx.db, s.arms
      ? sql`${unionIds(o.table, s.arms(p), limit)} order by "id" ${cut}`
      : sql`select "id" from ${ident(o.table)} where ${s.where(p)} order by "id" ${cut}`);
    return r.map((x) => x.id);
  };
  const h: PersonHandler = {
    object: s.object, mode: s.mode, reason: s.reason,
    find: (ctx, p) => find(ctx, p),
    erase: async (ctx, ids, p) => (ids.length && s.erase ? s.erase(ctx, ids, p) : 0),
    export: async (ctx, ids) => (ids.length ? exportRows(ctx, o, ids) : []),
  };
  BATCH_FINDERS.set(h, (ctx, p, limit) => find(ctx, p, limit));
  SPECS.set(h, s);
  return h;
}

/** Hard delete by id. */
const del = (table: string) => async (ctx: Ctx, ids: string[]) =>
  count(await ctx.db.execute(sql`delete from ${ident(table)} where ${inList(sql`"id"`, ids)}`));
/** Sets the columns to null by id. */
const nulls = (table: string, cols: string[]) => async (ctx: Ctx, ids: string[]) =>
  count(await ctx.db.execute(sql`update ${ident(table)} set ${sql.join(cols.map((c) => sql`${ident(c)} = null`), sql`, `)} where ${inList(sql`"id"`, ids)}`));

const byContact = (p: PersonKeys) => sql`"contact_id" = ${p.contactId}`;
/** A spec whose rows are the union of independently indexed arms; `where` is their OR (audit lookups use it). */
const armed = (s: Omit<Spec, 'where' | 'arms'>, arms: (p: PersonKeys) => SQL[]): Spec => ({ ...s, arms, where: (p) => anyOf(arms(p)) });
const deleteByContact = (object: string): Spec => ({ object, mode: 'delete', where: byContact, erase: del(OBJECTS[object]!.table) });

/** True when the text column (or jsonb, as text) matches the person's pattern. */
const matches = (c: string, re: string, json: boolean): SQL => sql`${ident(c)}${json ? sql`::text` : sql``} ~* ${re}`;
/** `c = c` with the person's names, emails and phones replaced; a jsonb column is rewritten as text inside its strings. */
const replaced = (c: string, re: string, json: boolean): SQL => (json
  ? sql`${ident(c)} = regexp_replace(${ident(c)}::text, ${re}, ${DELETED_NAME}, 'gi')::jsonb`
  : sql`${ident(c)} = regexp_replace(${ident(c)}, ${re}, ${DELETED_NAME}, 'gi')`);

/** Kept registry rows (deals, contracts) linked to the person: their name is replaced in the free-text and jsonb columns. */
function scrub(object: string, link: (p: PersonKeys) => SQL, cols: string[], jsonCols: string[] = []): Spec {
  const table = OBJECTS[object]!.table;
  const all = [...cols.map((c) => [c, false] as const), ...jsonCols.map((c) => [c, true] as const)];
  return {
    object, mode: 'anonymise', auditWhere: link,
    where: (p) => {
      const re = pattern(p);
      return re ? sql`${link(p)} and ${anyOf(all.map(([c, j]) => matches(c, re, j)))}` : sql`false`;
    },
    erase: async (ctx, ids, p) => {
      const re = pattern(p);
      if (!re) return 0;
      const sets = all.map(([c, j]) => replaced(c, re, j));
      return count(await ctx.db.execute(sql`update ${ident(table)} set ${sql.join(sets, sql`, `)} where ${inList(sql`"id"`, ids)}`));
    },
  };
}

/** The person's visitor ids as an array, for `"visitor_id" = any(...)`: unlike `in (select ...)` it lets the planner use the visitor index. */
const visitorsOf = (p: PersonKeys) => sql`array(select "visitor_id" from "visitor" where "contact_id" = ${p.contactId})`;
/** `expr = any(values)`, false for an empty list; an index on `expr` can serve it. */
const anyIn = (expr: SQL, xs: string[]): SQL => (xs.length ? sql`${expr} = any(array${list(xs)})` : sql`false`);
const activitiesOf = (p: PersonKeys) => anyOf([
  sql`"id" in (select "activity_id" from "activity_link" where "target_type" = 'Contact' and "target_id" = ${p.contactId})`,
  sql`"id" in (select "activity_id" from "booking" where "contact_id" = ${p.contactId} and "activity_id" is not null)`,
  lowerIn('from_address', p.emails),
  mentions('participants', p.emails),
]);
// ── Column classification (6.D3): every column of every anonymised or kept table, in one place ───────────────────────
/** Columns every registry table shares (ledgers have id and created_date only); never person data. */
const SYSTEM_COLUMNS = new Set(['id', 'owner_id', 'created_date', 'created_by_id', 'last_modified_date', 'last_modified_by_id', 'system_modstamp', 'is_deleted', 'deleted_date']);
/**
 * erased: nulled or replaced by the handler where it holds the person; kept: stays, with the reason; notPerson: ids of
 * non-person records, picklists, counts, statuses, timestamps. Rows of `delete` handlers go whole; `none` handlers hold
 * no contact data (their reason). The drift test reads every column from the database and fails on one not listed.
 */
export interface ColumnClasses { erased: string[]; kept: Record<string, string>; notPerson: string[] }
const LINK = 'Link to the contact, which is anonymised in place; reports and counts still group by it.';
export const PERSON_COLUMNS: Record<string, ColumnClasses> = {
  Contact: {
    erased: ['name', 'first_name', 'last_name', 'title', 'department', 'email', 'phone', 'mobile_phone', 'description', 'custom', 'time_zone', 'linked_in_url',
      'import_key', 'first_touch', 'latest_touch', 'text_number', 'phone_issue',
      'salutation', 'mailing_street', 'mailing_city', 'mailing_state', 'mailing_postal_code', 'mailing_country', 'birthdate', 'assistant_name', 'assistant_phone',
      // Who the erased person reports to is part of their own record and is cleared; other contacts reporting to them keep the link to the anonymised row.
      'reports_to_id', 'do_not_call',
      // On the erased contact, who referred them is part of their own record and is cleared. Other contacts' and accounts'
      // ReferredByContactId pointing at the erased contact stay as links (Account below: LINK), to the anonymised row.
      'referred_by_contact_id'],
    kept: {},
    notPerson: ['account_id', 'preferred_contact_method', 'lifecycle_stage', 'source', 'merged_into_id', 'sends_since_engagement', 'last_engaged_at', 'fit_score',
      'engagement_score', 'score_label', 'first_seen_at'],
  },
  Deal: {
    erased: ['name', 'description', 'next_step', 'custom'],
    kept: { primary_contact_id: LINK },
    notPerson: ['account_id', 'pipeline_id', 'stage_id', 'amount', 'close_date', 'probability', 'forecast_category', 'status', 'stage_entered_at', 'closed_date',
      'source', 'lost_reason', 'converted_contract_id', 'import_key', 'type', 'primary_campaign_id', 'expected_revenue'],
  },
  Contract: {
    erased: ['name', 'description'],
    kept: {
      customer_signed_by_id: 'Who signed is part of the contract record; it points at the anonymised contact.',
      document_url: 'Link to the signed contract document, the company\'s legal record of the agreement.',
    },
    notPerson: ['contract_number', 'account_id', 'status', 'billing_model', 'start_date', 'end_date', 'contract_term', 'signed_date', 'originating_deal_id', 'is_internal'],
  },
  Account: {
    erased: ['phone', 'description', 'custom'],
    kept: {
      name: 'An account is a company; its name is the company\'s, not the person\'s.',
      website: 'The company\'s website.', domain: 'The company\'s email and web domain.',
      billing_street: 'The company\'s billing address.', billing_city: 'The company\'s billing address.', billing_state: 'The company\'s billing address.',
      billing_postal_code: 'The company\'s billing address.', billing_country: 'The company\'s billing address.',
      shipping_street: 'The company\'s shipping address.', shipping_city: 'The company\'s shipping address.', shipping_state: 'The company\'s shipping address.',
      shipping_postal_code: 'The company\'s shipping address.', shipping_country: 'The company\'s shipping address.',
      account_number: 'The firm\'s own number for the company.', site: 'Which location of the company this is.',
      referred_by_contact_id: LINK,
    },
    notPerson: ['type', 'status', 'industry', 'parent_id', 'import_key', 'merged_into_id', 'annual_revenue', 'number_of_employees', 'rating', 'ownership', 'account_source'],
  },
  Send: {
    erased: ['to_address', 'to_phone', 'text_body', 'block_detail', 'dedupe_key'],
    kept: { contact_id: LINK },
    notPerson: ['origin', 'broadcast_id', 'enrollment_id', 'step_number', 'email_id', 'email_version_id', 'variant', 'class', 'channel', 'subscription_type_id',
      'sending_domain_id', 'mailbox_connection_id', 'status', 'block_reason', 'defer_reason', 'scheduled_for', 'sending_at', 'sent_at', 'provider_message_id',
      'thread_id', 'redirected', 'delivered_at', 'first_open_at', 'first_click_at', 'bounced_at', 'bounce_type', 'complained_at', 'unsubscribed_at', 'replied_at',
      'automation_run_id', 'automation_step_id', 'medium', 'from_phone', 'text_template_id', 'text_version', 'segments', 'encoding', 'short_key', 'error_code',
      'inbound_text_id'],
  },
  MessageEvent: {
    erased: ['detail'], kept: { contact_id: LINK },
    notPerson: ['send_id', 'type', 'bounce_type', 'link_index', 'is_bot', 'is_machine_open', 'source', 'provider_event_id', 'occurred_at'],
  },
  ConsentEvent: {
    erased: ['contact_id', 'actor_id'],
    kept: {
      email_address: 'The address the consent was given for: legal evidence, and what later sends are checked against.',
      wording: 'The consent wording shown (the form\'s text, not the person\'s): legal evidence.',
    },
    notPerson: ['subscription_type_id', 'action', 'source', 'occurred_at'],
  },
  Suppression: {
    erased: ['note'], kept: { email_address: 'The address must stay suppressed so nothing is sent to it again.' },
    notPerson: ['reason', 'source_event_id', 'lifted_at', 'lifted_by_id'],
  },
  TextConsentEvent: {
    erased: ['contact_id', 'actor_id', 'evidence', 'inbound_text_id', 'confirmation_send_id'],
    kept: {
      phone: 'The number the consent was given for: legal evidence, and what later texts are checked against.',
      wording: 'The consent wording shown (the form\'s text, not the person\'s): legal evidence.',
    },
    notPerson: ['action', 'source', 'occurred_at'],
  },
  NumberSuppression: {
    erased: ['note'], kept: { phone: 'The number must stay suppressed so no text is sent to it again.' },
    notPerson: ['reason', 'source_event_id', 'error_code', 'lifted_at', 'lifted_by_id'],
  },
  Touchpoint: {
    erased: ['utm'], kept: { contact_id: LINK },
    notPerson: ['kind', 'channel', 'campaign_id', 'ad_entity_id', 'platform', 'click_id_type', 'source_type', 'source_id', 'occurred_at', 'touch_key'],
  },
  ConversionUpload: {
    erased: ['payload_preview', 'error'], kept: { contact_id: LINK },
    notPerson: ['ad_account_id', 'platform', 'deal_id', 'event', 'conversion_action', 'click_id_type', 'value', 'currency', 'occurred_at', 'status', 'skip_reason',
      'response_code', 'attempts', 'sent_at', 'upload_key'],
  },
  DeletionRequest: {
    erased: ['contact_id', 'export_attachment_id'],
    kept: { subject_hash: 'Keyed hash of the email and number, so a later request can be matched to this one without keeping either.' },
    notPerson: ['name', 'kind', 'status', 'requested_by_id', 'confirmed_by_id', 'confirmed_at', 'completed_at', 'counts', 'expires_at', 'error'],
  },
};

/**
 * How a column of a handled object is treated by the erase: 'erased', 'deleted' (the row goes), 'kept' (with a reason)
 * or 'none' (not person data). null when the object has no handler or the column is not classified.
 */
export function columnClass(object: string, column: string): 'erased' | 'deleted' | 'kept' | 'none' | null {
  const h = PERSON_HANDLERS.find((x) => x.object === object);
  if (!h) return null;
  if (h.mode === 'delete') return 'deleted';
  if (h.mode === 'none') return 'none';
  const c = PERSON_COLUMNS[object];
  if (!c) return null;
  if (c.erased.includes(column)) return 'erased';
  if (Object.hasOwn(c.kept, column)) return 'kept';
  return c.notPerson.includes(column) || SYSTEM_COLUMNS.has(column) ? 'none' : null;
}

/** The contact's erased columns other than the two name columns, which become DELETED_NAME. */
const CONTACT_PERSON_COLS = PERSON_COLUMNS.Contact!.erased.filter((c) => c !== 'name' && c !== 'last_name');
const ERASED_DOMAIN = '@erased.invalid';
/** A Send still holding the person: a real address or number, its rendered text, block detail, or a key naming them. */
const sendHolds = (p: PersonKeys): SQL => anyOf([
  sql`("to_address" is not null and "to_address" not like ${'%' + ERASED_DOMAIN})`,
  sql`("to_phone" is not null and "to_phone" not like 'erased:%')`,
  notNull(['text_body', 'block_detail']),
  mentions('dedupe_key', [...p.emails, ...p.phones]),
]);
const TEXT_CONSENT_LINKS = PERSON_COLUMNS.TextConsentEvent!.erased;

const SPEC_LIST: Spec[] = [
  // ── CRM activity and collaboration: deleted ──
  {
    object: 'Activity', mode: 'delete', where: activitiesOf,
    erase: async (ctx, ids) => {
      await ctx.db.execute(sql`delete from "activity_link" where ${inList(sql`"activity_id"`, ids)}`);
      return del('activity')(ctx, ids);
    },
  },
  { object: 'Comment', mode: 'delete', where: (p) => sql`"target_type" = 'Contact' and "target_id" = ${p.contactId}`, erase: del('comment') },
  {
    object: 'Attachment', mode: 'delete', where: (p) => sql`"target_type" = 'Contact' and "target_id" = ${p.contactId}`,
    erase: async (ctx, ids) => {
      const keys = await rows<{ k: string | null }>(ctx.db, sql`select "storage_key" as k from "attachment" where ${inList(sql`"id"`, ids)}`);
      for (const { k } of keys) if (k) await blobStore().delete(k);
      return del('attachment')(ctx, ids);
    },
  },
  {
    object: 'Notification', mode: 'delete', erase: del('notification'),
    where: (p) => anyOf([sql`"target_id" = ${p.contactId}`, mentions('title', [...p.emails, ...p.phones, fullName(p)].filter(Boolean)),
      mentions('body', [...p.emails, ...p.phones, fullName(p)].filter(Boolean))]),
  },
  deleteByContact('PortalAccess'),
  // ── Commercial rows keep their numbers; the person's name leaves their free text ──
  scrub('Deal', (p) => anyOf([sql`"primary_contact_id" = ${p.contactId}`, sql`"id" in (select "deal_id" from "deal_contact" where "contact_id" = ${p.contactId})`]),
    ['name', 'description', 'next_step'], ['custom']),
  deleteByContact('DealContact'),
  // The person's relationships to companies (0111): the row, its name and its free-text notes go.
  deleteByContact('AccountContactRelation'),
  scrub('Contract', (p) => sql`"customer_signed_by_id" = ${p.contactId}`, ['name', 'description']),
  {
    object: 'Account', mode: 'anonymise',
    auditWhere: (p) => anyOf([inList(sql`"phone"`, p.phones), sql`"referred_by_contact_id" = ${p.contactId}`]),
    where: (p) => anyOf([inList(sql`"phone"`, p.phones), (() => {
      const re = pattern(p);
      return re ? sql`"referred_by_contact_id" = ${p.contactId} and (${matches('description', re, false)} or ${matches('custom', re, true)})` : sql`false`;
    })()]),
    erase: async (ctx, ids, p) => {
      const re = pattern(p) ?? '$^';
      return count(await ctx.db.execute(sql`update "account" set
        "phone" = case when ${inList(sql`"phone"`, p.phones)} then null else "phone" end,
        ${replaced('description', re, false)}, ${replaced('custom', re, true)}
        where ${inList(sql`"id"`, ids)}`));
    },
  },
  // ── Marketing: sends keep their counts; events lose their detail ──
  armed({
    // A Send must keep an address for its medium (ck_send_medium_address), so the address becomes a per-row placeholder.
    object: 'Send', mode: 'anonymise',
    erase: async (ctx, ids, p) => count(await ctx.db.execute(sql`update "send" set
      "to_address" = case when "to_address" is null then null else 'erased-' || "id" || ${ERASED_DOMAIN} end,
      "to_phone" = case when "to_phone" is null then null else 'erased:' || "id" end,
      "text_body" = null, "block_detail" = null,
      "dedupe_key" = case when ${mentions('dedupe_key', [...p.emails, ...p.phones])} then 'erased:' || "id" else "dedupe_key" end
      where ${inList(sql`"id"`, ids)}`)),
  }, (p) => [byContact(p), anyIn(sql`lower("to_address")`, p.emails.map((x) => x.toLowerCase())), anyIn(sql`"to_phone"`, p.phones)]
    .map((arm) => sql`${arm} and ${sendHolds(p)}`)),
  { object: 'MessageEvent', mode: 'anonymise', where: (p) => sql`"contact_id" = ${p.contactId} and "detail" is not null`, erase: nulls('message_event', ['detail']) },
  // ── The legal record: kept; only the links to the person and free text are cleared (R3, R7) ──
  {
    object: 'ConsentEvent', mode: 'keep', reason: 'The consent record (address, action, source, wording, time) is kept as legal evidence; only the links to the contact and actor are cleared.',
    where: (p) => sql`${anyOf([byContact(p), lowerIn('email_address', p.emails)])} and ${notNull(['contact_id', 'actor_id'])}`,
    erase: nulls('consent_event', ['contact_id', 'actor_id']),
  },
  {
    object: 'Suppression', mode: 'keep', reason: 'The address must stay suppressed so nothing is sent to it again; the free-text note is cleared.',
    where: (p) => sql`${lowerIn('email_address', p.emails)} and "note" is not null`, erase: nulls('suppression', ['note']),
  },
  {
    object: 'TextConsentEvent', mode: 'keep', reason: 'The text consent record (number, action, source, wording, time) is kept as legal evidence; links and evidence are cleared.',
    where: (p) => sql`${anyOf([byContact(p), inList(sql`"phone"`, p.phones)])} and ${notNull(TEXT_CONSENT_LINKS)}`,
    erase: nulls('text_consent_event', TEXT_CONSENT_LINKS),
  },
  {
    object: 'NumberSuppression', mode: 'keep', reason: 'The number must stay suppressed so no text is sent to it again; the free-text note is cleared.',
    where: (p) => sql`${inList(sql`"phone"`, p.phones)} and "note" is not null`, erase: nulls('number_suppression', ['note']),
  },
  deleteByContact('ListMember'), deleteByContact('SegmentMember'), deleteByContact('Enrollment'), deleteByContact('CampaignMember'),
  // ── Website data stitched to the contact (visitors last: the others find rows through them) ──
  armed({ object: 'WebEvent', mode: 'delete', erase: del('web_event') }, (p) => [byContact(p), sql`"visitor_id" = any(${visitorsOf(p)})`]),
  { object: 'WebSession', mode: 'delete', where: (p) => sql`"visitor_id" = any(${visitorsOf(p)})`, erase: del('web_session') },
  // Lead-gen leads (Phase 5) arrive as submissions with ExternalId li:<lead id>; one that matched no contact is found by its answers.
  armed({ object: 'FormSubmission', mode: 'delete', erase: del('form_submission') },
    (p) => [byContact(p), sql`"visitor_id" = any(${visitorsOf(p)})`, sql`("external_id" is not null and ${mentions('values', [...p.emails, ...p.phones])})`]),
  deleteByContact('Visitor'),
  deleteByContact('ScoreEvent'), deleteByContact('ContactScore'), deleteByContact('Booking'),
  // ── Journeys (step logs first: they are found through the runs) ──
  {
    object: 'AutomationStepLog', mode: 'delete', erase: del('automation_step_log'),
    where: (p) => anyOf([sql`"run_id" in (select "id" from "automation_run" where "contact_id" = ${p.contactId} or ("subject_type" = 'Contact' and "subject_id" = ${p.contactId}))`,
      sql`"record_id" = ${p.contactId}`]),
  },
  { object: 'AutomationSignal', mode: 'delete', where: (p) => anyOf([byContact(p), sql`"subject_type" = 'Contact' and "subject_id" = ${p.contactId}`]), erase: del('automation_signal') },
  { object: 'AutomationRun', mode: 'delete', where: (p) => anyOf([byContact(p), sql`"subject_type" = 'Contact' and "subject_id" = ${p.contactId}`]), erase: del('automation_run') },
  { object: 'InboundText', mode: 'delete', where: (p) => anyOf([byContact(p), inList(sql`"from_phone"`, p.phones)]), erase: del('inbound_text') },
  // ── Phase 5 attribution and ad conversions (6.P5) ──
  {
    // Kept, without UTM values (which can carry anything from a URL): attribution results point at touchpoints, and the
    // TouchKey stops kept sources (anonymised message events) from being collected into a new touchpoint for the person.
    object: 'Touchpoint', mode: 'anonymise',
    where: (p) => sql`${byContact(p)} and "utm" is not null`, erase: nulls('touchpoint', ['utm']),
  },
  {
    // Sent uploads keep their counts (value, status, attempts, response) and lose the payload preview (click id, hashed
    // identifiers) and the platform error text; an upload not yet sent is skipped for good so it never leaves.
    object: 'ConversionUpload', mode: 'anonymise',
    where: (p) => sql`${byContact(p)} and (${notNull(['payload_preview', 'error'])} or "status" in ('Pending', 'DryRun', 'Failed'))`,
    erase: async (ctx, ids) => count(await ctx.db.execute(sql`update "conversion_upload" set "payload_preview" = null, "error" = null,
      "skip_reason" = case when "status" in ('Pending', 'DryRun', 'Failed') then 'NoIdentifier' else "skip_reason" end,
      "status" = case when "status" in ('Pending', 'DryRun', 'Failed') then 'Skipped' else "status" end
      where ${inList(sql`"id"`, ids)}`)),
  },
  // ── Earlier export requests: their files go and they stop pointing at the person ──
  {
    object: 'DeletionRequest', mode: 'anonymise',
    where: (p) => sql`"kind" = 'Export' and "contact_id" = ${p.contactId}`,
    erase: async (ctx, ids) => {
      const files = await rows<{ id: string; k: string | null }>(ctx.db, sql`select a."id", a."storage_key" as k from "attachment" a
        join "deletion_request" r on r."export_attachment_id" = a."id" where ${inList(sql`r."id"`, ids)}`);
      for (const f of files) if (f.k) await blobStore().delete(f.k);
      if (files.length) await ctx.db.execute(sql`delete from "attachment" where ${inList(sql`"id"`, files.map((f) => f.id))}`);
      return count(await ctx.db.execute(sql`update "deletion_request" set "contact_id" = null, "export_attachment_id" = null,
        "status" = case when "status" in ('Pending', 'Confirmed') then 'Cancelled' else "status" end where ${inList(sql`"id"`, ids)}`));
    },
  },
  // ── Objects with a person-shaped field that hold staff or configuration, not contacts ──
  { object: 'User', mode: 'none', reason: 'Staff accounts, not contacts; a person is erased as a contact.' },
  { object: 'MailboxConnection', mode: 'none', reason: 'A staff mailbox address; holds no contact data.' },
  { object: 'SendingDomain', mode: 'none', reason: 'The sender identity (from name and reply-to) is brand configuration.' },
  { object: 'Email', mode: 'none', reason: 'Email templates: the reply-to address is brand configuration, and content is not per person.' },
  { object: 'MercuryCustomer', mode: 'none', reason: 'A billing customer mirrored from the bank and mapped to an account; it changes in Mercury, not here.' },
  // ── The contact last: anonymised in place so deals, quotes and sends keep their numbers ──
  {
    object: 'Contact', mode: 'anonymise',
    where: (p) => sql`("id" = ${p.contactId} or "merged_into_id" = ${p.contactId})
      and (${notNull(CONTACT_PERSON_COLS)} or "name" is distinct from ${DELETED_NAME} or "last_name" is distinct from ${DELETED_NAME})`,
    erase: async (ctx, ids) => count(await ctx.db.execute(sql`update "contact" set "name" = ${DELETED_NAME}, "last_name" = ${DELETED_NAME},
      ${sql.join(CONTACT_PERSON_COLS.map((c) => sql`${ident(c)} = null`), sql`, `)},
      "last_modified_date" = ${ctx.now.toISOString()}::timestamptz, "system_modstamp" = ${ctx.now.toISOString()}::timestamptz
      where ${inList(sql`"id"`, ids)}`)),
  },
];

function fullName(p: PersonKeys): string {
  return p.names.find((x) => /\s/.test(x.trim())) ?? '';
}

/**
 * Ids of the audited (registry, non-internal) rows whose audit history may hold the person: the contact, contacts merged
 * into it, and the rows the erase deletes or anonymises. Called before any of them is deleted (ruling R10).
 */
export async function auditedRecordIds(ctx: Ctx, p: PersonKeys): Promise<string[]> {
  const out = new Set<string>();
  for (const s of SPEC_LIST) {
    const o = OBJECTS[s.object]!;
    if (s.mode === 'none' || s.mode === 'keep' || o.ledger || o.internal) continue;
    const where = s.object === 'Contact' ? sql`("id" = ${p.contactId} or "merged_into_id" = ${p.contactId})` : (s.auditWhere ?? s.where)?.(p);
    if (!where) continue;
    for (const r of await rows<{ id: string }>(ctx.db, sql`select "id" from ${ident(o.table)} where ${where}`)) out.add(r.id);
  }
  return [...out];
}

const NOT_PERSON = new Set(['ScoreLabel']);
/**
 * True when an audit value under this key of a Contact row is the person's own data: every text, email, phone, URL or
 * JSON field (custom fields included), never ids, picklists, numbers or dates.
 */
export function contactPersonKey(key: string): boolean {
  const d = OBJECTS.Contact!.fields[key];
  if (!d) return true;
  return !NOT_PERSON.has(key) && ['Text', 'LongText', 'Email', 'Phone', 'Url', 'Json'].includes(d.kind);
}

/** Every handler, in erase order (children before the Contact). */
export const PERSON_HANDLERS: PersonHandler[] = SPEC_LIST.map(handler);

const PERSON_NAME = /^(First|Last|Full|Middle|Display)Name$/;
const PERSON_TEXT = /(Phone|Email|EmailAddress)$/;

/** Names of every registry and ledger object with an Email or Phone field, a Lookup to Contact, or a person-name field. */
export function personFieldObjects(): string[] {
  return OBJECT_LIST.filter((o) => !o.internal && Object.entries(o.fields).some(([k, d]) => !d.system && (
    d.kind === 'Email' || d.kind === 'Phone'
    || ((d.kind === 'Text' || d.kind === 'LongText') && PERSON_TEXT.test(k))
    || (d.kind === 'Lookup' && d.ref === 'Contact')
    || ((d.kind === 'Id' || d.kind === 'Lookup') && /ContactId$/.test(k))
    || PERSON_NAME.test(k)
  ))).map((o) => o.name);
}
