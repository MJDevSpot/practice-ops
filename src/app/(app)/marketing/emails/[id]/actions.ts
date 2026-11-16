'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import { listVersionsFor, previewFor, restoreFor, saveDraft, saveVersionFor } from '../handlers';

export type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string; issues?: string[] } };

/** Same envelope as the other screen actions; validation reasons ride along so the editor can list them. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>, revalidate = false): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    if (revalidate) revalidatePath('/marketing/emails');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) {
      const issues = Array.isArray(e.details?.issues) ? (e.details.issues as string[]) : undefined;
      return { ok: false, error: { code: e.code, message: e.message, hint: e.hint, issues } };
    }
    console.error('[marketing-editor]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

/** Autosave of the draft (document, subject, preview text). An invalid document is refused and the last good draft stays. */
export async function saveDraftAction(emailId: string, input: { document?: unknown; subject?: string | null; previewText?: string | null }) {
  return run((c) => saveDraft(c, emailId, input));
}

/** Saves a version and returns its check results. */
export async function saveVersionAction(emailId: string) {
  return run((c) => saveVersionFor(c, emailId), true);
}

/** Lists saved versions, newest first. */
export async function listVersionsAction(emailId: string) {
  return run((c) => listVersionsFor(c, emailId));
}

/** Copies a saved version back into the draft. */
export async function restoreVersionAction(emailId: string, versionNumber: number) {
  return run((c) => restoreFor(c, emailId, versionNumber), true);
}

/** Previews the saved version as a contact in one of four modes. Never sends. */
export async function previewAction(input: { emailId: string; contactId: string; mode: 'desktop' | 'mobile' | 'dark' | 'text' }) {
  return run((c) => previewFor(c, input));
}
