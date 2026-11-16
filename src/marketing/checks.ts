/** Pre-send checks on compiled output (package 2.11). */
import type { Ctx } from '../platform/context';
import { need } from '../platform/context';
import { get, update } from '../platform/records';
import { extractLinks } from './merge';
import { MERGE_FIELDS } from './objects';
import { brandKitRow } from './setup';
import { linksBase } from './tokens';
import type { CheckResult } from './types';

const CLIP_BYTES = 102 * 1024;
const LINK_TIMEOUT_MS = 5000;
const LINK_PARALLEL = 20;
const PROMO = /\b(?:sale|discount|offer)s?\b|%\s*off\b|\blimited[\s-]+time\b/i;

const decode = (s: string) => s.replace(/&quot;|&#34;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
  .replace(/%7B%7B/gi, '{{').replace(/%7D%7D/gi, '}}').replace(/&amp;/gi, '&');
const visibleText = (html: string) => decode(html.replace(/<(style|script|head)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' '));
const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const short = (s: string) => (s.length > 80 ? `${s.slice(0, 77)}...` : s);

/** Liquid output tokens that read a value no email can supply: not links.*, not a documented merge field, no default filter. */
function unresolvedTokens(sources: string[]): string[] {
  const out = new Set<string>();
  for (const src of sources) {
    for (const m of decode(src).matchAll(/\{\{-?([\s\S]*?)-?\}\}/g)) {
      const [pathPart = '', ...filters] = m[1]!.split('|');
      const path = pathPart.trim();
      if (filters.some((f) => /^\s*default\b/.test(f))) continue;
      if (/^(["'].*["']|-?\d+(\.\d+)?|true|false|nil)$/s.test(path)) continue;
      const [root, field] = path.split('.');
      if (root === 'links') continue;
      const documented = !!root && !!field && Object.hasOwn(MERGE_FIELDS, root)
        && (MERGE_FIELDS as Record<string, readonly string[]>)[root]!.includes(field);
      if (!documented || !/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)*$/.test(path)) out.add(short(path));
    }
  }
  return [...out];
}

async function probe(f: typeof fetch, url: string, timeoutMs: number): Promise<number | 'network'> {
  const once = async (method: 'HEAD' | 'GET'): Promise<number | 'network'> => {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'network'>((resolve) => { timer = setTimeout(() => { ctl.abort(); resolve('network'); }, timeoutMs); });
    try {
      const res = await Promise.race([f(url, { method, redirect: 'follow', signal: ctl.signal }), timeout]);
      if (res === 'network') return 'network';
      void res.body?.cancel?.().catch(() => undefined);
      return res.status;
    } catch {
      return 'network';
    } finally {
      clearTimeout(timer);
    }
  };
  const head = await once('HEAD');
  if (typeof head === 'number' && head < 400) return head;
  return once('GET');
}

async function brokenLinks(urls: string[], f: typeof fetch, timeoutMs: number): Promise<CheckResult[]> {
  const out: (CheckResult | null)[] = new Array(urls.length).fill(null);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= urls.length) return;
      const url = urls[i]!;
      const r = await probe(f, url, timeoutMs);
      if (r === 'network') out[i] = { code: 'broken_link', level: 'error', message: `The link ${short(url)} could not be reached.` };
      else if (r >= 400) out[i] = { code: 'broken_link', level: 'error', message: `The link ${short(url)} returned status ${r}.` };
    }
  };
  await Promise.all(Array.from({ length: Math.min(LINK_PARALLEL, urls.length) }, worker));
  return out.filter((x): x is CheckResult => x !== null);
}

/**
 * Checks the stored Html/Text of a version, never editor state: broken links (HEAD then GET, 5 s each, 20 at once, injected fetch),
 * image alt text, unresolved tokens, unsubscribe, manage-subscriptions and postal address for Marketing, the 102 KB clip limit,
 * subject length, and promotional words in Operational (warning). Stores the results on EmailVersion.CheckResults.
 */
export async function checkVersion(ctx: Ctx, versionId: string, opts?: { fetch?: typeof fetch; timeoutMs?: number }): Promise<CheckResult[]> {
  need(ctx, 'marketing.view');
  const version = await get(ctx, 'EmailVersion', versionId);
  const email = await get(ctx, 'Email', String(version.EmailId));
  const html = String(version.Html ?? '');
  const text = String(version.Text ?? '');
  const subject = String((version.Subject as string | null) ?? (email.Subject as string | null) ?? '').trim();
  const results: CheckResult[] = [];
  const add = (code: string, level: CheckResult['level'], message: string) => results.push({ code, level, message });
  const marketing = email.Class !== 'Operational';

  const base = await linksBase(ctx);
  results.push(...(await brokenLinks(extractLinks(html, base), opts?.fetch ?? globalThis.fetch, opts?.timeoutMs ?? LINK_TIMEOUT_MS)));

  for (const img of html.match(/<img\b[^>]*>/gi) ?? []) {
    const alt = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(img);
    if (!alt || !(alt[1] ?? alt[2] ?? alt[3] ?? '').trim()) add('missing_alt', 'warning', 'An image has no alt text. Add a short description for people who cannot see it.');
  }

  for (const t of unresolvedTokens([html, text, subject, String(version.PreviewText ?? '')])) {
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

  if (Buffer.byteLength(html, 'utf8') > CLIP_BYTES) add('too_large', 'error', 'The email is over 102 KB, so Gmail will clip it. Shorten the content or remove blocks.');
  if (!subject) add('subject_empty', 'error', 'The subject line is empty.');
  else if ([...subject].length > 70) add('subject_long', 'warning', 'The subject is over 70 characters and may be cut off in inboxes.');

  await update(ctx, 'EmailVersion', versionId, { CheckResults: results }, { system: true });
  return results;
}

/** Hook for content.setVersionChecker: runs every check on a stored version and stores the results. */
export const versionChecker = (ctx: Ctx, versionId: string, opts?: { fetch?: typeof fetch; timeoutMs?: number }): Promise<CheckResult[]> =>
  checkVersion(ctx, versionId, opts);
