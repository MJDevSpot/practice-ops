'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import type { ReportSpec } from '@/marketing/reports-types';
import { OpsError, rateLimit, type Ctx } from '@/services';
import {
  deleteDashboardFor, deleteReportFor, runDashboardFor, runReportFor, runSpecFor, saveDashboardFor, saveReportFor,
} from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** The signed-in user's context; errors come back as plain sentences. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>, refresh = false): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    if (refresh) revalidatePath('/marketing/analytics', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-analytics]', e instanceof Error ? e.name : 'unknown error');
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

/** Spec runs from the builder: at most 60 a minute per user (SR-18). A broken limiter fails open and is logged. */
async function limitRuns(ctx: Ctx): Promise<void> {
  const r = await rateLimit.hit(ctx.db, `report:${ctx.actor.userId}`, 60, 60).catch((e) => { console.error('[report rate-limit]', e instanceof Error ? e.name : 'error'); return null; });
  if (r && !r.allowed) throw new OpsError('RATE_LIMITED', 'Too many report runs in the last minute.', 'Wait a minute and try again.');
}

export async function runSpecAction(spec: ReportSpec) {
  return run(async (c) => { await limitRuns(c); return runSpecFor(c, spec); });
}
export async function saveReportAction(input: { id?: string; name: string; spec: ReportSpec; visualization?: string; shared?: boolean }) {
  return run((c) => saveReportFor(c, input), true);
}
export async function runReportAction(id: string, dateRange?: ReportSpec['dateRange']) {
  return run((c) => runReportFor(c, id, { dateRange }));
}
export async function deleteReportAction(id: string) {
  return run((c) => deleteReportFor(c, id), true);
}
export async function saveDashboardAction(input: { id?: string; name: string; tiles: { reportId: string; width: 1 | 2 | 3 }[]; shared?: boolean }) {
  return run((c) => saveDashboardFor(c, input), true);
}
export async function runDashboardAction(id: string) {
  return run((c) => runDashboardFor(c, id));
}
export async function deleteDashboardAction(id: string) {
  return run((c) => deleteDashboardFor(c, id), true);
}
