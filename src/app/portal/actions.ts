'use server';

import { revalidatePath } from 'next/cache';
import { portalCtx } from '@/auth/portal-session';
import { portalRequest } from '@/portal/service';
import { OpsError } from '@/services';

/** The portal's only write. It runs as the signed-in contact and can reach nothing but the portal service. */
export async function requestAction(input: { projectId: string; title: string; details?: string }): Promise<{ ok: true } | { ok: false; message: string; hint?: string }> {
  try {
    await portalRequest(await portalCtx(), input);
    revalidatePath('/portal', 'layout');
    return { ok: true };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, message: e.message, hint: e.hint };
    console.error('[portal request]', e);
    return { ok: false, message: 'Something went wrong. Your request was not added.', hint: 'Try again.' };
  }
}
