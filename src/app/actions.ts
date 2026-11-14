'use server';

import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { DEV_AUTH, screenCtx } from '@/auth/session';
import { access, bank, close, contracts, core, OpsError, records, time, type Ctx } from '@/services';

export type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** Every screen write goes through here: same service layer as the MCP, errors returned as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error(e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export const logTimeAction = async (input: time.LogTimeInput) => run((c) => time.logTime(c, input));
export const updateTimeAction = async (id: string, patch: { DurationMinutes?: number; Description?: string | null; IsBillable?: boolean }) => run((c) => records.update(c, 'TimeEntry', id, patch));
export const deleteTimeAction = async (id: string) => run((c) => records.remove(c, 'TimeEntry', id));
export const restoreAction = async (object: string, id: string) => run((c) => records.undelete(c, object, id));
export const startTimerAction = async (input: { project: string; task?: string; category?: string; description?: string }) => run((c) => time.startTimer(c, input));
export const stopTimerAction = async (input: { discard?: boolean } = {}) => run((c) => time.stopTimer(c, input));

export const createRecordAction = async (object: string, values: Record<string, unknown>) => run((c) => records.create(c, object, values));
export const updateRecordAction = async (object: string, id: string, values: Record<string, unknown>) => run((c) => records.update(c, object, id, values));
export const createContractAction = async (input: Parameters<typeof contracts.createContract>[1]) => run((c) => contracts.createContract(c, input));
export const addLineAction = async (input: Parameters<typeof contracts.addContractLine>[1]) => run((c) => contracts.addContractLine(c, input));
export const recordDeliveryAction = async (input: Parameters<typeof contracts.recordDelivery>[1]) => run((c) => contracts.recordDelivery(c, input));

export const setCostRateAction = async (input: Parameters<typeof time.setCostRate>[1]) => run((c) => time.setCostRate(c, input));
export const setSettingAction = async (key: string, value: boolean | number | string) => run((c) => core.setSetting(c, key as keyof core.Settings, value as never));
export const togglePermissionAction = async (user: string, permission: string, on: boolean) =>
  run((c) => (on ? access.grantPermission(c, { user, permission }) : access.revokePermission(c, { user, permission })));

export const answerCloseItemAction = async (input: { id: string; answer: string; note?: string }) => run((c) => close.answerCloseItem(c, input));
export const waiveCloseItemAction = async (input: { id: string; reason: string }) => run((c) => close.waiveCloseItem(c, input));
export const runCloseChecksAction = async (period: string) => run((c) => close.runCloseChecks(c, period));
export const closePeriodAction = async (period: string) => run((c) => close.closePeriod(c, period));
export const reopenPeriodAction = async (input: { period: string; reason: string }) => run((c) => close.reopenPeriod(c, input));
export const syncBankAction = async () => run((c) => bank.syncBank(c));
export const matchTransactionAction = async (input: bank.MatchInput) => run((c) => bank.matchTransaction(c, input));
export const unmatchTransactionAction = async (id: string) => run((c) => bank.unmatchTransaction(c, id));

/** Development only: view the app as another seeded user to check what a limited user sees. */
export async function viewAsAction(email: string | null) {
  if (!DEV_AUTH) return;
  const jar = await cookies();
  if (email) jar.set('ops_dev_user', email, { httpOnly: true, sameSite: 'lax', path: '/' });
  else jar.delete('ops_dev_user');
  revalidatePath('/', 'layout');
}

export interface PaletteData {
  projects: { Id: string; Name: string }[];
  categories: { Id: string; Name: string }[];
  accounts: { Id: string; Name: string }[];
  contracts: { Id: string; Name: string }[];
}
