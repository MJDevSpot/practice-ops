/** Per-recipient merge: Liquid, link rewrite, UTM, headers (package 2.6). */
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Liquid, Tag, type Template, type TagToken, type TopLevelToken } from 'liquidjs';
import { rows, type Row } from '../db/client';
import type { Ctx } from '../platform/context';
import { OpsError } from '../platform/errors';
import type { ObjectDef } from '../platform/fields';
import type { PermissionKey, Scope } from '../platform/permissions';
import { canRead, canSee, loadRaw, obj, rowScope } from '../platform/records';
import { doiToken } from './doi';
import { MERGE_FIELDS } from './objects';
import { clickToken, linksBase, unsubscribeToken } from './tokens';
import type { OutboundMessage } from './types';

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

async function openDeal(sc: Ctx, contactId: string): Promise<Row | null> {
  const o = obj('Deal');
  const conds = [sql`not "is_deleted"`, sql`"status" = 'Open'`, ...rowScope(sc, o),
    sql`("primary_contact_id" = ${contactId} or "id" in (select "deal_id" from "deal_contact" where "contact_id" = ${contactId} and not "is_deleted"))`];
  const [d] = await rows<{ id: string }>(sc.db, sql`select "id" from "deal" where ${sql.join(conds, sql` and `)}
    order by "created_date" desc, "id" desc limit 1`);
  return d ? loadRaw(sc, o, d.id) : null;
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

async function rawRow(ctx: Ctx, name: string, id: unknown): Promise<Row | null> {
  return typeof id === 'string' && id ? loadRaw(ctx, obj(name), id, { unscoped: true }) : null;
}

async function fromAddress(ctx: Ctx, send: Row, email: Row | null, sender: Row, fromName?: string): Promise<{ from: string; replyTo?: string }> {
  if (send.Channel === 'Gmail') {
    const c = await rawRow(ctx, 'MailboxConnection', send.MailboxConnectionId);
    if (!c?.EmailAddress) throw new OpsError('UNAVAILABLE', 'This send has no connected mailbox to send from.', 'Connect a Google mailbox with send access.');
    return { from: `${oneLine(fromName ?? String(sender.Name ?? ''))} <${c.EmailAddress}>`.trim() };
  }
  let d = await rawRow(ctx, 'SendingDomain', send.SendingDomainId);
  if (!d) {
    const [r] = await rows<{ id: string }>(ctx.db, sql`select "id" from "sending_domain" where "purpose" = 'Sending' and "is_default"
      and not "is_deleted" order by ("status" = 'Verified') desc, "created_date" asc limit 1`);
    d = r ? await rawRow(ctx, 'SendingDomain', r.id) : null;
  }
  if (!d) throw new OpsError('UNAVAILABLE', 'There is no default sending domain.', 'Add and verify a sending domain in marketing settings.');
  const name = oneLine(fromName ?? (email?.FromName as string | undefined) ?? (d.FromName as string | undefined) ?? 'Example Co');
  const reply = (email?.ReplyTo as string | undefined) || (d.ReplyTo as string | undefined) || undefined;
  return { from: `${name} <${(d.FromLocalPart as string | undefined) || 'hello'}@${String(d.Name).toLowerCase()}>`, ...(reply ? { replyTo: reply } : {}) };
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
export async function mergeForRecipient(ctx: Ctx, input: { version: Row; send: Row; contact: Row; sender: Row; variant?: { subject?: string; fromName?: string } }): Promise<OutboundMessage> {
  const { version, send, contact, sender, variant } = input;
  const sendId = String(send.Id ?? '');
  const to = String(send.ToAddress ?? contact.Email ?? '');
  if (!sendId || !to) throw bad('A send needs an Id and an address before it can be merged.', 'Create the Send row first.');
  const base = await linksBase(ctx);
  const sc = await senderCtx(ctx, sender);
  const viewers = [ctx, sc];

  const account = typeof contact.AccountId === 'string' ? await loadRaw(sc, obj('Account'), contact.AccountId) : null;
  const deal = typeof contact.Id === 'string' && canRead(sc, obj('Deal')) && canRead(ctx, obj('Deal')) ? await openDeal(sc, contact.Id) : null;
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

  const email = await rawRow(ctx, 'Email', version.EmailId ?? send.EmailId);
  const subjectSrc = variant?.subject ?? (version.Subject as string | undefined) ?? (email?.Subject as string | undefined) ?? '';
  const previewSrc = (version.PreviewText as string | undefined) ?? (email?.PreviewText as string | undefined) ?? '';

  // Links are rewritten before merging so indexes match the stored link list, whatever the recipient's values.
  let html: string | undefined;
  if (version.Html) {
    const stored = storedLinks(version.Links);
    const src = stored
      ? rewriteWith(String(version.Html), sendId, base, (u) => stored.indexOf(u))
      : rewriteLinks(String(version.Html), sendId, base, {});
    html = withPreheader(await renderWith(HTML, src, scope), oneLine(await renderWith(PLAIN, previewSrc, scope)));
  }
  const subject = oneLine(await renderWith(PLAIN, subjectSrc, scope));
  const text = await renderWith(PLAIN, version.Text as string | undefined, scope);
  const { from, replyTo } = await fromAddress(ctx, send, email, sender, variant?.fromName);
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
