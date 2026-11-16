'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import { cancelBookingOp, saveBookingPageOp, type BookingPageInput } from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** Same shape as mkt-actions: the signed-in user's context, errors returned as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/settings/booking');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error(e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

// Permissions are enforced by the services: booking.manage for own pages, booking.manageAll for anyone's.
export async function saveBookingPageAction(input: BookingPageInput) {
  return run((c) => saveBookingPageOp(c, input));
}
export async function cancelBookingAction(id: string) {
  return run((c) => cancelBookingOp(c, id));
}
