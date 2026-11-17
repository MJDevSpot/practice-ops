'use server';

import { revalidatePath } from 'next/cache';
import { screenCtx } from '@/auth/session';
import { logInput, pathFor, type LogForm, type Target } from '@/components/crm/record-logic';
import { collab, crm, marketing, OpsError, records, type Ctx } from '@/services';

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

// ── Relationships, referrals and marketing memberships (company and contact pages) ─────────────────
/** Relates a contact to a company they do not work at, with a role. `target` is the page being looked at. */
export const relateAction = async (target: Target, input: { account?: string; contact?: string; role?: string; notes?: string }) =>
  run(target, (c) => crm.relations.relate(c, {
    account: target.type === 'Account' ? target.id : String(input.account ?? ''), contact: target.type === 'Contact' ? target.id : String(input.contact ?? ''),
    role: input.role, notes: input.notes,
  }));
export const unrelateAction = async (target: Target, relation: string) => run(target, (c) => crm.relations.unrelate(c, relation));
/** Sets who referred the company or contact on the page; an empty referrer clears it. */
export const setReferrerAction = async (target: Target, input: { referrer?: string }) => {
  if (target.type === 'Deal') return { ok: false as const, error: { code: 'VALIDATION', message: 'A deal has no referrer.', hint: 'Set it on the company or the contact.' } };
  return run(target, (c) => crm.relations.setReferrer(c, { type: target.type as 'Account' | 'Contact', id: target.id, referrer: input.referrer?.trim() || null }));
};

/** Puts the contact on a static list: an existing one, or a new one made here (a call list or a marketing list). */
export const addToListAction = async (target: Target, input: { list?: string; newName?: string; purpose?: string }) =>
  run(target, async (c) => {
    let listId = input.list;
    if (!listId) {
      const name = (input.newName ?? '').trim();
      if (!name) throw new OpsError('VALIDATION', 'Pick a list, or type a name for a new one.', 'Choose from the lists, or fill in the new list name.');
      listId = String((await records.create(c, 'List', { Name: name, Kind: 'Static', Purpose: input.purpose === 'Call list' ? 'Call list' : 'Marketing' })).Id);
    }
    return marketing.lists.addToList(c, listId, [target.id], 'Manual');
  });
export const removeFromListAction = async (target: Target, list: string) => run(target, (c) => marketing.lists.removeFromList(c, list, [target.id]));

/** Enrols the contact in a sequence. A contact who is left out comes back as a plain sentence saying why. */
export const enrolAction = async (target: Target, input: { sequence: string }) =>
  run(target, async (c) => {
    const r = await marketing.sequences.enroll(c, { sequenceId: input.sequence, contactIds: [target.id] });
    const skipped = r.skipped[0];
    if (skipped) throw new OpsError('VALIDATION', marketing.reports.reasonSentence(skipped.reason), 'Nothing was changed.');
    return r;
  });
export const exitSequenceAction = async (target: Target, enrollment: string) => run(target, (c) => marketing.sequences.exitEnrollment(c, enrollment, 'Manual'));
export const addToCampaignAction = async (target: Target, input: { campaign: string }) =>
  run(target, (c) => marketing.memberships.addToCampaign(c, { campaignId: input.campaign, contactIds: [target.id] }));

