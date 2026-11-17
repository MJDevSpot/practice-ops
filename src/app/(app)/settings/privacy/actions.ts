'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, ops, type Ctx } from '@/services';
import { confirmEraseFor, downloadExportFor, searchContactsFor } from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** The signed-in user's context; errors come back as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/settings', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[settings-privacy]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export async function searchContactsAction(q: string) {
  return run((c) => searchContactsFor(c, q));
}
export async function openRequestAction(input: { kind: 'Erase' | 'Export'; contactId: string }) {
  return run((c) => ops.privacy.openRequest(c, input));
}
export async function confirmEraseAction(input: { id: string; word: string }) {
  return run((c) => confirmEraseFor(c, input));
}
export async function cancelRequestAction(id: string) {
  return run((c) => ops.privacy.cancelRequest(c, id));
}
export async function runExportAction(id: string) {
  return run((c) => ops.privacy.runExport(c, id));
}
export async function downloadExportAction(id: string) {
  return run((c) => downloadExportFor(c, id));
}
