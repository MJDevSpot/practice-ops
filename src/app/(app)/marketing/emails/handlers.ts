/**
 * The editor's server-side steps, written against a context so they can be tested without a session. The server actions
 * in `[id]/actions.ts` and `actions.ts` sign the user in and call these. Imports are relative so the tests can load them.
 */
import { has, marketing, OpsError, records, type Ctx } from '../../../../services';
import type { BlockDocument, CheckResult } from '../../../../marketing/types';

type Json = Record<string, unknown>;

const needEdit = (ctx: Ctx, what: string) => {
  if (!has(ctx, 'marketing.edit')) {
    throw new OpsError('PERMISSION_DENIED', `You do not have permission to ${what}.`, 'Ask a user who manages permissions to grant "marketing.edit".');
  }
};

/** Creates an email (Designed or Plain, Marketing or Operational) and returns its id. */
export async function createEmailFor(ctx: Ctx, input: { name: string; kind: 'Designed' | 'Plain'; class?: 'Marketing' | 'Operational' }): Promise<Json> {
  needEdit(ctx, 'create emails');
  const name = input.name.trim();
  if (!name) throw new OpsError('VALIDATION', 'Give the email a name.', 'Type a short name so you can find it in the list.');
  return marketing.content.createEmail(ctx, { name, kind: input.kind, class: input.class ?? 'Marketing' });
}

/**
 * Autosave: checks the block document with the same schema the renderer uses and stores it as the draft. A document that
 * does not pass is refused with the reasons, and the stored draft stays as it was.
 */
export async function saveDraft(ctx: Ctx, emailId: string, input: { document?: unknown; subject?: string | null; previewText?: string | null }): Promise<{ savedAt: string }> {
  needEdit(ctx, 'edit emails');
  const patch: Json = {};
  if (input.document !== undefined) {
    const r = marketing.render.blockDocumentSchema.safeParse(input.document);
    if (!r.success) {
      const issues = r.error.issues.slice(0, 5).map((i) => i.message);
      throw new OpsError('VALIDATION', `The email cannot be saved yet: ${issues.join('; ')}.`, 'Fix the block it names. Your last good draft is kept.', { issues });
    }
    patch.Document = input.document;
  }
  if (input.subject !== undefined) patch.Subject = input.subject;
  if (input.previewText !== undefined) patch.PreviewText = input.previewText;
  if (!Object.keys(patch).length) return { savedAt: ctx.now.toISOString() };
  await records.update(ctx, 'Email', emailId, patch);
  return { savedAt: ctx.now.toISOString() };
}

/** Saves a version of the draft and returns its number, status and every check result (errors block sending, warnings do not). */
export async function saveVersionFor(ctx: Ctx, emailId: string): Promise<{ versionNumber: number; status: string; results: CheckResult[] }> {
  needEdit(ctx, 'save email versions');
  const v = await marketing.content.saveVersion(ctx, emailId);
  const email = await records.get(ctx, 'Email', emailId);
  const results = Array.isArray(v.CheckResults) ? (v.CheckResults as CheckResult[]) : [];
  return { versionNumber: Number(v.VersionNumber), status: String(email.Status ?? 'Draft'), results };
}

/** Newest first: number, when, and how many errors and warnings the version carried. */
export async function listVersionsFor(ctx: Ctx, emailId: string): Promise<{ versionNumber: number; at: string; errors: number; warnings: number }[]> {
  const r = await records.query(ctx, 'EmailVersion', {
    where: [{ field: 'EmailId', value: emailId }], orderBy: [{ field: 'VersionNumber', dir: 'desc' }], limit: 50,
    fields: ['VersionNumber', 'CheckResults', 'CreatedDate'],
  });
  return r.records.map((v) => {
    const res = Array.isArray(v.CheckResults) ? (v.CheckResults as CheckResult[]) : [];
    return { versionNumber: Number(v.VersionNumber), at: String(v.CreatedDate ?? ''), errors: res.filter((x) => x.level === 'error').length, warnings: res.filter((x) => x.level === 'warning').length };
  });
}

/** Copies a saved version back into the draft and returns the restored document. */
export async function restoreFor(ctx: Ctx, emailId: string, versionNumber: number): Promise<{ document: BlockDocument }> {
  needEdit(ctx, 'restore email versions');
  const row = await marketing.content.restoreVersion(ctx, emailId, versionNumber);
  return { document: row.Document as BlockDocument };
}

/** Previews the saved version as a contact. Reads only: no Send is created and links are inert. */
export async function previewFor(ctx: Ctx, input: { emailId: string; contactId: string; mode: 'desktop' | 'mobile' | 'dark' | 'text' }) {
  return marketing.preview.previewAs(ctx, input);
}

/** Previews the current (autosaved) draft as a contact: the editor's live preview. Reads only: no version, no Send. */
export async function previewDraftFor(ctx: Ctx, input: { emailId: string; contactId: string; mode: 'desktop' | 'mobile' | 'dark' | 'text' }) {
  return marketing.preview.previewDraftAs(ctx, input);
}

/* ------------------------------------------------------------------ #37 editor screens (Phase 7, A.3) */

const needText = (v: string | undefined | null, what: string, hint: string): string => {
  const t = (v ?? '').trim();
  if (!t) throw new OpsError('VALIDATION', what, hint);
  return t;
};

/** Copies an email into a new template and returns the template's id. The original is untouched. */
export async function saveAsTemplateFor(ctx: Ctx, emailId: string, name: string): Promise<{ id: string }> {
  needEdit(ctx, 'save templates');
  const n = needText(name, 'Give the template a name.', 'Type a short name so you can find it on the Templates page.');
  return { id: String((await marketing.content.saveAsTemplate(ctx, emailId, n)).Id) };
}

/** Creates a draft email from a template (same blocks, subject and sender) and returns its id. */
export async function newEmailFromTemplateFor(ctx: Ctx, input: { templateId: string; name: string }): Promise<{ id: string }> {
  needEdit(ctx, 'create emails');
  const name = needText(input.name, 'Give the email a name.', 'Type a short name so you can find it in the list.');
  const t = await records.get(ctx, 'Email', input.templateId);
  const e = await marketing.content.createEmail(ctx, {
    name, kind: t.Kind === 'Plain' ? 'Plain' : 'Designed', class: t.Class === 'Operational' ? 'Operational' : 'Marketing', fromTemplateId: input.templateId,
  });
  return { id: String(e.Id) };
}

/** Saves blocks picked in the editor, `{ root, blocks }`, as a reusable section. The section service checks the blocks. */
export async function saveSelectionAsSectionFor(ctx: Ctx, input: { name: string; blocks: unknown; category?: string }): Promise<{ id: string }> {
  needEdit(ctx, 'save sections');
  const name = needText(input.name, 'Give the section a name.', 'Type a short name so you can find it in the palette.');
  const category = input.category?.trim() || undefined;
  return { id: String((await marketing.content.saveSection(ctx, { name, blocks: input.blocks, category })).Id) };
}

/**
 * Sends the saved version as a test through `preview.sendTest`, so the gate decides: 'me' is the signed-in user, 'seed' is the
 * marketing settings seed list, or a list of addresses. Anything that is neither a user nor a seed address comes back blocked.
 */
export async function sendTestFor(ctx: Ctx, input: { emailId: string; to: 'me' | 'seed' | string[]; asContactId?: string }) {
  needEdit(ctx, 'send test emails');
  let to: string[];
  if (input.to === 'me') to = [ctx.actor.email];
  else if (input.to === 'seed') {
    const list = (await marketing.settingsRow(ctx)).SeedList;
    to = Array.isArray(list) ? list.filter((a): a is string => typeof a === 'string' && a.trim().length > 0) : [];
    if (!to.length) throw new OpsError('VALIDATION', 'The seed list is empty.', 'Add addresses to the seed list in marketing settings, or send the test to yourself.');
  } else to = input.to.map((a) => a.trim()).filter(Boolean).slice(0, 20);
  if (!to.length) throw new OpsError('VALIDATION', 'Choose who gets the test.', 'Send it to yourself or to the seed list.');
  return marketing.preview.sendTest(ctx, { emailId: input.emailId, to, asContactId: input.asContactId });
}

/** True when a drafting key is set. The screen shows the AI draft button only then. */
export function aiStatusFor(): { available: boolean } {
  return { available: marketing.ai.aiAvailable() };
}

/** Asks the AI for blocks and a subject. Returns them for the editor to apply; nothing is saved or sent here. */
export async function draftWithAiFor(ctx: Ctx, input: { emailId: string; brief: string; mode: 'draft' | 'rewrite' | 'shorten'; fetch?: typeof fetch }) {
  needEdit(ctx, 'draft with AI');
  const brief = needText(input.brief, 'Say what the email is for.', 'Write a sentence or two about the email you want.');
  return marketing.ai.draftEmail(ctx, { brief, emailId: input.emailId, mode: input.mode, fetch: input.fetch });
}

/** Saves the sender fields and options of one email. A blank from name or reply-to clears it. Operational email takes no subscription type. */
export async function saveSenderFor(
  ctx: Ctx, emailId: string, input: { fromName?: string | null; replyTo?: string | null; subscriptionTypeId?: string | null; allowRepeat?: boolean },
): Promise<{ savedAt: string }> {
  needEdit(ctx, 'change the sender');
  const email = await records.get(ctx, 'Email', emailId);
  const patch: Json = {};
  if (input.fromName !== undefined) patch.FromName = input.fromName?.trim() || null;
  if (input.replyTo !== undefined) {
    const r = input.replyTo?.trim() || null;
    if (r && !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(r)) throw new OpsError('VALIDATION', 'The reply-to address is not an email address.', 'Use a full address such as name@company.com, or leave it blank.');
    patch.ReplyTo = r;
  }
  if (input.allowRepeat !== undefined) patch.AllowRepeat = input.allowRepeat === true;
  if (input.subscriptionTypeId !== undefined) {
    if (email.Class !== 'Marketing') throw new OpsError('VALIDATION', 'Only marketing email has a subscription type.', 'Operational email goes out whatever people have chosen.');
    const id = input.subscriptionTypeId;
    const type = id ? await records.get(ctx, 'SubscriptionType', id).catch(() => null) : null;
    if (!type || type.IsActive === false) throw new OpsError('VALIDATION', 'Choose an active subscription type.', 'Pick one from the list; marketing email needs one so people can opt out of it.');
    patch.SubscriptionTypeId = id;
  }
  if (Object.keys(patch).length) await records.update(ctx, 'Email', emailId, patch);
  return { savedAt: ctx.now.toISOString() };
}

/** What the editor bar needs besides the email: active subscription types, whether drafting is set up, and how many seed addresses there are. */
export async function editorOptionsFor(ctx: Ctx): Promise<{ types: { id: string; name: string }[]; aiAvailable: boolean; seedCount: number }> {
  const types = await records.query(ctx, 'SubscriptionType', { fields: ['Name'], where: [{ field: 'IsActive', value: true }], orderBy: [{ field: 'SortOrder' }], limit: 100 });
  const canSend = has(ctx, 'marketing.edit');
  const list = canSend ? (await marketing.settingsRow(ctx)).SeedList : [];
  return {
    types: types.records.map((t) => ({ id: String(t.Id), name: String(t.Name) })),
    aiAvailable: canSend && aiStatusFor().available,
    seedCount: Array.isArray(list) ? list.filter((a) => typeof a === 'string' && a.trim()).length : 0,
  };
}
