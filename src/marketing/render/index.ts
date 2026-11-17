/** Block schema, MJML renderer, plain text (package 2.5). */
import { z } from 'zod';
import type { Row } from '../../db/client';
import type { Block, BlockDocument } from '../types';

/* ------------------------------------------------------------------ helpers */

const ALLOWED_TAGS = new Set(['b', 'i', 'u', 'a', 'br', 'p', 'ul', 'ol', 'li', 'strong', 'em', 'span']);
const VOID_TAGS = new Set(['br']);

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s: string): string => esc(s).replace(/"/g, '&quot;');
function decodeEntities(s: string): string {
  return s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&');
}

/** http(s), mailto, tel, or a Liquid token such as {{ links.unsubscribe }}. */
function hrefOk(s: string): boolean {
  return /^(https?:\/\/[^\s"<>]+|mailto:[^\s"<>]+|tel:[^\s"<>]+|\{\{[^}]*\}\}[^\s"<>]*)$/i.test(s.trim());
}
function httpsOk(s: string): boolean {
  try { return new URL(s).protocol === 'https:'; } catch { return false; }
}

/** Reduce Tiptap html to the small allow-list: no scripts, no event handlers, only safe a[href]. */
export function sanitizeHtml(input: string): string {
  let s = input.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<(script|style|iframe|object|embed|noscript|template)\b[\s\S]*?(<\/\1\s*>|$)/gi, '');
  const out: string[] = [];
  const stack: string[] = [];
  let last = 0;
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    out.push(s.slice(last, m.index).replace(/<(?=[a-zA-Z/!])/g, '&lt;'));
    last = m.index + m[0].length;
    const closing = m[1] === '/';
    const tag = m[2]!.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) continue;
    if (closing) {
      const at = stack.lastIndexOf(tag);
      if (at < 0) continue;
      while (stack.length > at) out.push(`</${stack.pop()}>`);
      continue;
    }
    if (tag === 'a') {
      const hm = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(m[3]!);
      const href = hm ? decodeEntities(hm[1] ?? hm[2] ?? hm[3] ?? '').trim() : '';
      out.push(href && hrefOk(href) ? `<a href="${escAttr(href)}">` : '<a>');
    } else out.push(VOID_TAGS.has(tag) ? `<${tag}>` : `<${tag}>`);
    if (!VOID_TAGS.has(tag)) stack.push(tag);
  }
  out.push(s.slice(last).replace(/<(?=[a-zA-Z/!])/g, '&lt;'));
  while (stack.length) out.push(`</${stack.pop()}>`);
  return out.join('');
}

/** Values that end up inside CSS or MJML attributes: letters, digits, # % . , - and spaces only. */
function safeCss(v: unknown): string | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return /^[\w#%.,() \-]{1,80}$/.test(t) ? t : undefined;
}
const px = (v: unknown, dflt: string): string => {
  const s = safeCss(v);
  if (s === undefined) return dflt;
  return /^\d+(\.\d+)?$/.test(s) ? `${s}px` : s;
};
const safeAlign = (v: unknown): 'left' | 'center' | 'right' | undefined => (v === 'left' || v === 'center' || v === 'right' ? v : undefined);
const safeId = (id: string): string => id.replace(/[^\w-]/g, '_');

/* ------------------------------------------------------------------ schema */

const href = z.string().refine(hrefOk, 'href must be http(s), mailto, tel or a token');
const httpsUrl = z.string().refine(httpsOk, 'must be an https url');
const style = { align: z.string().optional(), color: z.string().optional(), fontSize: z.union([z.string(), z.number()]).optional() };

const PROPS: Record<string, z.ZodType<Record<string, unknown>>> = {
  text: z.looseObject({ html: z.string().transform(sanitizeHtml), ...style }),
  heading: z.looseObject({ text: z.string(), level: z.number().int().min(1).max(3), ...style }),
  image: z.looseObject({ assetId: z.string().optional(), src: httpsUrl.optional(), alt: z.string(), width: z.union([z.number(), z.string()]).optional(), href: href.optional() })
    .refine((p) => !!p.assetId || !!p.src, 'image needs assetId or src'),
  button: z.looseObject({ label: z.string().min(1), href, background: z.string().optional(), color: z.string().optional(), radius: z.union([z.string(), z.number()]).optional(), align: z.string().optional() }),
  columns: z.looseObject({}),
  divider: z.looseObject({ color: z.string().optional() }),
  spacer: z.looseObject({ height: z.number().int().min(0).max(400) }),
  social: z.looseObject({ links: z.array(z.looseObject({ network: z.string(), href: httpsUrl, label: z.string().optional() })) }),
  video: z.looseObject({ thumbnail: httpsUrl, href, alt: z.string().optional() }),
  section: z.looseObject({ savedSectionId: z.string().min(1) }),
  html: z.looseObject({ html: z.string() }).transform((p) => ({ ...p, flagged: true })),
  footer: z.looseObject({}),
};
const TYPES = Object.keys(PROPS) as [string, ...string[]];

/**
 * Unknown keys are refused, never stripped: a misspelled `visibility` dropped on save would show hidden content to everyone.
 * The message names the key and lists the allowed ones.
 */
const unknownKeys = (where: string, allowed: string) => ({
  error: (iss: { code?: string; keys?: string[] }) => (iss.code === 'unrecognized_keys'
    ? `${where} has an unknown key ${(iss.keys ?? []).map((k) => `"${k.slice(0, 40)}"`).join(', ')}; check the spelling (allowed: ${allowed})`
    : undefined),
});

/* Phase 7 (#35): audience rules. Unknown keys are refused at every level; a rule names at least one segment, list or stage. */
const ruleIds = z.array(z.string().min(1).max(64)).min(1).max(50);
const audienceRule = z.strictObject({ segmentIds: ruleIds.optional(), listIds: ruleIds.optional(), lifecycleStages: z.array(z.string().min(1).max(60)).min(1).max(20).optional() },
  unknownKeys('an audience rule', 'segmentIds, listIds, lifecycleStages'))
  .refine((r) => !!(r.segmentIds || r.listIds || r.lifecycleStages), 'a rule needs at least one segment, list or lifecycle stage');
const visibility = z.strictObject({ show: audienceRule.optional(), hide: audienceRule.optional() }, unknownKeys('visibility', 'show, hide'))
  .refine((v) => !!(v.show || v.hide), 'visibility needs a show or a hide rule');
const variantKey = z.string().min(1).max(40).regex(/^[\w-]+$/, 'a variant key is letters, digits, - and _');
const variant = z.strictObject({ key: variantKey, when: audienceRule, props: z.record(z.string(), z.unknown()) }, unknownKeys('a variant', 'key, when, props'));
const subjectVariant = z.strictObject({ key: variantKey, when: audienceRule, subject: z.string().min(1).max(998), previewText: z.string().max(500).optional() },
  unknownKeys('a subject variant', 'key, when, subject, previewText'));
const uniqueKeys = (xs: { key: string }[]) => new Set(xs.map((x) => x.key)).size === xs.length;
/** Rules on these would be lost (sections expand at save) or would hide the unsubscribe link (footer). */
const NO_RULES = new Set(['footer', 'section']);

const BLOCK_KEYS = 'type, props, mobile, columns, showFor, hideFor, visibility, variants';

const blockSchema = z.strictObject({
  type: z.enum(TYPES),
  props: z.record(z.string(), z.unknown()),
  mobile: z.record(z.string(), z.unknown()).optional(),
  columns: z.array(z.array(z.string())).optional(),
  showFor: z.string().min(1).optional(),
  hideFor: z.string().min(1).optional(),
  visibility: visibility.optional(),
  variants: z.array(variant).max(20).refine(uniqueKeys, 'variant keys must be unique within a block').optional(),
}, unknownKeys('a block', BLOCK_KEYS)).transform((b, ctx) => {
  const fail = (message: string) => { ctx.issues.push({ code: 'custom', message, input: b }); return z.NEVER; };
  const parsed = PROPS[b.type]!.safeParse(b.props);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) ctx.issues.push({ code: 'custom', message: `${b.type}: ${issue.path.join('.') || 'props'}: ${issue.message}`, input: b });
    return z.NEVER;
  }
  if (b.type === 'columns' && (!b.columns || b.columns.length < 2 || b.columns.length > 3)) return fail('columns block needs 2 or 3 columns');
  const hasRules = !!(b.visibility || b.variants?.length || b.showFor || b.hideFor);
  if (hasRules && NO_RULES.has(b.type)) return fail(`a ${b.type} block cannot be shown or hidden by audience or have variants`);
  if (b.variants?.length && b.type === 'columns') return fail('a columns block has no content of its own to vary; put variants on the blocks inside it');
  // Legacy one-segment fields are read as visibility; an explicit visibility wins.
  const { showFor, hideFor, ...rest } = b;
  const legacy = { ...(showFor ? { show: { segmentIds: [showFor] } } : {}), ...(hideFor ? { hide: { segmentIds: [hideFor] } } : {}) };
  const vis = b.visibility ?? (showFor || hideFor ? legacy : undefined);
  let variants: Block['variants'];
  if (b.variants?.length) {
    variants = [];
    for (const v of b.variants) {
      // A variant's props lay over the block's own; the result must be a valid block of the same type.
      const merged = PROPS[b.type]!.safeParse({ ...b.props, ...v.props });
      if (!merged.success) {
        for (const issue of merged.error.issues) ctx.issues.push({ code: 'custom', message: `${b.type} variant ${v.key}: ${issue.path.join('.') || 'props'}: ${issue.message}`, input: b });
        return z.NEVER;
      }
      const props: Record<string, unknown> = {};
      for (const k of Object.keys(v.props)) if (Object.hasOwn(merged.data, k)) props[k] = merged.data[k];
      variants.push({ key: v.key, when: v.when, props });
    }
  }
  const base: Record<string, unknown> = { ...rest };
  delete base.visibility;
  delete base.variants;
  return { ...base, props: parsed.data, ...(vis ? { visibility: vis } : {}), ...(variants ? { variants } : {}) } as Block;
});

const docSchema = z.strictObject({
  version: z.literal(1),
  root: z.array(z.string()),
  blocks: z.record(z.string(), blockSchema),
  subjectVariants: z.array(subjectVariant).max(20).refine(uniqueKeys, 'subject variant keys must be unique').optional(),
}, unknownKeys('the email document', 'version, root, blocks, subjectVariants')).superRefine((d, ctx) => {
  const bad = (message: string) => ctx.addIssue({ code: 'custom', message });
  for (const id of d.root) if (!d.blocks[id]) bad(`root block ${id} does not exist`);
  for (const [id, b] of Object.entries(d.blocks)) {
    for (const col of b.columns ?? []) for (const cid of col) {
      if (!d.blocks[cid]) bad(`block ${id}: column block ${cid} does not exist`);
      else if (d.blocks[cid]!.type === 'columns') bad(`block ${id}: columns cannot be nested`);
    }
  }
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => {
    if (state.get(id) === 2) return false;
    if (state.get(id) === 1) return true;
    state.set(id, 1);
    for (const col of d.blocks[id]?.columns ?? []) for (const cid of col) if (d.blocks[cid] && visit(cid)) return true;
    state.set(id, 2);
    return false;
  };
  for (const id of Object.keys(d.blocks)) if (visit(id)) { bad('block references form a cycle'); break; }
});

export const blockDocumentSchema = docSchema as unknown as z.ZodType<BlockDocument>;

/* ------------------------------------------------------------------ brand */

interface Palette { primary: string; text: string; background: string; muted: string; darkBackground: string; darkText: string; darkPrimary: string }
interface Theme { palette: Palette; body: string; heading: string; button: { background: string; color: string; radius: string; fontSize: string; padding: string } }

function json(v: unknown): Record<string, unknown> {
  if (typeof v === 'string') { try { const p: unknown = JSON.parse(v); return p && typeof p === 'object' ? (p as Record<string, unknown>) : {}; } catch { return {}; } }
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}
function theme(brand: Row): Theme {
  const c = json(brand.Colors), f = json(brand.Fonts), b = json(brand.ButtonStyle);
  const pick = (v: unknown, d: string) => safeCss(v) ?? d;
  const primary = pick(c.primary, '#1a56db');
  return {
    palette: {
      primary, text: pick(c.text, '#1f2933'), background: pick(c.background, '#ffffff'), muted: pick(c.muted, '#6b7280'),
      darkBackground: pick(c.darkBackground, '#121212'), darkText: pick(c.darkText, '#f1f1f1'), darkPrimary: pick(c.darkPrimary, '#8ab4ff'),
    },
    body: pick(f.body, 'Arial, Helvetica, sans-serif'), heading: pick(f.heading, pick(f.body, 'Arial, Helvetica, sans-serif')),
    button: { background: pick(b.background, primary), color: pick(b.color, '#ffffff'), radius: px(b.radius, '4px'), fontSize: px(b.fontSize, '16px'), padding: pick(b.padding, '12px 24px') },
  };
}

/* ------------------------------------------------------------------ MJML */

type Mode = 'light' | 'dark';
const HEADING_SIZE = { 1: 28, 2: 22, 3: 18 } as const;

interface Ctx { doc: BlockDocument; t: Theme; mode: Mode; messageClass: 'Marketing' | 'Operational'; brand: Row; css: string[]; errors: string[] }

/** Palette in effect for the base (non-media-query) styling. */
const base = (c: Ctx) => (c.mode === 'dark'
  ? { bg: c.t.palette.darkBackground, text: c.t.palette.darkText, link: c.t.palette.darkPrimary }
  : { bg: c.t.palette.background, text: c.t.palette.text, link: c.t.palette.primary });

function mobileClass(c: Ctx, id: string, b: Block): string {
  const m = b.mobile;
  if (!m) return '';
  const decl: string[] = [];
  const align = safeAlign(m.align); if (align) decl.push(`text-align:${align}`);
  const fs = safeCss(m.fontSize); if (fs) decl.push(`font-size:${px(fs, fs)}`);
  const pad = safeCss(m.padding); if (pad) decl.push(`padding:${pad}`);
  const w = safeCss(m.width); if (w) decl.push(`width:${px(w, w)}`);
  if (m.hidden === true) decl.push('display:none');
  if (!decl.length) return '';
  const cls = `m-${safeId(id)}`;
  const body = decl.map((d) => `${d} !important`).join(';');
  c.css.push(`.${cls}, .${cls} div, .${cls} td, .${cls} p, .${cls} h1, .${cls} h2, .${cls} h3, .${cls} a, .${cls} img { ${body} }`);
  return cls;
}

function footerHtml(c: Ctx): string {
  const lines: string[] = [];
  const name = String(c.brand.CompanyName ?? '').trim();
  const addr = String(c.brand.PostalAddress ?? '').trim();
  const ft = String(c.brand.FooterText ?? '').trim();
  if (ft) lines.push(esc(ft).replace(/\n/g, '<br>'));
  if (name) lines.push(esc(name));
  if (addr) lines.push(esc(addr).replace(/\n/g, '<br>'));
  const links = [];
  if (c.messageClass === 'Marketing') links.push('<a href="{{ links.unsubscribe }}">Unsubscribe</a>');
  links.push('<a href="{{ links.preferences }}">Manage subscriptions</a>');
  lines.push(links.join(' &middot; '));
  return lines.join('<br>');
}

function inner(c: Ctx, id: string): string {
  const b = c.doc.blocks[id];
  if (!b) return '';
  const p = b.props;
  const pal = base(c);
  const mc = mobileClass(c, id, b);
  const cls = (...x: string[]) => [...x, mc].filter(Boolean).join(' ');
  const align = safeAlign(p.align);
  switch (b.type) {
    case 'text': {
      const color = safeCss(p.color);
      return `<mj-text css-class="${cls('dm-text')}"${align ? ` align="${align}"` : ''}${color ? ` color="${color}"` : ''}${p.fontSize ? ` font-size="${px(p.fontSize, '16px')}"` : ''}>${sanitizeHtml(String(p.html ?? ''))}</mj-text>`;
    }
    case 'heading': {
      const lvl = Math.min(3, Math.max(1, Number(p.level) || 1)) as 1 | 2 | 3;
      const color = safeCss(p.color);
      return `<mj-text css-class="${cls('dm-text')}"${align ? ` align="${align}"` : ''}${color ? ` color="${color}"` : ''} font-family="${c.t.heading}" font-size="${px(p.fontSize, `${HEADING_SIZE[lvl]}px`)}" font-weight="bold"><h${lvl} style="margin:0;font-size:inherit;font-family:inherit;">${esc(String(p.text ?? ''))}</h${lvl}></mj-text>`;
    }
    case 'image': {
      const src = typeof p.src === 'string' ? p.src : '';
      if (!src) { c.errors.push(`Image block ${id} has only an asset id; resolve it to an https url before rendering.`); return ''; }
      const link = typeof p.href === 'string' && p.href ? ` href="${escAttr(p.href)}"` : '';
      const width = p.width ? ` width="${px(p.width, '600px')}"` : '';
      return `<mj-image css-class="${cls()}" src="${escAttr(src)}" alt="${escAttr(String(p.alt ?? ''))}"${link}${width} padding="0 0 8px 0"${align ? ` align="${align}"` : ''} />`;
    }
    case 'button': {
      const bs = c.t.button;
      return `<mj-button css-class="${cls()}" href="${escAttr(String(p.href))}" background-color="${safeCss(p.background) ?? bs.background}" color="${safeCss(p.color) ?? bs.color}" border-radius="${px(p.radius, bs.radius)}" font-size="${bs.fontSize}" inner-padding="${bs.padding}" font-family="${c.t.body}"${safeAlign(p.align) ? ` align="${safeAlign(p.align)}"` : ''}>${esc(String(p.label ?? ''))}</mj-button>`;
    }
    case 'divider':
      return `<mj-divider css-class="${cls()}" border-width="1px" border-color="${safeCss(p.color) ?? (c.mode === 'dark' ? '#444444' : '#e5e7eb')}" padding="8px 0" />`;
    case 'spacer':
      return `<mj-spacer css-class="${cls()}" height="${px(p.height, '16px')}" />`;
    case 'social': {
      const links = Array.isArray(p.links) ? (p.links as Record<string, unknown>[]) : [];
      const items = links.map((l) => `<a href="${escAttr(String(l.href))}">${esc(String(l.label ?? l.network ?? 'Link'))}</a>`);
      return `<mj-text css-class="${cls('dm-text')}" align="${align ?? 'center'}">${items.join(' &middot; ')}</mj-text>`;
    }
    case 'video':
      return `<mj-image css-class="${cls()}" src="${escAttr(String(p.thumbnail))}" href="${escAttr(String(p.href))}" alt="${escAttr(String(p.alt ?? 'Watch the video'))}" padding="0 0 8px 0" />`;
    case 'section':
      c.errors.push(`Saved section block ${id} must be expanded before rendering.`);
      return '';
    case 'html':
      return `<mj-text css-class="${cls()}" padding="0">${String(p.html ?? '')}</mj-text>`;
    case 'footer':
      return `<mj-text css-class="${cls('dm-text')}" align="center" font-size="12px" color="${c.t.palette.muted}" line-height="1.5">${footerHtml(c)}</mj-text>`;
    case 'columns':
      return '';
    default:
      c.errors.push(`Unknown block type on ${id}.`);
      return '';
  }
  void pal;
}

function section(c: Ctx, id: string): string {
  const b = c.doc.blocks[id];
  if (!b) return '';
  if (b.type === 'columns') {
    const cols = (b.columns ?? []).map((ids) => `<mj-column>${ids.map((cid) => inner(c, cid)).join('')}</mj-column>`).join('');
    return `<mj-section padding="8px 0">${cols}</mj-section>`;
  }
  return `<mj-section padding="0"><mj-column>${inner(c, id)}</mj-column></mj-section>`;
}

export function toMjml(doc: BlockDocument, brand: Row, opts?: { mode?: 'light' | 'dark'; messageClass?: 'Marketing' | 'Operational' }): string {
  return build(doc, brand, opts).mjml;
}

function build(doc: BlockDocument, brand: Row, opts?: { mode?: Mode; messageClass?: 'Marketing' | 'Operational' }): { mjml: string; errors: string[] } {
  const c: Ctx = { doc, t: theme(brand), mode: opts?.mode ?? 'light', messageClass: opts?.messageClass ?? 'Marketing', brand, css: [], errors: [] };
  const pal = base(c);
  const sections = doc.root.map((id) => section(c, id)).join('\n');
  const P = c.t.palette;
  const dark = `@media (prefers-color-scheme: dark) { body, .dm-bg { background-color: ${P.darkBackground} !important; } .dm-text, .dm-text div, .dm-text p, .dm-text h1, .dm-text h2, .dm-text h3 { color: ${P.darkText} !important; } .dm-text a { color: ${P.darkPrimary} !important; } }`;
  const css = [`.dm-text a { color: ${pal.link}; }`, dark, `@media (max-width: 480px) { ${c.css.join(' ')} }`].join('\n');
  const hasFooter = doc.root.some((id) => doc.blocks[id]?.type === 'footer') || Object.values(doc.blocks).some((b) => b.type === 'footer');
  if (c.messageClass === 'Marketing') {
    if (!hasFooter) c.errors.push('A Marketing email needs a footer block (company name, postal address, unsubscribe and manage subscriptions links).');
    else if (!String(brand.PostalAddress ?? '').trim()) c.errors.push('The brand kit has no postal address; a Marketing footer requires one.');
  }
  const mjml = `<mjml>
<mj-head>
<mj-attributes>
<mj-all font-family="${c.t.body}" />
<mj-text color="${pal.text}" font-size="16px" line-height="1.5" />
</mj-attributes>
<mj-style>${css}</mj-style>
</mj-head>
<mj-body width="600px" background-color="${pal.bg}" css-class="dm-bg">
${sections}
</mj-body>
</mjml>`;
  return { mjml, errors: c.errors };
}

/* ------------------------------------------------------------------ plain text */

function htmlToText(html: string): string {
  let s = sanitizeHtml(html);
  s = s.replace(/<a href="([^"]*)">([\s\S]*?)<\/a>/g, (_m, h: string, t: string) => {
    const url = decodeEntities(h);
    const label = decodeEntities(t.replace(/<[^>]+>/g, '')).trim();
    return !label || label === url ? url : `${label} (${url})`;
  });
  s = s.replace(/<br>/g, '\n').replace(/<\/p>/g, '\n\n').replace(/<li>/g, '- ').replace(/<\/li>/g, '\n').replace(/<\/(ul|ol)>/g, '\n').replace(/<[^>]+>/g, '');
  return decodeEntities(s).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function textOf(c: Ctx, id: string, out: string[]): void {
  const b = c.doc.blocks[id];
  if (!b) return;
  const p = b.props;
  switch (b.type) {
    case 'heading': out.push(String(p.text ?? '')); break;
    case 'text': out.push(htmlToText(String(p.html ?? ''))); break;
    case 'image': { const alt = String(p.alt ?? '').trim(); if (alt) out.push(typeof p.href === 'string' && p.href ? `${alt}: ${p.href}` : alt); break; }
    case 'button': out.push(`${String(p.label ?? '')}: ${String(p.href ?? '')}`); break;
    case 'divider': out.push('----'); break;
    case 'social': out.push((Array.isArray(p.links) ? (p.links as Record<string, unknown>[]) : []).map((l) => `${String(l.label ?? l.network)}: ${String(l.href)}`).join('\n')); break;
    case 'video': out.push(`${String(p.alt ?? 'Watch the video')}: ${String(p.href ?? '')}`); break;
    case 'html': out.push(htmlToText(String(p.html ?? ''))); break;
    case 'columns': for (const col of b.columns ?? []) for (const cid of col) textOf(c, cid, out); break;
    case 'footer': {
      const parts = [String(c.brand.FooterText ?? '').trim(), String(c.brand.CompanyName ?? '').trim(), String(c.brand.PostalAddress ?? '').trim()].filter(Boolean);
      const links = [];
      if (c.messageClass === 'Marketing') links.push('Unsubscribe: {{ links.unsubscribe }}');
      links.push('Manage subscriptions: {{ links.preferences }}');
      out.push(`${[...parts, ...links].join('\n')}`);
      break;
    }
    default: break;
  }
}

/* ------------------------------------------------------------------ render */

/** First-seen distinct http(s) anchor targets in the compiled html. Token links are not http so they never appear. */
function extractLinks(html: string): string[] {
  const seen = new Set<string>();
  const re = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const url = decodeEntities(m[1] ?? m[2] ?? '').trim();
    if (/^https?:\/\//i.test(url)) seen.add(url);
  }
  return [...seen];
}

function extractTokens(html: string): string[] {
  const seen = new Set<string>();
  const re = /\{\{\s*([A-Za-z_][\w.]*)[^}]*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) seen.add(m[1]!);
  return [...seen];
}

type MjmlFn = (src: string, o: object) => Promise<{ html: string; errors?: { formattedMessage?: string; message?: string }[] }>;

/** html, text, size, the link list (first-seen order), the Liquid tokens used, and blocking errors. */
export async function renderDocument(doc: BlockDocument, brand: Row, opts?: { mode?: 'light' | 'dark'; messageClass?: 'Marketing' | 'Operational' }): Promise<{ html: string; text: string; sizeBytes: number; links: string[]; tokens: string[]; errors: string[] }> {
  const parsed = blockDocumentSchema.safeParse(doc);
  if (!parsed.success) {
    return { html: '', text: '', sizeBytes: 0, links: [], tokens: [], errors: parsed.error.issues.map((i) => i.message) };
  }
  const d = parsed.data;
  const { mjml, errors } = build(d, brand, opts);
  const html = await compile(mjml, errors);
  const c: Ctx = { doc: d, t: theme(brand), mode: 'light', messageClass: opts?.messageClass ?? 'Marketing', brand, css: [], errors: [] };
  const lines: string[] = [];
  for (const id of d.root) textOf(c, id, lines);
  const text = lines.filter((l) => l.trim()).join('\n\n');
  const links = extractLinks(html);
  for (const u of await variantLinks(d, brand, opts, errors)) if (!links.includes(u)) links.push(u);
  return { html, text, sizeBytes: Buffer.byteLength(html, 'utf8'), links, tokens: extractTokens(html), errors };
}

async function compile(mjml: string, errors: string[]): Promise<string> {
  try {
    const mod = (await import('mjml')) as unknown as { default?: MjmlFn };
    const fn = (mod.default ?? (mod as unknown as MjmlFn));
    const res = await fn(mjml, { validationLevel: 'strict' });
    for (const e of res.errors ?? []) errors.push(`MJML: ${e.formattedMessage ?? e.message ?? 'invalid markup'}`);
    return res.html ?? '';
  } catch (e) {
    const err = e as { message?: string; errors?: { formattedMessage?: string; message?: string }[] };
    if (err.errors?.length) for (const x of err.errors) errors.push(`MJML: ${x.formattedMessage ?? x.message ?? 'invalid markup'}`);
    else errors.push(`MJML: ${err.message ?? 'compile failed'}`);
    return '';
  }
}

/**
 * Phase 7 (#35): the links only a variant shows. Each variant is rendered as an extra top-level block after the document,
 * so the stored link list keeps the default links first (their indexes never move) and every variant link after them.
 */
async function variantLinks(d: BlockDocument, brand: Row, opts: { mode?: Mode; messageClass?: 'Marketing' | 'Operational' } | undefined, errors: string[]): Promise<string[]> {
  const extra: string[] = [];
  const blocks: Record<string, Block> = { ...d.blocks };
  for (const [id, b] of Object.entries(d.blocks)) {
    for (const v of b.variants ?? []) {
      const vid = `${id}__variant__${v.key}`;
      blocks[vid] = { type: b.type, props: { ...b.props, ...v.props } };
      extra.push(vid);
    }
  }
  if (!extra.length) return [];
  const built = build({ version: 1, root: [...d.root, ...extra], blocks }, brand, opts);
  for (const x of built.errors) if (!errors.includes(x)) errors.push(x);
  const compiled = await compile(built.mjml, []);
  return extractLinks(compiled);
}

/** Plain emails and sales steps: minimal HTML that looks typed, and the text. */
export function renderPlain(body: string): { html: string; text: string; links: string[] } {
  const text = body.replace(/\r\n?/g, '\n').trim();
  const links = new Set<string>();
  const urlRe = /https?:\/\/[^\s<>"]+/g;
  const inline = (s: string): string => {
    let out = '';
    let last = 0;
    let m: RegExpExecArray | null;
    urlRe.lastIndex = 0;
    while ((m = urlRe.exec(s))) {
      let url = m[0];
      const trail = /[.,;:!?)\]'"]+$/.exec(url);
      if (trail) url = url.slice(0, url.length - trail[0].length);
      out += esc(s.slice(last, m.index));
      links.add(url);
      out += `<a href="${escAttr(url)}">${esc(url)}</a>`;
      last = m.index + url.length;
      urlRe.lastIndex = last;
    }
    return out + esc(s.slice(last));
  };
  const paras = text.split(/\n{2,}/).filter((p) => p.trim()).map((p) => `<p>${p.split('\n').map(inline).join('<br>')}</p>`);
  const html = `<div>${paras.join('')}</div>`;
  return { html, text, links: [...links] };
}
