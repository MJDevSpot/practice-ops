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
