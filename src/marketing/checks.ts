/** Pre-send checks on compiled output (package 2.11). */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { isBlockedAddress } from '../integrations/net';
import type { Ctx } from '../platform/context';
import { need } from '../platform/context';
import { get, loadRaw, obj, update } from '../platform/records';
import { hasRules, namedAudiences, visibilityOf } from './audience-rules';
import { allowedSender, extractLinks, usableDomain } from './merge';
import { MERGE_FIELDS } from './objects';
import { brandKitRow } from './setup';
import { customFieldsFor } from '../platform/custom-fields';
import { fallbackChecks, mergeDefaults, NO_TOKEN_KINDS } from './tokens-catalog';
import { linksBase } from './tokens';
import type { AudienceRule, BlockDocument, CheckResult } from './types';

const CLIP_BYTES = 102 * 1024;
const LINK_TIMEOUT_MS = 5000;
const LINK_PARALLEL = 20;
const MAX_REDIRECTS = 3;
const REDIRECT = new Set([301, 302, 303, 307, 308]);

/** Resolves a host name to every address it has (injectable so tests never reach DNS). */
export type LinkLookup = (host: string) => Promise<string[]>;
const realLookup: LinkLookup = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address);
// Tests never reach the network: without an injected lookup every host name resolves to one public address there.
const testLookup: LinkLookup = async () => ['93.184.216.34'];
const defaultLookup = (): LinkLookup => (process.env.VITEST ? testLookup : realLookup);
const PROMO = /\b(?:sale|discount|offer)s?\b|%\s*off\b|\blimited[\s-]+time\b/i;

const decode = (s: string) => s.replace(/&quot;|&#34;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
  .replace(/%7B%7B/gi, '{{').replace(/%7D%7D/gi, '}}').replace(/&amp;/gi, '&');
const visibleText = (html: string) => decode(html.replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' '));
const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const short = (s: string) => (s.length > 80 ? `${s.slice(0, 77)}...` : s);

/** Liquid output tokens that read a value no email can supply: not links.*, not a documented merge field, no default filter. */
function unresolvedTokens(sources: string[], customPaths: ReadonlySet<string> = new Set()): string[] {
  const out = new Set<string>();
  for (const src of sources) {
    for (const m of decode(src).matchAll(/\{\{-?([\s\S]*?)-?\}\}/g)) {
      const [pathPart = '', ...filters] = m[1]!.split('|');
      const path = pathPart.trim();
      if (filters.some((f) => /^\s*default\b/.test(f))) continue;
      if (/^(["'].*["']|-?\d+(\.\d+)?|true|false|nil)$/s.test(path)) continue;
      const [root, field] = path.split('.');
      if (root === 'links' || customPaths.has(path)) continue;
      const documented = !!root && !!field && Object.hasOwn(MERGE_FIELDS, root)
        && (MERGE_FIELDS as Record<string, readonly string[]>)[root]!.includes(field);
      if (!documented || !/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(path)) out.add(short(path));
    }
  }
  return [...out];
}

type Probe = number | 'network' | 'refused';

/**
 * Whether the server may request this URL: http or https, default port, no credentials, not localhost, and every address
 * the host resolves to (or the IP literal) passes the shared outbound address classifier. 'network' when it does not resolve.
 */
async function guard(url: URL, lookup: LinkLookup): Promise<'ok' | 'refused' | 'network'> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'refused';
  if (url.username || url.password || (url.port && url.port !== '80' && url.port !== '443')) return 'refused';
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost')) return 'refused';
  if (isIP(host)) return isBlockedAddress(host) ? 'refused' : 'ok';
  let addrs: string[];
  try { addrs = await lookup(host); } catch { return 'network'; }
  return addrs.length === 0 ? 'network' : addrs.some(isBlockedAddress) ? 'refused' : 'ok';
}

/** HEAD then GET; redirects followed by hand (at most three), each hop through the address guard before it is requested. */
async function probe(f: typeof fetch, lookup: LinkLookup, start: string, timeoutMs: number): Promise<Probe> {
  const once = async (method: 'HEAD' | 'GET'): Promise<Probe> => {
    let url: URL;
    try { url = new URL(start); } catch { return 'refused'; }
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const allowed = await guard(url, lookup);
      if (allowed !== 'ok') return allowed;
      const ctl = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<'network'>((resolve) => { timer = setTimeout(() => { ctl.abort(); resolve('network'); }, timeoutMs); });
      let res: Response | 'network';
      try {
        res = await Promise.race([f(url.toString(), { method, redirect: 'manual', signal: ctl.signal }), timeout]);
      } catch {
        return 'network';
      } finally {
        clearTimeout(timer);
      }
      if (res === 'network') return 'network';
      void res.body?.cancel?.().catch(() => undefined);
      const location = res.headers.get('location');
      if (!REDIRECT.has(res.status) || !location) return res.status;
      try { url = new URL(location, url); } catch { return 'refused'; }
    }
    return 'network'; // too many redirects
  };
  const head = await once('HEAD');
  if (head === 'refused' || (typeof head === 'number' && head < 400)) return head;
  return once('GET');
}

async function brokenLinks(urls: string[], f: typeof fetch, lookup: LinkLookup, timeoutMs: number): Promise<CheckResult[]> {
  const out: (CheckResult | null)[] = new Array(urls.length).fill(null);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= urls.length) return;
      const url = urls[i]!;
      const r = await probe(f, lookup, url, timeoutMs);
      if (r === 'refused') out[i] = { code: 'link_not_checked', level: 'warning', message: `The link ${short(url)} was not checked: private address.` };
      else if (r === 'network') out[i] = { code: 'broken_link', level: 'error', message: `The link ${short(url)} could not be reached.` };
      else if (r >= 400) out[i] = { code: 'broken_link', level: 'error', message: `The link ${short(url)} returned status ${r}.` };
    }
  };
  await Promise.all(Array.from({ length: Math.min(LINK_PARALLEL, urls.length) }, worker));
  return out.filter((x): x is CheckResult => x !== null);
}

const docOf = (v: unknown): BlockDocument | null => {
  const d = v as BlockDocument | null | undefined;
  return d && typeof d === 'object' && Array.isArray(d.root) && d.blocks && typeof d.blocks === 'object' ? d : null;
};
const idList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
/** Every segment, list and stage the inner rule names is also named by the outer one. */
const covers = (outer: AudienceRule, inner: AudienceRule) =>
  idList(inner.segmentIds).every((x) => idList(outer.segmentIds).includes(x))
  && idList(inner.listIds).every((x) => idList(outer.listIds).includes(x))
  && idList(inner.lifecycleStages).every((x) => idList(outer.lifecycleStages).includes(x));

/**
 * Phase 7 (#35) audience-rule checks: an operational email with rules blocks (it must not vary by marketing segment);
 * a rule naming a deleted segment or list warns (that part of the rule matches nobody); a block that no one in the
 * audience can see warns (its show rule matches nobody, its hide rule covers its show rule, or it hides the audience of a
 * broadcast that uses the email).
 */
async function ruleChecks(ctx: Ctx, doc: BlockDocument, emailId: string, marketing: boolean): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  if (!marketing) {
    out.push({ code: 'operational_rules', level: 'error', message: 'This operational email shows different content by segment, list or lifecycle stage. Operational email must be the same for everyone: remove the rules.' });
  }
  const named = namedAudiences(doc);
  const param = (ids: string[]) => sql`any(array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)))`;
  const liveSeg = new Set(named.segmentIds.length
    ? (await rows<{ id: string }>(ctx.db, sql`select "id" from "segment" where not "is_deleted" and "id" = ${param(named.segmentIds)}`)).map((r) => r.id) : []);
  const liveList = new Set(named.listIds.length
    ? (await rows<{ id: string }>(ctx.db, sql`select "id" from "list" where not "is_deleted" and "id" = ${param(named.listIds)}`)).map((r) => r.id) : []);
  const missing = (rules: (AudienceRule | undefined)[]) => {
    let segs = 0, lists = 0;
    for (const r of rules) {
      if (!r) continue;
      segs += idList(r.segmentIds).filter((x) => !liveSeg.has(x)).length;
      lists += idList(r.listIds).filter((x) => !liveList.has(x)).length;
    }
    return { segs, lists };
  };
  const what = (m: { segs: number; lists: number }) => [m.segs ? `${m.segs === 1 ? 'a segment' : `${m.segs} segments`}` : '', m.lists ? `${m.lists === 1 ? 'a list' : `${m.lists} lists`}` : '']
    .filter(Boolean).join(' and ');
  const nobody = (r: AudienceRule) => !idList(r.lifecycleStages).length && idList(r.segmentIds).every((x) => !liveSeg.has(x)) && idList(r.listIds).every((x) => !liveList.has(x));

  const broadcasts = await rows<{ name: string; segment_id: string | null; list_id: string | null }>(ctx.db, sql`select "name", "segment_id", "list_id" from "broadcast"
    where "email_id" = ${emailId} and not "is_deleted" and "status" in ('Draft', 'Scheduled', 'Paused') order by "name"`);

  for (const [id, b] of Object.entries(doc.blocks)) {
    if (!b) continue;
    const v = visibilityOf(b);
    const m = missing([v?.show, v?.hide, ...(Array.isArray(b.variants) ? b.variants.map((x) => x?.when) : [])]);
    if (m.segs || m.lists) {
      out.push({ code: 'audience_rule_missing', level: 'warning', blockId: id, message: `A ${b.type} block has a rule naming ${what(m)} that no longer exists; that part of the rule matches nobody. Pick another audience or remove the rule.` });
    }
    let hiddenWhy: string | null = null;
    if (v?.show && nobody(v.show)) hiddenWhy = 'its show rule matches nobody';
    else if (v?.show && v.hide && covers(v.hide, v.show)) hiddenWhy = 'it is hidden from everyone it is shown to';
    else if (v?.hide) {
      const hit = broadcasts.find((x) => (x.segment_id && idList(v.hide!.segmentIds).includes(x.segment_id)) || (x.list_id && idList(v.hide!.listIds).includes(x.list_id)));
      if (hit) hiddenWhy = `it is hidden from the whole audience of the broadcast "${short(hit.name)}"`;
    }
    if (hiddenWhy) out.push({ code: 'block_hidden_for_all', level: 'warning', blockId: id, message: `A ${b.type} block will not be seen by anyone: ${hiddenWhy}. Change its visibility or remove it.` });
  }
  const sm = missing((Array.isArray(doc.subjectVariants) ? doc.subjectVariants : []).map((x) => x?.when));
  if (sm.segs || sm.lists) {
    out.push({ code: 'audience_rule_missing', level: 'warning', message: `The smart subject has a rule naming ${what(sm)} that no longer exists; that rule matches nobody. Pick another audience or remove it.` });
  }
  return out;
}

/**
 * Phase 8 (#39): the email's sender. An email naming a sending domain that is not Verified (Pending, Failed, Disabled,
 * removed, or a Links domain) is an error, and so is a FromLocalPart the domain (or, when blank, the default domain)
 * does not allow. A blank sender is not checked here: the gate refuses sends while the default domain is unverified.
 */
export async function senderCheck(ctx: Ctx, email: Row): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const domainId = typeof email.SendingDomainId === 'string' && email.SendingDomainId ? email.SendingDomainId : null;
  let d: Row | null = null;
  if (domainId) {
    d = await loadRaw(ctx, obj('SendingDomain'), domainId, { unscoped: true, deleted: true });
    if (!usableDomain(d)) {
      const what = !d || d.IsDeleted === true ? 'has been removed' : d.Purpose !== 'Sending' ? 'is for links, not sending'
        : `is ${String(d.Status ?? 'Pending').toLowerCase()}, not verified`;
      out.push({ code: 'sending_domain_unusable', level: 'error',
        message: `The sending domain ${d?.Name ? `${String(d.Name)} ` : ''}${what}. Choose a verified domain in the sender settings, or leave it blank to use the default.` });
      return out;
    }
  } else if (email.FromLocalPart) {
    const [r] = await rows<{ id: string }>(ctx.db, sql`select "id" from "sending_domain" where "purpose" = 'Sending' and "is_default"
      and "status" = 'Verified' and not "is_deleted" order by "created_date" limit 1`);
    d = r ? await loadRaw(ctx, obj('SendingDomain'), r.id, { unscoped: true }) : null;
  }
  if (d && email.FromLocalPart && !allowedSender(d, email.FromLocalPart)) {
    out.push({ code: 'from_address_not_allowed', level: 'error',
      message: `${String(email.FromLocalPart)}@${String(d.Name)} is not an allowed sender. Pick an allowed sender, or ask for it to be added in the sending domain settings.` });
  }
  return out;
}

/**
 * Checks the stored Html/Text of a version, never editor state: broken links (HEAD then GET, 5 s each, 20 at once, injected fetch
 * and DNS lookup; a link or redirect hop to a private, loopback, link-local, CGNAT or metadata address, a non-default port or a
 * non-web scheme is never requested and is reported as link_not_checked, without a status),
 * image alt text, unresolved tokens, unsubscribe, manage-subscriptions and postal address for Marketing, the 102 KB clip limit,
 * subject length, promotional words in Operational (warning), and audience rules (#35: deleted segment or list and a block no one
 * sees warn; an Operational email with rules is an error). Stores the results on EmailVersion.CheckResults.
 */
export async function checkVersion(ctx: Ctx, versionId: string, opts?: { fetch?: typeof fetch; lookup?: LinkLookup; timeoutMs?: number }): Promise<CheckResult[]> {
  need(ctx, 'marketing.edit', 'check email versions');
  const version = await get(ctx, 'EmailVersion', versionId);
  const email = await get(ctx, 'Email', String(version.EmailId));
  const html = String(version.Html ?? '');
  const text = String(version.Text ?? '');
  const subject = String((version.Subject as string | null) ?? (email.Subject as string | null) ?? '').trim();
  const results: CheckResult[] = [];
  const add = (code: string, level: CheckResult['level'], message: string) => results.push({ code, level, message });
  const marketing = email.Class !== 'Operational';
  const doc = email.Kind === 'Plain' ? null : docOf(version.Document);

  const base = await linksBase(ctx);
  // Links only a variant shows are stored after the html's own (#35); they are checked too.
  const linkList = extractLinks(html, base);
  if (doc && hasRules(doc) && Array.isArray(version.Links)) {
    for (const u of version.Links) if (typeof u === 'string' && /^https?:\/\//i.test(u) && !linkList.includes(u)) linkList.push(u);
  }
  results.push(...(await brokenLinks(linkList, opts?.fetch ?? globalThis.fetch, opts?.lookup ?? defaultLookup(), opts?.timeoutMs ?? LINK_TIMEOUT_MS)));

  for (const img of html.match(/<img\b[^>]*>/gi) ?? []) {
    const alt = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(img);
    if (!alt || !(alt[1] ?? alt[2] ?? alt[3] ?? '').trim()) add('missing_alt', 'warning', 'An image has no alt text. Add a short description for people who cannot see it.');
  }

  // Phase 7 (#36): active custom fields a token may read (never Phone or Email kinds) count as documented.
  const customPaths = new Set<string>();
  for (const [root, name] of [['contact', 'Contact'], ['account', 'Account'], ['deal', 'Deal']] as const) {
    for (const d of await customFieldsFor(ctx, name)) if (!NO_TOKEN_KINDS.has(d.kind)) customPaths.add(`${root}.Custom.${d.apiName}`);
  }
  const tokenSources = [html, text, subject, String(version.PreviewText ?? ''), ...(doc?.subjectVariants ?? []).flatMap((v) => [String(v?.subject ?? ''), String(v?.previewText ?? '')]),
    // Variant content (#35) is not in the stored html; its text props are checked too.
    ...Object.values(doc?.blocks ?? {}).flatMap((b) => (Array.isArray(b?.variants) ? b.variants : []).flatMap((v) => Object.values(v?.props ?? {}).filter((x): x is string => typeof x === 'string')))];
  for (const t of unresolvedTokens(tokenSources, customPaths)) {
    add('unresolved_token', 'error', `The merge tag {{ ${t} }} has no value to fill in. Add a default, for example | default: "there", or use a documented field.`);
  }

  const norm = decode(html);
  if (marketing) {
    if (!/\{\{\s*links\.unsubscribe\s*(\|[^}]*)?\}\}/.test(norm)) add('missing_unsubscribe', 'error', 'The email has no unsubscribe link. Add the footer block or a link to {{ links.unsubscribe }}.');
    if (!/\{\{\s*links\.preferences\s*(\|[^}]*)?\}\}/.test(norm)) add('missing_preferences', 'error', 'The email has no manage-subscriptions link. Add the footer block or a link to {{ links.preferences }}.');
    const address = String((await brandKitRow(ctx)).PostalAddress ?? '').trim();
    if (!address) add('postal_address_blank', 'error', 'The brand kit has no postal address. Marketing email must include one: add it in the brand kit.');
    else if (!squash(visibleText(html)).includes(squash(address))) add('postal_address_missing', 'error', 'The brand kit postal address does not appear in the email. Add the footer block.');
  } else if (PROMO.test(visibleText(html))) {
    add('promotional_content', 'warning', 'This operational email contains promotional wording (sale, discount, offer, % off, limited time). Operational email should stay transactional.');
  }

  if (doc && hasRules(doc)) results.push(...(await ruleChecks(ctx, doc, String(email.Id), marketing)));
  results.push(...(await senderCheck(ctx, email)));

  // Phase 7 (#36, R3): every contact, company, deal or sender token needs a fallback (inline or a MergeDefaults entry).
  // Blocking for marketing email; a warning for operational email and for an email a sales sequence step uses.
  const [salesStep] = marketing ? await rows<{ id: string }>(ctx.db, sql`select s."id" from "sequence_step" s join "sequence" q on q."id" = s."sequence_id"
    where s."email_id" = ${String(email.Id)} and not s."is_deleted" and not q."is_deleted" and q."kind" = 'Sales' limit 1`) : [];
  results.push(...fallbackChecks(tokenSources, await mergeDefaults(ctx), marketing && !salesStep));

  if (Buffer.byteLength(html, 'utf8') > CLIP_BYTES) add('too_large', 'error', 'The email is over 102 KB, so Gmail will clip it. Shorten the content or remove blocks.');
  if (!subject) add('subject_empty', 'error', 'The subject line is empty.');
  else if ([...subject].length > 70) add('subject_long', 'warning', 'The subject is over 70 characters and may be cut off in inboxes.');

  await update(ctx, 'EmailVersion', versionId, { CheckResults: results }, { system: true });
  return results;
}

/** Hook for content.setVersionChecker: runs every check on a stored version and stores the results. */
export const versionChecker = (ctx: Ctx, versionId: string, opts?: { fetch?: typeof fetch; lookup?: LinkLookup; timeoutMs?: number }): Promise<CheckResult[]> =>
  checkVersion(ctx, versionId, opts);
