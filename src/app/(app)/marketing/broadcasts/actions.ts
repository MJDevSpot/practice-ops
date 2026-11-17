'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import {
  cancelBroadcastFor, confirmScheduleFor, createDraftFor, exemptCapFor, pauseBroadcastFor, recipientPageFor, resumeBroadcastFor, reviewBroadcastFor,
  saveExclusionsFor, saveSetupFor, type DraftInput, type ExclusionsInput, type SetupInput,
} from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** The signed-in user's context; errors come back as plain sentences. The services re-check every permission. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/marketing/broadcasts', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-broadcasts]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export async function createDraftAction(input: DraftInput) {
  return run((c) => createDraftFor(c, input));
}
export async function saveSetupAction(id: string, patch: SetupInput) {
  return run((c) => saveSetupFor(c, id, patch));
}
/** Draft only: the lists and segments to leave out. */
export async function saveExclusionsAction(id: string, input: ExclusionsInput) {
  return run((c) => saveExclusionsFor(c, id, input));
}
/** Step one: nothing is scheduled. */
export async function reviewAction(id: string) {
  return run((c) => reviewBroadcastFor(c, id));
}
/** Step two: schedules the broadcast. */
export async function confirmScheduleAction(id: string) {
  return run((c) => confirmScheduleFor(c, id));
}
export async function exemptCapAction(id: string, reason: string) {
  return run((c) => exemptCapFor(c, id, reason));
}
export async function pauseAction(id: string, reason: string) {
  return run((c) => pauseBroadcastFor(c, id, reason));
}
export async function resumeAction(id: string) {
  return run((c) => resumeBroadcastFor(c, id));
}
export async function cancelAction(id: string) {
  return run((c) => cancelBroadcastFor(c, id));
}
export async function recipientsAction(id: string, page: number, status?: string) {
  return run((c) => recipientPageFor(c, id, page, status));
}
