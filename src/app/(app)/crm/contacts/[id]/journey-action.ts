'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { enrolPeopleFor } from '@/components/automation/ops';
import { pathFor, type Target } from '@/components/crm/record-logic';
import { OpsError } from '@/services';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/**
 * Adds the contact on the page to a running journey (needs automation.activate; the service checks it). When the journey leaves the
 * contact out (already in it, on a suppression list, no longer eligible) the reason comes back as the error, in plain words.
 */
export async function addToJourneyAction(target: Target, input: { journey: string }): Promise<Result<{ entered: number }>> {
  try {
    if (target.type !== 'Contact') throw new OpsError('VALIDATION', 'Only a contact can be added to a journey from here.');
    const r = await enrolPeopleFor(await screenCtx(), String(input.journey ?? ''), { subjectIds: [target.id] });
    const skipped = r.skipped[0];
    if (r.entered === 0 && skipped) throw new OpsError('VALIDATION', `Not added: ${skipped.reason}`, 'Nothing was changed.');
    revalidatePath(pathFor(target));
    return { ok: true, data: { entered: r.entered } };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[contact-add-to-journey]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}
