/** Text templates, rendering, brand prefix, opt-out text, link rewrite (package 4.4). */
import { randomInt } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Liquid, Tag, type TagToken, type Template, type TopLevelToken } from 'liquidjs';
import { rows, type Db, type Row } from '../db/client';
import { emitSignal } from '../automation/signals';
import { need, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import type { ObjectDef } from '../platform/fields';
import { systemCtx } from '../platform/jobs';
import { canRead, canSee, get, loadRaw, obj, update, create } from '../platform/records';
import { recordEvent } from './events';
import { createTrackedLink, followLink } from './links';
import { MERGE_FIELDS } from './objects';
import type { OutboundText, SegmentCount } from './p4-types';
import { countSegments } from './sms-segments';
import { textSettingsRow } from './sms-setup';
import { isBotAgent } from './tracking';
import { linksBase } from './tokens';

// ── Liquid (the Phase 2 allowlist and options, escaping off: merge.ts exports no plain renderer) ──────────
const bad = (message: string, hint = 'Fix the merge tag and save the text again.') => new OpsError('VALIDATION', message, hint);

class Refused extends Tag {
  constructor(token: TagToken, remain: TopLevelToken[], liquid: Liquid) {
    super(token, remain, liquid);
    throw bad(`The "${token.name}" tag is not allowed in texts.`);
  }
  *render(): Generator<unknown, void, unknown> { /* never constructed */ }
}
const PLAIN = (() => {
  const l = new Liquid({ strictFilters: true, strictVariables: false, ownPropertyOnly: true, root: [], partials: [], layouts: [], parseLimit: 100_000, renderLimit: 2_000, memoryLimit: 5_000_000 });
  for (const t of ['include', 'render', 'layout']) l.registerTag(t, Refused);
  return l;
})();

function liquidError(e: unknown): OpsError {
  if (e instanceof OpsError) return e;
  const inner = (e as { originalError?: unknown }).originalError;
  if (inner instanceof OpsError) return inner;
  return bad(`A text merge tag could not be used: ${e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : 'unknown error'}`);
}
function parse(src: string): Template[] {
  try {
    return PLAIN.parse(src);
  } catch (e) {
    throw liquidError(e);
  }
}
async function renderPlain(src: string, scope: Record<string, unknown>): Promise<string> {
  const t = parse(src);
  try {
    return String(await PLAIN.render(t, scope));
  } catch (e) {
    throw liquidError(e);
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────────────────────────────
const ROOTS = ['contact', 'account', 'deal', 'sender'] as const;
const MAX_LINKS = 36; // one base-36 character per link
const WORST_LEN = 40;
const KEY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
const SHORT_KEY = /^[A-Za-z0-9]{7}$/;
const URL_RE = /https?:\/\/[^\s<>"]+/g;
const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const newShortKey = () => Array.from({ length: 7 }, () => KEY_ALPHABET[randomInt(KEY_ALPHABET.length)]).join('');

/** The merge variables a body reads, such as `contact.FirstName`, first use first. */
function mergeVars(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/\{\{-?\s*([A-Za-z_][\w]*(?:\.[\w]+)*)/g)) if (!out.includes(m[1]!)) out.push(m[1]!);
  return out;
}

/** http(s) addresses in a text, each once, in order; trailing punctuation is not part of the address. */
function urlsOf(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(URL_RE)) {
    const u = m[0].replace(/[.,;:!?)\]]+$/, '');
    if (/^https:\/\//i.test(u) && !out.includes(u)) out.push(u);
  }
  return out;
}
/** Addresses written out in the template itself (no merge tags): they define the stable link indexes. */
const staticUrls = (raw: string) => urlsOf(raw).filter((u) => !/[{}]/.test(u));

function pick(ctx: Ctx, o: ObjectDef, row: Row | null | undefined, names: readonly string[]): Record<string, unknown> {
  const out = Object.create(null) as Record<string, unknown>;
  if (!row || !canRead(ctx, o)) return out;
  for (const n of names) {
    const fd = Object.hasOwn(o.fields, n) ? o.fields[n] : undefined;
    if (!fd || !canSee(ctx, fd) || !Object.hasOwn(row, n)) continue;
    const v = row[n];
    if (v == null || typeof v === 'object' || typeof v === 'function') continue;
    out[n] = v;
  }
  return out;
}

async function scopeFor(ctx: Ctx, contact: Row): Promise<Record<string, unknown>> {
  let account: Row | null = null;
  if (typeof contact.AccountId === 'string' && contact.AccountId) {
    try {
      account = await loadRaw(ctx, obj('Account'), contact.AccountId);
    } catch {
      account = null;
    }
  }
  const scope = Object.create(null) as Record<string, unknown>;
  scope.contact = pick(ctx, obj('Contact'), contact, MERGE_FIELDS.contact);
  scope.account = pick(ctx, obj('Account'), account, MERGE_FIELDS.account);
  scope.deal = Object.create(null);
  scope.sender = Object.create(null);
  return scope;
}

const worstScope = (): Record<string, unknown> => {
  const scope = Object.create(null) as Record<string, unknown>;
  for (const r of ROOTS) {
    const o = Object.create(null) as Record<string, unknown>;
    for (const f of MERGE_FIELDS[r]) o[f] = 'W'.repeat(WORST_LEN);
    scope[r] = o;
  }
  return scope;
};

const SAMPLE = { FirstName: 'Alex', LastName: 'Rivera', Name: 'Alex Rivera', Email: 'alex@example.com', Title: 'Director', TimeZone: 'America/Chicago' };
const sampleScope = (): Record<string, unknown> => {
  const scope = Object.create(null) as Record<string, unknown>;
  scope.contact = Object.assign(Object.create(null), SAMPLE);
  scope.account = Object.assign(Object.create(null), { Name: 'Example Co', Domain: 'example.com' });
  scope.deal = Object.create(null);
  scope.sender = Object.create(null);
  return scope;
};

function unknownFields(raw: string): string[] {
  const bad: string[] = [];
  for (const v of mergeVars(raw)) {
    const [root, field, ...rest] = v.split('.');
    const allowed = (MERGE_FIELDS as Record<string, readonly string[]>)[root!];
    if (!allowed || !(ROOTS as readonly string[]).includes(root!) || !field || rest.length || !allowed.includes(field)) bad.push(v);
  }
  return bad;
}

/** Merge, then prefix, then the links, then the opt-out text: the order the count is taken in. */
async function compose(o: { raw: string; scope: Record<string, unknown>; settings: Row; optOut: boolean; links: (urls: string[]) => Promise<string[]> | string[] }): Promise<{ body: string; urls: string[] }> {
  let merged = (await renderPlain(o.raw, o.scope)).trim();
  const urls = urlsOf(merged);
  if (urls.length > MAX_LINKS) throw invalid(`A text can carry at most ${MAX_LINKS} links.`, 'Remove some links or split the message.');
  if (urls.length) {
    const short = await o.links(urls);
    merged = merged.replace(URL_RE, (m) => {
      const u = m.replace(/[.,;:!?)\]]+$/, '');
      const i = urls.indexOf(u);
      return i < 0 ? m : `${short[i]}${m.slice(u.length)}`;
    });
  }
  const brand = str(o.settings.BrandPrefix).trim();
  let body = brand && !merged.toLowerCase().startsWith(`${brand.toLowerCase()}:`) ? `${brand}: ${merged}` : merged;
  const optOutText = str(o.settings.OptOutText).trim();
  if (o.optOut && optOutText && !body.includes(optOutText)) body = `${body} ${optOutText}`;
  return { body, urls };
}

const placeholderLinks = (base: string) => (urls: string[]) => urls.map((_, i) => `${base}/p/sms/l/${'W'.repeat(7)}${i.toString(36)}`);

async function previewBase(ctx: Ctx): Promise<string> {
  try {
    return await linksBase(ctx);
  } catch {
    return 'https://links.example';
  }
}

async function checkResults(ctx: Ctx, body: string, settings: Row): Promise<{ results: Record<string, unknown>; worst: SegmentCount }> {
  const urls = staticUrls(body);
  const base = urls.length ? await linksBase(ctx) : '';
  const scope = worstScope();
  const link = placeholderLinks(base);
  const plain = await compose({ raw: body, scope, settings, optOut: false, links: link });
  const full = await compose({ raw: body, scope, settings, optOut: true, links: link });
  const a = countSegments(plain.body);
  const b = countSegments(full.body);
  return {
    worst: b,
    results: { encoding: b.encoding, segments: a.segments, segmentsWithOptOut: b.segments, mergeFields: mergeVars(body), links: urls },
  };
}

const cleanName = (v: unknown) => {
  const name = str(v).trim();
  if (!name) throw invalid('A text template needs a name.', 'Name it for what it says.');
  return name.slice(0, 200);
};
const cleanBody = (v: unknown) => {
  const body = str(v).replace(/\r\n?/g, '\n').trim();
  if (!body) throw invalid('A text template needs a body.', 'Write the message.');
  if (body.length > 1600) throw invalid('A text body can be at most 1,600 characters.', 'Shorten the message.');
  parse(body);
  return body;
};

// ── Templates ──────────────────────────────────────────────────────────────────────────────────────

/** A Draft template at version 1 (marketing.edit). */
export async function createTextTemplate(ctx: Ctx, input: { name: string; body: string; campaignId?: string }): Promise<Row> {
  need(ctx, 'marketing.edit', 'create text templates');
  const Name = cleanName(input.name);
  const Body = cleanBody(input.body);
  let CampaignId: string | null = null;
  if (input.campaignId) CampaignId = (await get(ctx, 'Campaign', input.campaignId)).Id as string;
  return create(ctx, 'TextTemplate', { Name, Body, CampaignId, Status: 'Draft', Version: 1, AllowRepeat: false }, { system: true });
}

/** Draft only. A new Body bumps Version. */
export async function updateTextTemplate(ctx: Ctx, id: string, patch: { name?: string; body?: string; allowRepeat?: boolean }): Promise<Row> {
  need(ctx, 'marketing.edit', 'edit text templates');
  const t = await get(ctx, 'TextTemplate', id);
  if (t.Status !== 'Draft') throw invalid('Only a Draft text template can be edited.', 'A Ready template is frozen: copy it into a new template to change the words.');
  const next: Row = {};
  if (patch.name !== undefined) next.Name = cleanName(patch.name);
  if (patch.allowRepeat !== undefined) next.AllowRepeat = !!patch.allowRepeat;
  if (patch.body !== undefined) {
    const Body = cleanBody(patch.body);
    if (Body !== t.Body) {
      next.Body = Body;
      next.Version = num(t.Version, 1) + 1;
    }
  }
  if (!Object.keys(next).length) return t;
  return update(ctx, 'TextTemplate', id, next, { system: true });
}

/** Freezes the body: runs the checks at the worst case, then sets Ready, the approver and CheckResults. */
export async function markTextReady(ctx: Ctx, id: string): Promise<Row> {
  need(ctx, 'marketing.edit', 'approve text templates');
  const t = await get(ctx, 'TextTemplate', id);
  if (t.Status === 'Ready') return t;
  if (t.Status !== 'Draft') throw invalid('Only a Draft text template can be marked Ready.');
  const settings = await textSettingsRow(ctx);
  const { results, worst } = await checkResults(ctx, str(t.Body), settings);
  const max = num(settings.MaxSegments, 4);
  if (worst.segments > max) {
    throw invalid(`This text can run to ${worst.segments} segments when merge values are long, and the limit is ${max}.`, 'Shorten the message or remove merge fields.', { segments: worst.segments, max });
  }
  return update(ctx, 'TextTemplate', id, { Status: 'Ready', ApprovedById: ctx.actor.userId, ApprovedAt: ctx.now.toISOString(), CheckResults: results }, { system: true, action: 'Approve' });
}

/** Renders for a contact or sample values without writing anything. */
export async function previewText(ctx: Ctx, input: { templateId?: string; body?: string; contactId?: string }): Promise<{ body: string; count: SegmentCount; warnings: string[] }> {
  need(ctx, 'marketing.view', 'preview texts');
  const raw = input.templateId ? str((await get(ctx, 'TextTemplate', input.templateId)).Body) : str(input.body);
  if (!raw.trim()) throw invalid('Give a template or a body to preview.');
  parse(raw);
  const settings = await textSettingsRow(ctx);
  let scope = sampleScope();
  if (input.contactId) {
    const c = await loadRaw(ctx, obj('Contact'), input.contactId);
    if (!c) throw notFound('Contact', input.contactId);
    scope = await scopeFor(ctx, c);
  }
  const base = await previewBase(ctx);
  const { body } = await compose({ raw, scope, settings, optOut: true, links: placeholderLinks(base) });
  const count = countSegments(body);
  const warnings: string[] = [];
  for (const v of unknownFields(raw)) warnings.push(`The merge field "${v}" is not available in texts and will be empty.`);
  const max = num(settings.MaxSegments, 4);
  if (count.segments > max) warnings.push(`This text is ${count.segments} segments and the limit is ${max}.`);
  if (count.encoding === 'Ucs2') warnings.push(`It contains characters that switch the text to UCS-2 (${count.perSegment} per segment): ${count.unicodeChars.slice(0, 5).join(' ')}`);
  return { body, count, warnings };
}

// ── Render ─────────────────────────────────────────────────────────────────────────────────────────

async function needsOptOut(ctx: Ctx, send: Row, settings: Row): Promise<boolean> {
  const text = str(settings.OptOutText).trim();
  const phone = str(send.ToPhone);
  if (!text || !phone) return !!text;
  const days = Math.max(0, num(settings.OptOutReminderDays, 30));
  const since = new Date(ctx.now.getTime() - days * 86_400_000).toISOString();
  const [hit] = await rows(ctx.db, sql`select 1 from "send" where "medium" = 'Text' and "to_phone" = ${phone} and "status" = 'Sent'
    and "sent_at" >= ${since}::timestamptz and strpos("text_body", ${text}) > 0 and "id" <> ${str(send.Id)} limit 1`);
  return !hit;
}

async function freeShortKey(ctx: Ctx): Promise<string> {
  for (let i = 0; i < 8; i++) {
    const k = newShortKey();
    const [dup] = await rows(ctx.db, sql`select 1 from "send" where "short_key" = ${k} limit 1`);
    if (!dup) return k;
  }
  throw new Error('Could not find a free text link key.');
}

const normal = (u: string) => {
  try {
    return new URL(u).toString();
  } catch {
    return u;
  }
};

/**
 * The TrackedLink for a link name and address, created once: one per (template id and version, address), and for
 * addresses the template does not spell out (merge values, ad hoc bodies) one per send key.
 */
async function trackedFor(ctx: Ctx, name: string, url: string, campaignId: string | null, n: number): Promise<string> {
  const [hit] = await rows<{ id: string }>(ctx.db, sql`select "id" from "tracked_link" where "name" = ${name} and "target_url" = ${normal(url)}
    and not "is_deleted" order by "created_date" desc limit 1`);
  if (hit) return hit.id;
  const link = await createTrackedLink(ctx, {
    name, kind: 'Link', targetUrl: url, ...(campaignId ? { campaignId } : {}),
    utm: { utm_source: 'practice-ops', utm_medium: 'sms', utm_content: `link-${n}` },
  });
  return link.Id as string;
}

/**
 * The final text for one send: merge (escaping off), `BrandPrefix: `, links to `/p/sms/l/<ShortKey><n>`, OptOutText when
 * due, then the segment count. Pure apart from TrackedLink creation. When the send has no ShortKey one is generated and
 * returned in `msg.tags.shortKey` for dispatch to store.
 */
export async function renderText(ctx: Ctx, input: { send: Row; contact: Row; template?: Row; body?: string }): Promise<{ msg: OutboundText; count: SegmentCount; linkIds: string[] }> {
  const { send, contact, template } = input;
  const raw = template ? str(template.Body) : str(input.body);
  if (!raw.trim()) throw invalid('A text needs a template or a body.');
  const settings = await textSettingsRow(ctx);
  const from = str(settings.SenderNumber).trim();
  const to = str(send.ToPhone).trim();
  if (!from) throw new OpsError('UNAVAILABLE', 'There is no sender number for texts yet.', 'Set the sender number in text settings.');
  if (!to) throw invalid('A text send needs a phone number.');
  const webhookBase = (str(settings.WebhookBaseUrl).trim() || (process.env.OPS_BASE_URL ?? '').trim()).replace(/\/+$/, '');
  if (!webhookBase) throw new OpsError('UNAVAILABLE', 'There is no public address for text status callbacks.', 'Set the webhook base URL in text settings.');

  const shortKey = SHORT_KEY.test(str(send.ShortKey)) ? str(send.ShortKey) : await freeShortKey(ctx);
  const campaignId = template && typeof template.CampaignId === 'string' ? template.CampaignId : null;
  const statics = template ? staticUrls(raw) : [];
  const templateName = (n: number) => `sms:${str(template?.Id)}:v${num(template?.Version, 1)}:${n}`;
  const linkIds: string[] = [];
  const links = async (urls: string[]) => {
    const base = await linksBase(ctx);
    let dynamic = statics.length;
    const out: string[] = [];
    for (const u of urls) {
      const si = statics.indexOf(u);
      const n = si >= 0 ? si : dynamic++;
      if (n >= MAX_LINKS) throw invalid(`A text can carry at most ${MAX_LINKS} links.`, 'Remove some links or split the message.');
      const name = si >= 0 ? templateName(n) : `sms:send:${shortKey}:${n}`;
      linkIds.push(await trackedFor(ctx, name, u, campaignId, n));
      out.push(`${base}/p/sms/l/${shortKey}${n.toString(36)}`);
    }
    return out;
  };

  const scope = await scopeFor(ctx, contact);
  const { body } = await compose({ raw, scope, settings, optOut: await needsOptOut(ctx, send, settings), links });
  const count = countSegments(body);
  const tags: Record<string, string> = { shortKey };
  if (typeof send.Id === 'string') tags.send_id = send.Id;
  if (template && typeof template.Id === 'string') tags.text_template_id = template.Id;
  if (template) tags.text_version = String(num(template.Version, 1));
  return { msg: { from, to, body, statusCallback: `${webhookBase}/p/sms/status`, tags }, count, linkIds };
}

// ── Click ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * /p/sms/l/<ShortKey><n>: finds the Send by its key, then the TrackedLink the text carried at index n; the destination is
 * the stored target with its UTMs and nothing from the request. Records one Clicked MessageEvent per (send, link), a
 * LinkClick WebEvent (through links.ts) and an event.received TextClick signal. Unknown or malformed keys are NOT_FOUND.
 */
export async function followTextLink(db: Db, key: string, req: { cookieVisitorId?: string; userAgent: string; now?: Date }): Promise<{ location: string }> {
  const miss = () => notFound('text link', String(key ?? '').slice(0, 20));
  if (!/^[A-Za-z0-9]{7}[0-9a-z]$/.test(key ?? '')) throw miss();
  const now = req.now ?? new Date();
  const shortKey = key.slice(0, 7);
  const n = key[7]!;
  const ctx = await systemCtx(db, now);
  const [send] = await rows<{ id: string; contact_id: string | null; text_template_id: string | null; text_version: number | null }>(db,
    sql`select "id", "contact_id", "text_template_id", "text_version" from "send" where "short_key" = ${shortKey} and "medium" = 'Text'
    order by "created_date" asc limit 1`);
  if (!send) throw miss();

  const names: string[] = [];
  if (send.text_template_id) {
    let version = send.text_version;
    if (version == null) {
      const [t] = await rows<{ version: number | null }>(db, sql`select "version" from "text_template" where "id" = ${send.text_template_id} limit 1`);
      version = t?.version ?? 1;
    }
    names.push(`sms:${send.text_template_id}:v${version}:${parseInt(n, 36)}`);
  }
  names.push(`sms:send:${shortKey}:${parseInt(n, 36)}`);
  let link: { id: string; code: string } | undefined;
  for (const name of names) {
    [link] = await rows<{ id: string; code: string }>(db, sql`select "id", "code" from "tracked_link" where "name" = ${name} and "kind" = 'Link'
      and not "is_deleted" order by "created_date" desc limit 1`);
    if (link) break;
  }
  if (!link) throw miss();

  const ua = String(req.userAgent ?? '').slice(0, 300);
  const { location } = await followLink(db, link.code, { cookieVisitorId: req.cookieVisitorId, userAgent: ua, ip: '', now });
  const index = parseInt(n, 36);
  const bot = isBotAgent(ua);
  const recorded = await recordEvent(db, {
    SendId: send.id, Type: 'Clicked', Source: 'Own', ProviderEventId: `click:${send.id}:${index}${bot ? ':bot' : ''}`, OccurredAt: now.toISOString(),
    LinkIndex: index, IsBot: bot, Detail: { linkId: link.id, userAgent: ua.slice(0, 200) },
  }, { now });
  if (recorded && !bot && send.contact_id) {
    await emitSignal(ctx, {
      kind: 'event.received', subjectType: 'Contact', subjectId: send.contact_id, contactId: send.contact_id,
      payload: { type: 'TextClick', linkId: link.id, sendId: send.id, templateId: send.text_template_id, source: 'Text' },
      dedupeKey: `txc:${send.id}:${index}`, at: now,
    });
  }
  return { location };
}
