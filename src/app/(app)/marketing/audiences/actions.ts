'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { OpsError, type Ctx } from '@/services';
import {
  addContactsFor, createList, importConfirm, importDryRun, listMembersFor, previewRules, refreshFor, removeContactsFor, saveSegment,
  searchContactsFor, snapshotFor,
} from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string; path?: string } };

/** The signed-in user's context; errors come back as plain sentences, with the rule path when a segment node is wrong. */
async function run<T>(fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath('/marketing/audiences', 'layout');
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint, path: typeof e.details?.path === 'string' ? e.details.path : undefined } };
    console.error('[marketing-audiences]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

export async function createListAction(input: { name: string; description?: string }) {
  return run((c) => createList(c, input));
}
export async function membersAction(listId: string, page: number) {
  return run((c) => listMembersFor(c, listId, page));
}
export async function searchContactsAction(text: string) {
  return run((c) => searchContactsFor(c, text));
}
export async function addContactsAction(listId: string, ids: string[]) {
  return run((c) => addContactsFor(c, listId, ids));
}
export async function removeContactsAction(listId: string, ids: string[]) {
  return run((c) => removeContactsFor(c, listId, ids));
}
/** Step one: nothing is written. */
export async function importDryRunAction(input: { listId: string; csv: string }) {
  return run((c) => importDryRun(c, input));
}
/** Step two: imports and records the consent wording. */
export async function importConfirmAction(input: { listId: string; csv: string; consentWording: string }) {
  return run((c) => importConfirm(c, input));
}
export async function previewRulesAction(rules: unknown) {
  return run((c) => previewRules(c, rules));
}
export async function saveSegmentAction(input: { id?: string; name: string; description?: string; refreshMinutes?: number; rules: unknown }) {
  return run((c) => saveSegment(c, input));
}
export async function refreshSegmentAction(id: string) {
  return run((c) => refreshFor(c, id));
}
export async function snapshotAction(segmentId: string, name: string) {
  return run((c) => snapshotFor(c, segmentId, name));
}
