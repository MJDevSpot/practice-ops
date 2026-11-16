/**
 * Queueing texts, replies, keyword replies and registration status (package 4.5). Every text is a Send row (Medium Text,
 * Channel Twilio) that passes the gate when queued, and again at dispatch; nothing here talks to a provider.
 */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { need, withTx, type Ctx } from '../platform/context';
import { denied, invalid, notFound } from '../platform/errors';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { audit, loadRaw, update } from '../platform/records';
import { evaluate } from './gate';
import { queueConfirmation } from './sms-consent';
import { countSegments } from './sms-segments';
import { textSettingsRow } from './sms-setup';
import type { GateDecision, GateInput, SendSource } from './types';

const BODY_MAX = 1600;
const REG_STATUSES = ['Unregistered', 'Pending', 'Verified', 'Failed'] as const;
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const iso = (d: Date) => d.toISOString();

type Marketing = { broadcastId: string } | { enrollmentId: string; stepNumber: number } | { automationRunId: string; stepId: string };

/**
 * Writes the gate's outcome onto a just-queued Send: a block marks it Blocked, a defer moves ScheduledFor. The send rate
 * (text_rate) is a dispatch-time limit, so it does not move a text being queued.
 */
async function apply(tx: Ctx, id: string, d: GateDecision): Promise<void> {
  if (d.outcome === 'block') await ledger.update(tx, 'Send', [id], { Status: 'Blocked', BlockReason: d.reason, BlockDetail: d.detail.slice(0, 1000) });
  else if (d.outcome === 'defer' && d.reason !== 'text_rate') await ledger.update(tx, 'Send', [id], { ScheduledFor: iso(d.retryAt), DeferReason: d.reason });
}

const sendRow = async (ctx: Ctx, id: string): Promise<Row> => (await loadRaw(ctx, OBJECTS.Send!, id, { unscoped: true }))!;
async function byDedupe(ctx: Ctx, key: string): Promise<string | null> {
  const [r] = await rows<{ id: string }>(ctx.db, sql`select "id" from "send" where "dedupe_key" = ${key} limit 1`);
  return r?.id ?? null;
}
/** The live contact a number belongs to: the given one, else the oldest live contact whose TextNumber it is. */
async function contactOf(ctx: Ctx, contactId: unknown, phone: string): Promise<Row | null> {
  if (typeof contactId === 'string' && contactId) {
    const [c] = await rows(ctx.db, sql`select "id", "name" from "contact" where "id" = ${contactId}`);
    if (c) return c;
  }
  const [c] = await rows(ctx.db, sql`select "id", "name" from "contact" where "text_number" = ${phone} and not "is_deleted"
    order by "created_date", "id" limit 1`);
  return c ?? null;
}
async function inboundRow(ctx: Ctx, id: string): Promise<Row> {
  const [i] = await rows(ctx.db, sql`select "id", "from_phone", "contact_id", "keyword" from "inbound_text" where "id" = ${id}`);
  if (!i) throw notFound('Inbound text', id);
  return i;
}

/** Stored fields for a marketing source: Origin, its source columns and the stored template (never the caller's). */
async function marketingSource(ctx: Ctx, s: Marketing): Promise<{ fields: Row; key: (contactId: string) => string }> {
  if ('broadcastId' in s) {
    const [b] = await rows(ctx.db, sql`select "text_template_id" from "broadcast" where "id" = ${s.broadcastId} and not "is_deleted"`);
    return { fields: { Origin: 'Broadcast', BroadcastId: s.broadcastId, TextTemplateId: b?.text_template_id ?? null }, key: (c) => `text:b:${s.broadcastId}:${c}` };
  }
  if ('enrollmentId' in s) {
    const [st] = await rows(ctx.db, sql`select t."text_template_id" from "enrollment" e join "sequence_step" t on t."sequence_id" = e."sequence_id"
      and t."step_number" = ${s.stepNumber} and not t."is_deleted" where e."id" = ${s.enrollmentId} limit 1`);
    return {
      fields: { Origin: 'Sequence', EnrollmentId: s.enrollmentId, StepNumber: s.stepNumber, TextTemplateId: st?.text_template_id ?? null },
      key: (c) => `text:e:${s.enrollmentId}:${s.stepNumber}:${c}`,
    };
  }
  const [r] = await rows<{ graph: unknown }>(ctx.db, sql`select v."graph" from "automation_run" r join "automation" a on a."id" = r."automation_id"
    join "automation_version" v on v."automation_id" = a."id" and v."version_number" = a."current_version" where r."id" = ${s.automationRunId}`);
  const step = (r?.graph as { steps?: Record<string, { type?: unknown; config?: { templateId?: unknown } }> } | undefined)?.steps;
  const cfg = step && Object.hasOwn(step, s.stepId) && step[s.stepId]?.type === 'send_text' ? step[s.stepId]!.config?.templateId : null;
  return {
    fields: { Origin: 'Journey', AutomationRunId: s.automationRunId, AutomationStepId: s.stepId, TextTemplateId: typeof cfg === 'string' ? cfg : null },
    key: (c) => `text:j:${s.automationRunId}:${s.stepId}:${c}`,
  };
}

/**
 * Creates Queued text Sends (one per contact, Medium Text, Channel Twilio, Class Marketing) from a broadcast, a sequence
 * AutoText step or a journey send_text step, with the template stored on that source (marketing.send). The first gate pass
 * records blocks (Blocked with the reason) and defers (ScheduledFor). A replay of the same source and contact is a no-op
 * that reports the stored outcome. A number whose opt-in confirmation is still to go keeps its text Queued behind it; if
 * the confirmation was lost (none Queued, Sending or Sent) and consent is live, one is queued first (Addition A).
 * Contacts without a text number are reported `invalid_number` and get no row. Dispatch re-runs the gate.
 */
export async function queueTexts(ctx: Ctx, input: { source: SendSource; contactIds: string[]; templateId?: string; body?: string; scheduledFor?: Date }): Promise<{ queued: number; blocked: { contactId: string; reason: string }[] }> {
  need(ctx, 'marketing.send', 'queue marketing texts');
  const s = input.source;
  if (!('broadcastId' in s) && !('enrollmentId' in s) && !('automationRunId' in s)) {
    throw invalid('queueTexts sends marketing texts from a broadcast, a sequence step or a journey step.', 'Use replyToText for a reply.');
  }
  if (input.body != null) {
    throw invalid('A marketing text is sent from its approved template; a body cannot be supplied.', 'Approve a text template and set it on the broadcast or step.');
  }
  const ids = [...new Set((Array.isArray(input.contactIds) ? input.contactIds : []).filter((x) => typeof x === 'string' && x))];
  const at = input.scheduledFor instanceof Date && !Number.isNaN(input.scheduledFor.getTime()) ? input.scheduledFor : ctx.now;
  return withTx(ctx, async (tx) => {
    const src = await marketingSource(tx, s);
    const found = new Map((ids.length ? await rows<{ id: string; text_number: string | null }>(tx.db, sql`select "id", "text_number" from "contact"
      where "id" in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`) : []).map((c) => [c.id, c]));
    const out = { queued: 0, blocked: [] as { contactId: string; reason: string }[] };
    const fresh: { id: string; contactId: string; phone: string }[] = [];
    for (const contactId of ids) {
      const c = found.get(contactId);
      if (!c) { out.blocked.push({ contactId, reason: 'contact_deleted' }); continue; }
      if (!c.text_number) { out.blocked.push({ contactId, reason: 'invalid_number' }); continue; }
      const key = src.key(contactId);
      const had = await byDedupe(tx, key);
      if (had) {
        const [r] = await rows<{ status: string; block_reason: string | null }>(tx.db, sql`select "status", "block_reason" from "send" where "id" = ${had}`);
        if (r!.status === 'Blocked' || r!.status === 'Cancelled') out.blocked.push({ contactId, reason: r!.block_reason ?? 'cancelled' });
        else out.queued += 1;
        continue;
      }
      const [id] = await ledger.append(tx, 'Send', [{
        ContactId: contactId, Medium: 'Text', ToPhone: c.text_number, Class: 'Marketing', Channel: 'Twilio', Status: 'Queued',
        ScheduledFor: iso(at), DedupeKey: key, ...src.fields,
      }]);
      fresh.push({ id: id!, contactId, phone: c.text_number });
    }
    if (!fresh.length) return out;
    const ds = await evaluate(tx, fresh.map((f): GateInput => ({
      source: s, sendId: f.id, contactId: f.contactId, address: f.phone, channel: 'Twilio', now: tx.now, medium: 'Text',
    })));
    const requeued = new Set<string>();
    for (let k = 0; k < fresh.length; k++) {
      const f = fresh[k]!;
      const d = ds[k]!;
      if (d.outcome === 'block' && d.reason === 'awaiting_confirmation_text' && (await confirmationAhead(tx, f.phone, f.contactId, requeued))) {
        out.queued += 1;
        continue;
      }
      await apply(tx, f.id, d);
      if (d.outcome === 'block') out.blocked.push({ contactId: f.contactId, reason: d.reason });
      else out.queued += 1;
    }
    return out;
  });
}

/**
 * True when the number's confirmation text is on its way (Queued or Sending), queueing it again first when it was lost
 * (none Queued, Sending, Sent or Unknown). A re-queue happens once per number per call; the partial unique index allows
 * one live confirmation per number.
 */
async function confirmationAhead(tx: Ctx, phone: string, contactId: string, requeued: Set<string>): Promise<boolean> {
  const st = await rows<{ status: string; at: unknown }>(tx.db, sql`select "status", coalesce("scheduled_for", "created_date") as "at" from "send"
    where "to_phone" = ${phone} and "origin" = 'Confirmation'`);
  if (st.some((r) => r.status === 'Queued' || r.status === 'Sending')) return true;
  if (st.some((r) => r.status === 'Sent' || r.status === 'Unknown') || requeued.has(phone)) return false;
  // A fresh ScheduledFor keeps the new row's DedupeKey distinct from the lost one's.
  const last = st.reduce((a, r) => Math.max(a, new Date(r.at as string).getTime()), 0);
  const id = await queueConfirmation(tx, { phone, contactId, now: new Date(Math.max(tx.now.getTime(), last + 1)) });
  if (id) requeued.add(phone);
  return !!id;
}

/**
 * Queues a reply to one person who texted in (texts.reply), with the body exactly as written (up to 1,600 characters).
 * It goes when the number has text consent, or texted in the last 24 hours, and never after an opt-out (the gate decides;
 * a block is stored on the returned row). The same body to the same inbound text returns the existing row. Audited on the
 * contact; the body is not copied into the audit log.
 */
export async function replyToText(ctx: Ctx, input: { inboundTextId: string; body: string }): Promise<Row> {
  need(ctx, 'texts.reply', 'reply to texts');
  const body = str(input.body).replace(/\r\n?/g, '\n').trim();
  if (!body) throw invalid('A reply needs a message.', 'Write the reply.');
  if (body.length > BODY_MAX) throw invalid(`A text can be at most ${BODY_MAX} characters.`, 'Shorten the reply.');
  return withTx(ctx, async (tx) => {
    const i = await inboundRow(tx, str(input.inboundTextId));
    const phone = i.from_phone as string;
    const contact = await contactOf(tx, i.contact_id, phone);
    if (!contact) throw invalid('This text is not linked to a contact yet.', 'Link the text to a contact, then reply.');
    const key = `text:r:${i.id}:${createHash('sha256').update(body).digest('hex').slice(0, 24)}`;
    const had = await byDedupe(tx, key);
    if (had) return sendRow(tx, had);
    const count = countSegments(body);
    const [id] = await ledger.append(tx, 'Send', [{
      ContactId: contact.id, Medium: 'Text', ToPhone: phone, Origin: 'Reply', Class: 'Marketing', Channel: 'Twilio', Status: 'Queued',
      ScheduledFor: iso(tx.now), DedupeKey: key, InboundTextId: i.id, TextBody: body, Segments: count.segments, Encoding: count.encoding,
    }]);
    const [d] = await evaluate(tx, [{ source: { reply: true, inboundTextId: i.id as string }, sendId: id!, contactId: contact.id as string, address: phone,
      channel: 'Twilio', now: tx.now, medium: 'Text' }]);
    await apply(tx, id!, d!);
    await audit(tx, 'Update', OBJECTS.Contact!, contact.id as string, contact.name as string, null, { TextReply: id, TextReplyStatus: d!.outcome });
    return sendRow(tx, id!);
  });
}

/** The keyword reply bodies: HELP is the HelpText; STOP and START confirm the change in plain words. */
function keywordBody(settings: Row, keyword: 'Help' | 'Stop' | 'Start'): string {
  const brand = str(settings.BrandPrefix).trim() || 'Example Co';
  if (keyword === 'Help') return str(settings.HelpText).trim();
  if (keyword === 'Stop') return `${brand}: you are unsubscribed and will get no more texts from us. Reply START to resubscribe.`;
  const program = str(settings.ProgramDescription).trim() || 'news and event updates';
  return `${brand}: you are resubscribed to ${program} texts. Msg and data rates may apply. Reply STOP to opt out, HELP for help.`;
}

/**
 * The one Ops reply to a STOP, START or HELP text (system path only; the inbound webhook calls it). Null when
 * KeywordReplies is Provider (Twilio answers), or when no contact has the number (a Send needs one). Operational; the gate
 * lets only the STOP reply pass the Stop row its own inbound created. One row per inbound text: a repeat returns it.
 */
export async function queueKeywordReply(ctx: Ctx, input: { inboundTextId: string; keyword: 'Help' | 'Stop' | 'Start' }): Promise<Row | null> {
  if (ctx.channel !== 'Job') throw denied('queue a keyword reply', 'Only the inbound text webhook sends keyword replies');
  if (!['Help', 'Stop', 'Start'].includes(input.keyword)) throw invalid('The keyword must be Help, Stop or Start.');
  const settings = await textSettingsRow(ctx);
  if (settings.KeywordReplies !== 'Ops') return null;
  return withTx(ctx, async (tx) => {
    const i = await inboundRow(tx, str(input.inboundTextId));
    const phone = i.from_phone as string;
    const key = `text:k:${i.id}`;
    const had = await byDedupe(tx, key);
    if (had) return sendRow(tx, had);
    const contact = await contactOf(tx, i.contact_id, phone);
    if (!contact) return null;
    const body = keywordBody(settings, input.keyword);
    const count = countSegments(body);
    const [id] = await ledger.append(tx, 'Send', [{
      ContactId: contact.id, Medium: 'Text', ToPhone: phone, Origin: 'Keyword', Class: 'Operational', Channel: 'Twilio', Status: 'Queued',
      ScheduledFor: iso(tx.now), DedupeKey: key, InboundTextId: i.id, TextBody: body, Segments: count.segments, Encoding: count.encoding,
    }]);
    const [d] = await evaluate(tx, [{ source: { keyword: input.keyword, inboundTextId: i.id as string }, sendId: id!, contactId: contact.id as string,
      address: phone, channel: 'Twilio', now: tx.now, medium: 'Text' }]);
    await apply(tx, id!, d!);
    return sendRow(tx, id!);
  });
}

/**
 * Records the A2P 10DLC brand and campaign registration (marketing.configure; the doors ask a person to confirm). Each
 * status is one of Unregistered, Pending, Verified, Failed. Stores who confirmed it; the settings change is audited.
 */
export async function setRegistrationStatus(ctx: Ctx, input: { brand?: string; campaign?: string; brandId?: string; campaignId?: string }): Promise<Row> {
  need(ctx, 'marketing.configure', 'set text registration status');
  const patch: Row = {};
  for (const [k, field] of [['brand', 'BrandStatus'], ['campaign', 'CampaignStatus']] as const) {
    const v = input[k];
    if (v == null) continue;
    if (!(REG_STATUSES as readonly string[]).includes(v)) throw invalid(`The ${k} status must be one of ${REG_STATUSES.join(', ')}.`);
    patch[field] = v;
  }
  for (const [k, field] of [['brandId', 'BrandRegistrationId'], ['campaignId', 'CampaignRegistrationId']] as const) {
    const v = input[k];
    if (v == null) continue;
    if (typeof v !== 'string' || !v.trim() || v.trim().length > 100) throw invalid(`The ${k} must be the registration id Twilio shows (up to 100 characters).`);
    patch[field] = v.trim();
  }
  if (!Object.keys(patch).length) throw invalid('Give a brand or campaign status, or a registration id.');
  const s = await textSettingsRow(ctx);
  return update(ctx, 'TextSettings', s.Id as string, { ...patch, StatusConfirmedById: ctx.actor.userId }, { system: true });
}
