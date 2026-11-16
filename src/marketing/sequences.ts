/**
 * Sequence engine (package 2.8). Enrolment (one live per contact and kind, paced, mailbox cap), the minute tick (email
 * steps become Sends through the gate, manual steps become Tasks for the owner), exits (reply, company reply, meeting,
 * deal, goal, unsubscribe, bounce), pause, restart and step A/B. Step content is read when a step fires, so an edit
 * reaches only people who get to that step later. Sequences never call a provider except through deliver().
 */
import { noteReplies } from './events';
import { createHash } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { linkActivity } from '../crm/activity';
import { rows, type Row } from '../db/client';
import { canSend, gmailChannel, mailboxConfigured, syncConnection } from '../integrations/mailbox';
import { deliver, type EmailChannel } from '../integrations/outbound';
import { emailChannel } from '../integrations/ses';
import { need, withTx, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { enqueue, register, schedule } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import type { PermissionKey, Scope } from '../platform/permissions';
import { audit, create, loadRaw, obj, registerWriteListener, update } from '../platform/records';
import { evaluate } from './gate';
import { mergeForRecipient } from './merge';
import { renderPlain } from './render';
import { compileSegment } from './segments';
import { queueTexts } from './sms-send';
import { textSettingsRow } from './sms-setup';
import type { AbVariant, BlockReason, GateDecision, GateTicket, SequenceKind, StepInput } from './types';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** A claimed enrolment is leased this long, so a concurrent tick skips it even after the claim's lock is released. */
const LEASE_MS = 10 * MIN;
/** A Send left in Sending this long had an unknown outcome: it becomes Unknown and is never resent. */
const STALE_SENDING_MS = 15 * MIN;
const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STEP_TYPES = ['AutoEmail', 'ManualEmail', 'Task', 'LinkedInTask', 'AutoText'] as const;
const SYS = { system: true } as const;
export const TICK_JOB = 'mkt.sequence.tick';
export const SIGNAL_JOB = 'mkt.sequence.signal';
export const REPLY_POLL_JOB = 'mkt.reply.poll';
export const DELIVER_JOB = 'mkt.sequence.deliver';
/** Reply check before a sales send: one small incremental sync of the mailbox per tick. */
const REPLY_SYNC = { maxItems: 50, budgetMs: 3_000 };

/** Block reasons that end the enrolment; any other block moves on to the next step. */
const EXIT_ON_BLOCK: Partial<Record<BlockReason, string>> = {
  unsubscribed_all: 'Unsubscribed', unsubscribed_topic: 'Unsubscribed', not_subscribed: 'Unsubscribed', suppressed_complaint: 'Unsubscribed',
  suppressed_manual: 'Unsubscribed', suppressed_hard_bounce: 'Bounced', suppressed_soft_bounce: 'Bounced', invalid_address: 'Bounced',
  contact_deleted: 'Manual',
};

const iso = (d: Date) => d.toISOString();
const ts = (d: Date) => sql`${iso(d)}::timestamptz`;
const ms = (v: unknown): number | null => (v == null ? null : new Date(v as string).getTime());
const inList = (xs: Iterable<string>): SQL => sql`(select jsonb_array_elements_text(${JSON.stringify([...new Set(xs)])}::jsonb))`;
const obj$ = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {});

// ── Permissions ──────────────────────────────────────────────────────────────────────────────────────

/** Marketing: edit to change, send (human) to activate, enrol or restart. Sales: marketing.salesSequences for all. */
function needFor(ctx: Ctx, kind: unknown, action: 'edit' | 'send'): void {
  if (kind === 'Sales') need(ctx, 'marketing.salesSequences', 'use sales sequences');
  else need(ctx, action === 'send' ? 'marketing.send' : 'marketing.edit', action === 'send' ? 'activate or enrol in marketing sequences' : 'edit marketing sequences');
}

async function loadSequence(ctx: Ctx, id: string): Promise<Row> {
  if (!ctx.actor.grants.has('marketing.view') && !ctx.actor.grants.has('marketing.salesSequences')) {
    need(ctx, 'marketing.view', 'view sequences');
  }
  const s = typeof id === 'string' && id ? await loadRaw(ctx, obj('Sequence'), id, { unscoped: true }) : null;
  if (!s) throw notFound('sequence', String(id));
  return s;
}

async function stepsOf(ctx: Ctx, sequenceId: string): Promise<Row[]> {
  return rows(ctx.db, sql`select * from "sequence_step" where "sequence_id" = ${sequenceId} and not "is_deleted" order by "step_number"`);
}
const activeSteps = (steps: Row[]) => steps.filter((s) => s.is_active !== false);

// ── Sequences and steps ──────────────────────────────────────────────────────────────────────────────

/** Creates a Draft sequence owned by the caller. Marketing needs marketing.edit; Sales needs marketing.salesSequences. */
export async function createSequence(ctx: Ctx, input: { name: string; kind: SequenceKind; subscriptionTypeId?: string }): Promise<Row> {
  if (input.kind !== 'Marketing' && input.kind !== 'Sales') throw invalid('A sequence is either Marketing or Sales.');
  needFor(ctx, input.kind, 'edit');
  const name = String(input.name ?? '').trim();
  if (!name) throw invalid('A sequence needs a name.');
  return create(ctx, 'Sequence', {
    Name: name, Kind: input.kind, Status: 'Draft', OwnerId: ctx.actor.userId,
    ...(input.subscriptionTypeId ? { SubscriptionTypeId: input.subscriptionTypeId } : {}),
  }, SYS);
}

/** An automatic text step (Phase 4): sends the Ready text template through the gate when the step is due. */
export interface TextStepInput { stepNumber: number; type: 'AutoText'; delayMinutes: number; textTemplateId: string; isActive?: boolean }

/** Refuses a text step unless texting is Enabled and the template exists and is Ready. */
async function checkTextStep(ctx: Ctx, templateId: unknown, label: string): Promise<void> {
  const settings = await textSettingsRow(ctx);
  if (settings.Enabled !== true) throw invalid('Texting is turned off, so a sequence cannot have a text step.', 'Turn texting on in text settings first.');
  if (typeof templateId !== 'string' || !templateId) throw invalid(`${label} needs a text template.`, 'Choose an approved (Ready) text template for the step.');
  const t = await loadRaw(ctx, obj('TextTemplate'), templateId, { unscoped: true });
  if (!t) throw notFound('text template', templateId);
  if (t.Status !== 'Ready') throw invalid(`The text template "${String(t.Name ?? templateId)}" is not approved (Ready).`, 'Mark the template Ready, then save the step.');
}

/**
 * Creates or replaces step `stepNumber`. Only while the sequence is Draft or Paused (VALIDATION "Pause the sequence to edit
 * it" otherwise). Steps are never deleted here: turn one off with isActive false. Content is read when the step fires.
 * An AutoText step needs texting Enabled and a Ready text template; it is allowed in Marketing and Sales sequences.
 */
export async function saveStep(ctx: Ctx, sequenceId: string, step: StepInput | TextStepInput): Promise<Row> {
  const seq = await loadSequence(ctx, sequenceId);
  needFor(ctx, seq.Kind, 'edit');
  if (seq.Status !== 'Draft' && seq.Status !== 'Paused') {
    throw invalid('Pause the sequence to edit it.', 'Steps can change only while the sequence is Draft or Paused; pause it, edit, then activate it again.');
  }
  const n = Number(step?.stepNumber);
  if (!Number.isInteger(n) || n < 1) throw invalid('A step number is a whole number from 1.');
  if (!STEP_TYPES.includes(step.type)) throw invalid(`A step type is one of ${STEP_TYPES.join(', ')}.`);
  const delay = Number(step.delayMinutes ?? 0);
  if (!Number.isInteger(delay) || delay < 0) throw invalid('A step delay is a whole number of minutes, 0 or more.');
  const text = step.type === 'AutoText';
  if (text) await checkTextStep(ctx, (step as TextStepInput).textTemplateId, `Step ${n}`);
  const mail = (text ? {} : step) as Partial<StepInput>;
  if (step.type === 'AutoEmail') {
    if (seq.Kind === 'Marketing') {
      if (!step.emailId) throw invalid('An automatic email step in a marketing sequence needs an email.', 'Choose a marketing email for the step.');
      const email = await loadRaw(ctx, obj('Email'), step.emailId, { unscoped: true });
      if (!email) throw notFound('email', step.emailId);
      if (email.Class !== 'Marketing') throw invalid('A marketing sequence can only send marketing emails.', 'Choose an email whose class is Marketing.');
    } else if (!String(step.body ?? '').trim()) {
      throw invalid('An automatic email step in a sales sequence needs a body.', 'Write the email text (Liquid merge fields are allowed).');
    }
  }
  const variants = mail.variants?.length ? checkVariants(mail.variants) : null;
  return withTx(ctx, async (tx) => {
    const values: Row = {
      Type: step.type, DelayMinutes: delay, EmailId: mail.emailId ?? null, Subject: mail.subject ?? null, Body: mail.body ?? null,
      TaskTitle: mail.taskTitle ?? null, Variants: variants, IsActive: step.isActive ?? true,
      TextTemplateId: text ? (step as TextStepInput).textTemplateId : null,
    };
    const [existing] = await rows<{ id: string }>(tx.db, sql`
      select "id" from "sequence_step" where "sequence_id" = ${sequenceId} and "step_number" = ${n} and not "is_deleted" limit 1`);
    if (existing) return update(tx, 'SequenceStep', existing.id, values, SYS);
    return create(tx, 'SequenceStep', { Name: `${seq.Name} · step ${n}`, SequenceId: sequenceId, StepNumber: n, ...values }, SYS);
  });
}

function checkVariants(vs: AbVariant[]): AbVariant[] {
  if (!Array.isArray(vs) || vs.length < 2) throw invalid('An A/B step needs at least two variants.');
  const keys = new Set<string>();
  for (const v of vs) {
    const key = String(v?.key ?? '').trim();
    if (!key || keys.has(key)) throw invalid('Each variant needs its own key, such as A and B.');
    keys.add(key);
    const weight = (v as { weight?: unknown }).weight;
    if (weight !== undefined && !(typeof weight === 'number' && weight > 0)) throw invalid(`Variant ${key} needs a positive weight.`);
  }
  return vs;
}

/**
 * The variant for (enrolment, step): a SHA-256 of `enrollmentId:step` placed against the variants' weights (default 1 each).
 * Deterministic: the same enrolment and step always get the same key. Null when the step has no variants.
 */
export function assignVariant(enrollmentId: string, stepNumber: number, variants: AbVariant[] | null | undefined): string | null {
  if (!Array.isArray(variants) || variants.length === 0) return null;
  const weights = variants.map((v) => { const w = Number((v as { weight?: unknown }).weight ?? 1); return Number.isFinite(w) && w > 0 ? w : 1; });
  const total = weights.reduce((a, b) => a + b, 0);
  const point = (parseInt(createHash('sha256').update(`${enrollmentId}:${stepNumber}`).digest('hex').slice(0, 12), 16) / 2 ** 48) * total;
  let acc = 0;
  for (let i = 0; i < variants.length; i++) {
    acc += weights[i]!;
    if (point < acc) return String(variants[i]!.key);
  }
  return String(variants.at(-1)!.key);
}

/**
 * Draft or Paused → Active. Marketing needs marketing.send (human); every automatic email step must be complete, and every
 * text step needs texting Enabled and a Ready template.
 */
export async function activateSequence(ctx: Ctx, id: string): Promise<Row> {
  const seq = await loadSequence(ctx, id);
  needFor(ctx, seq.Kind, 'send');
  if (seq.Status === 'Active') return seq;
  if (seq.Status === 'Archived') throw invalid('This sequence is archived and cannot be activated.');
  const steps = activeSteps(await stepsOf(ctx, id));
  if (!steps.length) throw invalid('A sequence needs at least one active step before it can be activated.', 'Add a step with saveStep.');
  for (const s of steps) {
    if (s.type === 'AutoText') await checkTextStep(ctx, s.text_template_id, `Step ${s.step_number}`);
    if (s.type !== 'AutoEmail') continue;
    if (seq.Kind === 'Marketing' && !s.email_id) throw invalid(`Step ${s.step_number} has no email.`, 'Choose a marketing email for the step.');
    if (seq.Kind === 'Sales' && !String(s.body ?? '').trim()) throw invalid(`Step ${s.step_number} has no text.`, 'Write the email text for the step.');
  }
  return update(ctx, 'Sequence', id, { Status: 'Active' }, { ...SYS, action: 'Activate' });
}

/** Active → Paused (one audit event, action Pause). Enrolments keep their place and wait. */
export async function pauseSequence(ctx: Ctx, id: string): Promise<Row> {
  const seq = await loadSequence(ctx, id);
  needFor(ctx, seq.Kind, 'edit');
  if (seq.Status !== 'Active') return seq;
  return update(ctx, 'Sequence', id, { Status: 'Paused' }, { ...SYS, action: 'Pause' });
}

// ── Enrolment ────────────────────────────────────────────────────────────────────────────────────────

/** The caller's own Connected mailbox: the one named, else their first that can send. NOT_FOUND for anyone else's. */
async function ownMailbox(ctx: Ctx, mailboxConnectionId?: string): Promise<Row> {
  const found = await rows<Row>(ctx.db, sql`
    select "id", "status", "granted_scopes", "email_address" from "mailbox_connection"
    where "user_id" = ${ctx.actor.userId} and not "is_deleted" ${mailboxConnectionId ? sql`and "id" = ${mailboxConnectionId}` : sql`and "status" = 'Connected'`}
    order by "created_date"`);
  const pick = found.find((m) => canSend({ Status: m.status, GrantedScopes: m.granted_scopes })) ?? found[0];
  if (!pick) {
    if (mailboxConnectionId) throw notFound('mailbox', mailboxConnectionId);
    throw new OpsError('VALIDATION', 'You have no connected mailbox to send this sales sequence from.', 'Connect your Google mailbox with send access in Settings.');
  }
  if (!canSend({ Status: pick.status, GrantedScopes: pick.granted_scopes })) {
    throw new OpsError('VALIDATION', `The mailbox ${pick.email_address} cannot send email.`, 'Reconnect it in Settings and allow sending email.');
  }
  return pick;
}

/**
 * Times already taken on a mailbox around now: Sent in the last 24 hours, Queued sends, and live sales enrolments whose
 * next step is an automatic email (their send is scheduled even though its Send row does not exist yet).
 */
async function mailboxLoad(ctx: Ctx, mailboxId: string, now: Date): Promise<number[]> {
  const sends = await rows<{ at: string }>(ctx.db, sql`
    select coalesce("sent_at", "scheduled_for", "created_date") as "at" from "send" where "mailbox_connection_id" = ${mailboxId}
      and (("status" = 'Sent' and "sent_at" > ${ts(new Date(now.getTime() - DAY))}) or "status" in ('Queued', 'Sending'))`);
  const pending = await rows<{ at: string }>(ctx.db, sql`
    select e."next_step_at" as "at" from "enrollment" e
    join "sequence_step" s on s."sequence_id" = e."sequence_id" and s."step_number" = e."step_number" and not s."is_deleted"
    where e."mailbox_connection_id" = ${mailboxId} and e."status" = 'Active' and e."next_step_at" is not null and s."type" = 'AutoEmail'
      and not exists (select 1 from "send" x where x."enrollment_id" = e."id" and x."step_number" = e."step_number" and x."status" in ('Queued', 'Sending'))`);
  return [...sends, ...pending].map((r) => ms(r.at)!).filter((t) => t != null);
}

/** The first time at or after `t` where fewer than `cap` taken times fall within 24 hours either side. */
function nextFree(taken: number[], t: number, cap: number): number {
  for (let guard = 0; guard < 10_000; guard++) {
    const near = taken.filter((x) => x > t - DAY && x < t + DAY);
    if (near.length < cap) return t;
    t = Math.max(t + 1, Math.min(...near) + DAY);
  }
  return t;
}

/**
 * Enrols contacts: one Active or Paused enrolment per contact per kind (amendment 1), else skipped `already_in_sequence`.
 * Kind is copied from the sequence; a sequence with a text step also enrols contacts with a text number and no email.
 * Sales: the caller's own mailbox; first sends staggered by PaceMinutes and pushed past the rolling 24-hour MailboxDailyCap, counting sends already scheduled. Variants are assigned per step at enrolment.
 */
export async function enroll(ctx: Ctx, input: { sequenceId: string; contactIds: string[]; mailboxConnectionId?: string; now?: Date }): Promise<{ enrolled: number; skipped: { contactId: string; reason: BlockReason }[] }> {
  const seq = await loadSequence(ctx, input.sequenceId);
  needFor(ctx, seq.Kind, 'send');
  if (seq.Status === 'Archived') throw invalid('This sequence is archived; nobody can be enrolled in it.');
  const now = input.now ?? ctx.now;
  const steps = activeSteps(await stepsOf(ctx, input.sequenceId));
  const first = steps[0];
  if (!first) throw invalid('This sequence has no active steps yet.', 'Add a step before enrolling contacts.');
  const kind = seq.Kind as SequenceKind;
  const mailbox = kind === 'Sales' ? await ownMailbox(ctx, input.mailboxConnectionId) : null;
  const contactIds = [...new Set((input.contactIds ?? []).filter((c) => typeof c === 'string' && c))];
  const skipped: { contactId: string; reason: BlockReason }[] = [];
  if (!contactIds.length) return { enrolled: 0, skipped };

  return withTx(ctx, async (tx) => {
    const found = new Map((await rows<{ id: string; email: string | null; text_number: string | null; is_deleted: boolean }>(tx.db, sql`
      select "id", "email", "text_number", "is_deleted" from "contact" where "id" in ${inList(contactIds)}`)).map((c) => [c.id, c]));
    const texts = steps.some((s) => s.type === 'AutoText');
    const pace = kind === 'Sales' ? Math.max(0, Number(seq.PaceMinutes ?? 5)) * MIN : 0;
    const cap = Math.max(1, Number(seq.MailboxDailyCap ?? 50));
    const taken = mailbox && first.type === 'AutoEmail' ? await mailboxLoad(tx, mailbox.id as string, now) : null;
    const base = now.getTime() + Number(first.delay_minutes ?? 0) * MIN;
    const withVariants = steps.filter((s) => Array.isArray(s.variants) && (s.variants as unknown[]).length);
    let enrolled = 0;
    for (const contactId of contactIds) {
      const c = found.get(contactId);
      if (!c || c.is_deleted) { skipped.push({ contactId, reason: 'contact_deleted' }); continue; }
      // A sequence with text steps also takes a contact who has only a text number.
      if ((!c.email || !ADDRESS.test(c.email)) && !(texts && c.text_number)) { skipped.push({ contactId, reason: 'invalid_address' }); continue; }
      let at = base + enrolled * pace;
      if (taken) { at = nextFree(taken, at, cap); }
      const [id] = await ledger.upsert(tx, 'Enrollment', [{
        SequenceId: seq.Id, ContactId: contactId, Kind: kind, Status: 'Active', StepNumber: first.step_number, NextStepAt: new Date(at).toISOString(),
        MailboxConnectionId: mailbox?.id ?? null, EnrolledById: ctx.actor.userId, EnrolledAt: iso(now),
      }], ['ContactId', 'Kind'], [], { partial: true });
      if (!id) { skipped.push({ contactId, reason: 'already_in_sequence' }); continue; }
      if (taken) taken.push(at);
      if (withVariants.length) {
        const v: Record<string, unknown> = {};
        for (const s of withVariants) v[String(s.step_number)] = assignVariant(id, s.step_number as number, s.variants as AbVariant[]);
        await ledger.update(tx, 'Enrollment', [id], { Variants: v });
      }
      enrolled++;
    }
    return { enrolled, skipped };
  });
}

// ── Person actions on enrolments (one audit event on the Sequence each) ─────────────────────────────

async function loadEnrollments(ctx: Ctx, ids: string[]): Promise<Row[]> {
  const list = [...new Set((ids ?? []).filter((x) => typeof x === 'string' && x))];
  if (!list.length) return [];
  return rows(ctx.db, sql`select e.*, q."name" as "seq_name", q."kind" as "seq_kind", q."is_deleted" as "seq_deleted"
    from "enrollment" e join "sequence" q on q."id" = e."sequence_id" where e."id" in ${inList(list)}`);
}

async function auditOnSequences(ctx: Ctx, action: string, changed: Row[], extra: Row = {}): Promise<void> {
  const bySeq = new Map<string, Row[]>();
  for (const e of changed) bySeq.set(e.sequence_id as string, [...(bySeq.get(e.sequence_id as string) ?? []), e]);
  for (const [seqId, es] of bySeq) {
    await audit(ctx, action, obj('Sequence'), seqId, (es[0]!.seq_name as string) ?? null, null, { EnrollmentIds: es.map((e) => e.id), Count: es.length, ...extra });
  }
}

/** Pauses Active enrolments; returns how many changed. */
export async function pauseEnrollment(ctx: Ctx, enrollmentIds: string[]): Promise<number> {
  const es = await loadEnrollments(ctx, enrollmentIds);
  for (const k of new Set(es.map((e) => e.seq_kind))) needFor(ctx, k, 'edit');
  const live = es.filter((e) => e.status === 'Active');
  if (!live.length) return 0;
  return withTx(ctx, async (tx) => {
    await ledger.update(tx, 'Enrollment', live.map((e) => e.id as string), { Status: 'Paused' });
    await auditOnSequences(tx, 'PauseEnrollment', live);
    return live.length;
  });
}

/**
 * Puts enrolments back to Active at `stepNumber` (or the next active step after it), due now, and records
 * Variants.allowRepeatFrom so the gate lets those steps repeat. An enrolment whose contact is now live in another
 * sequence of the same kind is left alone. Returns how many changed.
 */
export async function restartFromStep(ctx: Ctx, enrollmentIds: string[], stepNumber: number): Promise<number> {
  const n = Number(stepNumber);
  if (!Number.isInteger(n) || n < 1) throw invalid('Restart from a step number of 1 or more.');
  const es = (await loadEnrollments(ctx, enrollmentIds)).filter((e) => e.seq_deleted === false);
  for (const k of new Set(es.map((e) => e.seq_kind))) needFor(ctx, k, 'send');
  if (!es.length) return 0;
  return withTx(ctx, async (tx) => {
    const changed: Row[] = [];
    const stepsBySeq = new Map<string, Row[]>();
    for (const e of es) {
      const seqId = e.sequence_id as string;
      if (!stepsBySeq.has(seqId)) stepsBySeq.set(seqId, activeSteps(await stepsOf(tx, seqId)));
      const target = stepsBySeq.get(seqId)!.find((s) => (s.step_number as number) >= n);
      if (!target) continue;
      if (e.status !== 'Active' && e.status !== 'Paused') {
        const [other] = await rows(tx.db, sql`select 1 from "enrollment" where "contact_id" = ${e.contact_id} and "kind" = ${e.kind}
          and "status" in ('Active', 'Paused') and "id" <> ${e.id} limit 1`);
        if (other) continue;
      }
      const v = obj$(e.variants);
      v.allowRepeatFrom = target.step_number;
      v.restarts = Number(v.restarts ?? 0) + 1;
      await ledger.update(tx, 'Enrollment', [e.id as string], {
        Status: 'Active', StepNumber: target.step_number, NextStepAt: iso(tx.now), Variants: v, ExitReason: null, ExitedAt: null,
      });
      changed.push(e);
    }
    if (changed.length) await auditOnSequences(tx, 'RestartEnrollment', changed, { FromStep: n });
    return changed.length;
  });
}

/** Ends one enrolment with ExitReason Manual; the reason given is kept in the audit event on the sequence. */
export async function exitEnrollment(ctx: Ctx, enrollmentId: string, reason: string): Promise<void> {
  const [e] = await loadEnrollments(ctx, [enrollmentId]);
  if (!e) throw notFound('enrolment', enrollmentId);
  needFor(ctx, e.seq_kind, 'edit');
  if (e.status !== 'Active' && e.status !== 'Paused') return;
  await withTx(ctx, async (tx) => {
    await ledger.update(tx, 'Enrollment', [e.id as string], { Status: 'Exited', ExitReason: 'Manual', ExitedAt: iso(tx.now), NextStepAt: null });
    await auditOnSequences(tx, 'ExitEnrollment', [e], { Reason: String(reason ?? '').slice(0, 500) });
  });
}

// ── Shared helpers for the tick and the exits ────────────────────────────────────────────────────────

/** A context acting as `userId` with their stored grants (the mailbox owner for Gmail sends and syncs). */
async function actAs(ctx: Ctx, userId: string): Promise<Ctx | null> {
  const [u] = await rows<Row>(ctx.db, sql`select "id", "name", "email", "time_zone" from "app_user" where "id" = ${userId} and "is_active" and not "is_deleted"`);
  if (!u) return null;
  const grants = await rows<{ permission: string; scope: Scope | null }>(ctx.db, sql`
    select "permission", "scope" from "permission_grant" where "user_id" = ${userId} and not "is_deleted"`);
  return {
    ...ctx,
    actor: { userId, name: String(u.name ?? ''), email: String(u.email ?? ''), timeZone: String(u.time_zone ?? ctx.actor.timeZone ?? 'UTC'),
      grants: new Map(grants.map((g) => [g.permission as PermissionKey, g.scope ?? 'All'])) },
  };
}

async function exitRows(ctx: Ctx, ids: string[], reason: string, at: Date): Promise<number> {
  if (!ids.length) return 0;
  return ledger.update(ctx, 'Enrollment', ids, { Status: 'Exited', ExitReason: reason, ExitedAt: iso(at), NextStepAt: null });
}

/** An open Task for `ownerId` linked to the contact; idempotent on `key` (kept in ImportKey). */
async function createTask(ctx: Ctx, input: { ownerId: string; contactId: string; title: string; body: string | null; key: string; at: Date }): Promise<boolean> {
  const [hit] = await rows(ctx.db, sql`select 1 from "activity" where "import_key" = ${input.key} and not "is_deleted" limit 1`);
  if (hit) return false;
  const a = await create(ctx, 'Activity', {
    Name: input.title.slice(0, 250) || 'Sequence task', Type: 'Task', Status: 'Open', DueDate: iso(input.at).slice(0, 10),
    Body: input.body, OwnerId: input.ownerId, ImportKey: input.key,
  }, SYS);
  await linkActivity(ctx, { activity: a.Id as string, links: [{ type: 'Contact', id: input.contactId }] }, { system: true });
  return true;
}

/** Exits enrolments for a reply: Replied, a follow-up task for the owner, RepliedAt on the last send, and the company rule. */
async function exitForReply(ctx: Ctx, live: Row[], at: Date): Promise<number> {
  if (!live.length) return 0;
  const ids = live.map((e) => e.id as string);
  let exited = await exitRows(ctx, ids, 'Replied', at);
  const seqs = new Map((await rows<Row>(ctx.db, sql`select "id", "name", "owner_id", "end_for_company_on_reply" from "sequence"
    where "id" in ${inList(live.map((e) => e.sequence_id as string))}`)).map((s) => [s.id as string, s]));
  const contacts = new Map((await rows<Row>(ctx.db, sql`select "id", "name", "account_id" from "contact"
    where "id" in ${inList(live.map((e) => e.contact_id as string))}`)).map((c) => [c.id as string, c]));
  for (const e of live) {
    const s = seqs.get(e.sequence_id as string);
    const c = contacts.get(e.contact_id as string);
    const [last] = await rows<{ id: string }>(ctx.db, sql`select "id" from "send" where "enrollment_id" = ${e.id} and "status" = 'Sent'
      order by "sent_at" desc nulls last limit 1`);
    if (last) await ledger.update(ctx, 'Send', [last.id], { RepliedAt: iso(at) });
    if (s?.owner_id) {
      await createTask(ctx, {
        ownerId: s.owner_id as string, contactId: e.contact_id as string, key: `seq-reply:${e.id}`, at,
        title: `Reply from ${c?.name ?? 'a contact'}: follow up`,
        body: `${c?.name ?? 'The contact'} replied to the sequence "${s.name}". Read the reply on their timeline and follow up.`,
      });
    }
    if (s?.end_for_company_on_reply === true && c?.account_id) {
      const peers = await rows<{ id: string }>(ctx.db, sql`select e."id" from "enrollment" e join "contact" c on c."id" = e."contact_id"
        where e."sequence_id" = ${s.id} and e."status" in ('Active', 'Paused') and c."account_id" = ${c.account_id} and e."id" not in ${inList(ids)}`);
      exited += await exitRows(ctx, peers.map((p) => p.id), 'CompanyReplied', at);
    }
  }
  return exited;
}

/** Inbound email on the enrolment's thread, or from the contact, since it enrolled. */
async function hasReply(ctx: Ctx, e: Row): Promise<boolean> {
  const [hit] = await rows(ctx.db, sql`
    select 1 from "activity" a where not a."is_deleted" and a."type" = 'Email' and a."direction" = 'Inbound'
      and coalesce(a."start_at", a."created_date") >= ${e.enrolled_at}::timestamptz
      and (${e.thread_id ? sql`a."external_thread_id" = ${e.thread_id} or` : sql``}
        exists (select 1 from "activity_link" l where l."activity_id" = a."id" and l."target_type" = 'Contact' and l."target_id" = ${e.contact_id} and not l."is_deleted")
        or lower(a."from_address") = (select lower("email") from "contact" where "id" = ${e.contact_id}))
    limit 1`);
  return !!hit;
}

/** One small incremental sync of a mailbox as its owner; failures are logged and never stop the tick. */
async function syncMailbox(ctx: Ctx, mailboxId: string): Promise<void> {
  if (!mailboxConfigured()) return;
  const [m] = await rows<{ user_id: string }>(ctx.db, sql`select "user_id" from "mailbox_connection" where "id" = ${mailboxId} and "status" = 'Connected' and not "is_deleted"`);
  if (!m) return;
  const uctx = await actAs(ctx, m.user_id);
  if (!uctx || !uctx.actor.grants.has('crm.connectMailbox')) return;
  try {
    await syncConnection(uctx, mailboxId, { now: ctx.now, ...REPLY_SYNC });
  } catch (e) {
    console.error(`[sequences ${ctx.requestId}] mailbox sync before send failed`, e instanceof Error ? e.message : e);
  }
}

// ── The tick ────────────────────────────────────────────────────────────────────────────────────────

interface TickState { now: Date; synced: Set<string>; steps: Map<string, Row[]>; result: { advanced: number; tasks: number; exited: number } }

/**
 * Claims due Active enrolments in Active sequences (FOR UPDATE SKIP LOCKED, then leased), exits those matching the
 * sequence Goal, and runs each one's current step: AutoEmail → a Send (Origin Sequence, DedupeKey e:<enrolment>:<step>)
 * through the gate, merged and delivered (Sales checks for replies first and follows up on the same thread); ManualEmail,
 * Task and LinkedInTask → an open Task for the sequence owner. After the last step the enrolment is Completed.
 */
export async function tickSequences(ctx: Ctx, opts?: { now?: Date; limit?: number }): Promise<{ advanced: number; tasks: number; exited: number }> {
  const now = opts?.now ?? ctx.now;
  const tctx: Ctx = { ...ctx, now };
  const limit = Math.max(1, Math.min(opts?.limit ?? 200, 1000));
  const claimed = await withTx(tctx, async (tx) => {
    const due = await rows<Row>(tx.db, sql`
      select e."id" from "enrollment" e join "sequence" q on q."id" = e."sequence_id"
      where e."status" = 'Active' and q."status" = 'Active' and not q."is_deleted" and e."next_step_at" <= ${ts(now)}
      order by e."next_step_at", e."id" limit ${limit} for update of e skip locked`);
    const ids = due.map((r) => r.id as string);
    if (ids.length) await ledger.update(tx, 'Enrollment', ids, { NextStepAt: iso(new Date(now.getTime() + LEASE_MS)) });
    return ids;
  });
  const state: TickState = { now, synced: new Set(), steps: new Map(), result: { advanced: 0, tasks: 0, exited: 0 } };
  if (!claimed.length) return state.result;

  const es = await rows<Row>(tctx.db, sql`select e.*, q."name" as "seq_name", q."kind" as "seq_kind", q."owner_id" as "seq_owner",
      q."goal" as "seq_goal", q."subscription_type_id" as "seq_type_id"
    from "enrollment" e join "sequence" q on q."id" = e."sequence_id" where e."id" in ${inList(claimed)} order by e."next_step_at", e."id"`);
  const goalHits = await goalMatches(tctx, es);
  for (const e of es) {
    try {
      if (goalHits.has(e.id as string)) {
        state.result.exited += await exitRows(tctx, [e.id as string], 'Goal', now);
        continue;
      }
      await runStep(tctx, e, state);
    } catch (err) {
      // The lease runs out and the enrolment is tried again on a later tick.
      console.error(`[sequences ${ctx.requestId}] enrolment ${String(e.id)} failed`, err instanceof Error ? err.message : err);
    }
  }
  return state.result;
}

/** Enrolments whose contact matches their sequence's Goal rule tree. A goal that no longer validates is ignored. */
async function goalMatches(ctx: Ctx, es: Row[]): Promise<Set<string>> {
  const hits = new Set<string>();
  const bySeq = new Map<string, Row[]>();
  for (const e of es) if (e.seq_goal && typeof e.seq_goal === 'object') bySeq.set(e.sequence_id as string, [...(bySeq.get(e.sequence_id as string) ?? []), e]);
  for (const [seqId, list] of bySeq) {
    let q: SQL;
    try {
      q = compileSegment(ctx, list[0]!.seq_goal as never);
    } catch (err) {
      console.error(`[sequences ${ctx.requestId}] goal of ${seqId} is invalid`, err instanceof Error ? err.message : err);
      continue;
    }
    const found = await rows<{ id: string }>(ctx.db, sql`select "id" from (${q}) g where "id" in ${inList(list.map((e) => e.contact_id as string))}`);
    const ok = new Set(found.map((r) => r.id));
    for (const e of list) if (ok.has(e.contact_id as string)) hits.add(e.id as string);
  }
  return hits;
}

async function stepsCached(ctx: Ctx, state: TickState, seqId: string): Promise<Row[]> {
  if (!state.steps.has(seqId)) state.steps.set(seqId, activeSteps(await stepsOf(ctx, seqId)));
  return state.steps.get(seqId)!;
}

/** Moves past `step`: to the next active step after its delay, or Completed. */
async function advance(ctx: Ctx, state: TickState, e: Row, step: Row, extra: Row = {}, from?: Date): Promise<void> {
  const steps = await stepsCached(ctx, state, e.sequence_id as string);
  const next = steps.find((s) => (s.step_number as number) > (step.step_number as number));
  const base = Math.max(state.now.getTime(), from?.getTime() ?? 0);
  await ledger.update(ctx, 'Enrollment', [e.id as string], next
    ? { StepNumber: next.step_number, NextStepAt: iso(new Date(base + Number(next.delay_minutes ?? 0) * MIN)), ...extra }
    : { Status: 'Completed', ExitReason: 'Completed', ExitedAt: iso(state.now), NextStepAt: null, ...extra });
  state.result.advanced++;
}

async function runStep(ctx: Ctx, e: Row, state: TickState): Promise<void> {
  const steps = await stepsCached(ctx, state, e.sequence_id as string);
  const step = steps.find((s) => (s.step_number as number) >= (e.step_number as number));
  if (!step) {
    await ledger.update(ctx, 'Enrollment', [e.id as string], { Status: 'Completed', ExitReason: 'Completed', ExitedAt: iso(state.now), NextStepAt: null });
    return;
  }
  const contact = await loadRaw(ctx, obj('Contact'), e.contact_id as string, { unscoped: true, deleted: true });
  if (!contact || contact.IsDeleted === true) {
    state.result.exited += await exitRows(ctx, [e.id as string], 'Manual', state.now);
    return;
  }
  if (step.type === 'AutoEmail') return sendStep(ctx, e, step, contact, state);
  if (step.type === 'AutoText') return textStep(ctx, e, step, state);
  await taskStep(ctx, e, step, contact, state);
}

/** Liquid-merged subject and text for a contact, through the same merge as email (falls back to the raw text). */
async function mergeText(ctx: Ctx, e: Row, contact: Row, sender: Row | null, subject: string, text: string, key: string): Promise<{ subject: string; text: string }> {
  try {
    if (!sender) throw new Error('no sender');
    const to = typeof contact.Email === 'string' && ADDRESS.test(contact.Email) ? contact.Email : 'nobody@invalid.invalid';
    const m = await mergeForRecipient(ctx, {
      version: { Subject: subject, Text: text }, contact, sender,
      send: { Id: key, ToAddress: to, Class: 'Operational', Channel: e.mailbox_connection_id ? 'Gmail' : 'Ses', MailboxConnectionId: e.mailbox_connection_id ?? null },
    });
    return { subject: m.subject, text: m.text };
  } catch {
    return { subject, text };
  }
}

async function taskStep(ctx: Ctx, e: Row, step: Row, contact: Row, state: TickState): Promise<void> {
  const owner = (e.seq_owner as string) || ctx.actor.userId;
  const sender = await loadRaw(ctx, obj('User'), owner, { unscoped: true });
  const name = String(contact.Name ?? contact.Email ?? 'the contact');
  const defaults: Record<string, string> = { ManualEmail: `Email ${name}`, LinkedInTask: `Connect with ${name} on LinkedIn`, Task: `Follow up with ${name}` };
  const restarts = Number(obj$(e.variants).restarts ?? 0);
  const key = `seq:${e.id}:${step.step_number}${restarts ? `:r${restarts}` : ''}`;
  const rawText = [step.type === 'ManualEmail' && step.subject ? `Subject: ${step.subject}` : '', String(step.body ?? '')].filter(Boolean).join('\n\n');
  const merged = await mergeText(ctx, e, contact, sender, String(step.task_title || defaults[step.type as string] || 'Sequence task'), rawText, `tsk_${e.id}_${step.step_number}`);
  const body = `${merged.text}${merged.text ? '\n\n' : ''}From the sequence "${e.seq_name}", step ${step.step_number}.`;
  if (await createTask(ctx, { ownerId: owner, contactId: e.contact_id as string, title: merged.subject, body, key, at: state.now })) state.result.tasks++;
  await advance(ctx, state, e, step);
}

/**
 * An AutoText step: one text Send through queueTexts (gate first pass; dispatch delivers it). Queued, deferred or Blocked,
 * the enrolment moves on to the next step (a blocked text never ends the enrolment); the next step's delay counts from when
 * the text is due. A contact with no text number gets no Send: the reason is kept in Variants.textBlocks.
 */
async function textStep(ctx: Ctx, e: Row, step: Row, state: TickState): Promise<void> {
  const r = await queueTexts(ctx, { source: { enrollmentId: e.id as string, stepNumber: step.step_number as number }, contactIds: [e.contact_id as string] });
  const v = obj$(e.variants);
  const [send] = await rows<Row>(ctx.db, sql`select "status", "scheduled_for" from "send"
    where "dedupe_key" = ${`text:e:${String(e.id)}:${String(step.step_number)}:${String(e.contact_id)}`} limit 1`);
  if (!send) v.textBlocks = { ...obj$(v.textBlocks), [String(step.step_number)]: r.blocked[0]?.reason ?? 'invalid_number' };
  const due = send?.status === 'Queued' && send.scheduled_for ? new Date(send.scheduled_for as string) : undefined;
  await advance(ctx, state, e, step, send ? {} : { Variants: v }, due);
}

async function defaultDomainId(ctx: Ctx): Promise<string | null> {
  const [d] = await rows<{ id: string }>(ctx.db, sql`select "id" from "sending_domain" where "purpose" = 'Sending' and "is_default" and not "is_deleted"
    order by ("status" = 'Verified') desc, "created_date" limit 1`);
  return d?.id ?? null;
}

const pascal = (r: Row): Row => {
  const out: Row = {};
  for (const [k, v] of Object.entries(r)) out[k.replace(/(^|_)([a-z])/g, (_m, _u, c: string) => c.toUpperCase())] = v;
  return out;
};

async function sendStep(ctx: Ctx, e: Row, step: Row, contact: Row, state: TickState): Promise<void> {
  const now = state.now;
  const sales = e.kind === 'Sales';
  const mailboxId = (e.mailbox_connection_id as string | null) ?? null;
  const v = obj$(e.variants);
  const stepKey = String(step.step_number);

  // Replies first: a sales send never goes out after the contact has answered.
  if (sales && mailboxId) {
    if (!state.synced.has(mailboxId)) { state.synced.add(mailboxId); await syncMailbox(ctx, mailboxId); }
    if (await hasReply(ctx, e)) {
      state.result.exited += await exitForReply(ctx, [e], now);
      return;
    }
  }
  const address = typeof contact.Email === 'string' ? contact.Email.trim() : '';
  if (!ADDRESS.test(address)) {
    state.result.exited += await exitRows(ctx, [e.id as string], 'Bounced', now);
    return;
  }

  const variants = Array.isArray(step.variants) ? (step.variants as AbVariant[]) : [];
  const variantKey = variants.length ? ((v[stepKey] as string | undefined) ?? assignVariant(e.id as string, step.step_number as number, variants)) : null;
  const variant = variantKey ? variants.find((x) => String(x.key) === variantKey) ?? null : null;
  const email = !sales && step.email_id ? await loadRaw(ctx, obj('Email'), step.email_id as string, { unscoped: true }) : null;
  const restarts = Number(v.restarts ?? 0);
  const dedupe = `e:${e.id}:${step.step_number}${restarts ? `:r${restarts}` : ''}`;

  await ledger.upsert(ctx, 'Send', [{
    ContactId: e.contact_id, ToAddress: address, Origin: 'Sequence', EnrollmentId: e.id, StepNumber: step.step_number,
    EmailId: email?.Id ?? null, EmailVersionId: variant?.emailVersionId ?? email?.CurrentVersionId ?? null, Variant: variantKey,
    Class: 'Marketing', Channel: sales ? 'Gmail' : 'Ses', SubscriptionTypeId: (email?.SubscriptionTypeId as string | undefined) ?? e.seq_type_id ?? null,
    SendingDomainId: sales ? null : await defaultDomainId(ctx), MailboxConnectionId: sales ? mailboxId : null, Status: 'Queued', ScheduledFor: iso(now),
    ThreadId: sales ? e.thread_id ?? null : null, DedupeKey: dedupe,
  }], ['DedupeKey']);
  const [send] = await rows<Row>(ctx.db, sql`select * from "send" where "dedupe_key" = ${dedupe} limit 1`);
  if (!send) throw new OpsError('INTERNAL', 'The sequence send could not be recorded.');
  if (variantKey && v[stepKey] !== variantKey) v[stepKey] = variantKey;

  // At most once: a send that reached Sending is never sent again. Past 15 minutes it becomes Unknown (2.W reconciles it by
  // send_id) and the enrolment moves on; before that, a delivery may still be in flight, so it is left alone.
  if (send.status === 'Sending') {
    const staleAt = (ms(send.sending_at) ?? 0) + STALE_SENDING_MS;
    if (now.getTime() < staleAt) {
      await ledger.update(ctx, 'Enrollment', [e.id as string], { NextStepAt: iso(new Date(staleAt)) }); // look again once it is stale
      return;
    }
    await ledger.update(ctx, 'Send', [send.id as string], { Status: 'Unknown' });
    return advance(ctx, state, e, step, { Variants: v });
  }
  if (['Sent', 'Unknown', 'Failed', 'Cancelled'].includes(send.status as string)) return advance(ctx, state, e, step, { Variants: v });
  if (send.status === 'Blocked') return onBlock(ctx, state, e, step, send.block_reason as BlockReason, v);

  const decision = await gateFor(ctx, e, step, send, address, now);
  if (decision.outcome === 'block') {
    await ledger.update(ctx, 'Send', [send.id as string], { Status: 'Blocked', BlockReason: decision.reason, BlockDetail: decision.detail.slice(0, 500) });
    return onBlock(ctx, state, e, step, decision.reason, v);
  }
  if (decision.outcome === 'defer') {
    await ledger.update(ctx, 'Send', [send.id as string], { DeferReason: decision.reason, ScheduledFor: iso(decision.retryAt) });
    await ledger.update(ctx, 'Enrollment', [e.id as string], { NextStepAt: iso(decision.retryAt), Variants: v });
    return;
  }
  if (variantKey) await ledger.update(ctx, 'Enrollment', [e.id as string], { Variants: v });

  if (ctx.inTx) {
    // Inside a job's transaction nothing can commit before the provider call, so the Sending mark commits with this tick
    // and a single-attempt job delivers it. A delivery job that fails after the provider accepted is never retried.
    await ledger.update(ctx, 'Send', [send.id as string], { Status: 'Sending', SendingAt: iso(now) });
    await enqueue(ctx, DELIVER_JOB, { sendId: send.id }, { dedupeKey: `mkt.deliver:${String(send.id)}`, maxAttempts: 1 });
    return;
  }
  // Outside a transaction: Sending commits on its own before the provider call.
  await withTx(ctx, (tx) => ledger.update(tx, 'Send', [send.id as string], { Status: 'Sending', SendingAt: iso(now) }));
  await deliverSend(ctx, state, send.id as string, decision.ticket);
}

async function gateFor(ctx: Ctx, e: Row, step: Row, send: Row, address: string, now: Date): Promise<GateDecision> {
  const [decision] = await evaluate(ctx, [{
    source: { enrollmentId: e.id as string, stepNumber: step.step_number as number }, sendId: send.id as string, contactId: e.contact_id as string,
    address, channel: e.kind === 'Sales' ? 'Gmail' : 'Ses', now,
  }]);
  if (!decision) throw new OpsError('INTERNAL', 'The send gate returned no decision.');
  return decision;
}

async function loadEnrollmentFull(ctx: Ctx, id: string): Promise<Row | null> {
  const [e] = await rows<Row>(ctx.db, sql`select e.*, q."name" as "seq_name", q."kind" as "seq_kind", q."owner_id" as "seq_owner",
      q."goal" as "seq_goal", q."subscription_type_id" as "seq_type_id"
    from "enrollment" e join "sequence" q on q."id" = e."sequence_id" where e."id" = ${id}`);
  return e ?? null;
}

/**
 * Delivers one Send already marked Sending, then records Sent and advances the enrolment in one short transaction.
 * Without a ticket (the deliver job) the gate runs again first. A refusal before the provider (OpsError) marks the Send
 * Failed; any other error leaves it Sending, so it is never resent and becomes Unknown after 15 minutes.
 */
async function deliverSend(ctx: Ctx, state: TickState, sendId: string, ticket?: GateTicket): Promise<void> {
  const now = state.now;
  const [send] = await rows<Row>(ctx.db, sql`select * from "send" where "id" = ${sendId}`);
  if (!send || send.status !== 'Sending') return;
  const e = await loadEnrollmentFull(ctx, send.enrollment_id as string);
  if (!e) return;
  const steps = await stepsCached(ctx, state, e.sequence_id as string);
  const step = steps.find((s) => s.step_number === send.step_number);
  const contact = await loadRaw(ctx, obj('Contact'), send.contact_id as string, { unscoped: true });
  const v = obj$(e.variants);
  if (!step || !contact || e.status !== 'Active') {
    await ledger.update(ctx, 'Send', [sendId], { Status: 'Cancelled' });
    return;
  }
  const sales = e.kind === 'Sales';
  const fail = (detail: string) => withTx(ctx, async (tx) => {
    await ledger.update(tx, 'Send', [sendId], { Status: 'Failed', BlockDetail: detail.slice(0, 500) });
    await advance(tx, state, e, step);
  });
  if (!ticket) {
    const d = await gateFor(ctx, e, step, send, send.to_address as string, now);
    if (d.outcome === 'block') {
      await ledger.update(ctx, 'Send', [sendId], { Status: 'Blocked', BlockReason: d.reason, BlockDetail: d.detail.slice(0, 500) });
      return onBlock(ctx, state, e, step, d.reason, v);
    }
    if (d.outcome === 'defer') {
      await ledger.update(ctx, 'Send', [sendId], { Status: 'Queued', DeferReason: d.reason, ScheduledFor: iso(d.retryAt) });
      await ledger.update(ctx, 'Enrollment', [e.id as string], { NextStepAt: iso(d.retryAt) });
      return;
    }
    ticket = d.ticket;
  }

  // Build the message from the step as it is now.
  const variants = Array.isArray(step.variants) ? (step.variants as AbVariant[]) : [];
  const variant = send.variant ? variants.find((x) => String(x.key) === send.variant) ?? null : null;
  const owner = (e.seq_owner as string) || ctx.actor.userId;
  const sender = await loadRaw(ctx, obj('User'), owner, { unscoped: true });
  if (!sender) return fail('The sequence owner no longer exists.');
  let version: Row | null;
  if (sales) {
    const p = renderPlain(String(step.body ?? ''));
    const subject = String(variant?.subject ?? step.subject ?? '') || (v.threadSubject ? `Re: ${String(v.threadSubject).replace(/^re:\s*/i, '')}` : '');
    version = { Subject: subject, Html: p.html, Text: p.text, Links: p.links };
  } else {
    version = send.email_version_id ? await loadRaw(ctx, obj('EmailVersion'), send.email_version_id as string, { unscoped: true }) : null;
  }
  if (!version) return fail('The step\'s email has no approved version to send.');
  const msg = await mergeForRecipient(ctx, {
    version, send: pascal(send), contact, sender, ...(variant ? { variant: { subject: variant.subject, fromName: variant.fromName } } : {}),
  });
  let channel: EmailChannel;
  const mailboxId = send.mailbox_connection_id as string | null;
  if (sales) {
    const mctx = mailboxId ? await actAs(ctx, await mailboxOwner(ctx, mailboxId)) : null;
    if (!mctx) return fail('The mailbox owner is inactive.');
    channel = gmailChannel(mctx, mailboxId!);
    if (e.thread_id) {
      msg.threadId = e.thread_id as string;
      const ref = await previousMessageId(ctx, e.id as string);
      if (ref) msg.inReplyTo = ref;
    }
  } else {
    channel = emailChannel();
  }

  let sent: { providerMessageId: string; threadId?: string; redirected: boolean };
  try {
    sent = await deliver(ctx, ticket, sendId, channel, msg);
  } catch (err) {
    if (!(err instanceof OpsError)) throw err; // outcome unknown: stays Sending, never resent
    return fail(err.message);
  }
  const thread = sent.threadId ?? (e.thread_id as string | null) ?? null;
  if (sales && !v.threadSubject) v.threadSubject = msg.subject;
  await withTx(ctx, async (tx) => {
    await ledger.update(tx, 'Send', [sendId], {
      Status: 'Sent', SentAt: iso(now), ProviderMessageId: sent.providerMessageId, ThreadId: sales ? thread : null, Redirected: sent.redirected,
    });
    await advance(tx, state, e, step, { Variants: v, ...(sales && thread && !e.thread_id ? { ThreadId: thread } : {}) });
  });
}

async function onBlock(ctx: Ctx, state: TickState, e: Row, step: Row, reason: BlockReason, v: Record<string, unknown>): Promise<void> {
  const exit = EXIT_ON_BLOCK[reason];
  if (exit) {
    await ledger.update(ctx, 'Enrollment', [e.id as string], { Status: 'Exited', ExitReason: exit, ExitedAt: iso(state.now), NextStepAt: null, Variants: v });
    state.result.exited++;
    return;
  }
  await advance(ctx, state, e, step, { Variants: v });
}

async function mailboxOwner(ctx: Ctx, mailboxId: string): Promise<string> {
  const [m] = await rows<{ user_id: string }>(ctx.db, sql`select "user_id" from "mailbox_connection" where "id" = ${mailboxId}`);
  if (!m) throw notFound('mailbox', mailboxId);
  return m.user_id;
}

/** The RFC Message-ID of the enrolment's last sent message, as mailbox sync recorded it, for In-Reply-To. */
async function previousMessageId(ctx: Ctx, enrollmentId: string): Promise<string | null> {
  const [r] = await rows<{ mid: string | null }>(ctx.db, sql`
    select a."external_message_id" as "mid" from "send" s join "activity" a on a."external_id" = s."provider_message_id"
      and a."mailbox_connection_id" = s."mailbox_connection_id" and not a."is_deleted"
    where s."enrollment_id" = ${enrollmentId} and s."status" = 'Sent' and a."external_message_id" is not null
    order by s."sent_at" desc nulls last limit 1`);
  return r?.mid ?? null;
}

// ── Exits from CRM signals ─────────────────────────────────────────────────────────────────────────

/**
 * Exits live (Active or Paused) enrolments: a reply (on the thread, or from a contact who enrolled before it) → Replied with
 * a task for the owner and, where EndForCompanyOnReply, CompanyReplied for colleagues at the same account in the same
 * sequence; a meeting → Booked; a deal created or moved → DealCreated. Idempotent: exited enrolments are left alone.
 */
export async function onCrmSignal(ctx: Ctx, signal: { kind: 'reply' | 'meeting' | 'deal'; contactIds: string[]; threadId?: string; at: Date }): Promise<{ exited: number }> {
  const contacts = [...new Set((signal.contactIds ?? []).filter((c) => typeof c === 'string' && c))];
  if (!contacts.length && !signal.threadId) return { exited: 0 };
  const at = signal.at instanceof Date && Number.isFinite(signal.at.getTime()) ? signal.at : ctx.now;
  return withTx(ctx, async (tx) => {
    const byContact = contacts.length
      ? sql`(e."contact_id" in ${inList(contacts)} ${signal.kind === 'reply' ? sql`and e."enrolled_at" <= ${ts(at)}` : sql``})`
      : sql`false`;
    const byThread = signal.kind === 'reply' && signal.threadId ? sql`or e."thread_id" = ${signal.threadId}` : sql``;
    const live = await rows<Row>(tx.db, sql`select e.* from "enrollment" e where e."status" in ('Active', 'Paused') and (${byContact} ${byThread})`);
    if (!live.length) return { exited: 0 };
    if (signal.kind === 'reply') return { exited: await exitForReply(tx, live, at) };
    return { exited: await exitRows(tx, live.map((e) => e.id as string), signal.kind === 'meeting' ? 'Booked' : 'DealCreated', at) };
  });
}

// ── Listeners and jobs ─────────────────────────────────────────────────────────────────────────────

/** Listeners only enqueue; the signal job does the work. Nothing is enqueued while no enrolment is live. */
registerWriteListener(async (ctx, e) => {
  let payload: { object: string; id: string } | null = null;
  let key = '';
  const a = e.after;
  if (e.object === 'Activity' && e.action === 'Create' && a) {
    if ((a.Type === 'Email' && a.Direction === 'Inbound') || a.Type === 'Meeting') { payload = { object: 'Activity', id: e.id }; key = `${e.id}`; }
  } else if (e.object === 'Deal' && a && (e.action === 'Create' || (e.action === 'Update' && e.before?.StageId !== a.StageId))) {
    payload = { object: 'Deal', id: e.id }; key = `${e.id}:${String(a.StageId ?? '')}`;
  } else if (e.object === 'DealContact' && e.action === 'Create' && a?.DealId) {
    payload = { object: 'DealContact', id: e.id }; key = e.id;
  }
  if (!payload) return;
  const [live] = await rows(ctx.db, sql`select 1 from "enrollment" where "status" in ('Active', 'Paused') limit 1`);
  if (!live) return;
  await enqueue(ctx, SIGNAL_JOB, payload, { dedupeKey: `mkt.signal:${payload.object}:${key}` });
});

register<{ object: string; id: string }>(SIGNAL_JOB, async (ctx, p) => {
  if (!p?.id) return;
  if (p.object === 'Activity') {
    const [a] = await rows<Row>(ctx.db, sql`select "id", "type", "direction", "from_address", "external_thread_id", "start_at", "created_date"
      from "activity" where "id" = ${p.id} and not "is_deleted"`);
    if (!a) return;
    const linked = await rows<{ id: string }>(ctx.db, sql`select "target_id" as "id" from "activity_link"
      where "activity_id" = ${a.id} and "target_type" = 'Contact' and not "is_deleted"`);
    const ids = linked.map((r) => r.id);
    if (a.type === 'Meeting') { await onCrmSignal(ctx, { kind: 'meeting', contactIds: ids, at: ctx.now }); return; }
    if (a.from_address) {
      const from = await rows<{ id: string }>(ctx.db, sql`select "id" from "contact" where not "is_deleted" and lower("email") = lower(${a.from_address})`);
      ids.push(...from.map((r) => r.id));
    }
    const at = new Date((a.start_at ?? a.created_date) as string);
    await noteReplies(ctx, ids, at); // broadcast and marketing sends get RepliedAt (PM fix found by 2.16)
    await onCrmSignal(ctx, { kind: 'reply', contactIds: ids, at, ...(a.external_thread_id ? { threadId: a.external_thread_id as string } : {}) });
    return;
  }
  const dealId = p.object === 'DealContact'
    ? (await rows<{ d: string }>(ctx.db, sql`select "deal_id" as "d" from "deal_contact" where "id" = ${p.id}`))[0]?.d
    : p.id;
  if (!dealId) return;
  const ids = await rows<{ id: string }>(ctx.db, sql`
    select "primary_contact_id" as "id" from "deal" where "id" = ${dealId} and "primary_contact_id" is not null and not "is_deleted"
    union select "contact_id" as "id" from "deal_contact" where "deal_id" = ${dealId} and not "is_deleted"`);
  await onCrmSignal(ctx, { kind: 'deal', contactIds: ids.map((r) => r.id), at: ctx.now });
});

register(TICK_JOB, async (ctx) => { await tickSequences(ctx); });

/** Single attempt (maxAttempts 1): a delivery that may have reached the provider is never run twice. */
register<{ sendId: string }>(DELIVER_JOB, async (ctx, p) => {
  if (!p?.sendId) return;
  await deliverSend(ctx, { now: ctx.now, synced: new Set(), steps: new Map(), result: { advanced: 0, tasks: 0, exited: 0 } }, p.sendId);
});

/** Incremental sync of mailboxes that have Active sales enrolments, so replies are seen within a minute. */
register(REPLY_POLL_JOB, async (ctx) => {
  if (!mailboxConfigured()) return;
  const boxes = await rows<{ id: string }>(ctx.db, sql`select distinct "mailbox_connection_id" as "id" from "enrollment"
    where "kind" = 'Sales' and "status" = 'Active' and "mailbox_connection_id" is not null order by 1`);
  for (const b of boxes) await syncMailbox(ctx, b.id);
});

schedule(TICK_JOB, 1, TICK_JOB);
schedule(REPLY_POLL_JOB, 1, REPLY_POLL_JOB);
