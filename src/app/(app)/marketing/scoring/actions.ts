'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import { findContactsOp, resetScoresOp, saveModelOp, saveRuleOp, type ModelInput } from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** The signed-in user's context; errors come back as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/marketing/scoring', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-scoring]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export async function saveModelAction(input: ModelInput) {
  return run((c) => saveModelOp(c, input));
}
export async function saveRuleAction(input: { modelId: string; name: string; dimension: 'Fit' | 'Engagement'; rule: unknown; points: number; decayDays?: number; maxPointsPer30Days?: number }) {
  return run((c) => saveRuleOp(c, input));
}
export async function findContactsAction(text: string) {
  return run((c) => findContactsOp(c, text));
}
export async function resetScoresAction(input: { contactIds: string[]; modelId?: string; reason: string }) {
  return run((c) => resetScoresOp(c, input));
}
