'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { crm, OpsError, type Ctx } from '@/services';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** Same shape as the other screen actions: the signed-in user's context, errors returned as plain sentences. */
async function run<T>(paths: string[], fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    for (const p of paths) revalidatePath(p);
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error(e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

/** Converts a Won deal to a contract. Idempotent: a converted deal returns its contract with created false. */
export const convertDealAction = async (deal: string, startDate?: string) =>
  run([`/crm/deals/${deal}`, `/crm/deals/${deal}/convert`, '/contracts'], async (c) => {
    const r = await crm.convert.convertDealToContract(c, { deal, startDate: startDate || undefined });
    return { contractId: r.contract.Id as string, contractNumber: r.contract.ContractNumber as string, created: r.created };
  });
