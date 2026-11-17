/** The send gate: one function every message passes (package 2.3). See the decision table in the contract. */
import { sql, type SQL } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import type { Ctx } from '../platform/context';
import { OpsError } from '../platform/errors';
import { hasSendScope } from '../integrations/mailbox/send';
import { DEFAULT_WARMUP } from './objects';
import type { ParsedPhone } from './p4-types';
import { parsePhone } from './sms-phone';
import { textSettingsRow } from './sms-setup';
import type { BlockReason, DeferReason, GateDecision, GateInput, GateTicket, SendWindow } from './types';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TICKET_MS = 5 * MIN;
const ADDRESS = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SUPPRESSED: Record<string, BlockReason> = {
  HardBounce: 'suppressed_hard_bounce', RepeatedSoftBounce: 'suppressed_soft_bounce', Complaint: 'suppressed_complaint', Manual: 'suppressed_manual',
  Invalid: 'invalid_address',
};

/** Which column of the decision table a candidate falls in. `audience` = broadcast or marketing sequence. */
type Column = 'audience' | 'sales' | 'operational' | 'test';
interface Cand {
  input: GateInput; col: Column; addr: string; email: Row | null; broadcast: Row | null; enrollment: Row | null; sequence: Row | null;
  typeId: string | null; missing: string | null;
  /** Journey sends (3.10): the stored AutomationRun with its automation's status, current graph and trigger signal. */
  run: Row | null;
}
interface Outcome { decision: GateDecision; note: string }

const lower = (s: string) => s.trim().toLowerCase();
const ms = (v: unknown): number | null => (v == null ? null : new Date(v as string).getTime());
/** A text list as one bound parameter, so a batch of any size is one statement with a fixed parameter count. */
/** A set of ids as one bound array for `= ${anyOf(ids)}`; the planner then uses an index (`= ANY`) rather than scanning the table. */
const anyOf = (xs: Iterable<string>): SQL => sql`any(array(select jsonb_array_elements_text(${JSON.stringify([...new Set(xs)])}::jsonb)))`;
const uniq = <T>(xs: (T | null | undefined)[]) => [...new Set(xs.filter((x): x is T => x != null))];

/**
 * Evaluates many candidates with a fixed number of queries per check (never one per candidate). Never writes.
 * Checks run in the contract's order and the first block wins; a defer carries the next allowed time.
 * Exemptions (Broadcast.CapExempt and IncludeUnengaged, Email.AllowRepeat, a restart allowance) come only from the stored
 * rows the SendSource names, never from the caller. Volume limits are shared across the batch in input order.
 */
export async function evaluate(ctx: Ctx, inputs: GateInput[]): Promise<GateDecision[]> {
  return (await runAll(ctx, inputs)).map((o) => o.decision);
}

/** Plain-sentence explanation for reports and the MCP. */
export async function explain(ctx: Ctx, input: GateInput): Promise<{ outcome: GateDecision['outcome']; reasons: string[] }> {
  const [o] = await runAll(ctx, [input]);
  return { outcome: o!.decision.outcome, reasons: [o!.note] };
}

/** True for a text candidate: Medium Text, or a source only texts have (reply, keyword reply, confirmation). */
export function isTextInput(i: GateInput): boolean {
  const s = i.source;
  return i.medium === 'Text' || 'reply' in s || 'keyword' in s || 'confirmation' in s;
}

/** Email candidates go through the Phase 2 path unchanged; text candidates through the text column (4.5). Order is kept. */
async function runAll(ctx: Ctx, inputs: GateInput[]): Promise<Outcome[]> {
  if (!inputs.some(isTextInput)) return run(ctx, inputs);
  const emailAt: number[] = [], textAt: number[] = [];
  inputs.forEach((i, k) => (isTextInput(i) ? textAt : emailAt).push(k));
  const emails = emailAt.length ? await run(ctx, emailAt.map((k) => inputs[k]!)) : [];
  const texts = await runText(ctx, textAt.map((k) => inputs[k]!));
  const out: Outcome[] = new Array(inputs.length);
  emailAt.forEach((k, j) => { out[k] = emails[j]!; });
  textAt.forEach((k, j) => { out[k] = texts[j]!; });
  return out;
}

/** Throws OpsError PERMISSION_DENIED unless the ticket is for (sendId, address) and under 5 minutes old. */
export function assertTicket(ticket: GateTicket, sendId: string, address: string, now: Date): void {
  const issued = ticket && typeof ticket.issuedAt === 'string' ? Date.parse(ticket.issuedAt) : NaN;
  const age = now.getTime() - issued;
  const ok = !!ticket && ticket.sendId === sendId && typeof ticket.address === 'string' && lower(ticket.address) === lower(address)
    && Number.isFinite(issued) && age >= -MIN && age <= TICKET_MS;
  if (!ok) {
    throw new OpsError('PERMISSION_DENIED', 'This message has no valid send-gate approval for this send and address.',
      'Run the send through the gate again (dispatchSend) and deliver within 5 minutes.');
  }
}

// ── Loading ──────────────────────────────────────────────────────────────────────────────────────────

async function run(ctx: Ctx, inputs: GateInput[]): Promise<Outcome[]> {
  if (inputs.length === 0) return [];
  const db = ctx.db;
  const [settings] = await rows(db, sql`select * from "marketing_settings" where "name" = 'default' and not "is_deleted" limit 1`);
  if (!settings) throw new OpsError('UNAVAILABLE', 'Marketing settings are missing.', 'Run the migration, which creates the marketing defaults.');

  // Sources: broadcasts, enrolments with their sequence, steps, then emails.
  const bIds = uniq(inputs.map((i) => ('broadcastId' in i.source ? i.source.broadcastId : null)));
  const eIds = uniq(inputs.map((i) => ('enrollmentId' in i.source ? i.source.enrollmentId : null)));
  const broadcasts = byId(bIds.length ? await rows(db, sql`
    select "id", "email_id", "status", "include_unengaged", "cap_exempt", "throttle_per_hour"
    from "broadcast" where "id" = ${anyOf(bIds)} and not "is_deleted"`) : []);
  const enrollRows = eIds.length ? await rows(db, sql`
    select e."id", e."contact_id", e."kind", e."status", e."sequence_id", e."mailbox_connection_id", e."variants",
      q."kind" as "seq_kind", q."subscription_type_id" as "seq_type_id", q."send_window", q."mailbox_daily_cap", q."is_deleted" as "seq_deleted"
    from "enrollment" e left join "sequence" q on q."id" = e."sequence_id" where e."id" = ${anyOf(eIds)}`) : [];
  const enrollments = byId(enrollRows);
  const seqIds = uniq(enrollRows.map((e) => e.sequence_id as string));
  const steps = new Map<string, Row>();
  if (seqIds.length) {
    for (const s of await rows(db, sql`select "sequence_id", "step_number", "email_id", "is_active" from "sequence_step"
      where "sequence_id" = ${anyOf(seqIds)} and not "is_deleted"`)) steps.set(`${s.sequence_id}|${s.step_number}`, s);
  }
  const stepOf = (i: GateInput): Row | null => {
    if (!('enrollmentId' in i.source)) return null;
    const e = enrollments.get(i.source.enrollmentId);
    return e ? steps.get(`${e.sequence_id}|${i.source.stepNumber}`) ?? null : null;
  };
  // Journey runs (3.10): the run, its automation, the automation's current graph and the signal that started the run.
  const rIds = uniq(inputs.map((i) => ('automationRunId' in i.source ? i.source.automationRunId : null)));
  const runs = byId(rIds.length ? await rows(db, sql`
    select r."id", r."automation_id", r."contact_id", r."status", r."entry_number", a."status" as "aut_status", a."is_deleted" as "aut_deleted",
      v."graph", g."kind" as "signal_kind", g."payload" as "signal_payload"
    from "automation_run" r join "automation" a on a."id" = r."automation_id"
      left join "automation_version" v on v."automation_id" = a."id" and v."version_number" = a."current_version" and not v."is_deleted"
      left join "automation_signal" g on g."id" = r."trigger_signal_id"
    where r."id" = ${anyOf(rIds)}`) : []);
  const emailIds = uniq(inputs.flatMap((i) => {
    if ('broadcastId' in i.source) return [broadcasts.get(i.source.broadcastId)?.email_id as string | undefined];
    if ('enrollmentId' in i.source) return [stepOf(i)?.email_id as string | undefined];
    if ('automationRunId' in i.source) return [journeyEmailId(runs.get(i.source.automationRunId), i.source.stepId) ?? undefined];
    if (!('emailId' in i.source)) return []; // text sources: package 4.5
    return [i.source.emailId];
  }));
  const emails = byId(emailIds.length ? await rows(db, sql`
    select "id", "class", "subscription_type_id", "allow_repeat", "sending_domain_id", "from_local_part" from "email"
    where "id" = ${anyOf(emailIds)} and not "is_deleted"`) : []);

  const cands = inputs.map((input): Cand => classify(input, broadcasts, enrollments, stepOf(input), emails, runs));
  const live = cands.filter((c) => !c.missing);
  const of = (...cols: Column[]) => live.filter((c) => cols.includes(c.col));

  // Contacts, users (test seed check), channels.
  const contactIds = uniq(live.map((c) => c.input.contactId));
  const contacts = byId(contactIds.length ? await rows(db, sql`
    select "id", "is_deleted", "merged_into_id", "time_zone", "sends_since_engagement" from "contact" where "id" = ${anyOf(contactIds)}`) : []);
  const testAddrs = uniq(of('test').map((c) => c.addr));
  const users = new Set(testAddrs.length ? (await rows<{ e: string }>(db, sql`
    select lower("email") as "e" from "app_user" where lower("email") = ${anyOf(testAddrs)} and not "is_deleted"
      and coalesce("is_active", true)`)).map((r) => r.e) : []);
  const seeds = new Set((Array.isArray(settings.seed_list) ? settings.seed_list : []).filter((s: unknown) => typeof s === 'string').map(lower));
  const needSes = live.some((c) => c.input.channel === 'Ses');
  const [domain] = needSes ? await rows(db, sql`
    select "id", "name", "status", "from_local_part", "allowed_senders", "warmup_started_on"::text as "warmup_started_on", "warmup_plan" from "sending_domain"
    where "purpose" = 'Sending' and not "is_deleted" order by coalesce("is_default", false) desc, "created_date" limit 1`) : [];
  // Phase 8 (#39): an email naming its own sending domain is checked, warm-up limited and counted against that domain.
  const ownIds = uniq(live.filter((c) => c.input.channel === 'Ses').map((c) => c.email?.sending_domain_id as string | undefined));
  const ownDomains = byId(ownIds.length ? await rows(db, sql`
    select "id", "name", "status", "purpose", "is_deleted", "from_local_part", "allowed_senders", "warmup_started_on"::text as "warmup_started_on", "warmup_plan"
    from "sending_domain" where "id" = ${anyOf(ownIds)}`) : []);
  const domainOf = (c: Cand): Row | null => {
    const id = c.email?.sending_domain_id;
    return typeof id === 'string' && id ? (ownDomains.get(id) ?? { id, name: null, status: 'Removed', is_deleted: true }) : (domain ?? null);
  };
  const mbxIds = uniq(live.filter((c) => c.input.channel === 'Gmail').map((c) => c.enrollment?.mailbox_connection_id as string | undefined));
  const mailboxes = byId(mbxIds.length ? await rows(db, sql`
    select m."id", m."status", m."granted_scopes", m."email_address", m."daily_send_cap", u."time_zone" as "owner_tz"
    from "mailbox_connection" m left join "app_user" u on u."id" = m."user_id" where m."id" = ${anyOf(mbxIds)} and not m."is_deleted"`) : []);

  // Suppression and consent, by lower-cased address.
  const addrs = uniq(live.map((c) => c.addr));
  const suppressions = new Map<string, string>();
  if (addrs.length) {
    for (const s of await rows(db, sql`select lower("email_address") as "a", "reason" from "suppression"
      where lower("email_address") = ${anyOf(addrs)} and "lifted_at" is null`)) suppressions.set(s.a as string, s.reason as string);
  }
  const consentAddrs = uniq(of('audience', 'sales').map((c) => c.addr));
  // Per (address, scope): the latest OptOut, the latest event that may lift it under the ruling, and whether any opt-in exists.
  const consent = new Map<string, Row>(); // `${addr}|${typeId ?? ''}`
  if (consentAddrs.length) {
    for (const r of await rows(db, sql`
      select lower("email_address") as "a", coalesce("subscription_type_id", '') as "t",
        max("occurred_at") filter (where "action" = 'OptOut') as "last_out",
        max("occurred_at") filter (where ("action" = 'Resubscribe' and "source" not in ('Import', 'Agent', 'Default'))
          or ("action" = 'OptIn' and "source" = 'Manual')) as "lift_all",
        max("occurred_at") filter (where "action" in ('OptIn', 'Resubscribe') and "source" not in ('Import', 'Agent', 'Default')) as "lift_type",
        bool_or("action" in ('OptIn', 'Resubscribe')) as "any_in"
      from "consent_event" where lower("email_address") = ${anyOf(consentAddrs)}
      group by lower("email_address"), coalesce("subscription_type_id", '')`)) {
      consent.set(`${r.a}|${r.t}`, r);
    }
  }
  const typeIds = uniq(of('audience', 'sales').map((c) => c.typeId));
  const types = byId(typeIds.length ? await rows(db, sql`
    select "id", "name", "default_state" from "subscription_type" where "id" = ${anyOf(typeIds)} and not "is_deleted"`) : []);

  // No-repeat: Sent rows per (email, contact) for broadcasts and marketing sequences, per (sequence, step, contact) for sales,
  // per (automation, step, contact, entry number) for journeys.
  const now = inputs[0]!.now.getTime();
  const audience = of('audience');
  const byEmail = audience.filter((c) => !c.run);
  const sentEmail = new Set<string>();
  if (byEmail.length) {
    for (const r of await rows(db, sql`select distinct "email_id", "contact_id" from "send" where "status" = 'Sent'
      and "email_id" = ${anyOf(byEmail.map((c) => c.email!.id as string))} and "contact_id" = ${anyOf(byEmail.map((c) => c.input.contactId))}`)) {
      sentEmail.add(`${r.email_id}|${r.contact_id}`);
    }
  }
  const jAud = audience.filter((c) => c.run);
  const sentJourney = new Set<string>();
  if (jAud.length) {
    for (const r of await rows(db, sql`select distinct r."automation_id", s."automation_step_id", s."contact_id", r."entry_number" from "send" s
      join "automation_run" r on r."id" = s."automation_run_id" where s."status" = 'Sent' and s."origin" = 'Journey'
      and r."automation_id" = ${anyOf(jAud.map((c) => c.run!.automation_id as string))} and s."contact_id" = ${anyOf(jAud.map((c) => c.input.contactId))}`)) {
      sentJourney.add(`${r.automation_id}|${r.automation_step_id}|${r.contact_id}|${r.entry_number}`);
    }
  }
  // doi_pending: addresses whose latest submission of a double opt-in form still waits for confirmation (Marketing journeys only).
  const doiAddrs = uniq(jAud.map((c) => c.addr));
  const doiPending = new Set<string>();
  if (doiAddrs.length) {
    for (const r of await rows(db, sql`select distinct on (lower(c."email")) lower(c."email") as "a", f."status"
      from "form_submission" f join "form" m on m."id" = f."form_id" and m."double_opt_in" = true join "contact" c on c."id" = f."contact_id"
      where lower(c."email") = ${anyOf(doiAddrs)} and f."status" in ('Accepted', 'PendingConfirm', 'Confirmed')
      order by lower(c."email"), f."submitted_at" desc, f."id" desc`)) {
      if (r.status === 'PendingConfirm') doiPending.add(r.a as string);
    }
  }
  const sales = of('sales');
  const sentStep = new Set<string>();
  if (sales.length) {
    for (const r of await rows(db, sql`select distinct e."sequence_id", s."step_number", s."contact_id" from "send" s
      join "enrollment" e on e."id" = s."enrollment_id" where s."status" = 'Sent'
      and e."sequence_id" = ${anyOf(sales.map((c) => c.enrollment!.sequence_id as string))}
      and s."contact_id" = ${anyOf(sales.map((c) => c.input.contactId))}`)) sentStep.add(`${r.sequence_id}|${r.step_number}|${r.contact_id}`);
  }

  // Queue position of sends already written, so queued rows count only when they are ahead of this one.
  const sendIds = uniq(live.map((c) => c.input.sendId || null));
  const own = byId(sendIds.length ? await rows(db, sql`
    select "id", coalesce("scheduled_for", "created_date") as "at" from "send" where "id" = ${anyOf(sendIds)}`) : []);
  const ahead = (c: Cand, r: Row) => {
    if (r.id === c.input.sendId) return false;
    if (r.status !== 'Queued') return true;
    const mine = c.input.sendId ? own.get(c.input.sendId) : undefined;
    if (!mine) return true;
    const a = ms(r.at)!, b = ms(mine.at)!;
    return a < b || (a === b && (r.id as string) < (mine.id as string));
  };

  // Frequency cap: Sent or Queued marketing SES sends to the contact in the rolling window.
  const capDays = num(settings.frequency_cap_days, 7);
  const capFrom = new Date(now - capDays * DAY), capTo = new Date(now + capDays * DAY);
  const capRows = groupBy(audience.length ? await rows(db, sql`
    select "id", "contact_id", "status", coalesce("sent_at", "scheduled_for", "created_date") as "at" from "send"
    where "contact_id" = ${anyOf(audience.map((c) => c.input.contactId))} and "class" = 'Marketing' and "channel" = 'Ses'
      and (("status" = 'Sent' and "sent_at" >= ${ts(capFrom)}) or ("status" = 'Queued' and coalesce("scheduled_for", "created_date") >= ${ts(capFrom)}
      and coalesce("scheduled_for", "created_date") < ${ts(capTo)}))`) : [], 'contact_id');

  // Mailbox cap: Sent in the last 24 h plus Queued due within the next 24 h, per mailbox. Both mailbox reads say "is not null"
  // so the planner can use the partial index ix_send_mailbox (0180_p8_6); `= any` already excludes null mailboxes.
  const salesMbx = uniq(sales.map((c) => c.enrollment!.mailbox_connection_id as string | null));
  const mbxRows = groupBy(salesMbx.length ? await rows(db, sql`
    select "id", "mailbox_connection_id", "status", coalesce("sent_at", "scheduled_for") as "at" from "send"
    where "mailbox_connection_id" is not null and "mailbox_connection_id" = ${anyOf(salesMbx)}
      and (("status" = 'Sent' and "sent_at" > ${ts(new Date(now - DAY))}) or ("status" = 'Queued' and "scheduled_for" < ${ts(new Date(now + DAY))}))`) : [],
  'mailbox_connection_id');
  // Mailbox daily cap (Q2): Sent today plus Queued or Sending due before the day ends, across all the mailbox's sequences.
  const mbxDay = groupBy(salesMbx.length ? await rows(db, sql`
    select "id", "mailbox_connection_id", "status",
      case when "status" = 'Sent' then "sent_at" when "status" = 'Sending' then coalesce("sending_at", "scheduled_for", "created_date")
        else coalesce("scheduled_for", "created_date") end as "at"
    from "send" where "mailbox_connection_id" is not null and "mailbox_connection_id" = ${anyOf(salesMbx)}
      and (("status" = 'Sent' and "sent_at" > ${ts(new Date(now - DAY))}) or "status" in ('Queued', 'Sending'))`) : [],
  'mailbox_connection_id');

  // Warm-up: today's Sent for the domain (UTC day).
  const dayStart = Math.floor(now / DAY) * DAY;
  const domainLeft = new Map<string, number>();
  const used = new Map<string, Row>();
  for (const c of of('audience', 'operational')) {
    const d = c.input.channel === 'Ses' ? domainOf(c) : null;
    if (d?.id) used.set(d.id as string, d);
  }
  for (const [id, d] of used) {
    const warmLimit = warmupLimit(d, dayStart);
    if (warmLimit == null) continue;
    const [r] = await rows<{ n: number }>(db, sql`select count(*)::int as "n" from "send" where "sending_domain_id" = ${id}
      and "status" = 'Sent' and "sent_at" >= ${ts(new Date(dayStart))}`);
    domainLeft.set(id, warmLimit - (r?.n ?? 0));
  }

  // Broadcast throttle: Sent in the last hour per broadcast.
  const throttled = uniq(audience.filter((c) => c.broadcast && num(c.broadcast.throttle_per_hour, 0) > 0).map((c) => c.broadcast!.id as string));
  const throttle = new Map<string, { n: number; oldest: number | null }>();
  if (throttled.length) {
    for (const r of await rows(db, sql`select "broadcast_id", count(*)::int as "n", min("sent_at") as "oldest" from "send"
      where "broadcast_id" = ${anyOf(throttled)} and "status" = 'Sent' and "sent_at" > ${ts(new Date(now - HOUR))} group by "broadcast_id"`)) {
      throttle.set(r.broadcast_id as string, { n: r.n as number, oldest: ms(r.oldest) });
    }
  }

  // ── Decide, in input order (volume and caps are shared across the batch). ──
  const batchCap = new Map<string, number>();
  const batchMbx = new Map<string, number>();
  const batchThrottle = new Map<string, number>();
  const opsSeen = new Set<string>();
  const S = {
    settings, contacts, users, seeds, domainOf, mailboxes, suppressions, consent, types, sentEmail, sentStep, sentJourney,
    doiPending, capRows, mbxRows, mbxDay, ahead,
  };

  return cands.map((c): Outcome => {
    const d = decide(c, S, { batchCap, batchMbx, batchThrottle, opsSeen, domainLeft, throttle, dayStart });
    if (d.decision.outcome === 'send') {
      if (c.col === 'audience') {
        batchCap.set(c.input.contactId, (batchCap.get(c.input.contactId) ?? 0) + 1);
        if (c.broadcast) batchThrottle.set(c.broadcast.id as string, (batchThrottle.get(c.broadcast.id as string) ?? 0) + 1);
      }
      if (c.col === 'sales') {
        const m = c.enrollment!.mailbox_connection_id as string;
        batchMbx.set(m, (batchMbx.get(m) ?? 0) + 1);
      }
      if ((c.col === 'audience' || c.col === 'operational') && c.input.channel === 'Ses') {
        const id = domainOf(c)?.id as string | undefined;
        if (id && domainLeft.has(id)) domainLeft.set(id, domainLeft.get(id)! - 1);
      }
    }
    return d;
  });
}

function classify(
  input: GateInput, broadcasts: Map<string, Row>, enrollments: Map<string, Row>, step: Row | null, emails: Map<string, Row>, runs: Map<string, Row>,
): Cand {
  const c: Cand = {
    input, col: 'audience', addr: lower(input.address ?? ''), email: null, broadcast: null, enrollment: null, sequence: null, typeId: null, missing: null, run: null,
  };
  const s = input.source;
  if (input.medium === 'Text') return { ...c, missing: 'This is a text; the text column of the gate decides it.' }; // routed by runAll
  if ('broadcastId' in s) {
    c.broadcast = broadcasts.get(s.broadcastId) ?? null;
    if (!c.broadcast) return { ...c, missing: 'The broadcast no longer exists.' };
    if (c.broadcast.status === 'Cancelled') return { ...c, missing: 'The broadcast was cancelled.' };
    c.email = emails.get(c.broadcast.email_id as string) ?? null;
    if (!c.email) return { ...c, missing: 'The broadcast\'s email no longer exists.' };
    c.typeId = (c.email.subscription_type_id as string) ?? null;
    return c;
  }
  if ('enrollmentId' in s) {
    const e = enrollments.get(s.enrollmentId);
    if (!e || e.seq_deleted !== false) return { ...c, missing: 'The sequence enrolment or its sequence no longer exists.' };
    if (e.status !== 'Active') return { ...c, missing: `The enrolment is ${String(e.status).toLowerCase()}, not active.` };
    if (!step || step.is_active === false) return { ...c, missing: `Step ${s.stepNumber} of the sequence does not exist or is turned off.` };
    c.enrollment = e;
    c.col = e.seq_kind === 'Sales' ? 'sales' : 'audience';
    c.email = step.email_id ? emails.get(step.email_id as string) ?? null : null;
    if (step.email_id && !c.email) return { ...c, missing: 'The step\'s email no longer exists.' };
    if (c.col === 'audience' && !c.email) return { ...c, missing: 'The marketing sequence step has no email.' };
    c.typeId = c.col === 'sales' ? ((e.seq_type_id as string) ?? null) : ((c.email!.subscription_type_id as string) ?? (e.seq_type_id as string) ?? null);
    return c;
  }
  if ('automationRunId' in s) {
    const r = runs.get(s.automationRunId);
    if (!r || r.aut_deleted !== false) return { ...c, missing: 'The journey run or its automation no longer exists.' };
    if (r.contact_id !== input.contactId) return { ...c, missing: 'The journey run is for another contact.' };
    if (r.status === 'Exited' || r.aut_status === 'Archived') return { ...c, missing: 'The contact has left this journey.' };
    const emailId = journeyEmailId(r, s.stepId);
    if (!emailId) return { ...c, missing: `Step "${s.stepId}" is not an email step of this journey.` };
    c.run = r;
    c.email = emails.get(emailId) ?? null;
    if (!c.email) return { ...c, missing: 'The step\'s email no longer exists.' };
    // Operational only for confirmations: the run was started by a form submission or a booking.
    c.col = c.email.class === 'Operational' && confirmationTrigger(r) ? 'operational' : 'audience';
    c.typeId = c.col === 'audience' ? ((c.email.subscription_type_id as string) ?? null) : null;
    return c;
  }
  if (!('emailId' in s)) return { ...c, missing: 'This is a text; the text column of the gate decides it.' }; // routed by runAll
  c.col = 'operational' in s ? 'operational' : 'test';
  c.email = emails.get(s.emailId) ?? null;
  if (!c.email) return { ...c, missing: 'The email no longer exists.' };
  return c;
}

// ── Deciding one candidate ───────────────────────────────────────────────────────────────────────────

interface Shared {
  settings: Row; contacts: Map<string, Row>; users: Set<string>; seeds: Set<string>; domainOf: (c: Cand) => Row | null; mailboxes: Map<string, Row>;
  suppressions: Map<string, string>; consent: Map<string, Row>; types: Map<string, Row>; sentEmail: Set<string>; sentStep: Set<string>;
  sentJourney: Set<string>; doiPending: Set<string>; capRows: Map<string, Row[]>; mbxRows: Map<string, Row[]>;
  mbxDay: Map<string, Row[]>; ahead: (c: Cand, r: Row) => boolean;
}
interface Batch {
  batchCap: Map<string, number>; batchMbx: Map<string, number>; batchThrottle: Map<string, number>; opsSeen: Set<string>;
  domainLeft: Map<string, number>; throttle: Map<string, { n: number; oldest: number | null }>; dayStart: number;
}

const block = (reason: BlockReason, detail: string): Outcome => ({ decision: { outcome: 'block', reason, detail }, note: detail });
const defer = (reason: DeferReason, retryAt: Date, why: string): Outcome =>
  ({ decision: { outcome: 'defer', reason, retryAt }, note: `${why} It will be tried again at ${retryAt.toISOString()}.` });

function decide(c: Cand, S: Shared, B: Batch): Outcome {
  const { input, col } = c;
  if (c.missing) return block('cancelled', c.missing);
  const now = input.now.getTime();
  const contact = S.contacts.get(input.contactId);

  // 1. Address valid, contact live.
  if (!ADDRESS.test(c.addr) || c.addr.length > 254) return block('invalid_address', `"${input.address}" is not a valid email address.`);
  if (col !== 'test') {
    if (!contact || contact.is_deleted) return block('contact_deleted', 'The contact has been deleted.');
    if (contact.merged_into_id) return block('contact_deleted', 'The contact was merged into another contact; send to that one instead.');
  }

  // 2. Seed list only (test sends).
  if (col === 'test' && !S.users.has(c.addr) && !S.seeds.has(c.addr)) {
    return block('not_seed_address', `Test sends go only to Practice Ops users and the seed list; ${c.addr} is neither.`);
  }

  // 3. Channel ready.
  if (input.channel === 'Ses') {
    const dom = S.domainOf(c);
    if (!dom || dom.status !== 'Verified' || dom.is_deleted === true || (dom.purpose != null && dom.purpose !== 'Sending')) {
      return block('domain_unverified', !dom ? 'No sending domain is set up yet.'
        : dom.is_deleted === true || !dom.name ? 'The email\'s sending domain has been removed; choose another in the email\'s sender settings.'
          : dom.purpose != null && dom.purpose !== 'Sending' ? `${dom.name} is a links domain, not a sending domain.`
            : `The sending domain ${dom.name} is ${String(dom.status ?? 'Pending').toLowerCase()}, not verified.`);
    }
    const lp = typeof c.email?.from_local_part === 'string' ? lower(c.email.from_local_part) : '';
    // A blank domain means the default, held to the default's senders (P8.X), as a named domain is to its own.
    if (lp && !senderAllowed(dom, lp)) {
      return block('domain_unverified', `${lp}@${dom.name} is not an allowed sender on ${dom.name}.`);
    }
  } else {
    const m = c.enrollment?.mailbox_connection_id ? S.mailboxes.get(c.enrollment.mailbox_connection_id as string) : undefined;
    // gmail.send for a Google connection, Graph Mail.Send for a Microsoft one (P8.1).
    if (!m || m.status !== 'Connected' || !hasSendScope(m.granted_scopes)) {
      return block('mailbox_unavailable', !m ? 'No connected mailbox is set for this send.'
        : m.status !== 'Connected' ? `The mailbox ${m.email_address} is ${String(m.status).toLowerCase()}; reconnect it.`
          : `The mailbox ${m.email_address} was connected without permission to send; reconnect it and allow sending.`);
    }
  }

  // 4. Suppression (every class).
  const sup = S.suppressions.get(c.addr);
  if (sup) return block(SUPPRESSED[sup] ?? 'suppressed_manual', `${c.addr} is on the suppression list (${suppressionWords(sup)}).`);

  // 5. Consent (audience and sales).
  if (col === 'audience' || col === 'sales') {
    const r = consentCheck(c, S);
    if (r) return r;
  }
  // 5b. Double opt-in still pending (Marketing journey sends, 3.10).
  if (col === 'audience' && c.run && c.email?.class === 'Marketing' && S.doiPending.has(c.addr)) {
    return block('doi_pending', `${c.addr} has not confirmed their double opt-in sign-up yet; journey marketing email waits until they do.`);
  }

  // 6. Class rule.
  if (col === 'audience' && c.email && c.email.class !== 'Marketing') {
    return block('operational_to_audience', c.run
      ? 'This is an operational email; a journey may send it only when the contact entered through a form submission or a booking.'
      : 'This is an operational email; it cannot go to an audience through a broadcast or sequence.');
  }
  if (col === 'operational') {
    if (c.email!.class !== 'Operational') {
      return block('operational_to_audience', 'This email is marketing class; only operational emails can be sent as operational messages.');
    }
    const s = input.source as { emailId: string; recordType: string; recordId: string } | { automationRunId: string; stepId: string };
    const key = 'automationRunId' in s ? `${c.email!.id}|AutomationRun|${s.automationRunId}:${s.stepId}` : `${s.emailId}|${s.recordType}|${s.recordId}`;
    if (B.opsSeen.has(key)) return block('operational_to_audience', 'An operational email goes to one recipient per record; this is a second recipient.');
    B.opsSeen.add(key);
  }

  // 7. Unengaged (audience only; a broadcast may include unengaged contacts).
  const unengaged = num(S.settings.unengaged_sends, 11);
  if (col === 'audience' && num(contact?.sends_since_engagement, 0) >= unengaged && !(c.broadcast && c.broadcast.include_unengaged === true)) {
    return block('unengaged', `The contact is unengaged: ${contact!.sends_since_engagement} marketing emails since they last opened or clicked (limit ${unengaged}).`);
  }

  // 8. No-repeat (journeys: per automation, step, contact and entry number).
  if (col === 'audience' && c.run) {
    const step = (input.source as { stepId: string }).stepId;
    if (S.sentJourney.has(`${c.run.automation_id}|${step}|${input.contactId}|${c.run.entry_number}`)) {
      return block('already_sent', 'The contact already received this step of the journey on this entry.');
    }
  } else if (col === 'audience' && c.email!.allow_repeat !== true && !restartAllows(c)
    && S.sentEmail.has(`${c.email!.id}|${input.contactId}`)) {
    return block('already_sent', 'The contact already received this email.');
  }
  if (col === 'sales' && !restartAllows(c)) {
    const step = (input.source as { stepNumber: number }).stepNumber;
    if (S.sentStep.has(`${c.enrollment!.sequence_id}|${step}|${input.contactId}`)) return block('already_sent', `The contact already received step ${step} of this sequence.`);
  }

  // 9. Frequency cap (marketing over SES only).
  if (col === 'audience' && input.channel === 'Ses' && !(c.broadcast && c.broadcast.cap_exempt === true)) {
    const count = num(S.settings.frequency_cap_count, 4);
    const days = num(S.settings.frequency_cap_days, 7);
    const counted = (S.capRows.get(input.contactId) ?? []).filter((r) => S.ahead(c, r)).length + (B.batchCap.get(input.contactId) ?? 0);
    if (counted >= count) return block('frequency_capped', `The contact already has ${counted} marketing emails in the last ${days} days (limit ${count}).`);
  }

  // 10. Quiet hours and send window.
  if (col === 'audience' || col === 'sales') {
    const tz = zoneOr(contact?.time_zone as string | undefined, S.settings.default_time_zone as string | undefined);
    const quiet = col === 'audience' ? { start: num(S.settings.quiet_start_minute, 1200), end: num(S.settings.quiet_end_minute, 480) } : null;
    const win = parseWindow(c.enrollment?.send_window);
    const t = nextAllowed(input.now, tz, quiet, win);
    if (t) {
      return t.reason === 'quiet_hours'
        ? defer('quiet_hours', t.at, `It is quiet hours for the contact (${tz}).`)
        : defer('send_window', t.at, `It is outside the sequence's send window for the contact (${tz}).`);
    }
  }

  // 11. Volume.
  if (col === 'audience' && input.channel === 'Ses' && (B.domainLeft.get(S.domainOf(c)?.id as string) ?? Infinity) <= 0) {
    return defer('domain_daily_limit', new Date(B.dayStart + DAY), 'The sending domain reached today\'s warm-up limit.');
  }
  if (col === 'audience' && c.broadcast && num(c.broadcast.throttle_per_hour, 0) > 0) {
    const limit = num(c.broadcast.throttle_per_hour, 0);
    const t = B.throttle.get(c.broadcast.id as string);
    const used = (t?.n ?? 0) + (B.batchThrottle.get(c.broadcast.id as string) ?? 0);
    if (used >= limit) {
      return defer('throttle', after(now, t?.oldest != null ? t.oldest + HOUR : now + HOUR), `The broadcast is limited to ${limit} emails an hour.`);
    }
  }
  if (col === 'sales') {
    const m = c.enrollment!.mailbox_connection_id as string;
    const cap = num(c.enrollment!.mailbox_daily_cap, 50);
    const counted = (S.mbxRows.get(m) ?? []).filter((r) => S.ahead(c, r));
    const used = counted.length + (B.batchMbx.get(m) ?? 0);
    if (used >= cap) {
      const oldest = counted.reduce<number | null>((a, r) => { const t = ms(r.at); return t != null && (a == null || t < a) ? t : a; }, null);
      return defer('mailbox_cap', after(now, (oldest ?? now) + DAY), `The mailbox reached its limit of ${cap} emails in 24 hours.`);
    }
    // The mailbox's own daily cap, across all its sequences, for the day in the mailbox owner's time zone (Q2).
    const box = S.mailboxes.get(m);
    const dayCap = mailboxDailyCap(box?.daily_send_cap);
    const tz = mailboxZone(box?.owner_tz, S.settings.default_time_zone);
    const day = localDay(tz, input.now);
    const today = (S.mbxDay.get(m) ?? []).filter((r) => {
      const t = ms(r.at);
      return t != null && t < day.end.getTime() && (r.status !== 'Sent' || t >= day.start.getTime()) && S.ahead(c, r);
    });
    if (today.length + (B.batchMbx.get(m) ?? 0) >= dayCap) {
      return defer('mailbox_cap', after(now, day.end.getTime()), `The mailbox ${String(box?.email_address ?? '')} reached its daily limit of ${dayCap} emails (${tz}).`);
    }
  }

  const ticket = { sendId: input.sendId ?? '', address: input.address, issuedAt: input.now.toISOString() } as unknown as GateTicket;
  return { decision: { outcome: 'send', ticket }, note: 'It passes every check: address, channel, suppression, consent, class, engagement, repeats, caps, timing and volume.' };
}

/**
 * Consent precedence (advisor ruling). An all-scope OptOut gives `unsubscribed_all` until a strictly later all-scope
 * Resubscribe by the person or an all-scope OptIn with Source Manual; type events never lift it. Within a type, an OptOut
 * holds until a strictly later OptIn or Resubscribe whose Source is not Import, Agent or Default. With no type OptOut,
 * any type opt-in counts; with no type event at all, the type's DefaultState applies.
 */
function consentCheck(c: Cand, S: Shared): Outcome | null {
  const held = (r: Row | undefined, lift: string) => {
    const out = ms(r?.last_out);
    if (out == null) return false;
    const up = ms(r![lift]);
    return up == null || up <= out;
  };
  if (held(S.consent.get(`${c.addr}|`), 'lift_all')) return block('unsubscribed_all', `${c.addr} has unsubscribed from all marketing email.`);
  const typed = c.typeId ? S.consent.get(`${c.addr}|${c.typeId}`) : undefined;
  const type = c.typeId ? S.types.get(c.typeId) : undefined;
  const typeName = type ? `"${type.name}"` : 'this subscription type';
  if (held(typed, 'lift_type')) return block('unsubscribed_topic', `${c.addr} has unsubscribed from ${typeName}.`);
  if (type?.default_state === 'NotSubscribed' && !(typed && (typed.any_in === true || typed.last_out != null))) {
    return block('not_subscribed', `${typeName} needs an opt-in and ${c.addr} has not opted in.`);
  }
  return null;
}

/**
 * Restart allowance: a sequence restart may re-send earlier steps. 2.8 records it on the new Enrollment as
 * `Variants.allowRepeatFrom` (a step number); steps at or after it may repeat for this enrolment.
 */
function restartAllows(c: Cand): boolean {
  const v = c.enrollment?.variants as { allowRepeatFrom?: unknown } | null | undefined;
  const from = v && typeof v === 'object' ? Number(v.allowRepeatFrom) : NaN;
  const step = 'stepNumber' in c.input.source ? c.input.source.stepNumber : NaN;
  return Number.isFinite(from) && from <= step;
}

/** The emailId of a send_email step in the run's current graph, or null. */
function journeyEmailId(r: Row | undefined, stepId: string): string | null {
  const g = r?.graph as { steps?: Record<string, { type?: unknown; config?: { emailId?: unknown } }> } | null | undefined;
  const step = g?.steps && Object.hasOwn(g.steps, stepId) ? g.steps[stepId] : undefined;
  return step?.type === 'send_email' && typeof step.config?.emailId === 'string' ? step.config.emailId : null;
}

/** True when the stored signal that started the run is a form submission or a booking event (operational confirmations). */
function confirmationTrigger(r: Row): boolean {
  if (r.signal_kind === 'form.submitted') return true;
  const p = r.signal_payload as { type?: unknown } | null;
  return r.signal_kind === 'event.received' && !!p && typeof p === 'object' && p.type === 'Booking';
}

function suppressionWords(reason: string): string {
  return ({ HardBounce: 'hard bounce', RepeatedSoftBounce: 'repeated soft bounces', Complaint: 'spam complaint', Manual: 'added by hand',
    Invalid: 'invalid address', Erased: 'erased on request' } as Record<string, string>)[reason] ?? reason;
}

/** Phase 8 (#39): the local part is the domain's FromLocalPart or one of its AllowedSenders. */
function senderAllowed(d: Row, lp: string): boolean {
  const list = [String(d.from_local_part || 'hello'), ...(Array.isArray(d.allowed_senders) ? d.allowed_senders : [])
    .map((a: unknown) => (a && typeof a === 'object' ? String((a as { localPart?: unknown }).localPart ?? '') : ''))];
  return list.some((x) => lower(x) === lp);
}

function warmupLimit(domain: Row, dayStart: number): number | null {
  if (!domain.warmup_started_on) return null;
  const start = Date.parse(`${String(domain.warmup_started_on).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(start)) return null;
  const idx = Math.max(0, Math.floor((dayStart - start) / DAY));
  const plan = Array.isArray(domain.warmup_plan) && domain.warmup_plan.length && domain.warmup_plan.every((x: unknown) => Number.isFinite(Number(x)))
    ? (domain.warmup_plan as unknown[]).map(Number) : [...DEFAULT_WARMUP];
  return idx < plan.length ? plan[idx]! : null;
}

// ── The text column (package 4.5) ────────────────────────────────────────────────────────────────────

/** Text columns of the gate table. `marketing` = broadcast, sequence AutoText or journey send_text. */
type TextColumn = 'marketing' | 'reply' | 'keyword' | 'confirmation';
interface TextCand {
  input: GateInput; col: TextColumn; phone: ParsedPhone | null; badNumber: string | null; missing: string | null;
  template: Row | null; broadcast: Row | null; enrollment: Row | null; run: Row | null; inbound: Row | null; window: SendWindow | null;
}
/** The continental US zones, east to west: an unknown zone may be texted only when it is daytime in all of them. */
const US_ZONES = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles'];
const CARRIER = new Set(['CarrierInvalid', 'Landline', 'CarrierBlocked']);
const MARKETING_ORIGINS = ['Broadcast', 'Sequence', 'Journey'];
const SUPPRESSION_WORDS: Record<string, string> = {
  Stop: 'the person replied STOP', CarrierInvalid: 'the carrier says the number is invalid', Landline: 'the number is a landline',
  CarrierBlocked: 'the carrier blocked texts to it', Manual: 'added by hand',
  Erased: 'erased on request',
};
const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** The template id of a journey `send_text` step in the run's current graph, or null. */
function journeyTextTemplateId(r: Row | undefined, stepId: string): string | null {
  const g = r?.graph as { steps?: Record<string, { type?: unknown; config?: { templateId?: unknown } }> } | null | undefined;
  const step = g?.steps && Object.hasOwn(g.steps, stepId) ? g.steps[stepId] : undefined;
  return step?.type === 'send_text' && typeof step.config?.templateId === 'string' ? step.config.templateId : null;
}

/** The text column: rows 1 to 10 plus 5a, one query per check for the whole batch. Never writes. */
async function runText(ctx: Ctx, inputs: GateInput[]): Promise<Outcome[]> {
  if (inputs.length === 0) return [];
  const db = ctx.db;
  const settings = await textSettingsRow(ctx);
  const nows = inputs.map((i) => i.now.getTime());
  const now0 = Math.min(...nows), nowMax = Math.max(...nows);

  // Sources, read from the stored rows the SendSource names.
  const bIds = uniq(inputs.map((i) => ('broadcastId' in i.source ? i.source.broadcastId : null)));
  const broadcasts = byId(bIds.length ? await rows(db, sql`select "id", "medium", "status", "text_template_id" from "broadcast"
    where "id" = ${anyOf(bIds)} and not "is_deleted"`) : []);
  const eIds = uniq(inputs.map((i) => ('enrollmentId' in i.source ? i.source.enrollmentId : null)));
  const enrollRows = eIds.length ? await rows(db, sql`
    select e."id", e."contact_id", e."status", e."sequence_id", e."variants", q."send_window", q."is_deleted" as "seq_deleted"
    from "enrollment" e left join "sequence" q on q."id" = e."sequence_id" where e."id" = ${anyOf(eIds)}`) : [];
  const enrollments = byId(enrollRows);
  const seqIds = uniq(enrollRows.map((e) => e.sequence_id as string));
  const steps = new Map<string, Row>();
  if (seqIds.length) {
    for (const s of await rows(db, sql`select "sequence_id", "step_number", "type", "text_template_id", "is_active" from "sequence_step"
      where "sequence_id" = ${anyOf(seqIds)} and not "is_deleted"`)) steps.set(`${s.sequence_id}|${s.step_number}`, s);
  }
  const rIds = uniq(inputs.map((i) => ('automationRunId' in i.source ? i.source.automationRunId : null)));
  const runs = byId(rIds.length ? await rows(db, sql`
    select r."id", r."automation_id", r."contact_id", r."status", r."entry_number", a."status" as "aut_status", a."is_deleted" as "aut_deleted", v."graph"
    from "automation_run" r join "automation" a on a."id" = r."automation_id"
      left join "automation_version" v on v."automation_id" = a."id" and v."version_number" = a."current_version" and not v."is_deleted"
    where r."id" = ${anyOf(rIds)}`) : []);
  const iIds = uniq(inputs.map((i) => ('inboundTextId' in i.source ? i.source.inboundTextId : null)));
  const inbounds = byId(iIds.length ? await rows(db, sql`select "id", "from_phone", "keyword", "received_at" from "inbound_text"
    where "id" = ${anyOf(iIds)}`) : []);
  const evIds = uniq(inputs.map((i) => ('consentEventId' in i.source ? i.source.consentEventId : null)));
  const events = byId(evIds.length ? await rows(db, sql`select "id", "phone" from "text_consent_event" where "id" = ${anyOf(evIds)}`) : []);
  const tplIds = uniq(inputs.map((i): string | null => {
    const s = i.source;
    if ('broadcastId' in s) return (broadcasts.get(s.broadcastId)?.text_template_id as string) ?? null;
    if ('enrollmentId' in s) {
      const e = enrollments.get(s.enrollmentId);
      return e ? ((steps.get(`${e.sequence_id}|${s.stepNumber}`)?.text_template_id as string) ?? null) : null;
    }
    if ('automationRunId' in s) return journeyTextTemplateId(runs.get(s.automationRunId), s.stepId);
    return null;
  }));
  const templates = byId(tplIds.length ? await rows(db, sql`select "id", "status", "allow_repeat" from "text_template"
    where "id" = ${anyOf(tplIds)} and not "is_deleted"`) : []);

  const cands = inputs.map((input) => classifyText(input, settings, { broadcasts, enrollments, steps, runs, inbounds, events, templates }));
  const live = cands.filter((c) => !c.badNumber && !c.missing);
  const phones = uniq(live.map((c) => c.phone!.e164));

  const contactIds = uniq(live.map((c) => c.input.contactId));
  const contacts = byId(contactIds.length ? await rows(db, sql`
    select "id", "is_deleted", "merged_into_id", "time_zone", "text_number" from "contact" where "id" = ${anyOf(contactIds)}`) : []);

  // Live number suppressions, with the inbound text whose STOP created each (the STOP-confirmation exception).
  const sups = groupBy(phones.length ? await rows(db, sql`select n."phone", n."reason", e."inbound_text_id" from "number_suppression" n
    left join "text_consent_event" e on e."id" = n."source_event_id" where n."phone" = ${anyOf(phones)} and n."lifted_at" is null`) : [], 'phone');

  // Text consent per number: every event, oldest first.
  const consentEvents = groupBy(phones.length ? await rows(db, sql`select "phone", "action" from "text_consent_event"
    where "phone" = ${anyOf(phones)} order by "occurred_at", "created_date", "id"`) : [], 'phone');

  // Texts in from each number replied to, over the last day (conversation window and the 60-minute quiet-hours exemption).
  const replyPhones = uniq(live.filter((c) => c.col === 'reply').map((c) => c.phone!.e164));
  const inboundAt = groupBy(replyPhones.length ? await rows(db, sql`select "from_phone", "received_at" from "inbound_text"
    where "from_phone" = ${anyOf(replyPhones)} and "received_at" > ${ts(new Date(now0 - DAY))} and "received_at" <= ${ts(new Date(nowMax))}`) : [],
  'from_phone');

  // Numbers with a Sent opt-in confirmation (row 5a).
  const mktPhones = uniq(live.filter((c) => c.col === 'marketing').map((c) => c.phone!.e164));
  const confirmed = new Set(mktPhones.length ? (await rows<{ p: string }>(db, sql`select distinct "to_phone" as "p" from "send"
    where "to_phone" = ${anyOf(mktPhones)} and "origin" = 'Confirmation' and "status" = 'Sent'`)).map((r) => r.p) : []);

  // The candidates' own Send rows: the rendered length (row 6) and queue position (row 8).
  const sendIds = uniq(live.map((c) => c.input.sendId || null));
  const own = byId(sendIds.length ? await rows(db, sql`
    select "id", "segments", coalesce("scheduled_for", "created_date") as "at" from "send" where "id" = ${anyOf(sendIds)}`) : []);
  const batchIds = new Set(sendIds);

  // No-repeat: Sent texts per (template, contact), (sequence, step, contact), (automation, step, contact, entry); keyword replies per inbound.
  const mkt = live.filter((c) => c.col === 'marketing');
  const byTemplate = mkt.filter((c) => c.broadcast);
  const sentTemplate = new Set<string>();
  if (byTemplate.length) {
    for (const r of await rows(db, sql`select distinct "text_template_id", "contact_id" from "send" where "medium" = 'Text' and "status" = 'Sent'
      and "text_template_id" = ${anyOf(byTemplate.map((c) => c.template!.id as string))}
      and "contact_id" = ${anyOf(byTemplate.map((c) => c.input.contactId))}`)) sentTemplate.add(`${r.text_template_id}|${r.contact_id}`);
  }
  const bySeq = mkt.filter((c) => c.enrollment);
  const sentStep = new Set<string>();
  if (bySeq.length) {
    for (const r of await rows(db, sql`select distinct e."sequence_id", s."step_number", s."contact_id" from "send" s
      join "enrollment" e on e."id" = s."enrollment_id" where s."medium" = 'Text' and s."status" = 'Sent'
      and e."sequence_id" = ${anyOf(bySeq.map((c) => c.enrollment!.sequence_id as string))}
      and s."contact_id" = ${anyOf(bySeq.map((c) => c.input.contactId))}`)) sentStep.add(`${r.sequence_id}|${r.step_number}|${r.contact_id}`);
  }
  const byRun = mkt.filter((c) => c.run);
  const sentJourney = new Set<string>();
  if (byRun.length) {
    for (const r of await rows(db, sql`select distinct r."automation_id", s."automation_step_id", s."contact_id", r."entry_number" from "send" s
      join "automation_run" r on r."id" = s."automation_run_id" where s."medium" = 'Text' and s."status" = 'Sent' and s."origin" = 'Journey'
      and r."automation_id" = ${anyOf(byRun.map((c) => c.run!.automation_id as string))}
      and s."contact_id" = ${anyOf(byRun.map((c) => c.input.contactId))}`)) {
      sentJourney.add(`${r.automation_id}|${r.automation_step_id}|${r.contact_id}|${r.entry_number}`);
    }
  }
  const kwInbounds = uniq(live.filter((c) => c.col === 'keyword').map((c) => c.inbound!.id as string));
  const keywordReplies = groupBy(kwInbounds.length ? await rows(db, sql`select "id", "inbound_text_id" from "send" where "origin" = 'Keyword'
    and "inbound_text_id" = ${anyOf(kwInbounds)} and "status" in ('Queued', 'Sending', 'Sent', 'Unknown')`) : [], 'inbound_text_id');

  // Frequency cap: Sent or Queued marketing texts to the number in the rolling window (never email, replies, keywords or confirmations).
  const capCount = num(settings.CapCount, 2), capDays = num(settings.CapDays, 7);
  const capFrom = new Date(now0 - capDays * DAY), capTo = new Date(nowMax + capDays * DAY);
  const capRows = groupBy(mktPhones.length ? await rows(db, sql`
    select "id", "to_phone", "status", coalesce("sent_at", "scheduled_for", "created_date") as "at" from "send"
    where "medium" = 'Text' and "to_phone" = ${anyOf(mktPhones)} and "class" = 'Marketing' and "origin" = ${anyOf(MARKETING_ORIGINS)}
      and (("status" = 'Sent' and "sent_at" >= ${ts(capFrom)}) or ("status" = 'Queued' and coalesce("scheduled_for", "created_date") >= ${ts(capFrom)}
      and coalesce("scheduled_for", "created_date") < ${ts(capTo)}))`) : [], 'to_phone');

  // Rate: texts handed to the provider in the minute before now (batch members count as they pass).
  const perMinute = num(settings.PerMinute, 60);
  const recent = live.length ? (await rows<{ id: string; at: unknown }>(db, sql`select "id", coalesce("sending_at", "sent_at") as "at" from "send"
    where "medium" = 'Text' and "status" in ('Sending', 'Sent', 'Unknown')
      and coalesce("sending_at", "sent_at") > ${ts(new Date(now0 - MIN))} and coalesce("sending_at", "sent_at") <= ${ts(new Date(nowMax))}`))
    .filter((r) => !batchIds.has(r.id)).map((r) => ms(r.at)!) : [];

  const S: TextShared = { settings, contacts, sups, consentEvents, inboundAt, confirmed, own, sentTemplate, sentStep, sentJourney, keywordReplies, capRows };
  const B: TextBatch = { capCount, capDays, perMinute, recent, batchCap: new Map(), batchRate: 0, batchIds };
  return cands.map((c): Outcome => {
    const d = decideText(c, S, B);
    if (d.decision.outcome === 'send') {
      B.batchRate += 1;
      if (c.col === 'marketing') B.batchCap.set(c.phone!.e164, (B.batchCap.get(c.phone!.e164) ?? 0) + 1);
    }
    return d;
  });
}

function classifyText(input: GateInput, settings: Row, L: {
  broadcasts: Map<string, Row>; enrollments: Map<string, Row>; steps: Map<string, Row>; runs: Map<string, Row>; inbounds: Map<string, Row>;
  events: Map<string, Row>; templates: Map<string, Row>;
}): TextCand {
  const s = input.source;
  const col: TextColumn = 'reply' in s ? 'reply' : 'keyword' in s ? 'keyword' : 'confirmation' in s ? 'confirmation' : 'marketing';
  const c: TextCand = { input, col, phone: null, badNumber: null, missing: null, template: null, broadcast: null, enrollment: null, run: null, inbound: null, window: null };
  const p = parsePhone(typeof input.address === 'string' ? input.address : '');
  if ('error' in p) return { ...c, badNumber: p.error };
  c.phone = p;
  const ready = (id: string | null, what: string): TextCand => {
    const t = id ? L.templates.get(id) : undefined;
    if (!t) return { ...c, missing: `${what} has no text template, or it was deleted.` };
    if (t.status !== 'Ready') return { ...c, missing: `${what}'s text template is not approved (Ready) yet.` };
    return { ...c, template: t };
  };
  if ('broadcastId' in s) {
    const b = L.broadcasts.get(s.broadcastId);
    if (!b) return { ...c, missing: 'The broadcast no longer exists.' };
    if (b.medium !== 'Text') return { ...c, missing: 'This broadcast sends email, not texts.' };
    if (b.status === 'Cancelled') return { ...c, missing: 'The broadcast was cancelled.' };
    return { ...ready((b.text_template_id as string) ?? null, 'The broadcast'), broadcast: b };
  }
  if ('enrollmentId' in s) {
    const e = L.enrollments.get(s.enrollmentId);
    if (!e || e.seq_deleted !== false) return { ...c, missing: 'The sequence enrolment or its sequence no longer exists.' };
    if (e.contact_id !== input.contactId) return { ...c, missing: 'The enrolment is for another contact.' };
    if (e.status !== 'Active') return { ...c, missing: `The enrolment is ${String(e.status).toLowerCase()}, not active.` };
    const step = L.steps.get(`${e.sequence_id}|${s.stepNumber}`);
    if (!step || step.is_active === false) return { ...c, missing: `Step ${s.stepNumber} of the sequence does not exist or is turned off.` };
    if (step.type !== 'AutoText') return { ...c, missing: `Step ${s.stepNumber} of the sequence is not a text step.` };
    return { ...ready((step.text_template_id as string) ?? null, `Step ${s.stepNumber}`), enrollment: e, window: parseWindow(e.send_window) };
  }
  if ('automationRunId' in s) {
    const r = L.runs.get(s.automationRunId);
    if (!r || r.aut_deleted !== false) return { ...c, missing: 'The journey run or its automation no longer exists.' };
    if (r.contact_id !== input.contactId) return { ...c, missing: 'The journey run is for another contact.' };
    if (r.status === 'Exited' || r.aut_status === 'Archived') return { ...c, missing: 'The contact has left this journey.' };
    const t = journeyTextTemplateId(r, s.stepId);
    if (!t) return { ...c, missing: `Step "${s.stepId}" is not a text step of this journey.` };
    return { ...ready(t, `Step "${s.stepId}"`), run: r };
  }
  if ('reply' in s || 'keyword' in s) {
    const i = L.inbounds.get(s.inboundTextId);
    if (!i) return { ...c, missing: 'The text being answered no longer exists.' };
    if (i.from_phone !== p.e164) return { ...c, missing: 'The text being answered came from another number.' };
    if ('keyword' in s) {
      if (settings.KeywordReplies !== 'Ops') return { ...c, missing: 'Keyword replies are sent by Twilio (KeywordReplies is Provider), not by Ops.' };
      if (i.keyword !== s.keyword) return { ...c, missing: `The text being answered is not the keyword ${s.keyword.toUpperCase()}.` };
    }
    return { ...c, inbound: i };
  }
  if ('confirmation' in s) {
    const e = L.events.get(s.consentEventId);
    if (!e) return { ...c, missing: 'The consent event this confirms no longer exists.' };
    if (e.phone !== p.e164) return { ...c, missing: 'The consent event this confirms is for another number.' };
    return c;
  }
  return { ...c, missing: 'This source sends email; it cannot send a text.' };
}

interface TextShared {
  settings: Row; contacts: Map<string, Row>; sups: Map<string, Row[]>; consentEvents: Map<string, Row[]>; inboundAt: Map<string, Row[]>;
  confirmed: Set<string>; own: Map<string, Row>; sentTemplate: Set<string>; sentStep: Set<string>; sentJourney: Set<string>;
  keywordReplies: Map<string, Row[]>; capRows: Map<string, Row[]>;
}
interface TextBatch {
  capCount: number; capDays: number; perMinute: number; recent: number[]; batchCap: Map<string, number>; batchRate: number; batchIds: Set<string>;
}

function decideText(c: TextCand, S: TextShared, B: TextBatch): Outcome {
  const { input, col } = c;
  const now = input.now.getTime();
  const sets = S.settings;

  // 1. Number valid, contact live (a keyword reply checks only the number).
  if (c.badNumber) return block('invalid_number', `"${String(input.address ?? '').slice(0, 40)}" cannot receive texts: ${c.badNumber}`);
  if (c.missing) return block('cancelled', c.missing);
  const phone = c.phone!.e164;
  const contact = S.contacts.get(input.contactId);
  if (col !== 'keyword') {
    if (!contact || contact.is_deleted) return block('contact_deleted', 'The contact has been deleted.');
    if (contact.merged_into_id) return block('contact_deleted', 'The contact was merged into another contact; text that one instead.');
    if (contact.text_number !== phone) return block('invalid_number', `${phone} is not the contact's text number (their mobile, else their phone).`);
  }

  // 2. Country.
  const allowed = Array.isArray(sets.AllowedCountries) ? (sets.AllowedCountries as unknown[]).map(String) : ['US'];
  if (!allowed.includes(c.phone!.country)) {
    return block('country_not_allowed', `${phone} is a ${c.phone!.country === 'CA' ? 'Canadian' : 'non-US'} number; texts go only to ${allowed.join(', ')} numbers.`);
  }

  // 3. Channel ready (a keyword reply needs only Enabled and a sender number).
  if (sets.Enabled !== true || !str(sets.SenderNumber).trim()) {
    return block('text_channel_unready', sets.Enabled !== true ? 'Texts are turned off in text settings.' : 'There is no sender number in text settings.');
  }
  if (col !== 'keyword' && (sets.BrandStatus !== 'Verified' || sets.CampaignStatus !== 'Verified')) {
    return block('text_channel_unready', `Texting needs A2P 10DLC registration: the brand is ${String(sets.BrandStatus ?? 'Unregistered').toLowerCase()} `
      + `and the campaign is ${String(sets.CampaignStatus ?? 'Unregistered').toLowerCase()}; both must be verified.`);
  }

  // 4. Suppression per number. Only the STOP confirmation passes, and only the Stop row its own inbound created.
  const ownStop = (r: Row) => col === 'keyword' && (input.source as { keyword: string }).keyword === 'Stop' && r.reason === 'Stop'
    && r.inbound_text_id === c.inbound!.id;
  const reasons = (S.sups.get(phone) ?? []).filter((r) => !ownStop(r)).map((r) => r.reason as string);
  if (reasons.includes('Stop')) return block('suppressed_stop', `${phone} replied STOP; only the person can turn texts back on, by replying START.`);
  const carrier = reasons.find((r) => CARRIER.has(r));
  if (carrier) return block('suppressed_carrier', `${phone} is suppressed: ${SUPPRESSION_WORDS[carrier]}.`);
  // Manual, Erased and any later reason: a live suppression always blocks.
  const other = reasons[0];
  if (other) return block('suppressed_manual', `${phone} is suppressed for texts (${SUPPRESSION_WORDS[other] ?? other}).`);

  // 5. Consent per number: never default, never implied, never email consent. Keyword replies skip it.
  const lastInbound = (S.inboundAt.get(phone) ?? []).map((r) => ms(r.received_at)!).filter((t) => t <= now).reduce((a, t) => Math.max(a, t), -Infinity);
  if (col !== 'keyword') {
    const evs = S.consentEvents.get(phone) ?? [];
    let state: 'in' | 'out' | 'none' = 'none';
    for (const e of evs) state = e.action === 'OptOut' ? 'out' : e.action === 'Resubscribe' ? 'in' : state === 'out' ? 'out' : 'in';
    const latest = evs.length ? (evs[evs.length - 1]!.action as string) : null;
    if (state === 'out') {
      return block('text_opted_out', latest === 'OptOut' ? `${phone} opted out of texts.`
        : `${phone} opted out of texts; a later opt-in does not turn texts back on: the person must reply START.`);
    }
    if (col === 'confirmation' && latest !== 'OptIn') {
      return block('no_text_consent', 'The opt-in this confirms is no longer the number\'s latest consent, so no confirmation text is due.');
    }
    if (col === 'reply' && state !== 'in' && !(lastInbound > now - DAY)) {
      return block('no_conversation', `${phone} has not texted in the last 24 hours and has not given written consent to texts, so a reply cannot go.`);
    }
    if (col === 'marketing' && state !== 'in') {
      return block('no_text_consent', `${phone} has not given express written consent to texts (email consent does not count).`);
    }
  }

  // 5a. The opt-in confirmation is Sent before any marketing text (Addition A).
  if (col === 'marketing' && !S.confirmed.has(phone)) {
    return block('awaiting_confirmation_text', `The opt-in confirmation text to ${phone} has not been sent yet; marketing texts wait for it.`);
  }

  // 6. Content: the rendered body (stored on the Send) within MaxSegments.
  const mine = input.sendId ? S.own.get(input.sendId) : undefined;
  const maxSeg = num(sets.MaxSegments, 4);
  if ((col === 'marketing' || col === 'reply') && mine && num(mine.segments, 0) > maxSeg) {
    return block('text_too_long', `The text is ${mine.segments} segments long; the limit is ${maxSeg}.`);
  }

  // 7. No-repeat.
  if (col === 'marketing') {
    if (c.run) {
      const step = (input.source as { stepId: string }).stepId;
      if (S.sentJourney.has(`${c.run.automation_id}|${step}|${input.contactId}|${c.run.entry_number}`)) {
        return block('already_sent', 'The contact already received this text step of the journey on this entry.');
      }
    } else if (c.enrollment) {
      const step = (input.source as { stepNumber: number }).stepNumber;
      const v = c.enrollment.variants as { allowRepeatFrom?: unknown } | null | undefined;
      const from = v && typeof v === 'object' ? Number(v.allowRepeatFrom) : NaN;
      if (!(Number.isFinite(from) && from <= step) && S.sentStep.has(`${c.enrollment.sequence_id}|${step}|${input.contactId}`)) {
        return block('already_sent', `The contact already received text step ${step} of this sequence.`);
      }
    } else if (c.template!.allow_repeat !== true && S.sentTemplate.has(`${c.template!.id}|${input.contactId}`)) {
      return block('already_sent', 'The contact already received this text.');
    }
  }
  if (col === 'keyword' && (S.keywordReplies.get(c.inbound!.id as string) ?? []).some((r) => r.id !== input.sendId)) {
    return block('already_sent', 'This keyword already has its one reply.');
  }

  // 8. Frequency cap per number (marketing texts only; never counted against the email cap).
  if (col === 'marketing') {
    const ahead = (r: Row) => {
      if (r.id === input.sendId || B.batchIds.has(r.id as string)) return false;
      if (r.status !== 'Queued' || !mine) return true;
      const a = ms(r.at)!, b = ms(mine.at)!;
      return a < b || (a === b && (r.id as string) < (mine.id as string));
    };
    const counted = (S.capRows.get(phone) ?? []).filter(ahead).length + (B.batchCap.get(phone) ?? 0);
    if (counted >= B.capCount) {
      return block('frequency_capped', `${phone} already has ${counted} marketing texts in the last ${B.capDays} days (limit ${B.capCount}).`);
    }
  }

  // 9. Quiet hours (and a sequence's send window). Keyword replies are exempt; so is a reply within 60 minutes of their text.
  if (col !== 'keyword' && !(col === 'reply' && lastInbound > now - HOUR)) {
    const quiet = { start: num(sets.QuietStartMinute, 1260), end: num(sets.QuietEndMinute, 480) };
    const zoneOf = (z: unknown) => (typeof z === 'string' && z && fmt(z) ? z : null);
    const tz = zoneOf(contact?.time_zone) ?? zoneOf(c.phone!.timeZone);
    const t = tz ? nextAllowed(input.now, tz, quiet, c.window) : nextAllowedEverywhere(input.now, quiet, c.window);
    if (t) {
      const where = tz ?? 'every continental US time zone, since the number\'s zone is unknown';
      return t.reason === 'send_window'
        ? defer('send_window', t.at, `It is outside the sequence's send window for the contact (${where}).`)
        : defer('quiet_hours', t.at, `It is quiet hours for texts (${where}).`);
    }
  }

  // 10. Rate: PerMinute texts handed over in the last minute (keyword replies count but are never deferred).
  if (col !== 'keyword') {
    const inWindow = B.recent.filter((t) => t > now - MIN && t <= now);
    if (inWindow.length + B.batchRate >= B.perMinute) {
      const oldest = inWindow.length ? Math.min(...inWindow) : now;
      return defer('text_rate', new Date(Math.max(oldest + MIN, now + 1000)), `${B.perMinute} texts already went out in the last minute.`);
    }
  }

  const ticket = { sendId: input.sendId ?? '', address: input.address, issuedAt: input.now.toISOString() } as unknown as GateTicket;
  return {
    decision: { outcome: 'send', ticket },
    note: 'It passes every text check: number, country, channel, suppression, consent, confirmation, length, repeats, cap, quiet hours and rate.',
  };
}

/** Like nextAllowed, but allowed only at times allowed in every continental US zone at once. */
function nextAllowedEverywhere(nowD: Date, quiet: { start: number; end: number }, win: SendWindow | null): { reason: DeferReason; at: Date } | null {
  let t = nowD.getTime();
  let first: DeferReason | null = null;
  for (let k = 0; k < 24; k++) {
    let latest: number | null = null;
    for (const z of US_ZONES) {
      const r = nextAllowed(new Date(t), z, quiet, win);
      if (!r) continue;
      first ??= r.reason;
      latest = Math.max(latest ?? 0, r.at.getTime());
    }
    if (latest == null) return first ? { reason: first, at: new Date(t) } : null;
    t = latest;
  }
  return { reason: first ?? 'quiet_hours', at: new Date(t) };
}

// ── Time zones ───────────────────────────────────────────────────────────────────────────────────────

const fmts = new Map<string, Intl.DateTimeFormat | null>();
function fmt(tz: string): Intl.DateTimeFormat | null {
  if (!fmts.has(tz)) {
    try {
      fmts.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }));
    } catch {
      fmts.set(tz, null);
    }
  }
  return fmts.get(tz)!;
}
function zoneOr(tz: string | undefined, fallback: string | undefined): string {
  if (tz && fmt(tz)) return tz;
  return fallback && fmt(fallback) ? fallback : 'America/Chicago';
}
/** Minutes to add to UTC to get wall-clock time in `tz` at instant `t`. */
function offsetMin(tz: string, t: number): number {
  const p = Object.fromEntries(fmt(tz)!.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const wall = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour! % 24, +p.minute!);
  return Math.round((wall - Math.floor(t / MIN) * MIN) / MIN);
}
/** The cap a mailbox sends at per day across all its sequences when none is set (Q2). */
export const DEFAULT_MAILBOX_DAILY_CAP = 200;
/** A mailbox's daily cap: its DailySendCap, or 200 when that is blank. */
export function mailboxDailyCap(v: unknown): number {
  const n = Number(v);
  return v == null || !Number.isFinite(n) || n < 1 ? DEFAULT_MAILBOX_DAILY_CAP : Math.floor(n);
}
/** The zone a mailbox's day is counted in: its owner's, else the org default zone, else America/Chicago. */
export function mailboxZone(ownerZone: unknown, orgDefault: unknown): string {
  return zoneOr(typeof ownerZone === 'string' ? ownerZone : undefined, typeof orgDefault === 'string' ? orgDefault : undefined);
}
/** The calendar day containing `at` in time zone `tz` (an unknown zone falls back to America/Chicago), as UTC instants. */
export function localDay(tz: string, at: Date): { start: Date; end: Date } {
  const zone = zoneOr(tz, undefined);
  const t = at.getTime();
  const off = offsetMin(zone, t);
  const day0 = Math.floor((Math.floor(t / MIN) + off) / 1440);
  const edge = (d: number) => {
    let u = (d * 1440 - off) * MIN;
    const o2 = offsetMin(zone, u);
    if (o2 !== off) u = (d * 1440 - o2) * MIN;
    return new Date(u);
  };
  return { start: edge(day0), end: edge(day0 + 1) };
}
function parseWindow(v: unknown): SendWindow | null {
  if (!v || typeof v !== 'object') return null;
  const w = v as Partial<SendWindow>;
  if (!Array.isArray(w.days) || typeof w.startMinute !== 'number' || typeof w.endMinute !== 'number') return null;
  return { days: w.days.map(Number), startMinute: w.startMinute, endMinute: w.endMinute };
}
const inRange = (m: number, start: number, end: number) => (start === end ? true : start < end ? m >= start && m < end : m >= start || m < end);

/**
 * Null when `now` is allowed; else the first failing reason and the next allowed minute. Quiet hours: sending is allowed
 * from QuietEnd to QuietStart local time. Send window days are ISO weekdays (1 Monday … 7 Sunday; 0 is also Sunday).
 */
function nextAllowed(nowD: Date, tz: string, quiet: { start: number; end: number } | null, win: SendWindow | null): { reason: DeferReason; at: Date } | null {
  if (!quiet && !win) return null;
  const now = nowD.getTime();
  const off = offsetMin(tz, now);
  const local = Math.floor(now / MIN) + off; // local wall-clock minutes since the epoch
  const days = win ? new Set(win.days.map((d) => (d === 0 ? 7 : d))) : null;
  const quietOk = (L: number) => !quiet || inRange(((L % 1440) + 1440) % 1440, quiet.end, quiet.start);
  const winOk = (L: number) => {
    if (!win) return true;
    const m = ((L % 1440) + 1440) % 1440;
    const dow = ((Math.floor(L / 1440) + 3) % 7 + 7) % 7 + 1; // 1970-01-01 was a Thursday (ISO 4)
    // A window that wraps midnight belongs to the day it starts on.
    if (win.startMinute > win.endMinute && m < win.endMinute) return days!.has(dow === 1 ? 7 : dow - 1);
    return days!.has(dow) && inRange(m, win.startMinute, win.endMinute);
  };
  const reason: DeferReason | null = !quietOk(local) ? 'quiet_hours' : !winOk(local) ? 'send_window' : null;
  if (!reason) return null;
  const day0 = Math.floor(local / 1440);
  let best = Infinity;
  for (let k = 0; k <= 8; k++) {
    for (const s of [0, quiet?.end, win?.startMinute]) {
      if (s == null) continue;
      const L = (day0 + k) * 1440 + s;
      if (L > local && L < best && quietOk(L) && winOk(L)) best = L;
    }
  }
  if (!Number.isFinite(best)) return { reason, at: new Date(now + 7 * DAY) };
  let at = (best - off) * MIN;
  const off2 = offsetMin(tz, at);
  if (off2 !== off) at = (best - off2) * MIN;
  return { reason, at: new Date(Math.max(at, now + MIN)) };
}

// ── Small helpers ────────────────────────────────────────────────────────────────────────────────────

function byId(rs: Row[]): Map<string, Row> { return new Map(rs.map((r) => [r.id as string, r])); }
function groupBy(rs: Row[], key: string): Map<string, Row[]> {
  const m = new Map<string, Row[]>();
  for (const r of rs) { const k = r[key] as string; const list = m.get(k); if (list) list.push(r); else m.set(k, [r]); }
  return m;
}
function num(v: unknown, fallback: number): number { const n = Number(v); return v == null || Number.isNaN(n) ? fallback : n; }
/** A timestamp parameter. */
function ts(d: Date): SQL { return sql`${d.toISOString()}::timestamptz`; }
function after(now: number, t: number): Date { return new Date(Math.max(t, now + MIN)); }
