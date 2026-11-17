'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError } from '@/services';
import { saveAbTestFor, type AbSetupInput } from './ab-ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** Saves the content A/B test. Errors come back as plain sentences; the service re-checks the permission. */
export async function saveAbTestAction(id: string, input: AbSetupInput): Promise<Result> {
  try {
    const data = await saveAbTestFor(await screenCtx(), id, input);
    revalidatePath(`/marketing/broadcasts/${id}`);
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-broadcasts-ab]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}
