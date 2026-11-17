'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import {
  draftWithAiFor, listVersionsFor, previewDraftFor, previewFor, restoreFor, saveAsTemplateFor, saveDraft, saveSelectionAsSectionFor, saveSenderFor, saveVersionFor, sendTestFor,
} from '../handlers';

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

/** Previews the autosaved draft as a contact (live preview while editing). Never sends and saves no version. */
export async function previewDraftAction(input: { emailId: string; contactId: string; mode: 'desktop' | 'mobile' | 'dark' | 'text' }) {
  return run((c) => previewDraftFor(c, input));
}

/** Copies this email into a template and returns the template's id. */
export async function saveAsTemplateAction(emailId: string, name: string) {
  return run((c) => saveAsTemplateFor(c, emailId, name));
}

/** Saves the selected blocks, `{ root, blocks }`, as a reusable section. */
export async function saveSelectionAsSectionAction(input: { name: string; blocks: unknown; category?: string }) {
  return run((c) => saveSelectionAsSectionFor(c, input), true);
}

/** Sends the saved version as a test to me, to the seed list, or to listed addresses, through the send gate. */
export async function sendTestAction(input: { emailId: string; to: 'me' | 'seed' | string[]; asContactId?: string }) {
  return run((c) => sendTestFor(c, input));
}

/** Asks the AI for a draft. Returns the blocks and subject for the editor to apply; saves nothing. */
export async function draftWithAiAction(input: { emailId: string; brief: string; mode: 'draft' | 'rewrite' | 'shorten' }) {
  return run((c) => draftWithAiFor(c, { emailId: input.emailId, brief: input.brief, mode: input.mode }));
}

/** Saves from name, reply-to, subscription type and allow repeat. */
export async function saveSenderAction(emailId: string, input: { fromName?: string | null; replyTo?: string | null; subscriptionTypeId?: string | null; allowRepeat?: boolean }) {
  return run((c) => saveSenderFor(c, emailId, input));
}
