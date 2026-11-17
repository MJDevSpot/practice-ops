/**
 * Emails, versions, templates, saved sections, brand kit apply (package 2.A).
 *
 * Plain emails keep their body in Document as one text block with id `body` (props.html holds the plain text as typed);
 * an empty plain email has the empty document `{ version: 1, root: [], blocks: {} }`. Saved versions render that
 * body with `renderPlain`. The brand kit is applied at render time, so a changed kit shows in the next saved version
 * of every email without touching the email.
 */
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { has, need, withTx, type Ctx } from '../platform/context';
import { denied, invalid, notFound } from '../platform/errors';
import { OBJECTS } from '../platform/objects';
import { create, get, query, registerHooks, update } from '../platform/records';
import { assetUrl } from './assets';
import { blockDocumentSchema, renderDocument, renderPlain } from './render';
import { brandKitRow } from './setup';
import type { Block, CheckResult, MessageClass } from './types';

type Doc = { version: 1; root: string[]; blocks: Record<string, Block> };

/** The checks 2.11 adds: called by saveVersion with the stored version; its results join the render errors. */
export type VersionChecker = (ctx: Ctx, versionId: string) => Promise<CheckResult[]>;
let checker: VersionChecker | null = null;
/** Registers (or with null removes) the pre-send checker that saveVersion runs on every new version. */
export function setVersionChecker(fn: VersionChecker | null): void {
  checker = fn;
}

const EMPTY_DOC: Doc = { version: 1, root: [], blocks: {} };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const messages = (e: { issues: { message: string }[] }) => e.issues.slice(0, 5).map((i) => i.message).join('; ');

/** Heading, text and footer: a Designed email that renders without edits. */
function starterDocument(): Doc {
  return {
    version: 1, root: ['heading', 'text', 'footer'],
    blocks: {
      heading: { type: 'heading', props: { text: 'Your headline', level: 1 } },
      text: { type: 'text', props: { html: '<p>Write your message here.</p>' } },
      footer: { type: 'footer', props: {} },
    },
  };
}
const plainDocument = (body: string): Doc => ({ version: 1, root: ['body'], blocks: { body: { type: 'text', props: { html: body } } } });
const plainBody = (doc: Doc): string => {
  const id = doc.root.find((r) => doc.blocks[r]?.type === 'text');
  return id ? String(doc.blocks[id]!.props.html ?? '') : '';
};

/* ------------------------------------------------------------------ the Email hook */

/** Fields a person edits; a write that changes only the computed ones (CurrentVersionId, Status) is not an edit. */
const EDITABLE = ['Name', 'Class', 'SubscriptionTypeId', 'Subject', 'PreviewText', 'FromName', 'ReplyTo', 'Document', 'IsTemplate',
  'TemplateCategory', 'CampaignId', 'AllowRepeat'];

registerHooks('Email', {
  async beforeSave(ctx, next, prev) {
    if (next.Document != null) {
      const r = blockDocumentSchema.safeParse(next.Document);
      if (!r.success) throw invalid(`The email content is not a valid block document: ${messages(r.error)}.`, 'Fix the block it names and save again.');
    }
    const cls = next.Class ?? 'Marketing';
    if (cls === 'Marketing' && !next.SubscriptionTypeId) {
      // Default to the first active subscription type (PM, so generic and agent creates work); refuse only if none exists.
      const [t] = await rows<{ id: string }>(ctx.db, sql`select "id" from "subscription_type" where not "is_deleted" and coalesce("is_active", true) order by "sort_order", "name" limit 1`);
      if (!t) throw invalid('A marketing email needs a subscription type.', 'Pick the topic people can opt out of, such as News and insights.');
      next.SubscriptionTypeId = t.id;
    }
    if (cls === 'Operational') {
      const edited = !prev || prev.Class !== 'Operational' || EDITABLE.some((k) => JSON.stringify(next[k] ?? null) !== JSON.stringify(prev[k] ?? null));
      if (edited && !has(ctx, 'marketing.configure')) {
        throw denied('write operational emails', 'Configure sending domains, brand kit, subscription types and marketing settings');
      }
    }
  },
});

/* ------------------------------------------------------------------ emails and templates */

/**
 * Creates an email. fromTemplateId copies Document, Subject and Kind from a template. A Designed email starts from a
 * heading, text and footer; for a Plain email `document` may be the body as a string. A Marketing email with no
 * subscriptionTypeId gets the first active subscription type.
 */
export async function createEmail(ctx: Ctx, input: { name: string; kind: 'Designed' | 'Plain'; class?: MessageClass; fromTemplateId?: string; document?: unknown; subscriptionTypeId?: string }): Promise<Row> {
  need(ctx, 'marketing.edit', 'create emails');
  const cls: MessageClass = input.class ?? 'Marketing';
  let kind = input.kind;
  let subject: string | null = null;
  let previewText: string | null = null;
  let document: unknown = input.document;
  let subscriptionTypeId = input.subscriptionTypeId ?? null;
  if (input.fromTemplateId) {
    const t = await get(ctx, 'Email', input.fromTemplateId);
    if (!t.IsTemplate) throw invalid('That email is not a template.', 'Save an email as a template first, or pick one from the templates list.');
    kind = t.Kind; subject = t.Subject ?? null; previewText = t.PreviewText ?? null;
    document = structuredClone(t.Document ?? EMPTY_DOC);
    subscriptionTypeId ??= t.SubscriptionTypeId ?? null;
  } else if (typeof document === 'string') {
    document = plainDocument(document);
  } else if (document == null) {
    document = kind === 'Designed' ? starterDocument() : structuredClone(EMPTY_DOC);
  }
  if (cls === 'Marketing' && !subscriptionTypeId) {
    const [first] = (await query(ctx, 'SubscriptionType', { where: [{ field: 'IsActive', value: true }], orderBy: [{ field: 'SortOrder' }], limit: 1 })).records;
    subscriptionTypeId = first?.Id ?? null;
  }
  return create(ctx, 'Email', {
    Name: input.name, Kind: kind, Class: cls, SubscriptionTypeId: cls === 'Marketing' ? subscriptionTypeId : null,
    Subject: subject, PreviewText: previewText, Document: document, IsTemplate: false,
  });
}

/** Copies an email into a new template (IsTemplate true); the original is untouched. */
export async function saveAsTemplate(ctx: Ctx, emailId: string, name: string): Promise<Row> {
  need(ctx, 'marketing.edit', 'save templates');
  const e = await get(ctx, 'Email', emailId);
  return create(ctx, 'Email', {
    Name: name, Kind: e.Kind, Class: e.Class, SubscriptionTypeId: e.SubscriptionTypeId, Subject: e.Subject, PreviewText: e.PreviewText,
    FromName: e.FromName, ReplyTo: e.ReplyTo, Document: structuredClone(e.Document ?? EMPTY_DOC), IsTemplate: true,
  });
}

/* ------------------------------------------------------------------ saved sections */

/** Saves reusable blocks, `{ root, blocks }`, validated with the block schema. Sections cannot contain sections. */
export async function saveSection(ctx: Ctx, input: { name: string; blocks: unknown; category?: string }): Promise<Row> {
  need(ctx, 'marketing.edit', 'save sections');
  const b = input.blocks;
  if (!isObj(b) || !Array.isArray(b.root) || !isObj(b.blocks)) throw invalid('A saved section needs { root, blocks }.', 'Send the block ids in order and the blocks they name.');
  const r = blockDocumentSchema.safeParse({ version: 1, root: b.root, blocks: b.blocks });
  if (!r.success) throw invalid(`The section is not valid: ${messages(r.error)}.`, 'Fix the block it names and save again.');
  if (r.data.root.length === 0) throw invalid('A saved section needs at least one block.');
  if (Object.values(r.data.blocks).some((x) => x.type === 'section')) throw invalid('A saved section cannot contain another saved section.');
  return create(ctx, 'SavedSection', { Name: input.name, Blocks: { root: b.root, blocks: b.blocks }, ...(input.category ? { Category: input.category } : {}) });
}

/** Replaces every `section` block (root and columns) with a copy of the saved section's blocks under fresh ids. */
async function expandSections(ctx: Ctx, doc: Doc): Promise<Doc> {
  const out: Doc = { ...doc, version: 1, root: [], blocks: { ...doc.blocks } }; // keeps subjectVariants and any other top-level key (#35)
  const used = new Set(Object.keys(doc.blocks));
  const fresh = (): string => {
    let id: string;
    do id = `x${randomBytes(5).toString('hex')}`; while (used.has(id));
    used.add(id);
    return id;
  };
  const cache = new Map<string, { root: string[]; blocks: Record<string, Block> }>();
  const expandId = async (id: string): Promise<string[]> => {
    const b = doc.blocks[id];
    if (!b || b.type !== 'section') return [id];
    const sid = String(b.props.savedSectionId ?? '');
    let sec = cache.get(sid);
    if (!sec) {
      let row: Row;
      try { row = await get(ctx, 'SavedSection', sid); } catch { throw invalid(`The saved section on block ${id} no longer exists.`, 'Remove the block or pick another section.'); }
      const v = row.Blocks as { root?: string[]; blocks?: Record<string, Block> } | null;
      if (!v?.root || !v.blocks) throw invalid(`Saved section "${row.Name}" has no blocks.`);
      sec = { root: v.root, blocks: v.blocks };
      cache.set(sid, sec);
    }
    const map = new Map<string, string>();
    for (const k of Object.keys(sec.blocks)) map.set(k, fresh());
    for (const [k, blk] of Object.entries(sec.blocks)) {
      const copy = structuredClone(blk);
      if (copy.columns) copy.columns = copy.columns.map((c) => c.map((x) => map.get(x) ?? x));
      out.blocks[map.get(k)!] = copy;
    }
    delete out.blocks[id];
    return sec.root.map((x) => map.get(x) ?? x);
  };
  for (const id of doc.root) out.root.push(...(await expandId(id)));
  for (const [id, b] of Object.entries(out.blocks)) {
    if (!b.columns) continue;
    const cols: string[][] = [];
    for (const c of b.columns) {
      const ids: string[] = [];
      for (const x of c) ids.push(...(doc.blocks[x]?.type === 'section' ? await expandId(x) : [x]));
      cols.push(ids);
    }
    out.blocks[id] = { ...b, columns: cols };
  }
  return out;
}

/** Image blocks that carry only an assetId get their src from the asset's public url. */
async function fillAssetSources(ctx: Ctx, doc: Doc): Promise<void> {
  for (const [id, b] of Object.entries(doc.blocks)) {
    if (b.type !== 'image' || b.props.src || typeof b.props.assetId !== 'string' || !b.props.assetId) continue;
    try { b.props = { ...b.props, src: await assetUrl(ctx, b.props.assetId) }; } catch (e) {
      if ((e as { code?: string }).code === 'NOT_FOUND') throw invalid(`The image on block ${id} no longer exists in the asset library.`, 'Pick another image.');
      throw e;
    }
  }
}

/* ------------------------------------------------------------------ versions */

type Rendered = { html: string; text: string; sizeBytes: number; links: string[]; errors: string[] };

/** Renders the email's current draft (sections expanded, asset sources filled) exactly as saveVersion stores it. Writes nothing. */
async function renderDraft(ctx: Ctx, email: Row): Promise<{ document: Doc; rendered: Rendered }> {
  const draft = email.Document as Doc | null;
  if (!isObj(draft) || !Array.isArray((draft as Doc).root) || !isObj((draft as Doc).blocks)) throw invalid('This email has no content to save.');
  const brand = await brandKitRow(ctx);
  if (email.Kind === 'Plain') {
    const p = renderPlain(plainBody(draft));
    return { document: draft, rendered: { ...p, sizeBytes: Buffer.byteLength(p.html), errors: [] } };
  }
  const document = await expandSections(ctx, structuredClone(draft));
  await fillAssetSources(ctx, document);
  const parsed = blockDocumentSchema.safeParse(document);
  if (!parsed.success) throw invalid(`The email content is not valid: ${messages(parsed.error)}.`, 'Fix the block it names and save again.');
  return { document, rendered: await renderDocument(parsed.data, brand, { messageClass: email.Class }) };
}

/**
 * The draft rendered as an unsaved EmailVersion row (Id null, VersionNumber 0, no check results), for a live preview.
 * Needs marketing.view. Writes nothing; a draft that renders nothing is refused with the reason (check errors do not block it).
 */
export async function draftVersion(ctx: Ctx, emailId: string): Promise<Row> {
  need(ctx, 'marketing.view', 'preview emails');
  const email = await get(ctx, 'Email', emailId);
  const { document, rendered } = await renderDraft(ctx, email);
  if (!rendered.html) throw invalid(`The draft cannot be previewed yet: ${rendered.errors.slice(0, 3).join('; ') || 'it renders empty'}.`, 'Fix the block it names.');
  return {
    Id: null, EmailId: emailId, VersionNumber: 0, Document: document, Subject: email.Subject ?? null, PreviewText: email.PreviewText ?? null,
    Html: rendered.html, Text: rendered.text, Links: rendered.links,
  };
}

/**
 * Renders the draft with the current brand kit and stores it as the next EmailVersion (max + 1; saving twice with no
 * change still makes a new version). Render errors become error-level CheckResults, and the registered checker adds its
 * own. Email.CurrentVersionId points at the new version; Status is Ready when no result is an error, else Draft.
 */
export async function saveVersion(ctx: Ctx, emailId: string): Promise<Row> {
  need(ctx, 'marketing.edit', 'save email versions');
  return withTx(ctx, async (tx) => {
    const email = await get(tx, 'Email', emailId);
    const { document, rendered } = await renderDraft(tx, email);
    const t = OBJECTS.EmailVersion!.table;
    const [m] = await rows<{ n: number }>(tx.db, sql`select coalesce(max("version_number"), 0)::int as "n" from ${sql.raw(`"${t}"`)} where "email_id" = ${emailId}`);
    const n = (m?.n ?? 0) + 1;
    let results: CheckResult[] = rendered.errors.map((message) => ({ code: 'render.error', level: 'error' as const, message }));
    const version = await create(tx, 'EmailVersion', {
      Name: `${email.Name} v${n}`, EmailId: emailId, VersionNumber: n, Document: document, Subject: email.Subject, PreviewText: email.PreviewText,
      Html: rendered.html, Text: rendered.text, SizeBytes: rendered.sizeBytes, Links: rendered.links,
      CheckResults: results, ContentHash: createHash('sha256').update(rendered.html).digest('hex'),
    }, { system: true });
    let final = version;
    if (checker) {
      const checked = await checker(tx, version.Id);
      // checks.ts names the postal-address fix; drop the render-time duplicate.
      const postal = checked.some((r) => r.code.startsWith('postal_address_'));
      results = [...results.filter((r) => !(postal && r.code === 'render.error' && /postal address/i.test(r.message))), ...checked];
      final = await update(tx, 'EmailVersion', version.Id, { CheckResults: results }, { system: true });
    }
    await update(tx, 'Email', emailId, {
      CurrentVersionId: version.Id, ...(email.Status === 'Archived' ? {} : { Status: results.some((r) => r.level === 'error') ? 'Draft' : 'Ready' }),
    }, { system: true });
    return final;
  });
}

/** Copies a saved version's Document back into the draft (Status Draft). Versions themselves are never edited. */
export async function restoreVersion(ctx: Ctx, emailId: string, versionNumber: number): Promise<Row> {
  need(ctx, 'marketing.edit', 'restore email versions');
  return withTx(ctx, async (tx) => {
    const email = await get(tx, 'Email', emailId);
    const [v] = (await query(tx, 'EmailVersion', { where: [{ field: 'EmailId', value: emailId }, { field: 'VersionNumber', value: versionNumber }], limit: 1 })).records;
    if (!v) throw notFound('email version', `${email.Name} v${versionNumber}`);
    return update(tx, 'Email', emailId, { Document: structuredClone(v.Document), ...(email.Status === 'Archived' ? {} : { Status: 'Draft' }) }, { system: true });
  });
}
