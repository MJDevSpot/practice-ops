/**
 * Journey sends: send_email (package 3.10) and send_text (package 4.8), registered with `registerStep` at module load.
 * Every send goes through the gate and the Send ledger; nothing here delivers.
 */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { noteCampaignActivity } from '../marketing/campaigns';
import { evaluate } from '../marketing/gate';
import { queueTexts } from '../marketing/sms-send';
import type { Ctx } from '../platform/context';
import { OpsError } from '../platform/errors';
import * as ledger from '../platform/ledger';
import { registerStep, type StepHandler } from './engine';
import type { Step } from './types';

const cap = (s: string, n = 1000) => (s.length > n ? s.slice(0, n) : s);

/**
 * #42 R5: exits are evaluated before the gate. A run that ended (a reply, meeting or deal exit, a person) after the tick
 * claimed it sends nothing: the step is Skipped with the reason and no Send is created. Null while the run is live.
 */
async function endedRun(ctx: Ctx, runId: string): Promise<Awaited<ReturnType<StepHandler>> | null> {
  const [r] = await rows<{ status: string; exit_reason: string | null }>(ctx.db, sql`select "status", "exit_reason" from "automation_run" where "id" = ${runId}`);
  if (!r || r.status === 'Active' || r.status === 'Waiting') return null;
  return { outcome: 'Skipped', detail: `The contact left the journey (${String(r.exit_reason ?? r.status)}) before this send, so nothing was sent.` };
}

/**
 * The send_email step for one run. Creates at most one Send per (run, entry, step) (DedupeKey `j:<run>:<entry>:<step>`) with
 * Origin Journey, gated with SendSource `{ automationRunId, stepId }`: a pass or a defer is Queued for `dispatchDue` to deliver,
 * a block is recorded as a Blocked Send and the step's outcome is Blocked with the reason (the run moves on). Contact subject only.
 * When the automation has a campaign, a queued Send notes the contact Targeted in it (dispatch notes Sent), as broadcasts do.
 * A replay returns the existing Send. Never delivers.
 */
export const sendEmailStep: StepHandler = async (ctx: Ctx, run: Row, step: Step, now: Date) => {
  if (run.SubjectType !== 'Contact' || typeof run.ContactId !== 'string' || !run.ContactId) {
    return { outcome: 'Failed', detail: `Step "${step.id}" sends email, which needs a contact; this run's subject is a ${String(run.SubjectType ?? 'record')}.` };
  }
  const emailId = step.config?.emailId;
  if (typeof emailId !== 'string' || !emailId) return { outcome: 'Failed', detail: `Step "${step.id}" has no email to send.` };
  const runId = String(run.Id);
  const dedupe = `j:${runId}:${String(run.EntryNumber ?? 1)}:${step.id}`;

  const existing = await sendByKey(ctx, dedupe);
  if (existing) return result(existing);
  const ended = await endedRun(ctx, runId);
  if (ended) return ended;

  const [contact] = await rows<{ email: string | null }>(ctx.db, sql`select "email" from "contact" where "id" = ${run.ContactId}`);
  const address = contact?.email?.trim() ?? '';
  if (!address) return { outcome: 'Blocked', detail: 'invalid_address: The contact has no email address.' };

  const [email] = await rows<Row>(ctx.db, sql`select "id", "class", "subscription_type_id", "current_version_id", "sending_domain_id" from "email" where "id" = ${emailId}`);
  const [domain] = await rows<{ id: string }>(ctx.db, sql`select "id" from "sending_domain" where "purpose" = 'Sending' and not "is_deleted"
    order by coalesce("is_default", false) desc, "created_date" limit 1`);
  const [d] = await evaluate(ctx, [{ source: { automationRunId: runId, stepId: step.id }, contactId: run.ContactId, address, channel: 'Ses', now }]);

  const base: Row = {
    ContactId: run.ContactId, ToAddress: address, Origin: 'Journey', AutomationRunId: runId, AutomationStepId: step.id, EmailId: emailId,
    EmailVersionId: email?.current_version_id ?? null, Class: email?.class === 'Operational' ? 'Operational' : 'Marketing', Channel: 'Ses',
    SubscriptionTypeId: email?.subscription_type_id ?? null, SendingDomainId: email?.sending_domain_id || (domain?.id ?? null), DedupeKey: dedupe,
  };
  const row: Row = d!.outcome === 'block'
    ? { ...base, Status: 'Blocked', BlockReason: d!.reason, BlockDetail: cap(d!.detail) }
    : d!.outcome === 'defer'
      ? { ...base, Status: 'Queued', ScheduledFor: d!.retryAt.toISOString(), DeferReason: d!.reason }
      : { ...base, Status: 'Queued', ScheduledFor: now.toISOString() };
  // The same send-creation path broadcasts and sequences use: insert-if-absent on DedupeKey.
  await ledger.upsert(ctx, 'Send', [row], ['DedupeKey']);
  const send = await sendByKey(ctx, dedupe);
  if (!send) throw new OpsError('INTERNAL', 'The journey send could not be recorded.');
  // As broadcasts do: a queued send to a contact makes them Targeted in the journey's campaign (dispatch moves them to Sent).
  if (send.status === 'Queued') {
    const [a] = await rows<{ c: string | null }>(ctx.db, sql`select a."campaign_id" as "c" from "automation_run" r
      join "automation" a on a."id" = r."automation_id" where r."id" = ${runId}`);
    if (a?.c) await noteCampaignActivity(ctx, { campaignId: a.c, contactIds: [run.ContactId], status: 'Targeted', source: 'Journey' });
  }
  return result(send);
};

async function sendByKey(ctx: Ctx, key: string): Promise<Row | undefined> {
  const [s] = await rows<Row>(ctx.db, sql`select "id", "status", "block_reason", "block_detail", "defer_reason",
    to_char("scheduled_for" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "at" from "send" where "dedupe_key" = ${key} limit 1`);
  return s;
}

function result(s: Row): Awaited<ReturnType<StepHandler>> {
  const sendId = s.id as string;
  if (s.status === 'Blocked') return { outcome: 'Blocked', sendId, detail: `${String(s.block_reason)}: ${String(s.block_detail ?? '')}` };
  const when = s.defer_reason ? ` (${String(s.defer_reason)}; scheduled for ${String(s.at)})` : '';
  return { outcome: 'Done', sendId, detail: `Email ${String(s.status).toLowerCase()}${when}.` };
}

/**
 * The send_text step for one run (config `{ templateId }`). Queues at most one text Send per (run, step) through `queueTexts`
 * with SendSource `{ automationRunId, stepId }` (runs are per entry, so this is per entry): the gate's Marketing text column
 * applies journey no-repeat per (automation, step, contact, entry) and quiet hours. A pass or a defer leaves the Send Queued
 * for `dispatchDue` and the step Done; a block (or a contact with no text number) makes the outcome Blocked with the reason,
 * and the run moves on. A replay returns the existing Send. Contact subject only. Never delivers.
 */
export const sendTextStep: StepHandler = async (ctx: Ctx, run: Row, step: Step) => {
  if (run.SubjectType !== 'Contact' || typeof run.ContactId !== 'string' || !run.ContactId) {
    return { outcome: 'Failed', detail: `Step "${step.id}" sends a text, which needs a contact; this run's subject is a ${String(run.SubjectType ?? 'record')}.` };
  }
  const templateId = step.config?.templateId;
  if (typeof templateId !== 'string' || !templateId) return { outcome: 'Failed', detail: `Step "${step.id}" has no text template to send.` };
  const runId = String(run.Id);
  const contactId = run.ContactId;
  // The key queueTexts gives a journey text Send.
  const dedupe = `text:j:${runId}:${step.id}:${contactId}`;

  const existing = await sendByKey(ctx, dedupe);
  if (existing) return textResult(existing);
  const ended = await endedRun(ctx, runId);
  if (ended) return ended;
  const out = await queueTexts(ctx, { source: { automationRunId: runId, stepId: step.id }, contactIds: [contactId] });
  const send = await sendByKey(ctx, dedupe);
  if (send) return textResult(send);
  const why = out.blocked.find((b) => b.contactId === contactId)?.reason ?? 'not_queued';
  const plain: Record<string, string> = { invalid_number: 'The contact has no text number.', contact_deleted: 'The contact was deleted.' };
  return { outcome: 'Blocked', detail: `${why}: ${plain[why] ?? 'The text was not queued.'}` };
};

function textResult(s: Row): Awaited<ReturnType<StepHandler>> {
  const sendId = s.id as string;
  if (s.status === 'Blocked' || s.status === 'Cancelled') {
    return { outcome: 'Blocked', sendId, detail: `${String(s.block_reason ?? 'cancelled')}: ${String(s.block_detail ?? '')}` };
  }
  const when = s.defer_reason ? ` (${String(s.defer_reason)}; scheduled for ${String(s.at)})` : '';
  return { outcome: 'Done', sendId, detail: `Text ${String(s.status).toLowerCase()}${when}.` };
}

registerStep('send_email', sendEmailStep);
registerStep('send_text', sendTextStep);
