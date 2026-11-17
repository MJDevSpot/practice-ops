'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import { addSuppressionFor, consentLookupFor, liftSuppressionFor } from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** The signed-in user's context; errors come back as plain sentences. The services re-check every permission. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/marketing/consent');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-consent]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export async function lookupAction(address: string) {
  return run((c) => consentLookupFor(c, address));
}
export async function addSuppressionAction(input: { address: string; note: string }) {
  return run((c) => addSuppressionFor(c, input));
}
/** A person's confirmed decision, with a reason. */
export async function liftSuppressionAction(input: { address: string; reason: string; confirmed: boolean }) {
  return run((c) => liftSuppressionFor(c, input));
}
