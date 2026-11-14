'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { apiKeys, OpsError, records, webhooks, type Ctx } from '@/services';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** Same shape as the other screen actions: the signed-in user's context, errors returned as plain sentences. */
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

/** Returns { key, secret }; the secret is shown once by the caller and never stored. */
export const createApiKeyAction = async (name: string) => run((c) => apiKeys.createApiKey(c, { name }));
export const revokeApiKeyAction = async (id: string) => run((c) => apiKeys.revokeApiKey(c, id));

/** Returns { endpoint, secret }; the secret is shown once. */
export const createWebhookAction = async (input: { name: string; url: string; events: string[] }) => run((c) => webhooks.createWebhook(c, input));
export const setWebhookActiveAction = async (id: string, isActive: boolean) => run((c) => webhooks.updateWebhook(c, id, { isActive }));
export const deleteWebhookAction = async (id: string) => run((c) => webhooks.deleteWebhook(c, id));

export const defineCustomFieldAction = async (input: { object: string; apiName: string; label: string; kind: string; options?: string[] }) =>
  run((c) => records.create(c, 'CustomField', { ObjectName: input.object, ApiName: input.apiName, Label: input.label, Kind: input.kind, Options: input.options ?? null }));
export const setCustomFieldActiveAction = async (id: string, isActive: boolean) => run((c) => records.update(c, 'CustomField', id, { IsActive: isActive }));
export const deleteCustomFieldAction = async (id: string) => run((c) => records.remove(c, 'CustomField', id));
