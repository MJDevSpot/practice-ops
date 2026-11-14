'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { logInput, pathFor, type LogForm, type Target } from '@/components/crm/record-logic';
import { collab, crm, OpsError, type Ctx } from '@/services';

export type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };

/** Same envelope as the other screen actions: the signed-in user's context, errors returned as plain sentences. */
async function run<T>(target: Target, fn: (ctx: Ctx) => Promise<T>): Promise<Result<T>> {
  try {
    const data = await fn(await screenCtx());
    revalidatePath(pathFor(target));
    return { ok: true, data: JSON.parse(JSON.stringify(data ?? null)) };
  } catch (e) {
    if (e instanceof OpsError) return { ok: false, error: { code: e.code, message: e.message, hint: e.hint } };
    if (e instanceof Error && e.message === 'Give the activity a subject.') return { ok: false, error: { code: 'VALIDATION', message: e.message, hint: 'Type a short subject and try again.' } };
    console.error('[record-actions]', e);
    return { ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was changed.', hint: 'Try again.' } };
  }
}

/** Logs a call, meeting, email, note or task against the record the page shows. */
export const logActivityAction = async (target: Target, form: LogForm) => run(target, (c) => crm.activity.logActivity(c, logInput(target, form)));
export const completeTaskAction = async (target: Target, activity: string) => run(target, (c) => crm.activity.completeTask(c, { activity }));
/** Blanks the activity's text and snippet; only the person it belongs to can do this. */
export const markPrivateAction = async (target: Target, activity: string) => run(target, (c) => crm.activity.markPrivate(c, activity));

export const addCommentAction = async (target: Target, body: string) => run(target, (c) => collab.addComment(c, { targetType: target.type, targetId: target.id, body }));

export const addDealContactAction = async (target: Target, input: { contact: string; role?: string }) =>
  run(target, (c) => crm.quotes.addDealContact(c, { deal: target.id, ...input }));
export const addDealLineAction = async (target: Target, input: { name: string; unit: string; quantity: number; unitPrice: number }) =>
  run(target, (c) => crm.quotes.addDealLine(c, { deal: target.id, ...input }));
export const createQuoteAction = async (target: Target, fromDealLines: boolean) => run(target, (c) => crm.quotes.createQuote(c, { deal: target.id, fromDealLines }));
export const setQuoteStatusAction = async (target: Target, quote: string, status: 'Sent' | 'Accepted' | 'Declined' | 'Expired') =>
  run(target, (c) => crm.quotes.setQuoteStatus(c, { quote, status }));
