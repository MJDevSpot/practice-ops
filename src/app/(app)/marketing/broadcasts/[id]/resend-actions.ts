'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError } from '@/services';
import { prepareResendFor, type ResendInput } from './resend-ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** Prepares a Draft resend to people who did not open (or click); nothing is scheduled. The service re-checks the permission. */
export async function prepareResendAction(id: string, input: ResendInput): Promise<Result<{ id: string }>> {
  try {
    const b = await prepareResendFor(await screenCtx(), id, input);
    revalidatePath('/marketing/broadcasts', 'layout');
    return { ok: true, data: { id: String(b.Id) } };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-broadcasts-resend]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}
