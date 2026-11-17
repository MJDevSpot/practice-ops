'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import type { AutomationGraph, TriggerSpec } from '../../automation/types';
import {
  activateFor, archiveFor, createAutomationFor, createCadenceFor, enrolPeopleFor, explainFor, listRunsFor, pauseFor, prepareActivationFor, resumeFor, saveGraphFor, saveSettingsFor, searchPeopleFor, setCampaignFor,
  type SettingsPatch,
} from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string; stepId?: string } };

/** The signed-in user's context; errors come back as plain sentences (with the step id when a graph step is at fault). The services re-check every permission. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/marketing/journeys', 'layout');
    revalidatePath('/settings/automation', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) {
      const stepId = typeof e.details?.stepId === 'string' ? e.details.stepId : undefined;
      return { ok: false, error: { code: e.code, message: e.message, hint: e.hint, stepId } };
    }
    console.error('[automation-builder]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export async function createAutomationAction(input: { name: string; kind: 'Rule' | 'Journey'; subjectType: 'Contact' | 'Deal' | 'Account'; triggers: TriggerSpec[] }) {
  return run((c) => createAutomationFor(c, input));
}
export async function saveGraphAction(id: string, graph: AutomationGraph, note?: string) {
  return run((c) => saveGraphFor(c, id, graph, note));
}
export async function saveSettingsAction(id: string, patch: SettingsPatch) {
  return run((c) => saveSettingsFor(c, id, patch));
}
export async function prepareActivationAction(id: string) {
  return run((c) => prepareActivationFor(c, id));
}
export async function activateAction(id: string, confirmed: boolean) {
  return run((c) => activateFor(c, id, confirmed));
}
export async function pauseAction(id: string) {
  return run((c) => pauseFor(c, id));
}
export async function resumeAction(id: string) {
  return run((c) => resumeFor(c, id));
}
export async function archiveAction(id: string) {
  return run((c) => archiveFor(c, id));
}
export async function listRunsAction(id: string) {
  return run((c) => listRunsFor(c, id));
}
export async function explainAction(runId: string) {
  return run((c) => explainFor(c, runId));
}
export async function createCadenceAction(input: { name: string; emails: number; gapDays: number }) {
  return run((c) => createCadenceFor(c, input));
}
export async function enrolPeopleAction(id: string, input: { subjectIds?: string[]; listId?: string; segmentId?: string }) {
  return run((c) => enrolPeopleFor(c, id, input));
}
export async function searchPeopleAction(q: string) {
  return run((c) => searchPeopleFor(c, q));
}
export async function setCampaignAction(id: string, campaignId: string | null) {
  return run((c) => setCampaignFor(c, id, campaignId));
}
