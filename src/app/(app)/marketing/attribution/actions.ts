'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import { attributionFor, campaignRevenueFor, funnelFor, saveAttributionSettingsFor, velocityFor } from './ops';
import type { SettingsView } from './ops';
import type { AttributionModel } from '@/marketing/ads-types';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** The signed-in user's context; errors come back as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>, refresh = false): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    if (refresh) revalidatePath('/marketing/attribution', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-attribution]', e instanceof Error ? e.name : 'unknown error');
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export async function campaignRevenueAction(from: string, to: string, model?: AttributionModel) {
  return run((c) => campaignRevenueFor(c, { from, to, model }));
}
export async function attributionReportAction(from: string, to: string, by: 'campaign' | 'channel', model?: AttributionModel, moment?: 'Created' | 'Won') {
  return run((c) => attributionFor(c, { from, to, by, model, moment }));
}
export async function funnelReportAction(from: string, to: string, by: 'campaign' | 'channel') {
  return run((c) => funnelFor(c, { from, to, by }));
}
export async function velocityReportAction(from: string, to: string) {
  return run((c) => velocityFor(c, { from, to }));
}
export async function saveAttributionSettingsAction(patch: Partial<SettingsView>) {
  return run((c) => saveAttributionSettingsFor(c, patch), true);
}
