'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import {
  activateSequenceFor, createSequenceFor, enrolFor, enrolListFor, exitFor, pauseEnrollmentFor, pauseSequenceFor, restartFor, saveStepFor,
  searchContactsFor, setExitRulesFor, type ExitRulesForm, type StepForm,
} from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** The signed-in user's context; errors come back as plain sentences. The services re-check every permission. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/marketing/sequences', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    console.error('[marketing-sequences]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export async function createSequenceAction(input: { name: string; kind: 'Marketing' | 'Sales'; subscriptionTypeId?: string }) {
  return run((c) => createSequenceFor(c, input));
}
export async function saveStepAction(id: string, step: StepForm) {
  return run((c) => saveStepFor(c, id, step));
}
export async function activateAction(id: string) {
  return run((c) => activateSequenceFor(c, id));
}
export async function pauseAction(id: string) {
  return run((c) => pauseSequenceFor(c, id));
}
export async function enrolAction(input: { sequenceId: string; contactIds: string[]; mailboxConnectionId?: string }) {
  return run((c) => enrolFor(c, input));
}
export async function enrolListAction(input: { sequenceId: string; listId: string; mailboxConnectionId?: string }) {
  return run((c) => enrolListFor(c, input));
}
export async function searchContactsAction(q: string) {
  return run((c) => searchContactsFor(c, q));
}
export async function pauseEnrollmentAction(ids: string[]) {
  return run((c) => pauseEnrollmentFor(c, ids));
}
export async function restartAction(ids: string[], step: number) {
  return run((c) => restartFor(c, ids, step));
}
export async function exitAction(id: string, reason: string) {
  return run((c) => exitFor(c, id, reason));
}
export async function setExitRulesAction(id: string, form: ExitRulesForm, keepCustomGoal: boolean) {
  return run((c) => setExitRulesFor(c, id, form, keepCustomGoal));
}
