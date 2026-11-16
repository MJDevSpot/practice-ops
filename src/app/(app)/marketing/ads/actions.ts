'use server';

import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import {
  chooseAccountsFor, confirmTextsFor, disconnectAccountFor, importNowFor, mapCampaignFor, pendingAccountsFor, saveConversionSettingsFor, saveLeadGenFor, sendUploadNowFor,
  spendFor, syncLeadGenFor, type SettingsPatch,
} from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };
const PENDING_COOKIE = 'ops_ads_pending';

/** The signed-in user's context; errors come back as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/marketing/ads', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-ads]', e instanceof Error ? e.name : 'unknown error');
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export async function importNowAction(accountId: string) {
  return run((c) => importNowFor(c, accountId));
}
export async function disconnectAccountAction(accountId: string) {
  return run((c) => disconnectAccountFor(c, accountId));
}
/** The pending id comes from the HttpOnly cookie the callback set, never from the browser's own code. */
export async function chooseAccountsAction(externalIds: string[]) {
  const jar = await cookies();
  const pendingId = jar.get(PENDING_COOKIE)?.value ?? '';
  const r = await run((c) => chooseAccountsFor(c, pendingId, externalIds));
  if (r.ok) jar.delete(PENDING_COOKIE);
  return r;
}
/** The accounts waiting behind the pending cookie, for the choice screen. */
export async function pendingAccountsAction() {
  const jar = await cookies();
  const pendingId = jar.get(PENDING_COOKIE)?.value ?? '';
  return run((c) => pendingAccountsFor(c, pendingId));
}
export async function mapCampaignAction(adEntityId: string, campaignId: string | null) {
  return run((c) => mapCampaignFor(c, adEntityId, campaignId));
}
export async function spendAction(from: string, to: string) {
  return run((c) => spendFor(c, { from, to }));
}
export async function saveConversionSettingsAction(accountId: string, patch: SettingsPatch, confirm: boolean) {
  return run((c) => saveConversionSettingsFor(c, accountId, patch, confirm));
}
export async function sendUploadNowAction(uploadId: string, confirm: boolean) {
  return run((c) => sendUploadNowFor(c, uploadId, confirm));
}
export async function saveLeadGenAction(input: { accountId: string; externalFormId: string; formId: string; fieldMap: { question: string; maps: string }[]; campaignId?: string }) {
  return run((c) => saveLeadGenFor(c, input));
}
export async function syncLeadGenAction(leadGenFormId: string) {
  return run((c) => syncLeadGenFor(c, leadGenFormId));
}
/** The confirm sentences for a change (empty when it needs none), shown before the save is sent with confirm true. */
export async function confirmTextsAction(accountId: string, patch: SettingsPatch) {
  return run((c) => confirmTextsFor(c, accountId, patch));
}
