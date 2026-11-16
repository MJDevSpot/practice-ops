/**
 * Text consent per number and number suppression (package 4.3). Express written consent only; a STOP holds against
 * everything except the person's START; START never creates first consent. Addition A: a number's first consent
 * queues one confirmation text. Email consent (ConsentEvent, Suppression) is never read or written here.
 */
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { denied, invalid, notFound, OpsError } from '../platform/errors';
import { need, withTx, type Ctx } from '../platform/context';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { audit, loadRaw } from '../platform/records';
import type { TextKeyword } from './p4-types';

type State = 'in' | 'out' | 'none';
type Action = 'OptIn' | 'OptOut' | 'Resubscribe';
type Source = 'Form' | 'Keyword' | 'Manual' | 'Carrier';
type Reason = 'Stop' | 'CarrierInvalid' | 'Landline' | 'CarrierBlocked' | 'Manual';

const E164 = /^\+[1-9]\d{7,14}$/;
const EVIDENCE_MAX = 500;
const WORDING_MAX = 1600;
const REASONS: readonly string[] = ['Stop', 'CarrierInvalid', 'Landline', 'CarrierBlocked', 'Manual'];
/** The only (action, source) pairs that exist: express written consent in, the person's or carrier's word out. */
const ALLOWED: Record<Action, readonly Source[]> = { OptIn: ['Form', 'Manual'], OptOut: ['Keyword', 'Carrier', 'Manual'], Resubscribe: ['Keyword'] };
const MUST_START = 'This number replied STOP, so the opt-in is recorded but texts stay off: the person must reply START.';
const NO_EARLIER_OPT_IN = 'START does not create consent: this number has no earlier opt-in, so nothing was recorded.';

const isoOf = (d: Date) => d.toISOString();

function phoneOf(raw: unknown): string {
  const p = typeof raw === 'string' ? raw : '';
  if (!E164.test(p)) throw invalid('The phone number must be in E.164 form, such as +12025550123.', 'Parse the number first, then pass its E.164 form.');
  return p;
}
const phonesOf = (list: string[]) => [...new Set(list.map(phoneOf))];
const inList = (list: string[]) => sql.join(list.map((p) => sql`${p}`), sql`, `);

/** Postgres unique violation, however the driver wraps it. */
function isUnique(e: unknown): boolean {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.code === '23505' || err?.cause?.code === '23505';
}

/** Runs fn in a savepoint inside the caller's transaction (or its own), so a unique violation leaves the transaction usable. */
async function savepoint<T>(ctx: Ctx, fn: (sp: Ctx) => Promise<T>): Promise<T> {
  return ctx.db.transaction((sp) => fn({ ...ctx, db: sp as unknown as Db, inTx: true }));
}

/** The oldest live contact whose TextNumber is the phone. */
async function contactFor(ctx: Ctx, phone: string): Promise<{ id: string; name: string } | null> {
  const [c] = await rows<{ id: string; name: string }>(ctx.db,
    sql`select "id", "name" from "contact" where "text_number" = ${phone} and not "is_deleted" order by "created_date", "id" limit 1`);
  return c ?? null;
}

/** Folds one number's events (oldest first): an OptOut holds until a Resubscribe; an OptIn after it is recorded only. */
function fold(events: { action: string }[]): State {
  let st: State = 'none';
  for (const e of events) {
    if (e.action === 'OptOut') st = 'out';
    else if (e.action === 'Resubscribe') st = 'in';
    else if (st !== 'out') st = 'in';
  }
  return st;
}

async function eventsOf(ctx: Ctx, phone: string) {
  return rows<{ action: string }>(ctx.db, sql`select "action" from "text_consent_event" where "phone" = ${phone} order by "occurred_at", "created_date", "id"`);
}

/** Only system paths (the form submit, the inbound webhook, carrier status) speak for Form, Keyword and Carrier. */
function needSystem(ctx: Ctx, what: string) {
  if (ctx.channel !== 'Job') throw denied(what, 'Only the form, keyword and carrier paths record this; a person records Source Manual');
}

interface Append { phone: string; contactId?: string | null; action: Action; source: Source; wording: string; evidence?: string | null; inboundTextId?: string | null }

/** Validates and appends one TextConsentEvent (no permission check), queueing the confirmation for a first opt-in. */
async function appendEvent(tx: Ctx, input: Append): Promise<{ recorded: boolean; row?: Row; note?: string }> {
  const phone = phoneOf(input.phone);
  if (!ALLOWED[input.action]?.includes(input.source)) {
    throw invalid(`A text ${input.action} cannot have Source ${input.source}.`,
      'Opt-ins come from a form or a person recording Manual consent; only the person\'s START (Keyword) resubscribes.');
  }
  if (typeof input.wording !== 'string' || !input.wording.trim()) {
    throw invalid('Text consent needs the exact wording shown to the person, or the text they sent.', 'Pass wording.');
  }
  const wording = input.wording.slice(0, WORDING_MAX);
  const evidence = input.evidence ? String(input.evidence).slice(0, EVIDENCE_MAX) : null;
  const evs = await eventsOf(tx, phone);
  const before = fold(evs);
  if (input.action === 'Resubscribe' && !evs.some((e) => e.action === 'OptIn')) return { recorded: false, note: NO_EARLIER_OPT_IN };
  const contactId = input.contactId || (await contactFor(tx, phone))?.id || null;
  const optIn = input.action === 'OptIn';
  const confirmationId = optIn && before !== 'out' ? await queueConfirmation(tx, { phone, contactId: contactId ?? undefined }) : null;
  const [id] = await ledger.append(tx, 'TextConsentEvent', [{
    Phone: phone, ContactId: contactId, Action: input.action, Source: input.source, Wording: wording, Evidence: evidence,
    ActorId: tx.channel === 'Job' ? null : tx.actor.userId, InboundTextId: input.inboundTextId || null,
    ConfirmationSendId: confirmationId, OccurredAt: isoOf(tx.now),
  }]);
  const row = (await loadRaw(tx, OBJECTS.TextConsentEvent!, id!, { unscoped: true }))!;
  return optIn && before === 'out' ? { recorded: true, row, note: MUST_START } : { recorded: true, row };
}

/**
 * Appends a TextConsentEvent (append-only). OptIn: Source Form, or Manual (needs texts.recordConsent and evidence).
 * OptOut: Keyword, Carrier or Manual (a person needs texts.view). Resubscribe: Keyword only, and only after an earlier
 * OptIn; otherwise nothing is recorded and the note says why. Form, Keyword and Carrier come only from system paths.
 * After an OptOut a Form or Manual OptIn is recorded but the number stays 'out' until START (the note says so).
 * A first OptIn queues the confirmation text in the same transaction and stores its Send id on the event (Addition A).
 * Wording is stored exactly; Evidence is cut to 500 characters. A person's action writes one audit event on the contact.
 */
export async function recordTextConsent(ctx: Ctx, input: { phone: string; contactId?: string; action: 'OptIn' | 'OptOut' | 'Resubscribe'; source: 'Form' | 'Keyword' | 'Manual' | 'Carrier'; wording: string; evidence?: string; inboundTextId?: string }): Promise<{ recorded: boolean; row?: Row; note?: string }> {
  phoneOf(input.phone);
  if (input.source === 'Manual') {
    if (input.action === 'OptOut') need(ctx, 'texts.view', 'record a text opt-out');
    else {
      need(ctx, 'texts.recordConsent', 'record text consent');
      if (!input.evidence || !String(input.evidence).trim()) {
        throw invalid('A manual text opt-in needs evidence: where and how the person agreed in writing.', 'Pass evidence, such as the signed form or the message they sent.');
      }
    }
  } else needSystem(ctx, `record a ${input.source} text consent event`);
  return withTx(ctx, async (tx) => {
    const r = await appendEvent(tx, input);
    const cid = r.row?.ContactId as string | null | undefined;
    if (r.recorded && cid && tx.channel !== 'Job') {
      const c = await loadRaw(tx, OBJECTS.Contact!, cid, { unscoped: true });
      if (c) await audit(tx, 'Update', OBJECTS.Contact!, c.Id as string, c.Name as string, null, { TextConsent: input.action, Source: input.source });
    }
    return r;
  });
}

/**
 * Text consent per E.164 number from its TextConsentEvents: 'in' after an OptIn or Resubscribe, 'out' after an OptOut
 * until a Resubscribe (a later OptIn does not clear it), 'none' with no events. Never reads email consent.
 * No permission check (the gate's read); doors check texts.view.
 */
export async function textConsentState(ctx: Ctx, phones: string[]): Promise<Record<string, 'in' | 'out' | 'none'>> {
  const list = phonesOf(phones);
  const out: Record<string, State> = {};
  if (!list.length) return out;
  const evs = await rows<{ phone: string; action: string }>(ctx.db, sql`select "phone", "action" from "text_consent_event"
    where "phone" in (${inList(list)}) order by "occurred_at", "created_date", "id"`);
  const by = new Map<string, { action: string }[]>();
  for (const e of evs) (by.get(e.phone) ?? by.set(e.phone, []).get(e.phone)!).push(e);
  for (const p of list) out[p] = fold(by.get(p) ?? []);
  return out;
}

async function liveRow(ctx: Ctx, phone: string, reason: string): Promise<Row | null> {
  const [r] = await rows<{ id: string }>(ctx.db,
    sql`select "id" from "number_suppression" where "phone" = ${phone} and "reason" = ${reason} and "lifted_at" is null limit 1`);
  return r ? loadRaw(ctx, OBJECTS.NumberSuppression!, r.id, { unscoped: true }) : null;
}

async function suppressIn(tx: Ctx, phone: string, reason: Reason, extra: { sourceEventId?: string; errorCode?: string; note?: string }): Promise<{ row: Row; created: boolean }> {
  const live = await liveRow(tx, phone, reason);
  if (live) return { row: live, created: false };
  try {
    await savepoint(tx, (sp) => ledger.append(sp, 'NumberSuppression', [{
      Phone: phone, Reason: reason, SourceEventId: extra.sourceEventId ?? null, ErrorCode: extra.errorCode ?? null, Note: extra.note ?? null,
    }]));
  } catch (e) {
    if (!isUnique(e)) throw e;
    return { row: (await liveRow(tx, phone, reason))!, created: false };
  }
  return { row: (await liveRow(tx, phone, reason))!, created: true };
}

/**
 * Idempotent: one live row per (phone, reason); an existing live row is returned unchanged. A person needs texts.view
 * (suppressing only ever stops texts). Never touches consent events or email suppression.
 */
export async function suppressNumber(ctx: Ctx, input: { phone: string; reason: 'Stop' | 'CarrierInvalid' | 'Landline' | 'CarrierBlocked' | 'Manual'; sourceEventId?: string; errorCode?: string; note?: string }): Promise<Row> {
  need(ctx, 'texts.view', 'suppress a number');
  const phone = phoneOf(input.phone);
  if (!REASONS.includes(input.reason)) throw invalid(`A number suppression reason must be one of ${REASONS.join(', ')}.`);
  const note = input.note ? String(input.note).slice(0, EVIDENCE_MAX) : undefined;
  return withTx(ctx, async (tx) => (await suppressIn(tx, phone, input.reason, { ...input, note })).row);
}

/**
 * Human (texts.liftSuppression). Marks the live row for (phone, reason) lifted and audits the matching contact.
 * Refuses Stop with CONFLICT: only the person's START lifts it. NOT_FOUND when no row is live.
 */
export async function liftNumberSuppression(ctx: Ctx, input: { phone: string; reason: string; note: string }): Promise<Row> {
  need(ctx, 'texts.liftSuppression', 'lift a number suppression');
  const phone = phoneOf(input.phone);
  if (input.reason === 'Stop') {
    throw new OpsError('CONFLICT', 'A STOP cannot be lifted by anyone but the person.', 'The person can text START to the Example Co number to resume texts.');
  }
  if (!REASONS.includes(input.reason)) throw invalid(`A number suppression reason must be one of ${REASONS.join(', ')}.`);
  if (!input.note || !input.note.trim()) throw invalid('Say why the suppression is being lifted.', 'Pass a note.');
  return withTx(ctx, async (tx) => {
    const live = await liveRow(tx, phone, input.reason);
    if (!live) throw notFound('Number suppression', `${phone} (${input.reason})`);
    await ledger.update(tx, 'NumberSuppression', [live.Id as string], { LiftedAt: isoOf(tx.now), LiftedById: tx.actor.userId });
    const c = await contactFor(tx, phone);
    if (c) await audit(tx, 'Update', OBJECTS.Contact!, c.id, c.name, { TextSuppressed: input.reason }, { TextSuppressed: null, LiftNote: input.note.trim().slice(0, EVIDENCE_MAX) });
    return (await loadRaw(tx, OBJECTS.NumberSuppression!, live.Id as string, { unscoped: true }))!;
  });
}

/** E.164 number to its live suppression reasons; numbers with none are absent. No permission check (the gate's read). */
export async function liveNumberSuppressions(ctx: Ctx, phones: string[]): Promise<Record<string, string[]>> {
  const list = phonesOf(phones);
  if (!list.length) return {};
  const r = await rows<{ phone: string; reason: string }>(ctx.db, sql`select "phone", "reason" from "number_suppression"
    where "lifted_at" is null and "phone" in (${inList(list)}) order by "phone", "reason"`);
  const out: Record<string, string[]> = {};
  for (const x of r) (out[x.phone] ??= []).push(x.reason);
  return out;
}

/** Addition A: inserts the Queued Origin Confirmation Send (body rendered at dispatch from ConfirmationText) unless the
 *  number has a live one; returns its id or null. Called inside recordTextConsent's transaction. Null also when no live
 *  contact has the number (a Send needs a contact). The partial unique index is the backstop for a race. No permission
 *  check: callers have checked. */
export async function queueConfirmation(ctx: Ctx, input: { phone: string; contactId?: string; now?: Date }): Promise<string | null> {
  const phone = phoneOf(input.phone);
  const now = input.now ?? ctx.now;
  return withTx(ctx, async (tx) => {
    const [live] = await rows(tx.db, sql`select 1 from "send" where "to_phone" = ${phone} and "origin" = 'Confirmation'
      and "status" in ('Queued', 'Sending', 'Sent') limit 1`);
    if (live) return null;
    const contactId = input.contactId || (await contactFor(tx, phone))?.id;
    if (!contactId) return null;
    try {
      const [id] = await savepoint(tx, (sp) => ledger.append(sp, 'Send', [{
        ContactId: contactId, Medium: 'Text', ToPhone: phone, Origin: 'Confirmation', Class: 'Operational', Channel: 'Twilio',
        Status: 'Queued', ScheduledFor: isoOf(now), DedupeKey: `confirm:${phone}:${isoOf(now)}`,
      }]));
      return id!;
    } catch (e) {
      if (isUnique(e)) return null;
      throw e;
    }
  });
}

/**
 * The effect of a keyword from a number (system path only). Stop: in one transaction, an OptOut Source Keyword with the
 * received body as wording, and a Stop suppression pointing at it (a repeat while already stopped changes nothing).
 * Start: lifts only live Stop rows and records a Resubscribe, which needs an earlier OptIn. Help: no change.
 */
export async function applyKeyword(ctx: Ctx, input: { phone: string; keyword: TextKeyword; body: string; inboundTextId: string; at: Date }): Promise<{ changed: boolean }> {
  needSystem(ctx, 'apply a text keyword');
  const phone = phoneOf(input.phone);
  if (input.keyword === 'Help') return { changed: false };
  const at = input.at instanceof Date && !Number.isNaN(input.at.getTime()) ? input.at : ctx.now;
  return withTx({ ...ctx, now: at }, async (tx) => {
    const evidence = input.inboundTextId ? `Inbound text ${input.inboundTextId}` : null;
    if (input.keyword === 'Stop') {
      const out = fold(await eventsOf(tx, phone)) === 'out';
      if (out && (await liveRow(tx, phone, 'Stop'))) return { changed: false };
      const r = await appendEvent(tx, { phone, action: 'OptOut', source: 'Keyword', wording: input.body, evidence, inboundTextId: input.inboundTextId });
      await suppressIn(tx, phone, 'Stop', { sourceEventId: r.row?.Id as string | undefined, note: 'Replied STOP' });
      return { changed: true };
    }
    if (input.keyword !== 'Start') throw invalid('The keyword must be Stop, Start or Help.');
    const stops = await rows<{ id: string }>(tx.db, sql`select "id" from "number_suppression" where "phone" = ${phone} and "reason" = 'Stop' and "lifted_at" is null`);
    if (stops.length) await ledger.update(tx, 'NumberSuppression', stops.map((s) => s.id), { LiftedAt: isoOf(tx.now), LiftedById: null });
    const r = await appendEvent(tx, { phone, action: 'Resubscribe', source: 'Keyword', wording: input.body, evidence, inboundTextId: input.inboundTextId });
    return { changed: stops.length > 0 || r.recorded };
  });
}
