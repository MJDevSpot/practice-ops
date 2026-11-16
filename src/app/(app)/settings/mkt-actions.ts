'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import { addDomainOp, checkDnsOp, healthOp, saveSettingsOp, saveSubscriptionTypeOp, startWarmupOp, type SettingsInput, type SubscriptionTypeInput } from './mkt-ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** Same shape as crm-actions: the signed-in user's context, errors returned as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/settings');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error(e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

// Permissions are enforced by the services: marketing.configure to change anything, marketing.view to read health.
export async function addDomainAction(input: { name: string; purpose: 'Sending' | 'Links' }) {
  return run((c) => addDomainOp(c, input));
}
export async function checkDnsAction(id: string) {
  return run((c) => checkDnsOp(c, id));
}
export async function startWarmupAction(id: string, startOn: string) {
  return run((c) => startWarmupOp(c, id, startOn));
}
export async function saveSubscriptionTypeAction(input: SubscriptionTypeInput) {
  return run((c) => saveSubscriptionTypeOp(c, input));
}
export async function saveSettingsAction(input: SettingsInput) {
  return run((c) => saveSettingsOp(c, input));
}
export async function senderHealthAction(domainId: string, days = 30) {
  return run((c) => healthOp(c, domainId, days));
}
