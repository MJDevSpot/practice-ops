/**
 * Phase 7 (#36, package B.5): personalisation token catalogue and fallback checks.
 * Contract: docs/build/contract/marketing-usability.md.
 *
 * A fallback (inline `| default: "…"` or a MergeDefaults entry) is plain text: at most 100 characters, no markup, no
 * Liquid, no quotes, backslashes or control characters. It is merged and escaped exactly like any other value.
 */
import type { Ctx } from '../platform/context';
import { need } from '../platform/context';
import { customFieldsFor } from '../platform/custom-fields';
import { invalid } from '../platform/errors';
import type { FieldDef } from '../platform/fields';
import { canRead, canSee, obj, update } from '../platform/records';
import { MERGE_FIELDS } from './objects';
import { settingsRow } from './setup';
import type { CheckResult, TokenDef, TokenPath } from './types';

/** Token roots and the object each reads. `sender` is the sending user. */
export const TOKEN_ROOTS = { contact: 'Contact', account: 'Account', deal: 'Deal', sender: 'User' } as const;
type Root = keyof typeof TOKEN_ROOTS;
const GROUPS: Record<Root, TokenDef['group']> = { contact: 'Contact', account: 'Company', deal: 'Deal', sender: 'Sender' };
/** Virtual fields: the record owner's name and email, read from the User the record's OwnerId names. */
export const OWNER_FIELDS: Record<string, 'Name' | 'Email'> = { OwnerName: 'Name', OwnerEmail: 'Email' };
/** Custom field kinds never offered as tokens (another person's phone or address). */
export const NO_TOKEN_KINDS: ReadonlySet<string> = new Set(['Phone', 'Email']);
/** Field kinds never offered as tokens, even when allowlisted by mistake. */
const NO_KINDS = new Set(['Phone', 'Json', 'IdList']);
/** Longest fallback, in characters (R3). */
export const FALLBACK_MAX = 100;

const PATH = /^(contact|account|deal|sender)\.(?:Custom\.[A-Z][A-Za-z0-9]{0,39}|[A-Za-z_]\w*)$/;
const words = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

/** Whether `path` names a token root and field (`root.Field` or `root.Custom.ApiName`); says nothing about visibility. */
export const isTokenPath = (path: string): path is TokenPath => PATH.test(path);

/** Why `value` cannot be a fallback, as a plain sentence; null when it can. */
export function fallbackProblem(value: unknown): string | null {
  if (typeof value !== 'string') return 'A fallback is plain text.';
  const v = value.trim();
  if (!v) return 'A fallback cannot be empty.';
  if ([...v].length > FALLBACK_MAX) return `A fallback is at most ${FALLBACK_MAX} characters.`;
  if (/[\u0000-\u001f\u007f]/.test(v)) return 'A fallback cannot contain line breaks or control characters.';
  if (/[<>]/.test(v)) return 'A fallback is plain text: it cannot contain < or >.';
  if (/[{}]/.test(v)) return 'A fallback is plain text: it cannot contain { or }, so it can never be a merge tag.';
  if (/["\\]/.test(v)) return 'A fallback cannot contain double quotes or backslashes.';
  return null;
}

/**
 * Tokens the caller may insert: the allowlist in MERGE_FIELDS plus each object's active custom fields (never Phone or Email
 * kinds), with the caller's object and field visibility re-applied. Never a secret or hidden field, never a phone number.
 */
export async function tokenCatalog(ctx: Ctx): Promise<TokenDef[]> {
  const out: TokenDef[] = [];
  const user = obj('User');
  for (const root of Object.keys(TOKEN_ROOTS) as Root[]) {
    const o = obj(TOKEN_ROOTS[root]);
    if (!canRead(ctx, o)) continue;
    const ok = (fd: FieldDef | undefined): fd is FieldDef => !!fd && !fd.secret && !NO_KINDS.has(fd.kind) && canSee(ctx, fd);
    for (const name of MERGE_FIELDS[root] as readonly string[]) {
      const owner = OWNER_FIELDS[name];
      if (owner) {
        if (!ok(o.fields.OwnerId) || !canRead(ctx, user) || !ok(user.fields[owner])) continue;
        out.push({ path: `${root}.${name}`, label: owner === 'Name' ? 'Owner name' : 'Owner email', group: GROUPS[root], custom: false });
        continue;
      }
      const fd = Object.hasOwn(o.fields, name) ? o.fields[name] : undefined;
      if (!ok(fd)) continue;
      out.push({ path: `${root}.${name}`, label: fd.label ?? words(name), group: GROUPS[root], custom: false });
    }
    const cfd = o.fields.Custom;
    if (!o.customFields || !cfd || cfd.secret || !canSee(ctx, cfd)) continue;
    for (const d of await customFieldsFor(ctx, o.name)) {
      if (NO_TOKEN_KINDS.has(d.kind)) continue;
      out.push({ path: `${root}.Custom.${d.apiName}`, label: d.label, group: GROUPS[root], custom: true });
    }
  }
  return out;
}

// ── Scanning Liquid output tags ─────────────────────────────────────────────────────────────────────
/** One `{{ … }}` tag, quote-aware so a `}}` inside a quoted string does not end it. */
const TAG = /\{\{(-?)((?:"[^"]*"|'[^']*'|[^"'}]|\}(?!\}))*?)(-?)\}\}/g;
const decode = (s: string) => s.replace(/&quot;|&#34;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&amp;/gi, '&');

interface TokenUse { path: string; hasDefault: boolean; inline: string | null; inlineProblem: string | null }

function scan(src: string): TokenUse[] {
  const out: TokenUse[] = [];
  for (const m of decode(src).matchAll(TAG)) {
    const body = m[2]!;
    const path = /^\s*([^\s|]+)/.exec(body)?.[1] ?? '';
    if (!isTokenPath(path)) continue;
    const d = /\|\s*default\b\s*(?::\s*("([^"]*)"|'([^']*)'|[^\s|]+))?/.exec(body);
    if (!d) { out.push({ path, hasDefault: false, inline: null, inlineProblem: null }); continue; }
    const literal = d[2] ?? d[3];
    const inline = literal ?? null;
    const inlineProblem = literal === undefined ? 'A fallback is plain text in double quotes, not a field or variable.' : fallbackProblem(literal);
    out.push({ path, hasDefault: true, inline, inlineProblem });
  }
  return out;
}

const validDefault = (defaults: Record<string, string>, path: string) =>
  Object.hasOwn(defaults, path) && fallbackProblem(defaults[path]) === null;

/** Token paths in the text that have neither an inline `default` filter nor an entry in `defaults`. */
export function tokensWithoutFallback(textOrSubject: string, defaults: Record<string, string>): TokenPath[] {
  const out = new Set<TokenPath>();
  for (const t of scan(String(textOrSubject ?? ''))) if (!t.hasDefault && !validDefault(defaults, t.path)) out.add(t.path as TokenPath);
  return [...out];
}

/**
 * Fallback findings over every source of one message: a token with no fallback (`missing_fallback`) and an inline fallback
 * that is not plain text of at most 100 characters (`invalid_fallback`). `blocking` makes them errors (marketing email, R3);
 * otherwise they are warnings (operational email, sales sequence steps).
 */
export function fallbackChecks(sources: string[], defaults: Record<string, string>, blocking: boolean): CheckResult[] {
  const level: CheckResult['level'] = blocking ? 'error' : 'warning';
  const missing = new Set<string>();
  const bad = new Map<string, string>();
  for (const src of sources) {
    for (const t of scan(String(src ?? ''))) {
      if (!t.hasDefault && !validDefault(defaults, t.path)) missing.add(t.path);
      if (t.inlineProblem && !bad.has(t.path)) bad.set(t.path, t.inlineProblem);
    }
  }
  const out: CheckResult[] = [];
  for (const p of missing) {
    out.push({ code: 'missing_fallback', level, message: `The merge tag {{ ${p} }} has no fallback, so it would be blank for anyone without a value. Insert it with a fallback, or set a default for it in marketing settings.` });
  }
  for (const [p, why] of bad) out.push({ code: 'invalid_fallback', level, message: `The fallback for {{ ${p} }} cannot be used: ${why}` });
  return out;
}

/** Warnings (never errors, R3) for a sales sequence step's own subject and body. */
export function stepFallbackWarnings(step: { subject?: string | null; body?: string | null }, defaults: Record<string, string>): CheckResult[] {
  return fallbackChecks([String(step.subject ?? ''), String(step.body ?? '')], defaults, false);
}

/**
 * The Liquid source with `| default: "…"` added to every token that has no inline default and has a valid default in
 * `defaults`, so an inline fallback always wins. Only validated fallbacks (no quotes, braces or backslashes) are added.
 */
export function withDefaults(src: string, defaults: Record<string, string>): string {
  if (!src || !src.includes('{{')) return src;
  return src.replace(TAG, (whole, open: string, body: string, close: string) => {
    const pm = /^(\s*)([^\s|]+)/.exec(body);
    const path = pm?.[2] ?? '';
    if (!isTokenPath(path) || /\|\s*default\b/.test(body) || !validDefault(defaults, path)) return whole;
    const at = pm![1]!.length + path.length;
    return `{{${open}${body.slice(0, at)} | default: "${defaults[path]!.trim()}"${body.slice(at)}${close}}}`;
  });
}

/** MarketingSettings.MergeDefaults, valid entries only (unknown paths and fallbacks that are not plain text are left out). */
export async function mergeDefaults(ctx: Ctx): Promise<Record<TokenPath, string>> {
  const raw = (await settingsRow(ctx)).MergeDefaults;
  const out = Object.create(null) as Record<TokenPath, string>;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...out };
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (isTokenPath(k) && fallbackProblem(v) === null) out[k] = (v as string).trim();
  }
  return { ...out };
}

/**
 * Replaces MarketingSettings.MergeDefaults. Needs marketing.configure. Every key must be a token in the caller's catalogue
 * and every value a plain-text fallback (R3); anything else is refused and nothing is saved. Returns what was stored.
 */
export async function saveMergeDefaults(ctx: Ctx, defaults: Record<string, unknown>): Promise<Record<TokenPath, string>> {
  need(ctx, 'marketing.configure', 'change default fallbacks');
  if (!defaults || typeof defaults !== 'object' || Array.isArray(defaults)) throw invalid('Default fallbacks are an object of token path to text.');
  const allowed = new Set((await tokenCatalog(ctx)).map((t) => t.path as string));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(defaults)) {
    if (!allowed.has(k)) throw invalid(`"${k.slice(0, 80)}" is not a token you can use.`, 'Pick a token from the list; call list_tokens to see them.');
    const problem = fallbackProblem(v);
    if (problem) throw invalid(`The default for ${k}: ${problem}`, 'Use short plain text, such as "there".');
    out[k] = (v as string).trim();
  }
  const row = await settingsRow(ctx);
  await update(ctx, 'MarketingSettings', row.Id as string, { MergeDefaults: out });
  return out as Record<TokenPath, string>;
}
