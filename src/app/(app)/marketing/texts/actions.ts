'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import {
  consentLookupFor, linkContactFor, liftSuppressionFor, recordStopFor, replyFor, setStatusFor, threadFor,
} from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** The signed-in user's context; errors come back as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/marketing/texts', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-texts]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export async function replyAction(inboundTextId: string, body: string) {
  return run((c) => replyFor(c, inboundTextId, body));
}
export async function setStatusAction(ids: string[], input: { status?: 'Read' | 'Archived'; assignedToId?: string | null }) {
  return run((c) => setStatusFor(c, ids, input));
}
export async function linkContactAction(inboundTextId: string, contactId: string) {
  return run((c) => linkContactFor(c, inboundTextId, contactId));
}
export async function recordStopAction(input: { phone: string; note: string }) {
  return run((c) => recordStopFor(c, input));
}
export async function liftSuppressionAction(input: { phone: string; reason: string; note: string }) {
  return run((c) => liftSuppressionFor(c, input));
}
export async function consentLookupAction(input: { phone?: string; contactId?: string }) {
  return run((c) => consentLookupFor(c, input));
}
export async function threadAction(phone: string, before?: string) {
  return run((c) => threadFor(c, phone, before));
}
