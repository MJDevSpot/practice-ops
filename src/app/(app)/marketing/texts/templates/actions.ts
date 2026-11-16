'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import {
  archiveTextTemplateFor, createTextTemplateFor, markTextReadyFor, previewTextFor, saveTextTemplateFor,
} from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** The signed-in user's context; errors come back as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>, refresh = true): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    if (refresh) revalidatePath('/marketing/texts/templates', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-text-templates]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export async function createTextTemplateAction(input: { name: string; body: string }) {
  return run((c) => createTextTemplateFor(c, input));
}
export async function saveTextTemplateAction(id: string, patch: { name?: string; body?: string; allowRepeat?: boolean }) {
  return run((c) => saveTextTemplateFor(c, id, patch));
}
export async function markTextReadyAction(id: string) {
  return run((c) => markTextReadyFor(c, id));
}
export async function archiveTextTemplateAction(id: string) {
  return run((c) => archiveTextTemplateFor(c, id));
}
export async function previewTextAction(input: { templateId?: string; body?: string; contactId?: string }) {
  return run((c) => previewTextFor(c, input), false);
}
