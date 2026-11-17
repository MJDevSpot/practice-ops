'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import { createEmailFor, newEmailFromTemplateFor } from './handlers';

export type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** Same envelope as the other screen actions: the signed-in user's context, errors returned as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/marketing/emails');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-emails]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

/** Creates an email and returns its id so the caller can open the editor. */
export async function createEmailAction(input: { name: string; kind: 'Designed' | 'Plain'; class: 'Marketing' | 'Operational' }) {
  return run(async (c) => ({ id: String((await createEmailFor(c, input)).Id) }));
}

/** Creates a draft email from a template and returns its id so the caller can open the editor. */
export async function newEmailFromTemplateAction(input: { templateId: string; name: string }) {
  return run((c) => newEmailFromTemplateFor(c, input));
}
