import { has, marketing, OpsError, records, type Ctx } from '../../../../services';

/**
 * What the text screens do, with the caller's context passed in. Kept apart from the 'use server' file so tests can call it
 * with a world() context. Each function calls one service (or the record verbs), which check permissions again.
 */

type Row = Record<string, unknown>;
export interface ThreadItem { direction: 'in' | 'out'; at: string; body: string; status: string; id: string }
export interface ConsentLookup { phone: string; contactId: string | null; state: 'in' | 'out' | 'none'; events: Row[]; suppressions: Row[] }
export interface ContactTextView { phone: string; state: 'in' | 'out' | 'none'; suppressions: string[]; recent: ThreadItem[] }

function needView(ctx: Ctx, what: string): void {
  if (!has(ctx, 'texts.view')) throw new OpsError('PERMISSION_DENIED', `You do not have permission to ${what}.`, 'Ask an owner for the View the text inbox permission.');
}

/** Inbound texts newest first (texts.view). */
export async function inboxFor(ctx: Ctx, input: { status?: 'New' | 'Read' | 'Archived'; assignedToMe?: boolean; cursor?: string }): Promise<{ items: Row[]; next: string | null }> {
  return marketing.smsInbound.inbox(ctx, { ...input, limit: 50 });
}

/** One number's conversation, newest first (texts.view). */
export async function threadFor(ctx: Ctx, phone: string, before?: string): Promise<{ items: ThreadItem[]; next: string | null }> {
  return marketing.smsInbound.thread(ctx, { phone, before, limit: 50 });
}

/** Sends a reply to one inbound text (texts.reply). The returned Send row says whether the gate blocked it, and why. */
export async function replyFor(ctx: Ctx, inboundTextId: string, body: string): Promise<Row> {
  return marketing.smsSend.replyToText(ctx, { inboundTextId, body });
}

/** Marks texts Read or Archived, and/or assigns them (texts.view). */
export async function setStatusFor(ctx: Ctx, ids: string[], input: { status?: 'Read' | 'Archived'; assignedToId?: string | null }): Promise<void> {
  return marketing.smsInbound.setInboxStatus(ctx, ids, input);
}

/** Links an inbound text to a contact the caller can see (texts.view). */
export async function linkContactFor(ctx: Ctx, inboundTextId: string, contactId: string): Promise<Row> {
  return marketing.smsInbound.linkInboundToContact(ctx, inboundTextId, contactId);
}

/** Records a STOP the person sent that the keyword rule did not catch, as a Manual suppression with a note (texts.view). */
export async function recordStopFor(ctx: Ctx, input: { phone: string; note: string }): Promise<Row> {
  return marketing.smsConsent.suppressNumber(ctx, { phone: input.phone, reason: 'Manual', note: input.note });
}

/** Lifts a Manual or carrier suppression (texts.liftSuppression). A Stop is refused. */
export async function liftSuppressionFor(ctx: Ctx, input: { phone: string; reason: string; note: string }): Promise<Row> {
  return marketing.smsConsent.liftNumberSuppression(ctx, input);
}

/** Consent history (newest first), consent state and live suppressions for a number or a contact (texts.view). */
export async function consentLookupFor(ctx: Ctx, input: { phone?: string; contactId?: string }): Promise<ConsentLookup> {
  needView(ctx, 'look up text consent');
  let raw = input.phone?.trim() ?? '';
  let contactId: string | null = null;
  if (input.contactId) {
    const c = await records.get(ctx, 'Contact', input.contactId);
    contactId = c.Id as string;
    raw = String(c.TextNumber ?? '');
    if (!raw) throw new OpsError('VALIDATION', 'This contact has no number that can receive texts.', 'Add a mobile number to the contact.');
  }
  const parsed = marketing.smsPhone.parsePhone(raw);
  if ('error' in parsed) throw new OpsError('VALIDATION', 'That phone number could not be read.', 'Type it with the area code, such as 415 555 0123.');
  const phone = parsed.e164;
  const [events, supp, state] = await Promise.all([
    records.query(ctx, 'TextConsentEvent', { where: [{ field: 'Phone', value: phone }], orderBy: [{ field: 'OccurredAt', dir: 'desc' }], limit: 100 }),
    records.query(ctx, 'NumberSuppression', { where: [{ field: 'Phone', value: phone }, { field: 'LiftedAt', op: 'isNull' }], limit: 50 }),
    marketing.smsConsent.textConsentState(ctx, [phone]),
  ]);
  return { phone, contactId, state: state[phone] ?? 'none', events: events.records as Row[], suppressions: supp.records as Row[] };
}

/** The contact page panel: the contact's text number, consent state, live suppressions and the last 5 messages (texts.view). Null without a number. */
export async function contactTextFor(ctx: Ctx, contactId: string): Promise<ContactTextView | null> {
  needView(ctx, 'see texts');
  const c = await records.get(ctx, 'Contact', contactId);
  const phone = c.TextNumber ? String(c.TextNumber) : '';
  if (!phone) return null;
  const [state, supp, t] = await Promise.all([
    marketing.smsConsent.textConsentState(ctx, [phone]),
    marketing.smsConsent.liveNumberSuppressions(ctx, [phone]),
    marketing.smsInbound.thread(ctx, { phone, limit: 5 }),
  ]);
  return { phone, state: state[phone] ?? 'none', suppressions: supp[phone] ?? [], recent: t.items };
}
