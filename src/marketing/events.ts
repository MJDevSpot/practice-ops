/** SES webhook ingestion, own open and click events, engagement flags, sender health (package 2.W). */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { isSnsUrl, verifySns } from '../integrations/ses/sns';
import { need, withTx, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { col } from '../platform/fields';
import { register, schedule, systemCtx } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { loadRaw } from '../platform/records';
import { campaignOfSend, noteCampaignActivity } from './campaigns';
import { noteEngagement, noteSoftBounce, suppress } from './consent';
import { utmFor, withUtm } from './merge';
import { readToken } from './tokens';
import type { SnsEnvelope } from './types';

type EventType = 'Delivered' | 'Bounced' | 'Complained' | 'Rejected' | 'Delayed' | 'Opened' | 'Clicked' | 'Unsubscribed' | 'Replied';

/** One MessageEvent as recordEvent takes it (field names as on the object). */
export interface EventInput {
  SendId: string; Type: EventType | string; Source: 'Ses' | 'Own' | 'Mailbox' | string; ProviderEventId: string; OccurredAt: string;
  BounceType?: 'Hard' | 'Soft' | null; LinkIndex?: number | null; IsBot?: boolean | null; IsMachineOpen?: boolean | null; Detail?: Record<string, unknown> | null;
}

const MAX_BODY = 300_000;
const DETAIL_MAX = 2000;
const iso = (d: Date) => d.toISOString();
const lower = (s: unknown) => String(s ?? '').trim().toLowerCase();

// ── Engagement classification ───────────────────────────────────────────────────────────────────

/**
 * IP prefixes Apple Mail Privacy Protection fetches images from: Apple's own 17.0.0.0/8 and the iCloud Private Relay
 * egress ranges it shares (a small, deliberately conservative list; a miss only means a machine open counts as human).
 */
export const APPLE_PROXY_PREFIXES: readonly string[] = ['17.', '104.28.', '172.224.', '172.225.', '172.226.', '172.232.', '2a02:26f7:', '2606:54c0:'];

/** Link scanners and security gateways that fetch every link (and pixel) before a person does. */
const SCANNER_UA = /barracuda|mimecast|proofpoint|safelinks|microsoft[\s\S]*defender|defender[\s\S]*microsoft|google-?safety/i;
const MACHINE_OPEN_MS = 2_000;
const BOT_CLICK_MS = 5_000;

const timeOf = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const t = new Date(v as string | Date).getTime();
  return Number.isFinite(t) ? t : null;
};

/**
 * Flags an open or click so engagement counts only people. Rules:
 * - isMachineOpen (opens only): Apple Mail Privacy Protection, i.e. a user agent with no version information (nothing
 *   but "Mozilla/5.0") from an APPLE_PROXY_PREFIXES address; or an open within 2 s after delivery (DeliveredAt, else SentAt).
 * - isBot (any event): a known scanner user agent (Barracuda, Mimecast, Proofpoint, Microsoft Defender/SafeLinks,
 *   Google-Safety); a HEAD request; or, for clicks, a click within 5 s after delivery.
 * Pure: reads only the event and the Send's DeliveredAt and SentAt (PascalCase or snake_case).
 */
export function classifyEngagement(event: { type: string; at: Date; userAgent: string; ip: string; method?: string }, send: Row): { isBot: boolean; isMachineOpen: boolean } {
  const type = lower(event.type);
  const isOpen = type === 'opened' || type === 'open';
  const isClick = type === 'clicked' || type === 'click';
  const ua = String(event.userAgent ?? '').trim();
  const ip = lower(event.ip);
  const ref = timeOf(send.DeliveredAt ?? send.delivered_at) ?? timeOf(send.SentAt ?? send.sent_at);
  const since = ref == null ? null : event.at.getTime() - ref;
  const within = (ms: number) => since != null && since >= 0 && since < ms;

  const noVersion = !/\d/.test(ua.replace(/^Mozilla\/5\.0\b/i, ''));
  const appleIp = APPLE_PROXY_PREFIXES.some((p) => ip.startsWith(p));
  const isMachineOpen = isOpen && ((noVersion && appleIp) || within(MACHINE_OPEN_MS));
  const isBot = SCANNER_UA.test(ua) || String(event.method ?? '').toUpperCase() === 'HEAD' || (isClick && within(BOT_CLICK_MS));
  return { isBot, isMachineOpen };
}

// ── Recording (shared by SES and own events) ────────────────────────────────────────────────────

interface SendRaw {
  id: string; contact_id: string | null; to_address: string; class: string; status: string; broadcast_id: string | null; email_id: string | null;
  email_version_id: string | null; variant: string | null; sent_at: unknown; delivered_at: unknown; first_open_at: unknown; first_click_at: unknown;
  bounced_at: unknown; complained_at: unknown; replied_at: unknown; provider_message_id: string | null;
}

async function lockSend(tx: Ctx, id: string): Promise<SendRaw | null> {
  const [s] = await rows<SendRaw>(tx.db, sql`select "id", "contact_id", "to_address", "class", "status", "broadcast_id", "email_id", "email_version_id", "variant",
    "sent_at", "delivered_at", "first_open_at", "first_click_at", "bounced_at", "complained_at", "replied_at", "provider_message_id"
    from "send" where "id" = ${id} for update`);
  return s ?? null;
}

const errCode = (e: unknown) => {
  const x = e as { code?: string; cause?: { code?: string } };
  return x?.code ?? x?.cause?.code;
};

/** Inserts the event unless its ProviderEventId exists; a savepoint keeps a racing duplicate from aborting the transaction. */
async function insertOnce(tx: Ctx, row: Row): Promise<string | null> {
  const [dup] = await rows(tx.db, sql`select 1 from "message_event" where "provider_event_id" = ${row.ProviderEventId} limit 1`);
  if (dup) return null;
  try {
    return await tx.db.transaction(async (sp) => (await ledger.append({ ...tx, db: sp as unknown as Db, inTx: true }, 'MessageEvent', [row]))[0]!);
  } catch (e) {
    if (errCode(e) === '23505') return null;
    throw e;
  }
}

/** Short, character-limited, bounded detail; anything larger than 2 KB is dropped. */
function boundedDetail(d: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!d) return null;
  const out = Object.fromEntries(Object.entries(d).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  if (!Object.keys(out).length) return null;
  return Buffer.byteLength(JSON.stringify(out)) < DETAIL_MAX ? out : null;
}

/** A person opened, clicked or replied: their campaign member moves to Engaged (never backwards). */
async function engagedInCampaign(tx: Ctx, send: SendRaw): Promise<void> {
  if (!send.contact_id) return;
  const campaignId = await campaignOfSend(tx, send.id);
  if (campaignId) await noteCampaignActivity(tx, { campaignId, contactIds: [send.contact_id], status: 'Engaged', source: 'Send' });
}

/**
 * Appends the event and, only when it was new, runs its side effects in the same transaction (caller's tx).
 * Returns true when recorded, false for a duplicate ProviderEventId.
 */
async function applyEvent(tx: Ctx, ev: EventInput, send: SendRaw, extra: { providerMessageId?: string; sentAt?: string } = {}): Promise<boolean> {
  const human = !ev.IsBot && !ev.IsMachineOpen;
  const id = await insertOnce(tx, {
    SendId: send.id, ContactId: send.contact_id, Type: ev.Type, BounceType: ev.BounceType ?? null, LinkIndex: ev.LinkIndex ?? null,
    IsBot: ev.IsBot ?? null, IsMachineOpen: ev.IsMachineOpen ?? null, Source: ev.Source, ProviderEventId: ev.ProviderEventId,
    OccurredAt: ev.OccurredAt, Detail: boundedDetail(ev.Detail),
  });
  if (!id) return false;
  const at = new Date(ev.OccurredAt);
  const patch: Row = {};
  const bump: string[] = [];
  const marketing = send.class === 'Marketing';

  switch (ev.Type) {
    case 'Delivered':
      if (send.delivered_at == null) { patch.DeliveredAt = ev.OccurredAt; bump.push('Delivered'); }
      if (marketing && send.contact_id) await noteEngagement(tx, [send.contact_id], 'delivered', at);
      break;
    case 'Bounced':
      if (ev.BounceType === 'Hard') {
        if (send.bounced_at == null) { patch.BouncedAt = ev.OccurredAt; patch.BounceType = 'Hard'; bump.push('Bounced'); }
        await suppress(tx, { address: send.to_address, reason: 'HardBounce', sourceEventId: id });
      } else {
        await noteSoftBounce(tx, send.to_address, id);
      }
      break;
    case 'Complained':
      if (send.complained_at == null) { patch.ComplainedAt = ev.OccurredAt; bump.push('Complained'); }
      await suppress(tx, { address: send.to_address, reason: 'Complaint', sourceEventId: id });
      break;
    case 'Opened':
    case 'Clicked': {
      // SES open and click tracking is off: SES-sourced opens and clicks are recorded but move nothing.
      if (ev.Source !== 'Own' || !human) break;
      const first = ev.Type === 'Opened' ? 'FirstOpenAt' : 'FirstClickAt';
      if ((ev.Type === 'Opened' ? send.first_open_at : send.first_click_at) == null) { patch[first] = ev.OccurredAt; bump.push(ev.Type); }
      if (marketing && send.contact_id) { await noteEngagement(tx, [send.contact_id], 'engaged', at); await engagedInCampaign(tx, send); }
      break;
    }
    case 'Replied':
      if (send.replied_at == null) patch.RepliedAt = ev.OccurredAt;
      if (marketing && send.contact_id) { await noteEngagement(tx, [send.contact_id], 'engaged', at); await engagedInCampaign(tx, send); }
      break;
    case 'Unsubscribed': {
      const [n] = await rows<{ n: number }>(tx.db, sql`select count(*)::int as "n" from "message_event" where "send_id" = ${send.id} and "type" = 'Unsubscribed'`);
      if ((n?.n ?? 0) === 1) bump.push('Unsubscribed');
      break;
    }
  }

  // At-most-once dispatch: a Sending or Unknown send that SES reports on was accepted, so it is Sent.
  if (ev.Source === 'Ses' && ev.Type !== 'Rejected' && (send.status === 'Unknown' || send.status === 'Sending')) {
    patch.Status = 'Sent';
    if (send.sent_at == null) patch.SentAt = extra.sentAt ?? ev.OccurredAt;
    if (!send.provider_message_id && extra.providerMessageId) patch.ProviderMessageId = extra.providerMessageId;
  }
  if (Object.keys(patch).length) await ledger.update(tx, 'Send', [send.id], patch);
  if (bump.length && send.broadcast_id) {
    // Computed bookkeeping counters: a plain UPDATE with no audit (CONVENTIONS exception).
    const sets = bump.map((c) => `"${col(c)}" = coalesce("${col(c)}", 0) + 1`).join(', ');
    await tx.db.execute(sql`update "broadcast" set ${sql.raw(sets)} where "id" = ${send.broadcast_id}`);
  }
  return true;
}

/**
 * Records one MessageEvent for an existing Send, idempotent by ProviderEventId: a replay changes nothing. Side effects
 * (Send timestamps, suppression, engagement, broadcast counters) run only when the row is new, in the same transaction.
 * Returns true when recorded, false for a duplicate. NOT_FOUND when the Send does not exist.
 */
export async function recordEvent(db: Db, event: EventInput, opts: { now?: Date } = {}): Promise<boolean> {
  const ctx = await systemCtx(db, opts.now ?? new Date());
  return withTx(ctx, async (tx) => {
    const send = await lockSend(tx, event.SendId);
    if (!send) throw notFound('Send', event.SendId);
    return applyEvent(tx, event, send);
  });
}

// ── SES ─────────────────────────────────────────────────────────────────────────────────────────

const SES_TYPES: Record<string, { type: EventType; key: string }> = {
  Delivery: { type: 'Delivered', key: 'delivery' }, Bounce: { type: 'Bounced', key: 'bounce' }, Complaint: { type: 'Complained', key: 'complaint' },
  Reject: { type: 'Rejected', key: 'reject' }, DeliveryDelay: { type: 'Delayed', key: 'deliveryDelay' }, Open: { type: 'Opened', key: 'open' },
  Click: { type: 'Clicked', key: 'click' },
};
const BOUNCE_SUBTYPES = new Set(['Undetermined', 'General', 'NoEmail', 'Suppressed', 'OnAccountSuppressionList', 'MailboxFull', 'MessageTooLarge',
  'ContentRejected', 'AttachmentRejected', 'UnsubscribedRecipient']);
const FEEDBACK_TYPES = new Set(['abuse', 'auth-failure', 'fraud', 'not-spam', 'other', 'virus']);
const DELAY_TYPES = new Set(['InternalFailure', 'General', 'MailboxFull', 'SpamDetected', 'RecipientServerError', 'IPFailure',
  'TransientCommunicationFailure', 'BYOIPHostNameLookupUnavailable', 'Undetermined', 'SendingDeferral']);
const pick = (set: Set<string>, v: unknown) => (typeof v === 'string' && set.has(v) ? v : undefined);
const smtpStatus = (v: unknown) => (typeof v === 'string' && /^[245]\.\d{1,3}\.\d{1,3}$/.test(v) ? v : undefined);
/** A user agent kept for later review: printable ASCII without markup characters, at most 200 characters. */
const uaOf = (v: unknown) => (typeof v === 'string' ? v.replace(/[^\x20-\x7e]|[<>"'`\\{}]/g, '').slice(0, 200) || undefined : undefined);
const tsOf = (v: unknown): string | null => {
  const t = timeOf(v);
  return t == null ? null : new Date(t).toISOString();
};

/** Only enumerated provider values and validated codes reach Detail; free text (diagnostics, subjects) never does. */
function sesDetail(kind: string, d: Record<string, any>): Record<string, unknown> {
  switch (kind) {
    case 'Bounce': {
      const r = Array.isArray(d.bouncedRecipients) ? d.bouncedRecipients[0] : undefined;
      return { bounceType: pick(new Set(['Permanent', 'Transient', 'Undetermined']), d.bounceType), bounceSubType: pick(BOUNCE_SUBTYPES, d.bounceSubType), status: smtpStatus(r?.status) };
    }
    case 'Complaint': return { feedbackType: pick(FEEDBACK_TYPES, d.complaintFeedbackType) };
    case 'DeliveryDelay': {
      const r = Array.isArray(d.delayedRecipients) ? d.delayedRecipients[0] : undefined;
      return { delayType: pick(DELAY_TYPES, d.delayType), status: smtpStatus(r?.status) };
    }
    case 'Open': case 'Click': return { userAgent: uaOf(d.userAgent) };
    default: return {};
  }
}

function recipientsOf(kind: string, d: Record<string, any>): string[] {
  const list = kind === 'Delivery' ? d.recipients : kind === 'Bounce' ? d.bouncedRecipients : kind === 'Complaint' ? d.complainedRecipients
    : kind === 'DeliveryDelay' ? d.delayedRecipients : null;
  return Array.isArray(list) ? list.map((r: unknown) => lower(typeof r === 'string' ? r : (r as { emailAddress?: string })?.emailAddress)).filter(Boolean) : [];
}

async function sendsFor(tx: Ctx, mail: Record<string, any>): Promise<string[]> {
  const tag = mail?.tags?.send_id;
  const ids = (Array.isArray(tag) ? tag : typeof tag === 'string' ? [tag] : []).filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 64);
  if (ids.length) {
    const found = await rows<{ id: string }>(tx.db, sql`select "id" from "send" where "id" in (${sql.join([...new Set(ids)].map((i) => sql`${i}`), sql`, `)}) order by "id"`);
    if (found.length) return found.map((r) => r.id);
  }
  const pid = mail?.messageId;
  if (typeof pid !== 'string' || !pid || pid.length > 256) return [];
  return (await rows<{ id: string }>(tx.db, sql`select "id" from "send" where "provider_message_id" = ${pid}`)).map((r) => r.id);
}

async function defaultFetchCert(url: string): Promise<string> {
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`certificate fetch ${res.status}`);
  return res.text();
}

/**
 * Verifies the SNS signature (cert host sns.<region>.amazonaws.com, SignatureVersion 1 and 2, TopicArn = AWS_SNS_TOPIC_ARN),
 * confirms subscriptions (fetching SubscribeURL only on that host), and records each SES event once by SNS MessageId:
 * one MessageEvent per Send it names (by the send_id tag, else ProviderMessageId). Replays change nothing.
 * PERMISSION_DENIED for anything unverified; VALIDATION for a body that is not JSON.
 */
export async function ingestSesWebhook(db: Db, body: string, opts?: { fetchCert?: (url: string) => Promise<string>; fetch?: typeof fetch; now?: Date }): Promise<{ recorded: number; duplicate: number }> {
  if (typeof body !== 'string' || body.length > MAX_BODY) throw invalid('The notification body is too large.');
  let env: SnsEnvelope;
  try {
    env = JSON.parse(body) as SnsEnvelope;
  } catch {
    throw invalid('The notification body is not JSON.');
  }
  await verifySns(env, { fetchCert: opts?.fetchCert ?? defaultFetchCert });
  const none = { recorded: 0, duplicate: 0 };

  if (env.Type === 'SubscriptionConfirmation') {
    if (!isSnsUrl(env.SubscribeURL)) throw new OpsError('PERMISSION_DENIED', 'The subscription URL is not an Amazon SNS address.', 'Check the SNS subscription.');
    const res = await (opts?.fetch ?? fetch)(env.SubscribeURL!, { redirect: 'error', signal: AbortSignal.timeout(5_000) });
    if (!res.ok) throw new OpsError('UNAVAILABLE', 'Amazon SNS did not confirm the subscription.', 'SNS will send the confirmation again.');
    return none;
  }
  if (env.Type !== 'Notification') return none;

  let m: Record<string, any>;
  try {
    m = JSON.parse(env.Message) as Record<string, any>;
  } catch {
    return none;
  }
  const kind = typeof m?.eventType === 'string' ? m.eventType : m?.notificationType;
  const map = SES_TYPES[kind as string];
  if (!map || !m.mail || typeof m.mail !== 'object') return none;
  const d: Record<string, any> = (m[map.key] && typeof m[map.key] === 'object') ? m[map.key] : {};
  const occurredAt = tsOf(d.timestamp) ?? tsOf(m.mail.timestamp) ?? tsOf(env.Timestamp) ?? iso(opts?.now ?? new Date());
  const sentAt = tsOf(m.mail.timestamp) ?? undefined;
  const providerMessageId = typeof m.mail.messageId === 'string' && m.mail.messageId.length <= 256 ? m.mail.messageId : undefined;
  const bounceType = kind === 'Bounce' ? (d.bounceType === 'Permanent' ? 'Hard' : 'Soft') : null;
  const detail = sesDetail(kind, d);

  const ctx = await systemCtx(db, opts?.now ?? new Date());
  let ids = await sendsFor(ctx, m.mail);
  if (ids.length > 1) {
    const rcpt = new Set(recipientsOf(kind, d));
    if (rcpt.size) {
      const addr = await rows<{ id: string; a: string }>(ctx.db, sql`select "id", lower("to_address") as "a" from "send" where "id" in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`);
      const hit = addr.filter((r) => rcpt.has(r.a)).map((r) => r.id);
      if (hit.length) ids = ids.filter((i) => hit.includes(i));
    }
  }
  const out = { recorded: 0, duplicate: 0 };
  for (const sendId of ids) {
    const done = await withTx(ctx, async (tx) => {
      const send = await lockSend(tx, sendId);
      if (!send) return null;
      const flags = map.type === 'Opened' || map.type === 'Clicked'
        ? classifyEngagement({ type: map.type, at: new Date(occurredAt), userAgent: String(d.userAgent ?? ''), ip: String(d.ipAddress ?? '') }, send)
        : null;
      return applyEvent(tx, {
        SendId: sendId, Type: map.type, Source: 'Ses', ProviderEventId: ids.length > 1 ? `${env.MessageId}:${sendId}` : env.MessageId, OccurredAt: occurredAt,
        BounceType: bounceType as 'Hard' | 'Soft' | null, IsBot: flags?.isBot ?? null, IsMachineOpen: flags?.isMachineOpen ?? null, Detail: detail,
      }, send, { providerMessageId, sentAt });
    });
    if (done === true) out.recorded += 1;
    else if (done === false) out.duplicate += 1;
  }
  return out;
}

// ── Own open pixel and click redirect ───────────────────────────────────────────────────────────

/** EmailVersion.Links as a list: a JSON array, or an object keyed by index. */
function linkList(v: unknown): string[] {
  const x = typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return null; } })() : v;
  if (Array.isArray(x)) return x.map((u) => (typeof u === 'string' ? u : ''));
  if (x && typeof x === 'object') {
    const out: string[] = [];
    for (const [k, u] of Object.entries(x as Record<string, unknown>)) if (/^\d+$/.test(k) && typeof u === 'string') out[Number(k)] = u;
    return out;
  }
  return [];
}

const webUrl = (u: unknown): u is string => {
  if (typeof u !== 'string') return false;
  try {
    const p = new URL(u);
    return p.protocol === 'https:' || p.protocol === 'http:';
  } catch {
    return false;
  }
};

/**
 * Own pixel and redirect. The signed token names the Send (and link index); a click returns the EmailVersion's stored link
 * for that index with utm values, never a URL from the request. Records Opened/Clicked with ProviderEventId
 * `own:<kind>:<sendId>:<uuid>`; FirstOpenAt/FirstClickAt are set once and engagement noted only for human events.
 * PERMISSION_DENIED for a bad token; NOT_FOUND for an unknown Send or a link index the version does not have.
 */
export async function recordOwnEvent(db: Db, input: { kind: 'open' | 'click'; token: string; userAgent: string; ip: string; now?: Date; method?: string }): Promise<{ redirect?: string }> {
  const now = input.now ?? new Date();
  const kind = input.kind === 'click' ? 'click' : 'open';
  const t = readToken(kind === 'click' ? 'mkt.click' : 'mkt.open', String(input.token ?? ''), now);
  const ctx = await systemCtx(db, now);
  const [s] = await rows<{ id: string; broadcast_id: string | null; email_id: string | null; email_version_id: string | null; variant: string | null }>(ctx.db,
    sql`select "id", "broadcast_id", "email_id", "email_version_id", "variant" from "send" where "id" = ${t.sendId}`);
  if (!s) throw notFound('Send', t.sendId);
  let redirect: string | undefined;
  let linkIndex: number | null = null;
  if (kind === 'click') {
    linkIndex = t.linkIndex!;
    const [v] = s.email_version_id ? await rows<{ links: unknown }>(ctx.db, sql`select "links" from "email_version" where "id" = ${s.email_version_id}`) : [];
    const url = linkList(v?.links)[linkIndex];
    if (!webUrl(url)) throw notFound('Link', String(linkIndex));
    const [e] = s.email_id ? await rows<{ campaign_id: string | null }>(ctx.db, sql`select "campaign_id" from "email" where "id" = ${s.email_id}`) : [];
    redirect = withUtm(url, await utmFor(ctx, { BroadcastId: s.broadcast_id, Variant: s.variant }, { CampaignId: e?.campaign_id ?? null }));
  }
  const type: EventType = kind === 'click' ? 'Clicked' : 'Opened';
  await withTx(ctx, async (tx) => {
    const send = await lockSend(tx, s.id);
    if (!send) throw notFound('Send', s.id);
    const flags = classifyEngagement({ type, at: now, userAgent: input.userAgent, ip: input.ip, method: input.method }, send);
    await applyEvent(tx, {
      SendId: s.id, Type: type, Source: 'Own', ProviderEventId: `own:${kind}:${s.id}:${randomUUID()}`, OccurredAt: iso(now), LinkIndex: linkIndex,
      IsBot: flags.isBot, IsMachineOpen: flags.isMachineOpen, Detail: { userAgent: uaOf(input.userAgent), method: input.method === 'HEAD' ? 'HEAD' : undefined },
    }, send);
  });
  return redirect ? { redirect } : {};
}

// ── Sender health ───────────────────────────────────────────────────────────────────────────────

const COUNTS = ['Sent', 'Delivered', 'HardBounced', 'SoftBounced', 'Complained', 'HumanOpened', 'HumanClicked'] as const;

/**
 * Upserts one SenderHealthDaily row per sending domain with activity on `day` (UTC): Sent from Send.SentAt; the rest are
 * distinct Sends with a matching MessageEvent that day, opens and clicks counting only events flagged neither bot nor
 * machine open. Recomputes from source rows, so re-running gives the same rows. Needs marketing.configure.
 */
export async function rollupSenderHealth(ctx: Ctx, day: string): Promise<Row[]> {
  need(ctx, 'marketing.configure', 'roll up sender health');
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
    throw invalid('The day must be a date like 2026-11-12.');
  }
  const start = `${day}T00:00:00.000Z`;
  const end = new Date(Date.parse(start) + 86_400_000).toISOString();
  return withTx(ctx, async (tx) => {
    const sent = await rows<{ d: string; n: number }>(tx.db, sql`select "sending_domain_id" as "d", count(*)::int as "n" from "send"
      where "sending_domain_id" is not null and "sent_at" >= ${start}::timestamptz and "sent_at" < ${end}::timestamptz group by 1`);
    const ev = await rows<Record<string, number> & { d: string }>(tx.db, sql`
      select s."sending_domain_id" as "d",
        count(distinct e."send_id") filter (where e."type" = 'Delivered')::int as "delivered",
        count(distinct e."send_id") filter (where e."type" = 'Bounced' and e."bounce_type" = 'Hard')::int as "hard",
        count(distinct e."send_id") filter (where e."type" = 'Bounced' and coalesce(e."bounce_type", 'Soft') = 'Soft')::int as "soft",
        count(distinct e."send_id") filter (where e."type" = 'Complained')::int as "complained",
        count(distinct e."send_id") filter (where e."type" = 'Opened' and not coalesce(e."is_bot", false) and not coalesce(e."is_machine_open", false))::int as "opened",
        count(distinct e."send_id") filter (where e."type" = 'Clicked' and not coalesce(e."is_bot", false) and not coalesce(e."is_machine_open", false))::int as "clicked"
      from "message_event" e join "send" s on s."id" = e."send_id"
      where s."sending_domain_id" is not null and e."occurred_at" >= ${start}::timestamptz and e."occurred_at" < ${end}::timestamptz
      group by 1`);
    const by = new Map<string, Row>();
    const row = (d: string) => by.get(d) ?? by.set(d, { SendingDomainId: d, Day: day, ...Object.fromEntries(COUNTS.map((c) => [c, 0])) }).get(d)!;
    for (const r of sent) row(r.d).Sent = r.n;
    for (const r of ev) {
      Object.assign(row(r.d), { Delivered: r.delivered, HardBounced: r.hard, SoftBounced: r.soft, Complained: r.complained, HumanOpened: r.opened, HumanClicked: r.clicked });
    }
    if (!by.size) return [];
    const ids = await ledger.upsert(tx, 'SenderHealthDaily', [...by.values()], ['SendingDomainId', 'Day'], [...COUNTS]);
    const out: Row[] = [];
    for (const id of ids) {
      const r = await loadRaw(tx, OBJECTS.SenderHealthDaily!, id, { unscoped: true });
      if (r) out.push(r);
    }
    return out;
  });
}

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

register('mkt.health.rollup', async (ctx) => {
  // Late events land on earlier days: recompute yesterday as well as today.
  await rollupSenderHealth(ctx, utcDay(new Date(ctx.now.getTime() - 86_400_000)));
  await rollupSenderHealth(ctx, utcDay(ctx.now));
});
schedule('mkt.health.rollup', 60, 'mkt.health.rollup');

/**
 * A reply from these contacts (seen by mailbox sync) is credited to each one's most recent SES send in the 14 days
 * before it, once per send (ProviderEventId `reply:<sendId>`). Sequence exits are handled separately by sequences.ts.
 * Runs in the caller's transaction. Returns the number of sends marked replied. (PM fix found by 2.16.)
 */
export async function noteReplies(ctx: Ctx, contactIds: string[], at: Date): Promise<number> {
  if (!contactIds.length) return 0;
  const since = new Date(at.getTime() - 14 * 864e5).toISOString();
  const latest = await rows<{ id: string }>(ctx.db, sql`select distinct on ("contact_id") "id" from "send"
    where "contact_id" in (${sql.join(contactIds.map((c) => sql`${c}`), sql`, `)}) and "channel" = 'Ses' and "status" = 'Sent'
      and "sent_at" >= ${since}::timestamptz and "sent_at" <= ${at.toISOString()}::timestamptz and "replied_at" is null
    order by "contact_id", "sent_at" desc`);
  let n = 0;
  for (const r of latest) {
    const send = await lockSend(ctx, r.id);
    if (!send) continue;
    if (await applyEvent(ctx, { SendId: r.id, Type: 'Replied', Source: 'Mailbox', ProviderEventId: `reply:${r.id}`, OccurredAt: at.toISOString() } as EventInput, send)) n++;
  }
  return n;
}
