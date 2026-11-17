'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import type { FormField } from '@/marketing/p3-types';
import {
  addAssetActionFor, archiveFormFor, createFormFor, publishFormFor, saveFormFields, saveFormSettings, startJourneyForFormFor, submissionsFor,
} from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string; path?: string } };

/** The signed-in user's context; errors come back as plain sentences, with the field path when a field is wrong. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/marketing/forms', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint, path: typeof e.details?.path === 'string' ? e.details.path : undefined } };
    console.error('[marketing-forms]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export async function createFormAction(input: { name: string }) {
  return run((c) => createFormFor(c, input));
}
export async function saveFieldsAction(id: string, fields: FormField[]) {
  return run((c) => saveFormFields(c, id, fields));
}
export async function saveSettingsAction(id: string, patch: Record<string, unknown>) {
  return run((c) => saveFormSettings(c, id, patch));
}
export async function publishFormAction(id: string) {
  return run((c) => publishFormFor(c, id));
}
export async function archiveFormAction(id: string) {
  return run((c) => archiveFormFor(c, id));
}
export async function submissionsAction(id: string, page: number, includeSpam: boolean) {
  return run((c) => submissionsFor(c, id, { page, includeSpam }));
}
export async function addAssetActionAction(formId: string, step: { type: string; config: Record<string, unknown> }) {
  return run((c) => addAssetActionFor(c, formId, step));
}
export async function startJourneyAction(id: string, input: { journeyId?: string }) {
  return run((c) => startJourneyForFormFor(c, id, input));
}
