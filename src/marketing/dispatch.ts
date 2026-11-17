/**
 * Dispatch of queued sends, at most once (package 2.7).
 *
 * Order per send: the gate passes it, Status Sending with SendingAt is committed, then merge and deliver, then Sent with
 * the provider id. A provider refusal (an OpsError, so the message was not accepted) is retried by re-queuing up to
 * 3 times, then Failed. Any other error after the hand-over (a crash, a lost response) leaves the send Sending; after
 * 15 minutes it becomes Unknown and is never sent again. 2.W reconciles it to Sent from the provider event's send_id.
 *
 * Origins (PM decision): Broadcast sends of a broadcast in Status Sending (A/B held sends wait for the winner), and Journey
 * sends (3.10), gated again with their stored run and step.
 * Sequence sends, including deferred ones left Queued with ScheduledFor, are never touched here: 2.8 delivers its own,
 * so dispatching them here could send twice. Test and Operational sends are delivered by 2.11 directly.
 *
 * Texts (4.5, Medium Text): every origin is dispatched here, the only caller of deliverText. Each is rendered and stored
 * on its Send, gated again, committed Sending, then handed to the text channel with the same at-most-once rules.
 */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { deliver } from '../integrations/outbound/channel';
import { deliverText, getTextChannel } from '../integrations/outbound/text';
import { emailChannel } from '../integrations/ses';
import { withTx, type Ctx } from '../platform/context';
import { OpsError } from '../platform/errors';
import { enqueue, register, schedule, systemCtx, type JobInfo } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { loadRaw } from '../platform/records';
import { checkAutoPause, refreshCounters, settleBroadcasts } from './broadcast';
import { noteCampaignActivity } from './campaigns';
import { evaluate } from './gate';
import { loadRawMany, mergeBatch, mergeInBatch, prefetchRecipients } from './merge';
import type { OutboundText } from './p4-types';
import { recordTextConsent, suppressNumber } from './sms-consent';
import { renderText } from './sms-content';
import { countSegments } from './sms-segments';
import { textSettingsRow } from './sms-setup';
import type { AbTest, GateInput, GateTicket } from './types';

const MIN = 60_000;
const UNKNOWN_AFTER = 15 * MIN;
const MAX_RETRIES = 3;
const DEFAULT_LIMIT = 500;
const DELIVER_CHUNK = 100;

interface Claimed {
  id: string; contact_id: string; to_address: string; origin: string; broadcast_id: string | null; enrollment_id: string | null;
  step_number: number | null; email_id: string | null; email_version_id: string | null; variant: string | null; class: string; channel: string;
  sending_domain_id: string | null; mailbox_connection_id: string | null; thread_id: string | null; block_detail: string | null;
  automation_run_id: string | null; automation_step_id: string | null;
}
type Result = { sent: number; blocked: number; deferred: number; failed: number };

/**
 * Claims due Queued sends (FOR UPDATE SKIP LOCKED, up to `limit`, default 500), re-runs the gate (ThrottlePerHour and the
 * domain warm-up limit defer there), and delivers. Sending older than 15 minutes becomes Unknown and is never resent.
 * Called outside a transaction, each step commits on its own. Inside one (the `mkt.dispatch` job), it claims and commits
 * Sending with the job, and delivery runs in `mkt.dispatch.deliver` jobs; `sent` then counts nothing.
 */
export async function dispatchDue(ctx: Ctx, opts?: { now?: Date; limit?: number }): Promise<{ sent: number; blocked: number; deferred: number; failed: number }> {
  const now = opts?.now ?? ctx.now;
  const limit = Math.max(1, Math.min(opts?.limit ?? DEFAULT_LIMIT, 5000));
  const c: Ctx = { ...ctx, now };
  const res: Result = { sent: 0, blocked: 0, deferred: 0, failed: 0 };
  const touched = new Set<string>();

  const claimed = await withTx(c, async (tx) => {
    for (const b of await markUnknown(tx)) touched.add(b);
    // Complaints and bounces arrive between runs: check every sending broadcast before claiming more of it.
    for (const r of await rows<{ id: string }>(tx.db, sql`select "id" from "broadcast" where "status" = 'Sending' and not "is_deleted"`)) {
      await checkAutoPause(tx, r.id);
    }
    const due = await rows<Claimed>(tx.db, sql`
      select s."id", s."contact_id", s."to_address", s."origin", s."broadcast_id", s."enrollment_id", s."step_number", s."email_id", s."email_version_id",
        s."variant", s."class", s."channel", s."sending_domain_id", s."mailbox_connection_id", s."thread_id", s."block_detail",
        s."automation_run_id", s."automation_step_id"
      from "send" s left join "broadcast" b on b."id" = s."broadcast_id"
      where s."status" = 'Queued' and coalesce(s."medium", 'Email') = 'Email' and coalesce(s."scheduled_for", s."created_date") <= ${now.toISOString()}::timestamptz
        and ((s."origin" = 'Broadcast' and b."status" = 'Sending' and not b."is_deleted"
          and (b."ab_test" is null or jsonb_typeof(b."ab_test") <> 'object' or b."winner_variant" is not null or s."variant" is not null))
          or (s."origin" = 'Journey' and s."automation_run_id" is not null and s."automation_step_id" is not null))
      order by coalesce(s."scheduled_for", s."created_date"), s."id"
      limit ${limit} for update of s skip locked`);
    const emails = await gateAndMark(tx, due, res, touched);
    const texts = await claimTexts(tx, limit, res);
    return { emails, texts };
  });

  if (ctx.inTx) {
    // Inside a job transaction nothing commits before the job ends, so delivery gets its own jobs (see deliverJob).
    const all = [...claimed.emails.map((x) => x.send.id), ...claimed.texts.map((x) => x.send.id)];
    for (let i = 0; i < all.length; i += DELIVER_CHUNK) {
      const ids = all.slice(i, i + DELIVER_CHUNK);
      await enqueue(c, 'mkt.dispatch.deliver', { sendIds: ids }, { dedupeKey: `dd:${ids[0]}:${now.toISOString()}`, maxAttempts: 2 });
    }
  } else {
    await deliverAll(c, claimed.emails, res, touched);
    await deliverTexts(c, claimed.texts, res);
  }
  await withTx(c, (tx) => finish(tx, touched));
  return res;
}

/** Sends left in Sending for over 15 minutes become Unknown. Returns their broadcasts. */
async function markUnknown(ctx: Ctx): Promise<string[]> {
  const stale = await rows<{ id: string; broadcast_id: string | null; medium: string | null }>(ctx.db, sql`select "id", "broadcast_id", "medium" from "send"
    where "status" = 'Sending' and "sending_at" < ${new Date(ctx.now.getTime() - UNKNOWN_AFTER).toISOString()}::timestamptz for update skip locked`);
  await ledger.update(ctx, 'Send', stale.map((s) => s.id), { Status: 'Unknown' });
  // Text broadcasts are counted and settled by their own package (4.7), not by the email broadcast bookkeeping.
  return [...new Set(stale.filter((s) => s.medium !== 'Text').map((s) => s.broadcast_id).filter((x): x is string => !!x))];
}

/** Gate the claimed rows: block → Blocked, defer → new ScheduledFor, send → Sending with SendingAt. */
async function gateAndMark(ctx: Ctx, due: Claimed[], res: Result, touched: Set<string>): Promise<{ send: Claimed; ticket: GateTicket }[]> {
  if (!due.length) return [];
  const inputs = due.map((s): GateInput => ({
    source: s.origin === 'Journey' ? { automationRunId: s.automation_run_id!, stepId: s.automation_step_id! } : { broadcastId: s.broadcast_id! },
    sendId: s.id, contactId: s.contact_id, address: s.to_address, channel: 'Ses', now: ctx.now,
  }));
  const ds = await evaluate(ctx, inputs);
  const go: { send: Claimed; ticket: GateTicket }[] = [];
  // Sends with the same outcome patch are written in one statement (a deferred batch shares its retry time and reason).
  const patches = new Map<string, { patch: Row; ids: string[] }>();
  const write = (id: string, patch: Row) => {
    const key = JSON.stringify(patch);
    (patches.get(key) ?? patches.set(key, { patch, ids: [] }).get(key)!).ids.push(id);
  };
  for (let i = 0; i < due.length; i++) {
    const s = due[i]!;
    const d = ds[i]!;
    if (s.broadcast_id) touched.add(s.broadcast_id);
    if (d.outcome === 'block') {
      write(s.id, { Status: 'Blocked', BlockReason: d.reason, BlockDetail: d.detail.slice(0, 1000) });
      res.blocked += 1;
    } else if (d.outcome === 'defer') {
      write(s.id, { Status: 'Queued', ScheduledFor: d.retryAt.toISOString(), DeferReason: d.reason });
      res.deferred += 1;
    } else {
      go.push({ send: s, ticket: d.ticket });
    }
  }
  for (const { patch, ids } of patches.values()) await ledger.update(ctx, 'Send', ids, patch);
  await ledger.update(ctx, 'Send', go.map((g) => g.send.id), { Status: 'Sending', SendingAt: ctx.now.toISOString() });
  return go;
}

/**
 * Merge and deliver each claimed send (already committed as Sending), then record the outcome. One run loads its
 * contacts, journey senders, accounts and open deals in one query each and memoises the sender's grants, the links
 * base and shared rows (6.LF2); a failed batch load falls back to loading per send, so outcomes never change.
 */
async function deliverAll(ctx: Ctx, claimed: { send: Claimed; ticket: GateTicket }[], res: Result, touched: Set<string>): Promise<void> {
  if (!claimed.length) return;
  const channel = emailChannel();
  const cache = new Map<string, Promise<Row | null>>();
  const load = (name: string, id: unknown): Promise<Row | null> => {
    if (typeof id !== 'string' || !id) return Promise.resolve(null);
    const k = `${name}|${id}`;
    if (!cache.has(k)) cache.set(k, loadRaw(ctx, OBJECTS[name]!, id, { unscoped: true }));
    return cache.get(k)!;
  };
  const sentBy = new Map<string, string[]>(); // campaign → contacts
  const journeyCampaign = new Map<string, string | null>(); // run → its automation's campaign
  const batch = mergeBatch();

  // The run's contacts and journey senders, one query each.
  const contacts = await loadRawMany(ctx, OBJECTS.Contact!, claimed.map((c) => c.send.contact_id), { unscoped: true }).catch(() => null);
  const runIds = [...new Set(claimed.map((c) => (c.send.origin === 'Journey' ? c.send.automation_run_id : null)).filter((x): x is string => !!x))];
  const journeys = new Map<string, { who: string | null; campaign: string | null }>();
  if (runIds.length) {
    const found = await rows<{ id: string; who: string | null; campaign: string | null }>(ctx.db, sql`select r."id", coalesce(a."owner_id", a."activated_by_id") as "who",
      a."campaign_id" as "campaign" from "automation_run" r join "automation" a on a."id" = r."automation_id"
      where r."id" in (select jsonb_array_elements_text(${JSON.stringify(runIds)}::jsonb))`).catch(() => null);
    for (const r of found ?? []) journeys.set(r.id, { who: r.who, campaign: r.campaign });
  }

  // What each send needs to merge; a send whose inputs cannot be loaded is refused, as before.
  type Ready = { send: Claimed; ticket: GateTicket; input: { version: Row; send: Row; contact: Row; sender: Row; variant?: { subject?: string; fromName?: string } } };
  const ready: (Ready | { send: Claimed; error: unknown })[] = [];
  for (const { send: s, ticket } of claimed) {
    try {
      const version = await load('EmailVersion', s.email_version_id);
      const contact = contacts ? contacts.get(s.contact_id) ?? null : await loadRaw(ctx, OBJECTS.Contact!, s.contact_id, { unscoped: true });
      if (!version || !contact) throw new OpsError('NOT_FOUND', 'The email version or the contact for this send no longer exists.');
      let senderId: unknown = ctx.actor.userId;
      let variant: { subject?: string; fromName?: string } | undefined;
      if (s.broadcast_id) {
        const b = await load('Broadcast', s.broadcast_id);
        senderId = b?.ApprovedById ?? senderId;
        const v = (b?.AbTest as AbTest | null)?.variants?.find((x) => x.key === s.variant);
        if (v) variant = { ...(v.subject ? { subject: v.subject } : {}), ...(v.fromName ? { fromName: v.fromName } : {}) };
      } else if (s.origin === 'Journey' && s.automation_run_id) {
        // Journey sends go out as the automation's owner, else the person who activated it.
        let a = journeys.get(s.automation_run_id);
        if (!a) {
          [a] = await rows<{ who: string | null; campaign: string | null }>(ctx.db, sql`select coalesce(a."owner_id", a."activated_by_id") as "who",
            a."campaign_id" as "campaign" from "automation_run" r join "automation" a on a."id" = r."automation_id" where r."id" = ${s.automation_run_id}`);
        }
        senderId = a?.who ?? senderId;
        journeyCampaign.set(s.automation_run_id, a?.campaign ?? null);
      }
      const sender = (await load('User', senderId)) ?? { Id: ctx.actor.userId, Name: ctx.actor.name, Email: ctx.actor.email };
      ready.push({ send: s, ticket, input: { version, send: sendRow(s), contact, sender, ...(variant ? { variant } : {}) } });
    } catch (e) {
      ready.push({ send: s, error: e });
    }
  }
  // Accounts and open deals for the whole run, per sender, and audience facts per version with content rules (#35).
  // On failure each send loads its own (the unbatched path).
  const ok = ready.filter((r): r is Ready => 'input' in r);
  await prefetchRecipients(ctx, batch, ok.map((r) => ({ contact: r.input.contact, sender: r.input.sender, version: r.input.version }))).catch(() => {
    batch.accounts.clear();
    batch.deals.clear();
  });

  for (const r of ready) {
    const s = r.send;
    if ('error' in r) {
      await refused(ctx, s, r.error);
      res.failed += 1;
      continue;
    }
    const ticket = r.ticket;
    let msg;
    try {
      msg = await mergeInBatch(ctx, batch, r.input);
    } catch (e) {
      await refused(ctx, s, e);
      res.failed += 1;
      continue;
    }
    let out;
    try {
      out = await deliver(ctx, ticket, s.id, channel, msg);
    } catch (e) {
      if (e instanceof OpsError) {
        await refused(ctx, s, e);
        res.failed += 1;
      } else {
        // The provider may have accepted it: leave it Sending, so it turns Unknown and is never sent again.
        console.error(`[mkt.dispatch ${ctx.requestId}] send ${s.id}: delivery outcome unknown (${e instanceof Error ? e.name : 'error'})`, e);
      }
      continue;
    }
    await ledger.update(ctx, 'Send', [s.id], {
      Status: 'Sent', ProviderMessageId: out.providerMessageId, SentAt: ctx.now.toISOString(), Redirected: out.redirected,
      ...(out.threadId ? { ThreadId: out.threadId } : {}),
    });
    res.sent += 1;
    if (s.broadcast_id) {
      touched.add(s.broadcast_id);
      const b = await load('Broadcast', s.broadcast_id);
      if (typeof b?.CampaignId === 'string') (sentBy.get(b.CampaignId) ?? sentBy.set(b.CampaignId, []).get(b.CampaignId)!).push(s.contact_id);
    } else if (s.origin === 'Journey' && s.automation_run_id) {
      const campaignId = journeyCampaign.get(s.automation_run_id);
      if (campaignId) (sentBy.get(campaignId) ?? sentBy.set(campaignId, []).get(campaignId)!).push(s.contact_id);
    }
  }
  for (const [campaignId, contactIds] of sentBy) await noteCampaignActivity(ctx, { campaignId, contactIds, status: 'Sent', source: 'Send' });
}

/** Not accepted by the provider (or not mergeable): re-queue with the retry count in BlockDetail, Failed after 3 retries. */
async function refused(ctx: Ctx, s: Pick<Claimed, 'id' | 'block_detail'>, e: unknown): Promise<void> {
  const done = Number(/^retries=(\d+)/.exec(s.block_detail ?? '')?.[1] ?? 0);
  const why = e instanceof OpsError ? e.message.slice(0, 300) : 'The message could not be prepared.';
  if (!(e instanceof OpsError)) console.error(`[mkt.dispatch ${ctx.requestId}] send ${s.id}: merge failed`, e);
  if (done < MAX_RETRIES) {
    await ledger.update(ctx, 'Send', [s.id], {
      Status: 'Queued', ScheduledFor: new Date(ctx.now.getTime() + (done + 1) * 5 * MIN).toISOString(), BlockDetail: `retries=${done + 1}; ${why}`,
    });
  } else {
    await ledger.update(ctx, 'Send', [s.id], { Status: 'Failed', BlockDetail: `retries=${MAX_RETRIES}; gave up: ${why}` });
  }
}

async function finish(ctx: Ctx, touched: Set<string>): Promise<void> {
  const list = [...touched];
  if (!list.length) return;
  await refreshCounters(ctx, list);
  for (const id of list) await checkAutoPause(ctx, id);
  await settleBroadcasts(ctx, list);
}

function sendRow(s: Claimed): Row {
  return {
    Id: s.id, ContactId: s.contact_id, ToAddress: s.to_address, Origin: s.origin, BroadcastId: s.broadcast_id, EnrollmentId: s.enrollment_id,
    StepNumber: s.step_number, EmailId: s.email_id, EmailVersionId: s.email_version_id, Variant: s.variant, Class: s.class, Channel: s.channel,
    SendingDomainId: s.sending_domain_id, MailboxConnectionId: s.mailbox_connection_id, ThreadId: s.thread_id,
  };
}

// ── Texts (package 4.5) ──────────────────────────────────────────────────────────────────────────────

/** A text marketing send waits this long behind its number's opt-in confirmation before the gate looks again. */
const CONFIRMATION_WAIT = MIN;
/** Twilio send-API refusals that say something about the number: suppress it (21610: the carrier holds a STOP we missed). */
const TWILIO_NUMBER_ERRORS: Record<string, 'CarrierInvalid' | 'Landline' | 'Stop'> = { 21211: 'CarrierInvalid', 21614: 'Landline', 21610: 'Stop' };

interface TextClaimed {
  id: string; contact_id: string; to_phone: string; origin: string; broadcast_id: string | null; enrollment_id: string | null; step_number: number | null;
  automation_run_id: string | null; automation_step_id: string | null; inbound_text_id: string | null; inbound_keyword: string | null;
  consent_event_id: string | null; text_template_id: string | null; text_body: string | null; from_phone: string | null; short_key: string | null;
  block_detail: string | null;
}
const TEXT_COLS = sql`s."id", s."contact_id", s."to_phone", s."origin", s."broadcast_id", s."enrollment_id", s."step_number", s."automation_run_id",
  s."automation_step_id", s."inbound_text_id", i."keyword" as "inbound_keyword", s."text_template_id", s."text_body", s."from_phone", s."short_key",
  s."block_detail",
  (select e."id" from "text_consent_event" e where e."phone" = s."to_phone" and e."action" = 'OptIn'
    order by (e."confirmation_send_id" = s."id") desc nulls last, e."occurred_at" desc limit 1) as "consent_event_id"`;

/**
 * Claims due Queued text Sends (FOR UPDATE SKIP LOCKED): broadcasts in Status Sending, sequence and journey steps, replies,
 * keyword replies and confirmations. Renders each (stores TextBody, Segments, Encoding, FromPhone, ShortKey, TextVersion),
 * then re-runs the gate and marks the passes Sending.
 */
async function claimTexts(ctx: Ctx, limit: number, res: Result): Promise<{ send: TextClaimed; ticket: GateTicket; msg: OutboundText }[]> {
  const due = await rows<TextClaimed>(ctx.db, sql`select ${TEXT_COLS}
    from "send" s left join "broadcast" b on b."id" = s."broadcast_id" left join "inbound_text" i on i."id" = s."inbound_text_id"
    where s."medium" = 'Text' and s."status" = 'Queued' and coalesce(s."scheduled_for", s."created_date") <= ${ctx.now.toISOString()}::timestamptz
      and ((s."origin" = 'Broadcast' and b."status" = 'Sending' and not b."is_deleted") or s."origin" in ('Sequence', 'Journey', 'Reply', 'Keyword', 'Confirmation'))
    order by coalesce(s."scheduled_for", s."created_date"), s."id"
    limit ${limit} for update of s skip locked`);
  if (!due.length) return [];
  const settings = await textSettingsRow(ctx);
  const failed = new Map<string, unknown>();
  for (const s of due) {
    try {
      Object.assign(s, await renderOne(ctx, s, settings));
    } catch (e) {
      failed.set(s.id, e);
    }
  }
  return gateTexts(ctx, due, res, failed);
}

/** The final body of one text, stored on its Send. Marketing texts render their template; confirmations fill ConfirmationText. */
async function renderOne(ctx: Ctx, s: TextClaimed, settings: Row): Promise<Partial<TextClaimed>> {
  let patch: Row;
  if (s.origin === 'Broadcast' || s.origin === 'Sequence' || s.origin === 'Journey') {
    const template = s.text_template_id ? await loadRaw(ctx, OBJECTS.TextTemplate!, s.text_template_id, { unscoped: true }) : null;
    const contact = await loadRaw(ctx, OBJECTS.Contact!, s.contact_id, { unscoped: true });
    if (!template || !contact) throw new OpsError('NOT_FOUND', 'The text template or the contact for this text no longer exists.');
    const r = await renderText(ctx, { send: { Id: s.id, ToPhone: s.to_phone, ShortKey: s.short_key }, contact, template });
    patch = {
      TextBody: r.msg.body, Segments: r.count.segments, Encoding: r.count.encoding, FromPhone: r.msg.from, ShortKey: r.msg.tags.shortKey ?? null,
      TextVersion: typeof template.Version === 'number' ? template.Version : 1,
    };
  } else {
    const body = s.origin === 'Confirmation' ? confirmationBody(settings) : String(s.text_body ?? '');
    if (!body.trim()) throw new OpsError('VALIDATION', 'This text has no body.');
    const count = countSegments(body);
    patch = { TextBody: body, Segments: count.segments, Encoding: count.encoding, FromPhone: String(settings.SenderNumber ?? '').trim() || null };
  }
  await ledger.update(ctx, 'Send', [s.id], patch);
  return { text_body: patch.TextBody as string, from_phone: patch.FromPhone as string | null, short_key: (patch.ShortKey as string | null | undefined) ?? s.short_key };
}

/** ConfirmationText with {{brand}}, {{program}}, {{capCount}} and {{capDays}} filled from text settings (Addition A). */
function confirmationBody(settings: Row): string {
  const vars: Record<string, string> = {
    brand: String(settings.BrandPrefix ?? '').trim() || 'Example Co', program: String(settings.ProgramDescription ?? '').trim() || 'news and event updates',
    capCount: String(settings.CapCount ?? 2), capDays: String(settings.CapDays ?? 7),
  };
  return String(settings.ConfirmationText ?? '').replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => (Object.hasOwn(vars, k) ? vars[k]! : '')).trim();
}

function textSource(s: TextClaimed): GateInput['source'] {
  switch (s.origin) {
    case 'Broadcast': return { broadcastId: s.broadcast_id ?? '' };
    case 'Sequence': return { enrollmentId: s.enrollment_id ?? '', stepNumber: s.step_number ?? 0 };
    case 'Journey': return { automationRunId: s.automation_run_id ?? '', stepId: s.automation_step_id ?? '' };
    case 'Reply': return { reply: true, inboundTextId: s.inbound_text_id ?? '' };
    case 'Keyword': return { keyword: (s.inbound_keyword ?? 'Help') as 'Help' | 'Stop' | 'Start', inboundTextId: s.inbound_text_id ?? '' };
    default: return { confirmation: true, consentEventId: s.consent_event_id ?? '' };
  }
}

/**
 * Gate the claimed texts: block → Blocked, defer → new ScheduledFor, send → Sending with SendingAt. A marketing text whose
 * number's confirmation is still Queued or Sending waits behind it; with none on its way it is Blocked. A text that passed
 * but could not be rendered is retried as a refusal.
 */
async function gateTexts(ctx: Ctx, due: TextClaimed[], res: Result, failed = new Map<string, unknown>()): Promise<{ send: TextClaimed; ticket: GateTicket; msg: OutboundText }[]> {
  if (!due.length) return [];
  const settings = await textSettingsRow(ctx);
  const base = (String(settings.WebhookBaseUrl ?? '').trim() || (process.env.OPS_BASE_URL ?? '').trim()).replace(/\/+$/, '');
  const ds = await evaluate(ctx, due.map((s): GateInput => ({
    source: textSource(s), sendId: s.id, contactId: s.contact_id, address: s.to_phone, channel: 'Twilio', now: ctx.now, medium: 'Text',
  })));
  const go: { send: TextClaimed; ticket: GateTicket; msg: OutboundText }[] = [];
  const waiting: { s: TextClaimed; detail: string }[] = [];
  for (let i = 0; i < due.length; i++) {
    const s = due[i]!;
    const d = ds[i]!;
    if (d.outcome === 'block' && d.reason === 'awaiting_confirmation_text') {
      waiting.push({ s, detail: d.detail });
    } else if (d.outcome === 'block') {
      await ledger.update(ctx, 'Send', [s.id], { Status: 'Blocked', BlockReason: d.reason, BlockDetail: d.detail.slice(0, 1000) });
      res.blocked += 1;
    } else if (d.outcome === 'defer') {
      await ledger.update(ctx, 'Send', [s.id], { Status: 'Queued', ScheduledFor: d.retryAt.toISOString(), DeferReason: d.reason });
      res.deferred += 1;
    } else if (failed.has(s.id)) {
      await refused(ctx, s, failed.get(s.id));
      res.failed += 1;
    } else {
      const tags: Record<string, string> = { send_id: s.id };
      if (s.short_key) tags.shortKey = s.short_key;
      go.push({ send: s, ticket: d.ticket, msg: { from: s.from_phone ?? '', to: s.to_phone, body: s.text_body ?? '', statusCallback: `${base}/p/sms/status`, tags } });
    }
  }
  if (waiting.length) {
    const phones = [...new Set(waiting.map((w) => w.s.to_phone))];
    const live = new Set((await rows<{ p: string }>(ctx.db, sql`select distinct "to_phone" as "p" from "send" where "origin" = 'Confirmation'
      and "status" in ('Queued', 'Sending') and "to_phone" in (select jsonb_array_elements_text(${JSON.stringify(phones)}::jsonb))`)).map((r) => r.p));
    for (const { s, detail } of waiting) {
      if (live.has(s.to_phone)) {
        await ledger.update(ctx, 'Send', [s.id], { Status: 'Queued', ScheduledFor: new Date(ctx.now.getTime() + CONFIRMATION_WAIT).toISOString() });
        res.deferred += 1;
      } else {
        await ledger.update(ctx, 'Send', [s.id], { Status: 'Blocked', BlockReason: 'awaiting_confirmation_text', BlockDetail: detail.slice(0, 1000) });
        res.blocked += 1;
      }
    }
  }
  await ledger.update(ctx, 'Send', go.map((g) => g.send.id), { Status: 'Sending', SendingAt: ctx.now.toISOString() });
  return go;
}

/**
 * Delivers texts already committed as Sending, at most once: accepted → Sent with ProviderMessageId; a provider refusal
 * (OpsError) about the number → Failed with ErrorCode (21211, 21614 and 21610 also suppress the number; 21610 records the
 * carrier's opt-out), other refusals retry; anything else leaves it Sending, so it turns Unknown and is never resent.
 */
async function deliverTexts(ctx: Ctx, claimed: { send: TextClaimed; ticket: GateTicket; msg: OutboundText }[], res: Result): Promise<void> {
  if (!claimed.length) return;
  const channel = getTextChannel();
  for (const { send: s, ticket, msg } of claimed) {
    let out;
    try {
      out = await deliverText(ctx, ticket, s.id, channel, msg);
    } catch (e) {
      if (e instanceof OpsError) {
        await textRefused(ctx, s, e);
        res.failed += 1;
      } else {
        console.error(`[mkt.dispatch ${ctx.requestId}] text ${s.id}: delivery outcome unknown (${e instanceof Error ? e.name : 'error'})`);
      }
      continue;
    }
    await ledger.update(ctx, 'Send', [s.id], { Status: 'Sent', ProviderMessageId: out.providerMessageId, SentAt: ctx.now.toISOString(), Redirected: out.redirected });
    res.sent += 1;
  }
}

async function textRefused(ctx: Ctx, s: TextClaimed, e: OpsError): Promise<void> {
  const code = typeof e.details?.twilioCode === 'string' ? e.details.twilioCode : '';
  if (e.code !== 'VALIDATION' && !TWILIO_NUMBER_ERRORS[code]) return refused(ctx, s, e);
  await ledger.update(ctx, 'Send', [s.id], { Status: 'Failed', ErrorCode: code || null, BlockDetail: e.message.slice(0, 300) });
  const reason = TWILIO_NUMBER_ERRORS[code];
  if (!reason) return;
  const sys = ctx.channel === 'Job' ? ctx : await systemCtx(ctx.db, ctx.now);
  await withTx(sys, async (tx) => {
    let sourceEventId: string | undefined;
    if (reason === 'Stop') {
      const r = await recordTextConsent(tx, {
        phone: s.to_phone, contactId: s.contact_id, action: 'OptOut', source: 'Carrier',
        wording: 'Twilio refused a text with error 21610: the number has opted out with the carrier (it replied STOP).', evidence: `Send ${s.id}`,
      });
      sourceEventId = r.row?.Id as string | undefined;
    }
    await suppressNumber(tx, { phone: s.to_phone, reason, errorCode: code, note: `Twilio error ${code} on send ${s.id}`, ...(sourceEventId ? { sourceEventId } : {}) });
  });
}

/**
 * Job: delivers sends the dispatch job committed as Sending. A retried run (the first one crashed, possibly after the
 * provider accepted) delivers nothing: its sends stay Sending and become Unknown. The gate runs again for fresh tickets.
 */
async function deliverJob(ctx: Ctx, payload: { sendIds: string[] }, job: JobInfo): Promise<void> {
  if (job.attempt > 1) return;
  const ids = Array.isArray(payload?.sendIds) ? payload.sendIds.filter((x) => typeof x === 'string') : [];
  if (!ids.length) return;
  const res: Result = { sent: 0, blocked: 0, deferred: 0, failed: 0 };
  const touched = new Set<string>();
  const sending = await rows<Claimed>(ctx.db, sql`
    select "id", "contact_id", "to_address", "origin", "broadcast_id", "enrollment_id", "step_number", "email_id", "email_version_id",
      "variant", "class", "channel", "sending_domain_id", "mailbox_connection_id", "thread_id", "block_detail", "automation_run_id", "automation_step_id"
    from "send" where "id" in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)) and "status" = 'Sending'
      and coalesce("medium", 'Email') = 'Email' and (("origin" = 'Broadcast' and "broadcast_id" is not null)
        or ("origin" = 'Journey' and "automation_run_id" is not null and "automation_step_id" is not null)) order by "id" for update`);
  const go = await gateAndMark(ctx, sending, res, touched);
  await deliverAll(ctx, go, res, touched);
  await finish(ctx, touched);
  const texts = await rows<TextClaimed>(ctx.db, sql`select ${TEXT_COLS} from "send" s left join "inbound_text" i on i."id" = s."inbound_text_id"
    where s."id" in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)) and s."status" = 'Sending' and s."medium" = 'Text'
    order by s."id" for update of s`);
  await deliverTexts(ctx, await gateTexts(ctx, texts, res), res);
}

register('mkt.dispatch', async (ctx) => { await dispatchDue(ctx); });
register<{ sendIds: string[] }>('mkt.dispatch.deliver', deliverJob);
schedule('mkt.dispatch', 1, 'mkt.dispatch');
