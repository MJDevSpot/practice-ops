/** Per-recipient merge: Liquid, link rewrite, UTM, headers (package 2.6). */
import { createHash, randomBytes } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { Liquid, Tag, type Template, type TagToken, type TopLevelToken } from 'liquidjs';
import { rows, type Row } from '../db/client';
import type { Ctx } from '../platform/context';
import { OpsError } from '../platform/errors';
import { col, type ObjectDef } from '../platform/fields';
import type { PermissionKey, Scope } from '../platform/permissions';
import { canRead, canSee, loadRaw, obj, rowScope } from '../platform/records';
import { audienceFacts, hasRules, resolveDocument, type AudienceFacts } from './audience-rules';
import { doiToken } from './doi';
import { MERGE_FIELDS } from './objects';
import { renderDocument } from './render';
import { brandKitRow } from './setup';
import { customFieldsFor } from '../platform/custom-fields';
import { mergeDefaults, NO_TOKEN_KINDS, OWNER_FIELDS, TOKEN_ROOTS, withDefaults } from './tokens-catalog';
import { clickToken, linksBase, openToken, unsubscribeToken } from './tokens';
import type { BlockDocument, OutboundMessage } from './types';

/** The only Liquid roots a template can read. */
export const MERGE_ROOTS = ['contact', 'account', 'deal', 'sender', 'links'] as const;

// ── Liquid ──────────────────────────────────────────────────────────────────────────────────────────
const bad = (message: string, hint = 'Fix the merge tag and save the email again.') => new OpsError('VALIDATION', message, hint);

/** include, render and layout would read other templates; they are refused at parse time. */
class Refused extends Tag {
  constructor(token: TagToken, remain: TopLevelToken[], liquid: Liquid) {
    super(token, remain, liquid);
    throw bad(`The "${token.name}" tag is not allowed in emails.`);
  }
  *render(): Generator<unknown, void, unknown> { /* never constructed */ }
}

function engine(escape: boolean): Liquid {
  const l = new Liquid({
    strictFilters: true, strictVariables: false, ownPropertyOnly: true, root: [], partials: [], layouts: [],
    outputEscape: escape ? 'escape' : undefined, parseLimit: 1_000_000, renderLimit: 2_000, memoryLimit: 10_000_000,
  });
  for (const t of ['include', 'render', 'layout']) l.registerTag(t, Refused);
  return l;
}
const HTML = engine(true);
const PLAIN = engine(false);
const PARSED = new Map<string, Template[]>();

function parse(l: Liquid, src: string): Template[] {
  const key = `${l === HTML ? 'h' : 'p'}:${src}`;
  const hit = PARSED.get(key);
  if (hit) return hit;
  let t: Template[];
  try {
    t = l.parse(src);
  } catch (e) {
    throw liquidError(e);
  }
  if (PARSED.size > 500) PARSED.clear();
  PARSED.set(key, t);
  return t;
}

function liquidError(e: unknown): OpsError {
  if (e instanceof OpsError) return e;
  const inner = (e as { originalError?: unknown }).originalError;
  if (inner instanceof OpsError) return inner;
  const msg = e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : 'unknown error';
  return bad(`An email merge tag could not be used: ${msg}`);
}

async function renderWith(l: Liquid, src: string | null | undefined, scope: Record<string, unknown>): Promise<string> {
  if (!src) return '';
  const t = parse(l, src);
  try {
    return String(await l.render(t, scope));
  } catch (e) {
    throw liquidError(e);
  }
}

// ── Visibility: a field is merged only when both the caller and the sender may see it ────────────────
async function senderCtx(ctx: Ctx, sender: Row): Promise<Ctx> {
  const id = typeof sender.Id === 'string' ? sender.Id : '';
  const grants = id
    ? await rows<{ permission: string; scope: Scope | null }>(ctx.db, sql`select g."permission", g."scope" from "permission_grant" g
        join "app_user" u on u."id" = g."user_id" where g."user_id" = ${id} and not g."is_deleted" and u."is_active" and not u."is_deleted"`)
    : [];
  return {
    ...ctx,
    actor: {
      userId: id, name: String(sender.Name ?? ''), email: String(sender.Email ?? ''), timeZone: String(sender.TimeZone ?? ctx.actor.timeZone),
      grants: new Map(grants.map((g) => [g.permission as PermissionKey, g.scope ?? 'All'])),
    },
  };
}

/** A fresh null-prototype object holding only allowlisted, visible, non-empty values. */
function pick(o: ObjectDef, row: Row | null | undefined, names: readonly string[], viewers: Ctx[]): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  if (!row || !viewers.every((v) => canRead(v, o))) return out;
  for (const n of names) {
    const fd = Object.hasOwn(o.fields, n) ? o.fields[n] : undefined;
    if (!fd || !viewers.every((v) => canSee(v, fd)) || !Object.hasOwn(row, n)) continue;
    const v = row[n];
    if (v == null || typeof v === 'object' || typeof v === 'function') continue;
    out[n] = v;
  }
  return out;
}

// ── Phase 7 (#36): owner fields, custom fields and default fallbacks ─────────────────────────────────
/** MergeDefaults (valid entries) and, per object, the active custom field ApiNames a token may read. */
interface TokenInfo { defaults: Record<string, string>; custom: Map<string, Set<string>> }

async function loadTokenInfo(ctx: Ctx): Promise<TokenInfo> {
  const custom = new Map<string, Set<string>>();
  for (const name of ['Contact', 'Account', 'Deal']) {
    custom.set(name, new Set((await customFieldsFor(ctx, name)).filter((d) => !NO_TOKEN_KINDS.has(d.kind)).map((d) => d.apiName)));
  }
  return { defaults: await mergeDefaults(ctx), custom };
}
const tokenInfoOf = (ctx: Ctx, batch: MergeBatch | null) => (batch ? (batch.tokens ??= loadTokenInfo(ctx)) : loadTokenInfo(ctx));

/**
 * Adds to each record root what the widened allowlist reads beyond columns: OwnerName and OwnerEmail (the owning User,
 * when both viewers may see the owner and those User fields) and `Custom` (active, non-phone, non-email custom fields,
 * when both viewers may see the record's custom fields). Values are primitives only; nothing here is ever Liquid.
 */
async function widen(ctx: Ctx, batch: MergeBatch | null, scope: Record<string, unknown>, recs: Record<'contact' | 'account' | 'deal', Row | null>,
  viewers: Ctx[], info: TokenInfo): Promise<void> {
  const user = obj('User');
  for (const root of ['contact', 'account', 'deal'] as const) {
    const row = recs[root];
    const o = obj(TOKEN_ROOTS[root]);
    if (!row || !viewers.every((v) => canRead(v, o))) continue;
    const into = scope[root] as Record<string, unknown>;
    const ownerFd = o.fields.OwnerId;
    if (ownerFd && typeof row.OwnerId === 'string' && row.OwnerId && viewers.every((v) => canSee(v, ownerFd) && canRead(v, user))) {
      const owner = await rawRow(ctx, 'User', row.OwnerId, batch);
      for (const [token, field] of Object.entries(OWNER_FIELDS)) {
        const fd = user.fields[field];
        const v = owner?.[field];
        if (fd && viewers.every((x) => canSee(x, fd)) && v != null && typeof v !== 'object' && typeof v !== 'function') into[token] = v;
      }
    }
    const cfd = o.fields.Custom;
    const allowed = info.custom.get(o.name);
    const values = row.Custom;
    if (!cfd || !allowed?.size || !values || typeof values !== 'object' || Array.isArray(values) || !viewers.every((v) => canSee(v, cfd))) continue;
    const custom = Object.create(null) as Record<string, unknown>;
    for (const k of allowed) {
      const v = Object.hasOwn(values, k) ? (values as Record<string, unknown>)[k] : undefined;
      if (v != null && typeof v !== 'object' && typeof v !== 'function') custom[k] = v;
    }
    into.Custom = custom;
  }
}

// ── Batches: one dispatch run merges many recipients (6.LF2) ─────────────────────────────────────────
const NUMERIC = new Set(['Integer', 'Currency', 'Duration', 'Quantity']);
const LOAD_CHUNK = 5000;
const idsParam = (ids: string[]) => sql`any(array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)))`;

/**
 * Many rows by id, each exactly as `records.loadRaw(ctx, o, id, opts)` returns it (same columns, formats and numbers;
 * live rows only; row scope as the caller unless `unscoped`), in one query per 5,000 ids. Missing ids are absent.
 */
export async function loadRawMany(ctx: Ctx, o: ObjectDef, ids: string[], opts: { unscoped?: boolean } = {}): Promise<Map<string, Row>> {
  const out = new Map<string, Row>();
  const list = [...new Set(ids.filter((x) => typeof x === 'string' && x))];
  if (!list.length) return out;
  const cols = Object.keys(o.fields).map((n) => {
    const fd = o.fields[n]!;
    const c = `"${col(n)}"`;
    if (fd.kind === 'Date') return `to_char(${c}, 'YYYY-MM-DD') as "${n}"`;
    if (fd.kind === 'DateTime') return `to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "${n}"`;
    return `${c} as "${n}"`;
  }).join(', ');
  for (let i = 0; i < list.length; i += LOAD_CHUNK) {
    const conds: SQL[] = [sql`"id" = ${idsParam(list.slice(i, i + LOAD_CHUNK))}`, ...(opts.unscoped ? [] : rowScope(ctx, o)), ...(o.ledger ? [] : [sql`not "is_deleted"`])];
    for (const r of await rows(ctx.db, sql`select ${sql.raw(cols)} from ${sql.raw(`"${o.table}"`)} where ${sql.join(conds, sql` and `)}`)) {
      for (const k of Object.keys(r)) {
        const fd = o.fields[k];
        if (fd && NUMERIC.has(fd.kind) && r[k] != null) r[k] = Number(r[k]);
      }
      out.set(r.Id as string, r);
    }
  }
  return out;
}

/**
 * Memo for one dispatch run: the links base, each sender's context (grants), unscoped rows by id, the default sending
 * domain, and the accounts and open deals `prefetchRecipients` loaded per sender. Use one per run, never across runs.
 */
export interface MergeBatch {
  base?: Promise<string>;
  senders: Map<string, Promise<Ctx>>;
  rows: Map<string, Promise<Row | null>>;
  defaultDomain?: Promise<Row | null>;
  /** `${senderKey}|${accountId}` → the account as the sender may see it. */
  accounts: Map<string, Row | null>;
  /** `${senderKey}|${contactId}` → the contact's newest open deal the sender may see. */
  deals: Map<string, Row | null>;
  /** Phase 7 (#35): version id → contact id → audience facts, for versions with content rules. */
  facts?: Map<string, Map<string, AudienceFacts>>;
  /** Phase 7 (#35): the brand kit, loaded once per run when a version with rules is rendered. */
  brand?: Promise<Row>;
  /** Phase 7 (#36): MergeDefaults and the custom fields tokens may read, loaded once per run. */
  tokens?: Promise<TokenInfo>;
}

/** A fresh, empty memo for one dispatch run. */
export function mergeBatch(): MergeBatch {
  return { senders: new Map(), rows: new Map(), accounts: new Map(), deals: new Map(), facts: new Map() };
}

const senderKey = (sender: Row) => JSON.stringify([typeof sender.Id === 'string' ? sender.Id : '', sender.Name ?? '', sender.Email ?? '', sender.TimeZone ?? '']);
function senderOf(ctx: Ctx, batch: MergeBatch | null, sender: Row): Promise<Ctx> {
  if (!batch) return senderCtx(ctx, sender);
  const key = senderKey(sender);
  if (!batch.senders.has(key)) batch.senders.set(key, senderCtx(ctx, sender));
  return batch.senders.get(key)!;
}
const linksBaseOf = (ctx: Ctx, batch: MergeBatch | null) => (batch ? (batch.base ??= linksBase(ctx)) : linksBase(ctx));

/**
 * Loads, for every (contact, sender) pair of a run, the contact's account and newest open deal as that sender may see
 * them: one query for accounts and two for deals per distinct sender, instead of up to three per recipient.
 */
export async function prefetchRecipients(ctx: Ctx, batch: MergeBatch, items: { contact: Row; sender: Row; version?: Row }[]): Promise<void> {
  await prefetchFacts(ctx, batch, items);
  const bySender = new Map<string, { sender: Row; contacts: Row[] }>();
  for (const it of items) {
    const key = senderKey(it.sender);
    if (!bySender.has(key)) bySender.set(key, { sender: it.sender, contacts: [] });
    bySender.get(key)!.contacts.push(it.contact);
  }
  for (const [key, { sender, contacts }] of bySender) {
    const sc = await senderOf(ctx, batch, sender);
    const accountIds = [...new Set(contacts.map((c) => c.AccountId).filter((x): x is string => typeof x === 'string'))];
    const accounts = await loadRawMany(sc, obj('Account'), accountIds);
    for (const a of accountIds) batch.accounts.set(`${key}|${a}`, accounts.get(a) ?? null);
    const contactIds = [...new Set(contacts.map((c) => c.Id).filter((x): x is string => typeof x === 'string'))];
    if (!contactIds.length || !canRead(sc, obj('Deal')) || !canRead(ctx, obj('Deal'))) continue;
    const latest = await openDeals(sc, contactIds);
    const deals = await loadRawMany(sc, obj('Deal'), [...new Set(latest.values())]);
    for (const c of contactIds) {
      const d = latest.get(c);
      batch.deals.set(`${key}|${c}`, d ? deals.get(d) ?? null : null);
    }
  }
}

/** For each contact, the id of its newest open deal (CreatedDate, then Id) visible to `sc`: openDeal for many contacts. */
async function openDeals(sc: Ctx, contactIds: string[]): Promise<Map<string, string>> {
  const o = obj('Deal');
  const out = new Map<string, string>();
  for (let i = 0; i < contactIds.length; i += LOAD_CHUNK) {
    const conds = [sql`not "is_deleted"`, sql`"status" = 'Open'`, ...rowScope(sc, o),
      sql`("primary_contact_id" = x."cid" or "id" in (select "deal_id" from "deal_contact" where "contact_id" = x."cid" and not "is_deleted"))`];
    for (const r of await rows<{ cid: string; did: string | null }>(sc.db, sql`select x."cid", (select "id" from "deal" where ${sql.join(conds, sql` and `)}
      order by "created_date" desc, "id" desc limit 1) as "did" from (select jsonb_array_elements_text(${JSON.stringify(contactIds.slice(i, i + LOAD_CHUNK))}::jsonb) as "cid") x`)) {
      if (r.did) out.set(r.cid, r.did);
    }
  }
  return out;
}

async function openDeal(sc: Ctx, contactId: string): Promise<Row | null> {
  const o = obj('Deal');
  const conds = [sql`not "is_deleted"`, sql`"status" = 'Open'`, ...rowScope(sc, o),
    sql`("primary_contact_id" = ${contactId} or "id" in (select "deal_id" from "deal_contact" where "contact_id" = ${contactId} and not "is_deleted"))`];
  const [d] = await rows<{ id: string }>(sc.db, sql`select "id" from "deal" where ${sql.join(conds, sql` and `)}
    order by "created_date" desc, "id" desc limit 1`);
  return d ? loadRaw(sc, o, d.id) : null;
}

// ── Dynamic content (Phase 7, #35) ──────────────────────────────────────────────────────────────────

/** Counts renders of resolved documents (a test and diagnostics seam): one per version per resolved audience. */
export const dynamicRenderStats = { renders: 0 };
type Rendered = { html: string; text: string };
const RENDERED = new Map<string, Promise<Rendered>>();
const RENDER_CACHE_MAX = 200;

const docOf = (version: Row): BlockDocument | null => {
  const d = version.Document as BlockDocument | null | undefined;
  return d && typeof d === 'object' && Array.isArray(d.root) && d.blocks && typeof d.blocks === 'object' ? d : null;
};

/** Audience facts for every contact of the run, one lookup per version with content rules (membership rows only). */
async function prefetchFacts(ctx: Ctx, batch: MergeBatch, items: { contact: Row; version?: Row }[]): Promise<void> {
  const byVersion = new Map<string, { doc: BlockDocument; contacts: Set<string> }>();
  for (const it of items) {
    const vid = it.version?.Id;
    const doc = it.version ? docOf(it.version) : null;
    if (typeof vid !== 'string' || !doc || !hasRules(doc) || typeof it.contact.Id !== 'string') continue;
    if (!byVersion.has(vid)) byVersion.set(vid, { doc, contacts: new Set() });
    byVersion.get(vid)!.contacts.add(it.contact.Id);
  }
  batch.facts ??= new Map();
  for (const [vid, { doc, contacts }] of byVersion) {
    const have = batch.facts.get(vid) ?? new Map<string, AudienceFacts>();
    for (const [c, f] of await audienceFacts(ctx, [...contacts].filter((c) => !have.has(c)), doc)) have.set(c, f);
    batch.facts.set(vid, have);
  }
}

async function factsFor(ctx: Ctx, batch: MergeBatch | null, version: Row, doc: BlockDocument, contactId: string): Promise<AudienceFacts> {
  const vid = typeof version.Id === 'string' ? version.Id : '';
  const hit = vid ? batch?.facts?.get(vid)?.get(contactId) : undefined;
  if (hit) return hit;
  const f = (await audienceFacts(ctx, [contactId], doc)).get(contactId)!;
  if (batch && vid) {
    batch.facts ??= new Map();
    if (!batch.facts.has(vid)) batch.facts.set(vid, new Map());
    batch.facts.get(vid)!.set(contactId, f);
  }
  return f;
}

/**
 * The html and text of a resolved document, rendered once per (version, resolved key, mode, class, brand kit) and cached
 * across runs; an unsaved version (no Id) is rendered every time. A resolved document that does not render is refused.
 */
async function renderResolved(ctx: Ctx, batch: MergeBatch | null, version: Row, key: string, doc: BlockDocument, mode: 'light' | 'dark', cls: 'Marketing' | 'Operational'): Promise<Rendered> {
  const brand = await (batch ? (batch.brand ??= brandKitRow(ctx)) : brandKitRow(ctx));
  const run = async (): Promise<Rendered> => {
    dynamicRenderStats.renders += 1;
    const r = await renderDocument(doc, brand, { mode, messageClass: cls });
    if (!r.html || r.errors.length) throw bad(`This email cannot be prepared for this recipient: ${r.errors.slice(0, 2).join('; ') || 'it renders empty'}.`, 'Fix the email and save a new version.');
    return { html: r.html, text: r.text };
  };
  if (typeof version.Id !== 'string' || !version.Id) return run();
  const brandHash = createHash('sha256').update(JSON.stringify(brand)).digest('hex').slice(0, 16);
  const ck = `${version.Id}|${key}|${mode}|${cls}|${brandHash}`;
  let p = RENDERED.get(ck);
  if (!p) {
    if (RENDERED.size >= RENDER_CACHE_MAX) RENDERED.delete(RENDERED.keys().next().value!);
    p = run();
    RENDERED.set(ck, p);
    p.catch(() => RENDERED.delete(ck));
  }
  return p;
}

// ── Links ───────────────────────────────────────────────────────────────────────────────────────────
const HREF = /(<(?:a|area)\b[^>]*?\shref\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const isHttp = (u: string) => /^https?:\/\//i.test(u.trim());
const decodeHref = (u: string) => u.trim().replace(/&amp;/gi, '&');

/** True for hrefs on the links host's own /p/mkt/ paths (unsubscribe, preferences, already-tracked links). */
function isOwn(href: string, base: string): boolean {
  const b = base.replace(/\/+$/, '');
  return href.trim().toLowerCase().startsWith(`${b.toLowerCase()}/p/mkt/`);
}

function rewriteWith(html: string, sendId: string, base: string, indexOf: (url: string) => number): string {
  const b = base.replace(/\/+$/, '');
  return html.replace(HREF, (m, pre: string, dq?: string, sq?: string, bare?: string) => {
    const href = dq ?? sq ?? bare ?? '';
    if (!isHttp(href) || isOwn(href, b)) return m;
    const i = indexOf(decodeHref(href));
    if (i < 0) return m;
    return `${pre}"${b}/p/mkt/c/${clickToken(sendId, i)}"`;
  });
}

/**
 * The trackable links of an html body in link-index order: each distinct http(s) href once, first occurrence first,
 * skipping mailto, tel, anchors and the links host's own /p/mkt/ links. This order defines click-token indexes.
 */
export function extractLinks(html: string, base: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(HREF)) {
    const href = m[2] ?? m[3] ?? m[4] ?? '';
    if (!isHttp(href) || isOwn(href, base)) continue;
    const u = decodeHref(href);
    if (!out.includes(u)) out.push(u);
  }
  return out;
}

function checkUtm(utm: Record<string, string>): void {
  for (const k of Object.keys(utm)) if (!/^utm_[a-z_]+$/.test(k)) throw bad(`"${k}" is not a utm_ parameter.`, 'Use utm_source, utm_medium, utm_campaign, utm_term or utm_content.');
}

/**
 * The redirect destination for a stored link: the URL with each utm_* value appended, keeping its own query and
 * fragment and never replacing a utm_* the URL already has. The click token never carries any of this.
 */
export function withUtm(url: string, utm: Record<string, string>): string {
  checkUtm(utm);
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const add = Object.entries(utm).filter(([k, v]) => v && !u.searchParams.has(k));
  if (!add.length) return url;
  const hash = url.indexOf('#');
  const head = hash >= 0 ? url.slice(0, hash) : url;
  const frag = hash >= 0 ? url.slice(hash) : '';
  const q = add.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
  return `${head}${head.includes('?') ? (/[?&]$/.test(head) ? '' : '&') : '?'}${q}${frag}`;
}

/** utm_* values for a send: source practice-ops, medium email, the campaign's UtmCampaign, and the A/B variant as content. */
export async function utmFor(ctx: Ctx, send: Row, email?: Row | null): Promise<Record<string, string>> {
  const utm: Record<string, string> = { utm_source: 'practice-ops', utm_medium: 'email' };
  let campaignId: unknown = null;
  if (typeof send.BroadcastId === 'string') {
    const [b] = await rows<{ c: string | null }>(ctx.db, sql`select "campaign_id" as "c" from "broadcast" where "id" = ${send.BroadcastId} limit 1`);
    campaignId = b?.c ?? null;
  }
  campaignId ??= email?.CampaignId ?? null;
  if (typeof campaignId === 'string') {
    const [c] = await rows<{ u: string | null }>(ctx.db, sql`select "utm_campaign" as "u" from "campaign" where "id" = ${campaignId} and not "is_deleted" limit 1`);
    if (c?.u) utm.utm_campaign = c.u;
  }
  if (typeof send.Variant === 'string' && send.Variant) utm.utm_content = send.Variant;
  return utm;
}

/**
 * Rewrites every http(s) link to `${base}/p/mkt/c/<token>` except mailto, tel and unsubscribe links. Indexes follow
 * `extractLinks`. utm values are checked here but belong to the stored destination (`withUtm`), never the href or token.
 */
export function rewriteLinks(html: string, sendId: string, base: string, utm: Record<string, string>): string {
  checkUtm(utm);
  const links = extractLinks(html, base);
  return rewriteWith(html, sendId, base, (u) => links.indexOf(u));
}

/** List-Unsubscribe (https) and List-Unsubscribe-Post: List-Unsubscribe=One-Click. */
export function listUnsubscribeHeaders(sendId: string, address: string, base: string): Record<string, string> {
  return {
    'List-Unsubscribe': `<${base.replace(/\/+$/, '')}/p/mkt/u/${unsubscribeToken(sendId, address)}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

/** EmailVersion.Links as a list: a JSON array, or an object keyed by index. */
function storedLinks(v: unknown): string[] | null {
  if (Array.isArray(v)) return v.map((x) => String(x ?? ''));
  if (v && typeof v === 'object') {
    const out: string[] = [];
    for (const [k, x] of Object.entries(v)) if (/^\d+$/.test(k)) out[Number(k)] = String(x ?? '');
    return Array.from(out, (x) => x ?? '');
  }
  return null;
}

// ── Merge ───────────────────────────────────────────────────────────────────────────────────────────
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();
const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&#34;');

async function rawRow(ctx: Ctx, name: string, id: unknown, batch: MergeBatch | null = null): Promise<Row | null> {
  if (typeof id !== 'string' || !id) return null;
  if (!batch) return loadRaw(ctx, obj(name), id, { unscoped: true });
  const key = `${name}|${id}`;
  if (!batch.rows.has(key)) batch.rows.set(key, loadRaw(ctx, obj(name), id, { unscoped: true }));
  return batch.rows.get(key)!;
}

async function defaultDomain(ctx: Ctx, batch: MergeBatch | null): Promise<Row | null> {
  const load = async () => {
    const [r] = await rows<{ id: string }>(ctx.db, sql`select "id" from "sending_domain" where "purpose" = 'Sending' and "is_default"
      and "status" = 'Verified' and not "is_deleted" order by "created_date" asc limit 1`);
    return r ? rawRow(ctx, 'SendingDomain', r.id, batch) : null;
  };
  return batch ? (batch.defaultDomain ??= load()) : load();
}

// ── Sender identity (Phase 8, #39) ──────────────────────────────────────────────────────────────────
/** A sender a domain allows: its FromLocalPart, then each AllowedSenders entry. */
export type AllowedSender = { localPart: string; name?: string };

/** True only for a live Sending domain whose Status is Verified (so never Pending, Failed or Disabled). */
export function usableDomain(d: Row | null | undefined): boolean {
  return !!d && d.IsDeleted !== true && d.Purpose === 'Sending' && d.Status === 'Verified' && typeof d.Name === 'string' && !!d.Name;
}

/** The domain's senders: FromLocalPart (default "hello") first, then AllowedSenders, lower-cased, without repeats. */
export function allowedSenders(d: Row): AllowedSender[] {
  const out: AllowedSender[] = [{ localPart: String((d.FromLocalPart as string | null) || 'hello').toLowerCase() }];
  for (const a of Array.isArray(d.AllowedSenders) ? (d.AllowedSenders as unknown[]) : []) {
    if (!a || typeof a !== 'object') continue;
    const lp = String((a as { localPart?: unknown }).localPart ?? '').trim().toLowerCase();
    if (!lp || out.some((x) => x.localPart === lp)) continue;
    const name = (a as { name?: unknown }).name;
    out.push({ localPart: lp, ...(typeof name === 'string' && name.trim() ? { name: name.trim() } : {}) });
  }
  return out;
}

/** The allowed sender for `localPart` on the domain, or null when the domain does not allow it. */
export function allowedSender(d: Row, localPart: unknown): AllowedSender | null {
  const lp = typeof localPart === 'string' ? localPart.trim().toLowerCase() : '';
  return lp ? (allowedSenders(d).find((s) => s.localPart === lp) ?? null) : null;
}

/**
 * The owner's allowed sender on the domain: their email's local part is an allowed sender and their email's domain is the
 * sending domain or exactly its parent (sam@example.com may send as sam@mail.example.com). Null otherwise.
 */
export function ownerSender(d: Row, ownerEmail: unknown): AllowedSender | null {
  const m = /^([^@\s]+)@([^@\s]+)$/.exec(typeof ownerEmail === 'string' ? ownerEmail.trim().toLowerCase() : '');
  if (!m) return null;
  const host = String(d.Name).toLowerCase();
  const labels = host.split('.');
  // Exactly the sending domain or its parent (the root the domain wizard uses); never any other suffix.
  const parent = labels.length > 2 ? labels.slice(1).join('.') : null;
  if (m[2] !== host && m[2] !== parent) return null;
  return allowedSender(d, m[1]);
}

/**
 * The From (and Reply-To) of a send. Gmail sends use the connection's address. SES sends use the email's named domain
 * (else the default): the contact owner's allowed sender when the email sends as the owner, else the email's allowed
 * sender, else the domain's FromLocalPart. A named domain that is not Verified (Pending, Failed, Disabled, removed, or a
 * Links domain), a sender it does not allow, or no Verified default refuses the merge; there is never a silent fallback.
 */
async function fromAddress(ctx: Ctx, send: Row, email: Row | null, sender: Row, contact: Row, fromName: string | undefined, batch: MergeBatch | null): Promise<{ from: string; replyTo?: string }> {
  if (send.Channel === 'Gmail') {
    const c = await rawRow(ctx, 'MailboxConnection', send.MailboxConnectionId, batch);
    if (!c?.EmailAddress) throw new OpsError('UNAVAILABLE', 'This send has no connected mailbox to send from.', 'Connect a Google mailbox with send access.');
    return { from: `${oneLine(fromName ?? String(sender.Name ?? ''))} <${c.EmailAddress}>`.trim() };
  }
  // Advisor ruling (P8.2): an email naming a domain uses that domain or is refused; only a blank one uses the default.
  const named = typeof email?.SendingDomainId === 'string' && email.SendingDomainId ? email.SendingDomainId : null;
  const d = named ? await rawRow(ctx, 'SendingDomain', named, batch) : await defaultDomain(ctx, batch);
  if (!usableDomain(d)) {
    throw named
      ? new OpsError('UNAVAILABLE', `The email's sending domain ${d?.Name ? `${String(d.Name)} ` : ''}is not verified, is disabled or was removed.`,
        "Choose a verified sending domain in the email's sender settings.")
      : new OpsError('UNAVAILABLE', 'There is no verified default sending domain.', 'Verify a sending domain in marketing settings and make it the default.');
  }
  const dom = d!;
  const address = (lp: string) => `${lp}@${String(dom.Name).toLowerCase()}`;
  const emailReply = (email?.ReplyTo as string | undefined) || undefined;

  if (named && email?.SendAsOwner === true && typeof contact.OwnerId === 'string' && contact.OwnerId) {
    const owner = await rawRow(ctx, 'User', contact.OwnerId, batch);
    const s = owner && owner.IsActive !== false ? ownerSender(dom, owner.Email) : null;
    if (owner && s) {
      const ownerName = [owner.FirstName, owner.LastName].filter((x) => typeof x === 'string' && x.trim()).join(' ') || String(owner.Name ?? '');
      return { from: `${oneLine(fromName ?? s.name ?? ownerName)} <${address(s.localPart)}>`, replyTo: emailReply || String(owner.Email) };
    }
  }

  const s = email?.FromLocalPart ? allowedSender(dom, email.FromLocalPart) : allowedSenders(dom)[0]!;
  if (!s) {
    throw new OpsError('UNAVAILABLE', `${String(email?.FromLocalPart)}@${String(dom.Name)} is not an allowed sender.`,
      "Pick an allowed sender in the email's sender settings, or add it to the sending domain.");
  }
  const name = oneLine(fromName ?? (email?.FromName as string | undefined) ?? s.name ?? (dom.FromName as string | undefined) ?? 'Example Co');
  const reply = emailReply || (dom.ReplyTo as string | undefined) || undefined;
  return { from: `${name} <${address(s.localPart)}>`, ...(reply ? { replyTo: reply } : {}) };
}

/** The open pixel, as the last thing in the body. Marketing mail only: one-to-one sales mail, operational mail, previews and test sends carry none. */
function withOpenPixel(html: string, sendId: string, base: string): string {
  const img = `<img src="${base}/p/mkt/o/${openToken(sendId)}" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px">`;
  const i = html.search(/<\/body\s*>/i);
  return i >= 0 ? `${html.slice(0, i)}${img}${html.slice(i)}` : `${html}${img}`;
}

function withPreheader(html: string, preview: string): string {
  if (!preview) return html;
  const div = `<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all">${escapeHtml(preview)}</div>`;
  const m = /<body\b[^>]*>/i.exec(html);
  return m ? `${html.slice(0, m.index + m[0].length)}${div}${html.slice(m.index + m[0].length)}` : `${div}${html}`;
}

/**
 * Liquid with an allowlist (MERGE_FIELDS), no secret or hidden fields; a missing value uses its fallback.
 * A field is merged only when both the caller and the sender may see it. Unresolved tags render empty (2.11 reports them).
 * html values are HTML-escaped; links are rewritten to click tokens by EmailVersion.Links index; Marketing mail gets
 * List-Unsubscribe headers.
 */
export async function mergeForRecipient(ctx: Ctx, input: MergeInput): Promise<OutboundMessage> {
  return merge(ctx, input, null);
}

/**
 * `mode` (Phase 7) is the colour scheme a resolved document is rendered in (previews only; sends are light). A version
 * whose Document carries audience rules is resolved for the contact: hidden blocks and their links are gone, the first
 * matching variant is used, and the smart subject applies unless an A/B variant sets the subject.
 */
type MergeInput = { version: Row; send: Row; contact: Row; sender: Row; variant?: { subject?: string; fromName?: string }; mode?: 'light' | 'dark' };

/**
 * mergeForRecipient within one dispatch run: the same message, byte for byte, with the links base, the sender's
 * context and shared rows memoised in `batch`, and the account and open deal taken from `prefetchRecipients` when loaded.
 */
export async function mergeInBatch(ctx: Ctx, batch: MergeBatch, input: MergeInput): Promise<OutboundMessage> {
  return merge(ctx, input, batch);
}

async function merge(ctx: Ctx, input: MergeInput, batch: MergeBatch | null): Promise<OutboundMessage> {
  const { version, send, contact, sender, variant } = input;
  const sendId = String(send.Id ?? '');
  const to = String(send.ToAddress ?? contact.Email ?? '');
  if (!sendId || !to) throw bad('A send needs an Id and an address before it can be merged.', 'Create the Send row first.');
  const base = await linksBaseOf(ctx, batch);
  const sc = await senderOf(ctx, batch, sender);
  const viewers = [ctx, sc];

  const key = senderKey(sender);
  const accountKey = `${key}|${String(contact.AccountId)}`;
  const account = typeof contact.AccountId === 'string'
    ? (batch?.accounts.has(accountKey) ? batch.accounts.get(accountKey)! : await loadRaw(sc, obj('Account'), contact.AccountId)) : null;
  const dealKey = `${key}|${String(contact.Id)}`;
  const deal = typeof contact.Id === 'string' && canRead(sc, obj('Deal')) && canRead(ctx, obj('Deal'))
    ? (batch?.deals.has(dealKey) ? batch.deals.get(dealKey)! : await openDeal(sc, contact.Id)) : null;
  const token = unsubscribeToken(sendId, to);
  const links = Object.create(null) as Record<string, string>;
  links.unsubscribe = `${base}/p/mkt/u/${token}`;
  links.preferences = `${base}/p/mkt/pref/${token}`;
  // Double opt-in confirmation mail (operational send for a form submission): the signed confirm link.
  const doi = /^o:FormSubmission:([^:]+):[^:]+$/.exec(String(send.DedupeKey ?? ''));
  if (doi) links.confirm = `${base}/p/f/confirm/${doiToken(doi[1]!, to)}`;
  const scope = Object.create(null) as Record<string, unknown>;
  scope.contact = pick(obj('Contact'), contact, MERGE_FIELDS.contact, viewers);
  scope.account = pick(obj('Account'), account, MERGE_FIELDS.account, viewers);
  scope.deal = pick(obj('Deal'), deal, MERGE_FIELDS.deal, viewers);
  scope.sender = pick(obj('User'), sender, MERGE_FIELDS.sender, viewers);
  scope.links = links;
  // Phase 7 (#36): owner and custom fields, and MergeDefaults added as `| default:` to tokens without an inline one.
  const info = await tokenInfoOf(ctx, batch);
  await widen(ctx, batch, scope, { contact, account, deal }, viewers, info);
  const fill = (src: string | null | undefined) => (src ? withDefaults(String(src), info.defaults) : src);

  const email = await rawRow(ctx, 'Email', version.EmailId ?? send.EmailId, batch);

  // Phase 7 (#35): resolve audience rules for this contact from membership rows; render the resolved document (cached).
  let htmlSrc = version.Html as string | null | undefined;
  let textSrc = version.Text as string | null | undefined;
  let smart: { subject?: string; previewText?: string } = {};
  const doc = email?.Kind === 'Plain' ? null : docOf(version);
  if (doc && hasRules(doc)) {
    const f = typeof contact.Id === 'string' && contact.Id
      ? await factsFor(ctx, batch, version, doc, contact.Id) : { segmentIds: new Set<string>(), listIds: new Set<string>(), lifecycleStage: null };
    const r = resolveDocument(doc, f);
    smart = { ...(r.subject !== undefined ? { subject: r.subject } : {}), ...(r.previewText !== undefined ? { previewText: r.previewText } : {}) };
    if (r.doc !== doc) {
      const cls = (email?.Class ?? send.Class) === 'Operational' ? 'Operational' : 'Marketing';
      const out = await renderResolved(ctx, batch, version, r.key, r.doc, input.mode ?? 'light', cls);
      htmlSrc = out.html;
      textSrc = out.text;
    }
  }
  const subjectSrc = variant?.subject ?? smart.subject ?? (version.Subject as string | undefined) ?? (email?.Subject as string | undefined) ?? '';
  const previewSrc = smart.previewText ?? (version.PreviewText as string | undefined) ?? (email?.PreviewText as string | undefined) ?? '';

  // Links are rewritten before merging so indexes match the stored link list, whatever the recipient's values.
  let html: string | undefined;
  if (htmlSrc) {
    const stored = storedLinks(version.Links);
    const src = stored
      ? rewriteWith(String(htmlSrc), sendId, base, (u) => stored.indexOf(u))
      : rewriteLinks(String(htmlSrc), sendId, base, {});
    html = withPreheader(await renderWith(HTML, fill(src), scope), oneLine(await renderWith(PLAIN, fill(previewSrc), scope)));
    // No pixel in previews and test sends: nobody's opens are being measured, and a preview must render the same twice.
    if (send.Class === 'Marketing' && send.Origin !== 'Test') html = withOpenPixel(html, sendId, base);
  }
  const subject = oneLine(await renderWith(PLAIN, fill(subjectSrc), scope));
  const text = await renderWith(PLAIN, fill(textSrc ?? undefined), scope);
  const { from, replyTo } = await fromAddress(ctx, send, email, sender, contact, variant?.fromName, batch);
  const headers = send.Class === 'Marketing' ? listUnsubscribeHeaders(sendId, to, base) : {};

  return {
    from, to, subject, text, headers, tags: { send_id: sendId },
    ...(replyTo ? { replyTo } : {}), ...(html !== undefined ? { html } : {}),
    ...(typeof send.ThreadId === 'string' && send.ThreadId ? { threadId: send.ThreadId } : {}),
  };
}

// ── MIME ────────────────────────────────────────────────────────────────────────────────────────────
const CRLF = '\r\n';
const RESERVED = new Set(['from', 'to', 'cc', 'bcc', 'reply-to', 'subject', 'date', 'message-id', 'mime-version', 'content-type',
  'content-transfer-encoding', 'in-reply-to', 'references']);
const ASCII = /^[\x20-\x7e]*$/;

function noBreaks(label: string, v: string): string {
  if (/[\r\n\0]/.test(v)) throw bad(`The ${label} header contains a line break.`, 'Remove line breaks from header values.');
  return v;
}

/** RFC 2047 B encoded-words of whole UTF-8 characters, folded so every line stays within 78 characters. */
function encodeWords(s: string): string {
  const words: string[] = [];
  let chunk = '';
  for (const ch of s) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 39) { words.push(chunk); chunk = ''; }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join(`${CRLF} `);
}

const headerText = (label: string, s: string) => {
  noBreaks(label, s);
  return ASCII.test(s) && !s.includes('=?') ? s : encodeWords(s);
};

function address(label: string, v: string): string {
  noBreaks(label, v);
  const lt = v.lastIndexOf('<');
  const addr = (lt >= 0 ? v.slice(lt + 1, v.lastIndexOf('>') > lt ? v.lastIndexOf('>') : undefined) : v).trim();
  if (!/^[^\s<>@,;"]+@[^\s<>@,;"]+$/.test(addr)) throw bad(`The ${label} address "${addr.slice(0, 80)}" is not valid.`);
  const name = lt >= 0 ? v.slice(0, lt).trim().replace(/^"(.*)"$/, '$1') : '';
  if (!name) return addr;
  if (!ASCII.test(name)) return `${encodeWords(name)} <${addr}>`;
  return /[()<>[\]:;@\\,."]/.test(name) ? `"${name.replace(/(["\\])/g, '\\$1')}" <${addr}>` : `${name} <${addr}>`;
}

/** Quoted-printable (RFC 2045) of UTF-8 text with CRLF line endings and soft breaks at 76 characters. */
function qp(text: string): string {
  const out: string[] = [];
  for (const line of text.replace(/\r\n|\r|\n/g, '\n').split('\n')) {
    const bytes = Buffer.from(line, 'utf8');
    const toks: string[] = [];
    bytes.forEach((b, i) => {
      const last = i === bytes.length - 1;
      const lit = (b >= 33 && b <= 126 && b !== 61) || ((b === 32 || b === 9) && !last);
      toks.push(lit ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, '0')}`);
    });
    let cur = '';
    for (const t of toks) {
      if (cur.length + t.length > 75) { out.push(`${cur}=`); cur = ''; }
      cur += t;
    }
    out.push(cur);
  }
  return out.join(CRLF);
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n: number) => String(n).padStart(2, '0');
const rfcDate = (d: Date) =>
  `${DAYS[d.getUTCDay()]}, ${p2(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} +0000`;

function part(type: string, body: string): string {
  return [`Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: quoted-printable', '', qp(body)].join(CRLF);
}

/**
 * Raw MIME (multipart/alternative) for SES and Gmail: RFC 5322 headers, CRLF line endings, UTF-8 quoted-printable
 * bodies, encoded-word subjects and display names. Extra headers pass through; any header value with a line break,
 * a malformed header name or an attempt to override a structural header is refused with VALIDATION.
 */
export function toMime(msg: OutboundMessage, opts?: { messageId?: string; date?: Date }): string {
  const from = address('From', msg.from);
  const domain = from.slice(from.lastIndexOf('@') + 1).replace(/>$/, '');
  const messageId = noBreaks('Message-ID', opts?.messageId ?? `<${randomBytes(16).toString('hex')}@${domain}>`);
  const h: string[] = [`From: ${from}`, `To: ${address('To', msg.to)}`];
  if (msg.cc?.length) h.push(`Cc: ${msg.cc.map((a) => address('Cc', a)).join(', ')}`);
  if (msg.bcc?.length) h.push(`Bcc: ${msg.bcc.map((a) => address('Bcc', a)).join(', ')}`);
  if (msg.replyTo) h.push(`Reply-To: ${address('Reply-To', msg.replyTo)}`);
  h.push(`Subject: ${headerText('Subject', msg.subject)}`, `Date: ${rfcDate(opts?.date ?? new Date())}`, `Message-ID: ${messageId}`);
  if (msg.inReplyTo) {
    const r = noBreaks('In-Reply-To', msg.inReplyTo);
    h.push(`In-Reply-To: ${r}`, `References: ${r}`);
  }
  h.push('MIME-Version: 1.0');
  for (const [k, v] of Object.entries(msg.headers ?? {})) {
    if (!/^[!-9;-~]+$/.test(k)) throw bad(`"${k.slice(0, 60)}" is not a valid header name.`);
    if (RESERVED.has(k.toLowerCase())) throw bad(`The ${k} header is set by the message itself.`, 'Use the message field instead of an extra header.');
    h.push(`${k}: ${headerText(k, String(v))}`);
  }
  if (msg.html === undefined) return [...h, `Content-Type: text/plain; charset=UTF-8`, 'Content-Transfer-Encoding: quoted-printable', '', qp(msg.text), ''].join(CRLF);
  // QP output never contains "=_", so this boundary cannot occur inside a body.
  const boundary = `=_ops_${createHash('sha256').update(msg.text).update('\0').update(msg.html).digest('hex').slice(0, 32)}`;
  h.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
  return [...h, '', `--${boundary}`, part('text/plain', msg.text), `--${boundary}`, part('text/html', msg.html), `--${boundary}--`, ''].join(CRLF);
}
