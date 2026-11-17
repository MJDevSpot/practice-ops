/**
 * Inbound and status webhooks, keyword routing, inbox, timeline source, reply exits, signals (package 4.6).
 * Inbound text is data: capped, control characters stripped, never audited, never interpreted beyond the exact keyword
 * words. Every webhook is checked against Twilio's signature over the configured public URL (never the request Host).
 */
import { timingSafeEqual } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { emitSignal } from '../automation/signals';
import { registerTimelineSource, type TimelineItem } from '../crm/timeline';
import { rows, type Db, type Row } from '../db/client';
import { has, need, withTx, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { systemCtx } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import * as rec from '../platform/records';
import type { PublicHandler } from '../public/route';
import { FAKE_TWILIO_ACCOUNT_SID, FAKE_TWILIO_AUTH_TOKEN, verifyTwilioSignature } from '../integrations/outbound/text';
import { recordEvent } from './events';
import { HELP_WORDS, START_WORDS, STOP_WORDS, type TextKeyword } from './p4-types';
import { onCrmSignal } from './sequences';
import { applyKeyword, recordTextConsent, suppressNumber, textConsentState } from './sms-consent';
import { parsePhone } from './sms-phone';
import { queueKeywordReply } from './sms-send';
import { textSettingsRow } from './sms-setup';

/** Empty TwiML: Ops never answers inside the webhook (keyword replies go through the gate). */
export const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response/>';

const IN_PATH = '/p/sms/in';
const STATUS_PATH = '/p/sms/status';
const REQUEST_MAX = 16 * 1024;
const BODY_LIMIT = 1600;
const SIGNAL_BODY_MAX = 160;
const E164 = /^\+[1-9]\d{7,14}$/;
const SID = /^[A-Za-z]{2}[0-9a-fA-F]{32}$/;
const POSSIBLE_OPT_OUT = /\b(stop|unsubscribe|remove me|wrong number)\b/i;
const STATUSES = ['queued', 'sending', 'sent', 'delivered', 'undelivered', 'failed', 'read'] as const;
type TwilioStatusName = (typeof STATUSES)[number];
const KEYWORD_OF = new Map<string, TextKeyword>([
  ...STOP_WORDS.map((x) => [x, 'Stop'] as const), ...START_WORDS.map((x) => [x, 'Start'] as const), ...HELP_WORDS.map((x) => [x, 'Help'] as const),
]);
const OPT_OUT_TYPE: Record<string, TextKeyword> = { STOP: 'Stop', START: 'Start', HELP: 'Help' };
/** Twilio error codes that suppress a number, by reason (contract 4.6). 21610 is handled apart: the carrier holds a STOP. */
const CARRIER_REASON: Record<string, 'CarrierInvalid' | 'Landline' | 'CarrierBlocked'> = {
  30003: 'CarrierInvalid', 30005: 'CarrierInvalid', 21211: 'CarrierInvalid', 21614: 'Landline', 30006: 'Landline', 30004: 'CarrierBlocked', 30007: 'CarrierBlocked',
};
const ISO = (c: string) => `to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const iso = (d: Date) => d.toISOString();

/** C0 and C1 control characters (tab and newline kept) and the Unicode line and paragraph separators. */
function isControl(code: number): boolean {
  return (code <= 0x1f && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
}
const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
/** At most n UTF-16 units, never ending in half of an emoji. */
function cut(s: string, n: number): string {
  if (s.length <= n) return s;
  const t = s.slice(0, n);
  return isHighSurrogate(t.charCodeAt(t.length - 1)) ? t.slice(0, -1) : t;
}

// ── Signature ──────────────────────────────────────────────────────────────────────────────────

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8'), y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}
/** The token and account a webhook must match: Twilio's when MKT_SMS_PROVIDER=twilio, else the fake's, which is trusted only
 *  under NODE_ENV=test or VITEST (its token is public, so no deployed environment ever accepts it). */
function credentials(): { token: string; account: string } | null {
  if (process.env.MKT_SMS_PROVIDER === 'twilio') {
    const token = process.env.TWILIO_AUTH_TOKEN?.trim(), account = process.env.TWILIO_ACCOUNT_SID?.trim();
    return token && account ? { token, account } : null;
  }
  if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) return null;
  return { token: FAKE_TWILIO_AUTH_TOKEN, account: FAKE_TWILIO_ACCOUNT_SID };
}
/** String parameters only; anything else Twilio never sends is dropped before signing. */
function stringParams(p: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p ?? {})) if (typeof v === 'string') out[k] = v;
  return out;
}
/**
 * True only for Twilio's signature over the configured public URL (TextSettings.WebhookBaseUrl, else OPS_BASE_URL)
 * plus this endpoint's path and the request's query, and a matching AccountSid. The request Host is never used.
 */
async function verified(sys: Ctx, req: { url: string; signature: string }, params: Record<string, string>, path: string): Promise<boolean> {
  const creds = credentials();
  if (!creds || typeof req.signature !== 'string' || !req.signature) return false;
  let settings: Row;
  try { settings = await textSettingsRow(sys); } catch { return false; }
  const base = (String(settings.WebhookBaseUrl ?? '').trim() || process.env.OPS_BASE_URL?.trim() || '').replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+/i.test(base)) return false;
  let query = '';
  try { query = new URL(req.url).search; } catch { query = ''; }
  if (!sameText(params.AccountSid ?? '', creds.account)) return false;
  return verifyTwilioSignature({ url: `${base}${path}${query}`, params, signature: req.signature, authToken: creds.token });
}

// ── Inbound ────────────────────────────────────────────────────────────────────────────────────

/** The stored body limit: the contract's 1,600 characters, never more than the registry field accepts. */
function bodyLimit(): number {
  const fd = OBJECTS.InboundText!.fields.Body!;
  return Math.min(BODY_LIMIT, fd.maxLength ?? (fd.kind === 'LongText' ? 20000 : 500));
}
/** Control characters stripped, trimmed, capped without splitting an emoji. Empty (media only) becomes a marker. */
function cleanBody(v: unknown): string {
  const raw = (typeof v === 'string' ? v : '').replace(/\r\n?/g, '\n');
  let s = '';
  for (let i = 0; i < raw.length; i++) if (!isControl(raw.charCodeAt(i))) s += raw[i];
  s = cut(s.trim(), bodyLimit()).trimEnd();
  return s || '(no text)';
}
/** E.164 of a NANP number, or any well-formed E.164; null otherwise. */
function e164Of(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  const p = parsePhone(s);
  if (!('error' in p)) return p.e164;
  return E164.test(s) ? s : null;
}
const rawPhone = (v: unknown) => (typeof v === 'string' ? v.replace(/[^\d+]/g, '').slice(0, 32) : '') || 'unknown';

/** The exact keyword: whole body trimmed, case-folded, trailing punctuation stripped; or Twilio's OptOutType. */
export function keywordOf(body: string, optOutType?: string): TextKeyword | 'None' {
  const word = body.trim().toUpperCase().replace(/[\s\p{P}\p{S}]+$/u, '');
  return KEYWORD_OF.get(word) ?? OPT_OUT_TYPE[String(optOutType ?? '').trim().toUpperCase()] ?? 'None';
}

/** Live contacts with this TextNumber, newest activity first (contacts with none after, newest created first). */
async function contactsFor(ctx: Ctx, phone: string): Promise<string[]> {
  const r = await rows<{ id: string }>(ctx.db, sql`select c."id",
      (select max(coalesce(a."start_at", a."completed_at", a."created_date")) from "activity_link" l join "activity" a on a."id" = l."activity_id"
        where l."target_type" = 'Contact' and l."target_id" = c."id" and not l."is_deleted" and not a."is_deleted") as "last"
    from "contact" c where c."text_number" = ${phone} and not c."is_deleted"
    order by "last" desc nulls last, c."created_date" desc, c."id" desc limit 20`);
  return r.map((x) => x.id);
}

const isUnique = (e: unknown) => {
  const x = e as { code?: string; cause?: { code?: string } };
  return x?.code === '23505' || x?.cause?.code === '23505';
};

/** The latest Sent text to the number gets a Replied event (RepliedAt), once per send. */
async function markTextReplied(tx: Ctx, phone: string, at: Date): Promise<void> {
  const [s] = await rows<{ id: string; replied_at: unknown }>(tx.db, sql`select "id", "replied_at" from "send" where "medium" = 'Text' and "to_phone" = ${phone}
      and "status" = 'Sent' and "sent_at" <= ${iso(at)}::timestamptz order by "sent_at" desc, "id" desc limit 1`);
  if (!s || s.replied_at != null) return;
  await recordEvent(tx.db, { SendId: s.id, Type: 'Replied', Source: 'Twilio', ProviderEventId: `reply:${s.id}`, OccurredAt: iso(at) }, { now: at });
}

/**
 * Twilio's inbound message webhook. Bad signature, wrong AccountSid → 403 and nothing stored. A replayed MessageSid is a
 * 200 no-op. Keywords (STOP/START/HELP words, or OptOutType) go through applyKeyword; in Ops mode one Keyword reply is
 * queued through the gate. Other bodies: stored New, PossibleOptOut flagged, the contact matched by TextNumber (never
 * created), sequences exited for a reply, the latest text Send marked replied, one event.received TextReply signal.
 * Everything for one message happens in one transaction.
 */
export async function receiveInbound(db: Db, req: { url: string; params: Record<string, string>; signature: string; now?: Date }): Promise<{ status: 200 | 403; twiml: string }> {
  const now = req.now ?? new Date();
  const sys = await systemCtx(db, now);
  const params = stringParams(req.params);
  if (!(await verified(sys, req, params, IN_PATH))) return { status: 403, twiml: '' };
  const ok = { status: 200 as const, twiml: EMPTY_TWIML };
  const sid = params.MessageSid ?? '';
  if (!SID.test(sid)) return ok; // signed but not a message: nothing to store
  const from = e164Of(params.From);
  const body = cleanBody(params.Body);
  const keyword = keywordOf(body === '(no text)' ? '' : body, params.OptOutType);
  const numMedia = Math.min(Math.max(Number.parseInt(params.NumMedia ?? '0', 10) || 0, 0), 99);
  const settings = await textSettingsRow(sys);

  await withTx(sys, async (tx) => {
    const [seen] = await rows(tx.db, sql`select 1 from "inbound_text" where "provider_message_id" = ${sid} limit 1`);
    if (seen) return;
    const matches = from ? await contactsFor(tx, from) : [];
    const contactId = matches[0] ?? null;
    let id: string;
    try {
      [id] = (await tx.db.transaction(async (sp) => ledger.append({ ...tx, db: sp as unknown as Db, inTx: true }, 'InboundText', [{
        FromPhone: from ?? rawPhone(params.From), ToPhone: e164Of(params.To) ?? rawPhone(params.To), ContactId: contactId, Body: body, NumMedia: numMedia,
        Keyword: keyword, PossibleOptOut: keyword === 'None' && POSSIBLE_OPT_OUT.test(body), Ambiguous: matches.length > 1,
        Status: keyword === 'None' ? 'New' : 'Read', ProviderMessageId: sid, ReceivedAt: iso(now),
      }]))) as [string];
    } catch (e) {
      if (isUnique(e)) return; // a concurrent replay stored it first
      throw e;
    }
    if (!from) return;
    if (keyword !== 'None') {
      if (keyword !== 'Help') await applyKeyword(tx, { phone: from, keyword, body, inboundTextId: id, at: now });
      if (settings.KeywordReplies === 'Ops') await queueKeywordReply(tx, { inboundTextId: id, keyword });
      return;
    }
    await markTextReplied(tx, from, now);
    if (!contactId) return;
    await onCrmSignal(tx, { kind: 'reply', channel: 'text', contactIds: [contactId], at: now });
    await emitSignal(tx, {
      kind: 'event.received', subjectType: 'Contact', subjectId: contactId, contactId,
      payload: { type: 'TextReply', body: cut(body, SIGNAL_BODY_MAX), inboundTextId: id },
      dedupeKey: `text:${sid}`, at: now,
    });
  });
  return ok;
}

// ── Status ─────────────────────────────────────────────────────────────────────────────────────

/**
 * The effect of a Twilio error code on a number (system context): 30003/30005/21211 CarrierInvalid, 21614/30006 Landline,
 * 30004/30007 CarrierBlocked; 21610 records an OptOut Source Carrier (unless the number is already out) and a Stop
 * suppression. Other codes change nothing. Returns the suppression reason applied, or null. Dispatch may call it for a
 * 21610 refused on the send API.
 */
export async function applyCarrierError(ctx: Ctx, input: { phone: string; errorCode: string; sendId?: string }): Promise<string | null> {
  const code = String(input.errorCode ?? '').trim();
  const phone = e164Of(input.phone);
  if (!phone) return null;
  if (code === '21610') {
    let eventId: string | undefined;
    if ((await textConsentState(ctx, [phone]))[phone] !== 'out') {
      const r = await recordTextConsent(ctx, {
        phone, action: 'OptOut', source: 'Carrier', wording: 'Twilio error 21610: the carrier reports this number has replied STOP.',
        ...(input.sendId ? { evidence: `Send ${input.sendId}` } : {}),
      });
      eventId = r.row?.Id as string | undefined;
    }
    await suppressNumber(ctx, { phone, reason: 'Stop', errorCode: code, ...(eventId ? { sourceEventId: eventId } : {}), note: 'Carrier reported STOP (21610)' });
    return 'Stop';
  }
  const reason = CARRIER_REASON[code];
  if (!reason) return null;
  await suppressNumber(ctx, { phone, reason, errorCode: code, ...(input.sendId ? { sourceEventId: input.sendId } : {}), note: `Twilio error ${code}` });
  return reason;
}

/**
 * Twilio's status callback. Bad signature or AccountSid → 403, nothing changed. Finds the text Send by ProviderMessageId;
 * events dedupe on `<MessageSid>:<MessageStatus>` (a replay is a 200 no-op) and never move a Send backwards: delivered
 * beats sent and a later failure. delivered → MessageEvent Delivered (DeliveredAt); undelivered/failed → Undelivered,
 * Status Failed with ErrorCode, and the code's suppression on the Send's own number (not the reported To).
 */
export async function receiveStatus(db: Db, req: { url: string; params: Record<string, string>; signature: string; now?: Date }): Promise<{ status: 200 | 403 }> {
  const now = req.now ?? new Date();
  const sys = await systemCtx(db, now);
  const params = stringParams(req.params);
  if (!(await verified(sys, req, params, STATUS_PATH))) return { status: 403 };
  const sid = params.MessageSid ?? '';
  const st = String(params.MessageStatus ?? '').toLowerCase() as TwilioStatusName;
  if (!SID.test(sid) || !STATUSES.includes(st)) return { status: 200 };
  const errorCode = /^\d{1,6}$/.test(params.ErrorCode ?? '') ? params.ErrorCode! : null;
  const key = `${sid}:${st}`;

  await withTx(sys, async (tx) => {
    const [send] = await rows<{ id: string; status: string; to_phone: string | null; sent_at: unknown; delivered_at: unknown }>(tx.db,
      sql`select "id", "status", "to_phone", "sent_at", "delivered_at" from "send"
        where "provider_message_id" = ${sid} and "medium" = 'Text' order by "created_date" limit 1 for update`);
    if (!send) return;
    const [dup] = await rows(tx.db, sql`select 1 from "message_event" where "provider_event_id" = ${key} limit 1`);
    if (dup) return;
    // Order: queued < sending < sent < undelivered/failed < delivered. Nothing moves a Send to an earlier state.
    const delivered = send.delivered_at != null;
    const inFlight = send.status === 'Sending' || send.status === 'Unknown';
    const accepted: Row = { Status: 'Sent', ...(send.sent_at == null ? { SentAt: iso(now) } : {}) };
    if (st === 'queued' || st === 'sending') return;
    if (st === 'sent') {
      if (inFlight) await ledger.update(tx, 'Send', [send.id], accepted);
      return;
    }
    if (delivered) return; // delivered is final: a later delivered, read or failure changes nothing
    if (st === 'delivered' || st === 'read') {
      if (send.status !== 'Sent') await ledger.update(tx, 'Send', [send.id], accepted);
      await recordEvent(tx.db, { SendId: send.id, Type: 'Delivered', Source: 'Twilio', ProviderEventId: key, OccurredAt: iso(now) }, { now });
      return;
    }
    await recordEvent(tx.db, {
      SendId: send.id, Type: 'Undelivered', Source: 'Twilio', ProviderEventId: key, OccurredAt: iso(now),
      Detail: { MessageStatus: st, ...(errorCode ? { ErrorCode: errorCode } : {}) },
    }, { now });
    await ledger.update(tx, 'Send', [send.id], { Status: 'Failed', ErrorCode: errorCode });
    if (errorCode && send.to_phone) await applyCarrierError(tx, { phone: send.to_phone, errorCode, sendId: send.id });
  });
  return { status: 200 };
}

// ── Routes (wrapped by publicRoute in src/app/p/sms/{in,status}/route.ts) ─────────────────────────

const tooLarge = () => new OpsError('VALIDATION', 'The webhook body is too large.', 'Twilio webhooks are at most 16 KB.');

/** Reads at most 16 KB of the request body; more is refused before it is buffered. */
async function readCapped(req: Request): Promise<string> {
  if (Number(req.headers.get('content-length') ?? 0) > REQUEST_MAX) throw tooLarge();
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > REQUEST_MAX) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function webhook(kind: 'in' | 'status'): PublicHandler {
  return async (req, h) => {
    if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers.get('content-type') ?? '')) {
      throw new OpsError('UNSUPPORTED', 'Twilio webhooks are form-encoded.', 'Send application/x-www-form-urlencoded.');
    }
    const params: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(await readCapped(req))) params[k] = v;
    const r = { url: req.url, params, signature: req.headers.get('x-twilio-signature') ?? '', now: h.now };
    const status = kind === 'in' ? (await receiveInbound(h.db, r)).status : (await receiveStatus(h.db, r)).status;
    if (status === 403) return new Response('Forbidden', { status: 403, headers: { 'Content-Type': 'text/plain' } });
    return new Response(EMPTY_TWIML, { status: 200, headers: { 'Content-Type': 'text/xml; charset=utf-8' } });
  };
}
/** POST /p/sms/in: Twilio's inbound message webhook (form-encoded, 16 KB cap, signature checked). */
export const smsInboundPost: PublicHandler = webhook('in');
/** POST /p/sms/status: Twilio's status callback (form-encoded, 16 KB cap, signature checked). */
export const smsStatusPost: PublicHandler = webhook('status');

// ── Inbox ──────────────────────────────────────────────────────────────────────────────────────

function encodeCursor(at: string, id: string): string {
  return Buffer.from(JSON.stringify({ at, id })).toString('base64url');
}
function decodeCursor(cursor: string | undefined): { at: string; id: string } | null {
  if (!cursor) return null;
  try {
    const c = JSON.parse(Buffer.from(cursor, 'base64url').toString()) as { at?: unknown; id?: unknown };
    if (typeof c.at === 'string' && !Number.isNaN(Date.parse(c.at)) && typeof c.id === 'string' && c.id.length <= 64) return { at: c.at, id: c.id };
  } catch { /* fall through */ }
  throw invalid('That page cursor is not valid.', 'Start again without a cursor.');
}
const limitOf = (n: number | undefined, def = 50) => Math.min(Math.max(Math.trunc(Number.isFinite(n) ? (n as number) : def), 1), 100);

/** Contact name visible to the caller, else null. */
function contactNameExpr(ctx: Ctx, idCol: string): SQL {
  const co = OBJECTS.Contact!;
  if (!rec.canRead(ctx, co)) return sql`null`;
  const scope = rec.rowScope(ctx, co);
  return sql`(select "name" from "contact" where "id" = ${sql.raw(idCol)} and not "is_deleted" ${scope.length ? sql`and ${sql.join(scope, sql` and `)}` : sql``})`;
}

/**
 * Inbound texts (texts.view), newest first, cursor paged (limit at most 100). Default: New and Read; `status` picks one;
 * `assignedToMe` keeps the caller's. Bodies are data for display only.
 */
export async function inbox(ctx: Ctx, input: { status?: 'New' | 'Read' | 'Archived'; assignedToMe?: boolean; cursor?: string; limit?: number }): Promise<{ items: Row[]; next: string | null }> {
  need(ctx, 'texts.view', 'view the text inbox');
  if (input.status && !['New', 'Read', 'Archived'].includes(input.status)) throw invalid('Status must be New, Read or Archived.');
  const limit = limitOf(input.limit);
  const cur = decodeCursor(input.cursor);
  const conds: SQL[] = [input.status ? sql`it."status" = ${input.status}` : sql`it."status" in ('New', 'Read')`];
  if (input.assignedToMe) conds.push(sql`it."assigned_to_id" = ${ctx.actor.userId}`);
  if (cur) conds.push(sql`(it."received_at", it."id" collate "C") < (${cur.at}::timestamptz, ${cur.id})`);
  const found = await rows<Row>(ctx.db, sql`select it."id" as "Id", it."from_phone" as "FromPhone", it."to_phone" as "ToPhone", it."contact_id" as "ContactId",
      ${contactNameExpr(ctx, 'it."contact_id"')} as "ContactName", it."body" as "Body", it."num_media" as "NumMedia", it."keyword" as "Keyword",
      coalesce(it."possible_opt_out", false) as "PossibleOptOut", coalesce(it."ambiguous", false) as "Ambiguous", it."status" as "Status",
      it."assigned_to_id" as "AssignedToId", ${sql.raw(ISO('it."received_at"'))} as "ReceivedAt"
    from "inbound_text" it where ${sql.join(conds, sql` and `)}
    order by it."received_at" desc, it."id" collate "C" desc limit ${limit + 1}`);
  const items = found.slice(0, limit);
  const last = items.at(-1);
  return { items, next: found.length > limit && last ? encodeCursor(String(last.ReceivedAt), String(last.Id)) : null };
}

function phoneArg(raw: string): string {
  const p = e164Of(raw);
  if (!p) throw invalid('That phone number could not be read.', 'Pass the number in E.164 form, such as +12025550123.');
  return p;
}

/**
 * One number's conversation (texts.view): inbound texts and text Sends merged, newest first, cursor paged (limit at most 100).
 * `at` is the received time for inbound and the sent (else created) time for sends.
 */
export async function thread(ctx: Ctx, input: { phone: string; before?: string; limit?: number }): Promise<{ items: { direction: 'in' | 'out'; at: string; body: string; status: string; id: string }[]; next: string | null }> {
  need(ctx, 'texts.view', 'view a text thread');
  const phone = phoneArg(input.phone);
  const limit = limitOf(input.limit);
  const cur = decodeCursor(input.before);
  const found = await rows<{ direction: 'in' | 'out'; at: string; body: string; status: string; id: string }>(ctx.db, sql`select * from (
      select 'in' as "direction", "id", ${sql.raw(ISO('"received_at"'))} as "at", "body", "status" from "inbound_text" where "from_phone" = ${phone}
      union all
      select 'out', "id", ${sql.raw(ISO('coalesce("sent_at", "created_date")'))}, coalesce("text_body", ''), "status" from "send"
        where "medium" = 'Text' and "to_phone" = ${phone}
    ) t ${cur ? sql`where (t."at" collate "C", t."id" collate "C") < (${cur.at} collate "C", ${cur.id} collate "C")` : sql``}
    order by t."at" collate "C" desc, t."id" collate "C" desc limit ${limit + 1}`);
  const items = found.slice(0, limit).map((r) => ({ direction: r.direction, at: r.at, body: r.body, status: r.status, id: r.id }));
  const last = items.at(-1);
  return { items, next: found.length > limit && last ? encodeCursor(last.at, last.id) : null };
}

async function auditContact(tx: Ctx, contactId: string, before: Row | null, after: Row): Promise<void> {
  const c = await rec.loadRaw(tx, OBJECTS.Contact!, contactId, { unscoped: true });
  if (c) await rec.audit(tx, 'Update', OBJECTS.Contact!, c.Id as string, c.Name as string, before, after);
}

/**
 * Sets Status (Read or Archived) and/or AssignedToId (null to clear) on inbound texts (texts.view). NOT_FOUND for an
 * unknown text or an inactive user. One audit event per linked contact, naming the change, never the body.
 */
export async function setInboxStatus(ctx: Ctx, ids: string[], input: { status?: 'Read' | 'Archived'; assignedToId?: string | null }): Promise<void> {
  need(ctx, 'texts.view', 'change the text inbox');
  const list = [...new Set((Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string' && x))];
  if (!list.length) throw invalid('Pass at least one inbound text id.');
  if (list.length > 500) throw invalid('At most 500 inbound texts at a time.');
  const patch: Row = {};
  if (input.status !== undefined) {
    if (!['Read', 'Archived'].includes(input.status)) throw invalid('Status must be Read or Archived.');
    patch.Status = input.status;
  }
  if (input.assignedToId !== undefined) {
    if (input.assignedToId !== null) {
      const [u] = await rows(ctx.db, sql`select 1 from "app_user" where "id" = ${input.assignedToId} and "is_active" and not "is_deleted" limit 1`);
      if (!u) throw notFound('User', String(input.assignedToId));
    }
    patch.AssignedToId = input.assignedToId;
  }
  if (!Object.keys(patch).length) throw invalid('Nothing to change.', 'Pass status, assignedToId, or both.');
  await withTx(ctx, async (tx) => {
    const found = await rows<{ id: string; contact_id: string | null }>(tx.db, sql`select "id", "contact_id" from "inbound_text"
      where "id" in (${sql.join(list.map((x) => sql`${x}`), sql`, `)}) for update`);
    const missing = list.find((x) => !found.some((f) => f.id === x));
    if (missing) throw notFound('Inbound text', missing);
    await ledger.update(tx, 'InboundText', list, patch);
    const byContact = new Map<string, number>();
    for (const f of found) if (f.contact_id) byContact.set(f.contact_id, (byContact.get(f.contact_id) ?? 0) + 1);
    for (const [cid, n] of byContact) {
      await auditContact(tx, cid, null, { InboundTexts: n, ...(patch.Status ? { InboxStatus: patch.Status } : {}), ...('AssignedToId' in patch ? { InboxAssignedToId: patch.AssignedToId } : {}) });
    }
  });
}

/**
 * Links an inbound text to a contact the caller can see (texts.view), clearing Ambiguous. One audit event on the contact.
 * NOT_FOUND for an unknown text or a contact the caller cannot see.
 */
export async function linkInboundToContact(ctx: Ctx, inboundTextId: string, contactId: string): Promise<Row> {
  need(ctx, 'texts.view', 'link an inbound text');
  const contact = await rec.get(ctx, 'Contact', contactId);
  return withTx(ctx, async (tx) => {
    const o = OBJECTS.InboundText!;
    const row = await rec.loadRaw(tx, o, inboundTextId, { unscoped: true });
    if (!row) throw notFound('Inbound text', inboundTextId);
    await ledger.update(tx, 'InboundText', [inboundTextId], { ContactId: contact.Id, Ambiguous: false });
    await auditContact(tx, contact.Id as string, { InboundTextLinked: null }, { InboundTextLinked: inboundTextId });
    return (await rec.loadRaw(tx, o, inboundTextId, { unscoped: true }))!;
  });
}

// ── Timeline source ────────────────────────────────────────────────────────────────────────────

/** Timeline source `texts`: inbound texts and text Sends (that went out or were tried) for the contacts in view (texts.view). */
registerTimelineSource('texts', async (ctx, input): Promise<TimelineItem[]> => {
  if (!has(ctx, 'texts.view')) return [];
  const co = OBJECTS.Contact!;
  if (!rec.canRead(ctx, co)) return [];
  const scope = [sql`not "is_deleted"`, ...rec.rowScope(ctx, co)];
  const who = input.type === 'Contact' ? sql`"id" = ${input.id}`
    : input.type === 'Account' ? sql`"account_id" = ${input.id}`
    : sql`"id" = (select "primary_contact_id" from "deal" where "id" = ${input.id} and not "is_deleted")`;
  const contacts = sql`select "id" from "contact" where ${sql.join([...scope, who], sql` and `)}`;
  const cur = input.before;
  const inAt = ISO('"received_at"');
  const outAt = ISO('coalesce("sent_at", "created_date")');
  const after = (at: string) => (cur ? sql`and (${sql.raw(at)}, "id" collate "C") < (${cur.at}, ${cur.id})` : sql``);
  const ins = await rows<Row>(ctx.db, sql`select "id" as "Id", "contact_id" as "ContactId", "from_phone" as "Phone", "body" as "Body", "keyword" as "Keyword",
      "status" as "Status", "num_media" as "NumMedia", ${sql.raw(inAt)} as "at"
    from "inbound_text" where "contact_id" in (${contacts}) ${after(inAt)}
    order by "at" desc, "id" collate "C" desc limit ${input.limit}`);
  const outs = await rows<Row>(ctx.db, sql`select "id" as "Id", "contact_id" as "ContactId", "to_phone" as "Phone", coalesce("text_body", '') as "Body",
      "status" as "Status", "origin" as "Origin", "error_code" as "ErrorCode", ${sql.raw(ISO('"delivered_at"'))} as "DeliveredAt",
      ${sql.raw(ISO('"replied_at"'))} as "RepliedAt", ${sql.raw(outAt)} as "at"
    from "send" where "medium" = 'Text' and "status" in ('Sending', 'Sent', 'Unknown', 'Failed') and "contact_id" in (${contacts}) ${after(outAt)}
    order by "at" desc, "id" collate "C" desc limit ${input.limit}`);
  const item = (kind: string, direction: 'in' | 'out') => (r: Row): TimelineItem => {
    const { at, ...record } = r;
    return { kind, id: String(r.Id), at: String(at), record: { ...record, Direction: direction } };
  };
  return [...ins.map(item('text-in', 'in')), ...outs.map(item('text-out', 'out'))];
});
