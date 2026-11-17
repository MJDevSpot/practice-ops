/** Reports, per-recipient outcomes, sender health, timeline source (package 2.12). */
import { sql, type SQL } from 'drizzle-orm';
import { registerTimelineSource, type TimelineItem } from '../crm/timeline';
import { rows, type Row } from '../db/client';
import { has, need, type Ctx } from '../platform/context';
import { notFound } from '../platform/errors';
import { OBJECTS } from '../platform/objects';
import type { RollupRow } from '../ops/p6-types';
import * as rec from '../platform/records';
import { TEXT_EVENT_SQL } from './broadcast';
import { liveRollups, readRollups } from './rollups';

const ISO = (c: string) => `to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const num = (v: unknown) => Number(v ?? 0);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "12 Nov 2026" (UTC) from an ISO date or datetime; '' when it cannot be read. */
function niceDate(v: unknown): string {
  const d = v ? new Date(String(v)) : null;
  return d && !Number.isNaN(d.getTime()) ? `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}` : '';
}

/** A send is a human open or click only when no bot or machine flag is set on its event. */
const HUMAN = `not coalesce(e."is_bot", false) and not coalesce(e."is_machine_open", false)`;
const humanEvent = (type: string) => `exists (select 1 from "message_event" e where e."send_id" = s."id" and e."type" = '${type}' and ${HUMAN})`;

const COUNTERS = `
  count(*) as "recipients",
  count(*) filter (where s."status" = 'Queued') as "queued",
  count(*) filter (where s."status" = 'Blocked') as "blocked",
  count(*) filter (where s."status" = 'Sent') as "sent",
  count(*) filter (where s."delivered_at" is not null) as "delivered",
  count(*) filter (where s."bounced_at" is not null) as "bounced",
  count(*) filter (where s."complained_at" is not null) as "complained",
  count(*) filter (where h."opened") as "opened",
  count(*) filter (where h."clicked") as "clicked",
  count(*) filter (where s."unsubscribed_at" is not null) as "unsubscribed",
  count(*) filter (where s."replied_at" is not null) as "replied"`;
/**
 * The Sends of one broadcast with their human open and click flags, from ONE pass over the broadcast's events (no
 * per-Send probes, P7). The Send's first_open_at and first_click_at columns are not used: the event writer leaves them
 * unset for SES-sourced events, so they would change the numbers. Same definition as `humanEvent`.
 */
const humanFlags = (broadcastId: string): SQL => sql`"send" s left join (
    select e."send_id", bool_or(e."type" = 'Opened') as "opened", bool_or(e."type" = 'Clicked') as "clicked" from "message_event" e
    where e."send_id" in (select s2."id" from "send" s2 where s2."broadcast_id" = ${broadcastId}) and e."type" in ('Opened', 'Clicked') and ${sql.raw(HUMAN)}
    group by e."send_id") h on h."send_id" = s."id"`;
const KEYS = ['recipients', 'queued', 'blocked', 'sent', 'delivered', 'bounced', 'complained', 'opened', 'clicked', 'unsubscribed', 'replied'] as const;
const pick = (r: Row): Record<string, number> => Object.fromEntries(KEYS.map((k) => [k, num(r[k])]));

/** Text sends: Sent once handed to the provider, Delivered and Undelivered (as bounced) from Twilio, STOPs after the send. */
const TEXT_COUNTERS = `
  count(*) as "recipients",
  count(*) filter (where s."status" = 'Queued') as "queued",
  count(*) filter (where s."status" = 'Blocked') as "blocked",
  count(*) filter (where ${TEXT_EVENT_SQL.sent}) as "sent",
  count(*) filter (where ${TEXT_EVENT_SQL.delivered}) as "delivered",
  count(*) filter (where ${TEXT_EVENT_SQL.bounced}) as "bounced",
  0 as "complained", 0 as "opened",
  count(*) filter (where ${TEXT_EVENT_SQL.clicked}) as "clicked",
  count(*) filter (where ${TEXT_EVENT_SQL.stopped}) as "unsubscribed",
  count(*) filter (where ${TEXT_EVENT_SQL.replied}) as "replied",
  count(*) filter (where ${TEXT_EVENT_SQL.stopped}) as "stopped"`;
const pickText = (r: Row): Record<string, number> => ({ ...pick(r), stopped: num(r.stopped) });

/** Masks a phone number except its last four digits ("•••••••1234"). */
export function maskPhone(phone: unknown): string | null {
  const d = String(phone ?? '').replace(/\D/g, '');
  return d ? `${'•'.repeat(Math.max(d.length - 4, 0))}${d.slice(-4)}` : null;
}

/**
 * Totals for one broadcast, counted from its Sends and MessageEvents only (never the Broadcast counters). Opens and
 * clicks are unique sends with a human event: bot and machine-open events are excluded. `byVariant` repeats the totals
 * per A/B variant ("default" when none); `skips` counts blocked sends by BlockReason. Needs marketing.view.
 */
export async function broadcastReport(ctx: Ctx, id: string): Promise<BroadcastReport> {
  need(ctx, 'marketing.view');
  const b = await rec.get(ctx, 'Broadcast', id);
  if (b.Medium === 'Text') return textBroadcastReport(ctx, id);
  // One statement: the counters per variant, each Send's flags probed from that Send only (P8.7). Every counter is a
  // count over disjoint variant groups, so the totals are their sums.
  const variants = await rows<Row>(ctx.db, sql`select ${sql.raw(VARIANT)} as "variant", ${sql.raw(COUNTERS)} from "send" s ${sql.raw(FLAGS_OF_SEND)}
    where s."broadcast_id" = ${id} group by 1 order by 1`);
  const skipped = await rows<Row>(ctx.db, sql`select s."block_reason" as "reason", count(*) as "n" from "send" s
    where s."broadcast_id" = ${id} and s."status" = 'Blocked' group by 1 order by 1`);
  const byVariant = Object.fromEntries(variants.map((v) => [String(v.variant), pick(v)]));
  return {
    totals: Object.values(byVariant).reduce(addInto, pick({})),
    byVariant,
    skips: Object.fromEntries(skipped.map((s) => [String(s.reason ?? 'unknown'), num(s.n)])),
  };
}

const VARIANT = `coalesce(nullif(s."variant", ''), 'default')`;
/** A Send's human open and click flags (same definition as `humanFlags`), read through ix_message_event_send for that Send only. */
const FLAGS_OF_SEND = `left join lateral (select bool_or(e."type" = 'Opened') as "opened", bool_or(e."type" = 'Clicked') as "clicked"
    from "message_event" e where e."send_id" = s."id" and e."type" in ('Opened', 'Clicked') and ${HUMAN}) h on true`;
const addInto = (acc: Record<string, number>, r: Record<string, number>): Record<string, number> => {
  for (const [k, v] of Object.entries(r)) acc[k] = (acc[k] ?? 0) + v;
  return acc;
};
/** Blocked Sends keep their BlockReason; every other Send groups under null (its `blocked` count is then the unknown skips). */
const SKIP_REASON = `case when s."status" = 'Blocked' then s."block_reason" end`;
const SEND_COUNTERS = COUNTERS.replace(/count\(\*\) filter \(where h\."(opened|clicked)"\)/g, '0');

type BroadcastReport = { totals: Record<string, number>; byVariant: Record<string, Record<string, number>>; skips: Record<string, number> };

/** The P7 broadcast report (one statement for totals, one for variants), kept only so tests can prove the new one equal. */
export async function _legacyBroadcastReport(ctx: Ctx, id: string): Promise<BroadcastReport> {
  need(ctx, 'marketing.view');
  const b = await rec.get(ctx, 'Broadcast', id);
  if (b.Medium === 'Text') return textBroadcastReport(ctx, id);
  const [totals] = await rows<Row>(ctx.db, sql`select ${sql.raw(COUNTERS)} from ${humanFlags(id)} where s."broadcast_id" = ${id}`);
  const variants = await rows<Row>(ctx.db, sql`select coalesce(nullif(s."variant", ''), 'default') as "variant", ${sql.raw(COUNTERS)} from ${humanFlags(id)}
    where s."broadcast_id" = ${id} group by 1 order by 1`);
  const skipped = await rows<Row>(ctx.db, sql`select s."block_reason" as "reason", count(*) as "n" from "send" s
    where s."broadcast_id" = ${id} and s."status" = 'Blocked' group by 1 order by 1`);
  return {
    totals: pick(totals ?? {}),
    byVariant: Object.fromEntries(variants.map((v) => [String(v.variant), pick(v)])),
    skips: Object.fromEntries(skipped.map((s) => [String(s.reason ?? 'unknown'), num(s.n)])),
  };
}

/** A text broadcast's totals: email counters plus `stopped`; Unsubscribed counts STOPs, Bounced counts undelivered. */
async function textBroadcastReport(ctx: Ctx, id: string): Promise<{ totals: Record<string, number>; byVariant: Record<string, Record<string, number>>; skips: Record<string, number> }> {
  const [totals] = await rows<Row>(ctx.db, sql`select ${sql.raw(TEXT_COUNTERS)} from "send" s where s."broadcast_id" = ${id}`);
  const skipped = await rows<Row>(ctx.db, sql`select s."block_reason" as "reason", count(*) as "n" from "send" s
    where s."broadcast_id" = ${id} and s."status" = 'Blocked' group by 1 order by 1`);
  const t = pickText(totals ?? {});
  return { totals: t, byVariant: { default: t }, skips: Object.fromEntries(skipped.map((s) => [String(s.reason ?? 'unknown'), num(s.n)])) };
}

/**
 * Every broadcast of a campaign, email and text, with its Medium, Status and the totals broadcastReport gives. Needs
 * marketing.view.
 */
export async function campaignReport(ctx: Ctx, campaignId: string): Promise<{ broadcasts: Row[] }> {
  need(ctx, 'marketing.view');
  await rec.get(ctx, 'Campaign', campaignId);
  const found = await rows<Row>(ctx.db, sql`select "id", "name", "medium", "status", ${sql.raw(ISO('"scheduled_at"'))} as "at" from "broadcast"
    where "campaign_id" = ${campaignId} and not "is_deleted" order by "scheduled_at" nulls last, "id"`);
  if (!found.length) return { broadcasts: [] };
  const medium = await broadcastsAsGet(ctx, found);
  const isText = (b: Row) => medium.get(String(b.id)) === 'Text';
  const totals = new Map<string, Record<string, number>>(found.map((b) => [String(b.id), isText(b) ? pickText({}) : pick({})]));
  const skips = new Map<string, Record<string, number>>(found.map((b) => [String(b.id), {}]));
  const list = (bs: Row[]) => sql.join(bs.map((b) => sql`${String(b.id)}`), sql`, `);
  const email = found.filter((b) => !isText(b));
  const text = found.filter(isText);
  // All email broadcasts in one statement (P8.7): the Send counters and skip reasons from one pass over their Sends, and
  // the unique Sends with a human open or click from their events.
  const grouped: Row[] = [];
  if (email.length) {
    grouped.push(...await rows<Row>(ctx.db, sql`select 'S' as "k", s."broadcast_id" as "b", ${sql.raw(SKIP_REASON)} as "reason", ${sql.raw(SEND_COUNTERS)}
      from "send" s where s."broadcast_id" in (${list(email)}) group by 2, 3
      union all
      select 'E', x."b", null, 0, 0, 0, 0, 0, 0, 0, count(*) filter (where x."o"), count(*) filter (where x."c"), 0, 0 from (
        select s."broadcast_id" as "b", e."send_id", bool_or(e."type" = 'Opened') as "o", bool_or(e."type" = 'Clicked') as "c"
        from "message_event" e join "send" s on s."id" = e."send_id"
        where s."broadcast_id" in (${list(email)}) and e."type" in ('Opened', 'Clicked') and ${sql.raw(HUMAN)} group by 1, 2) x group by 2
      order by 1, 2, 3`));
  }
  if (text.length) {
    grouped.push(...(await rows<Row>(ctx.db, sql`select 'T' as "k", s."broadcast_id" as "b", ${sql.raw(SKIP_REASON)} as "reason", ${sql.raw(TEXT_COUNTERS)}
      from "send" s where s."broadcast_id" in (${list(text)}) group by 2, 3 order by 2, 3`)));
  }
  for (const r of grouped) {
    const id = String(r.b);
    addInto(totals.get(id)!, r.k === 'T' ? pickText(r) : pick(r));
    if (r.k !== 'E' && num(r.blocked) > 0) skips.get(id)![String(r.reason ?? 'unknown')] = num(r.blocked);
  }
  return {
    broadcasts: found.map((b) => ({
      Id: b.id, Name: b.name, Medium: b.medium ?? 'Email', Status: b.status, ScheduledAt: b.at, totals: totals.get(String(b.id)), skips: skips.get(String(b.id)),
    })),
  };
}

/**
 * What `rec.get` checked for each listed broadcast, without a statement per broadcast: Broadcasts are readable, each is in
 * the caller's row scope (else NOT_FOUND for the first that is not), and its Medium is shown only when the field is visible.
 */
async function broadcastsAsGet(ctx: Ctx, found: Row[]): Promise<Map<string, unknown>> {
  const o = OBJECTS.Broadcast!;
  rec.assertReadable(ctx, o);
  const scope = rec.rowScope(ctx, o);
  if (scope.length) {
    const seen = new Set((await rows<{ id: string }>(ctx.db, sql`select "id" from "broadcast"
      where "id" in (${sql.join(found.map((b) => sql`${String(b.id)}`), sql`, `)}) and ${sql.join(scope, sql` and `)}`)).map((r) => r.id));
    const missing = found.find((b) => !seen.has(String(b.id)));
    if (missing) throw notFound(o.label.toLowerCase(), String(missing.id));
  }
  const shown = o.fields.Medium && rec.canSee(ctx, o.fields.Medium);
  return new Map(found.map((b) => [String(b.id), shown ? b.medium : undefined]));
}

/** The P7 campaign report (the legacy broadcast report once per broadcast), kept only so tests can prove the new one equal. */
export async function _legacyCampaignReport(ctx: Ctx, campaignId: string): Promise<{ broadcasts: Row[] }> {
  need(ctx, 'marketing.view');
  await rec.get(ctx, 'Campaign', campaignId);
  const found = await rows<Row>(ctx.db, sql`select "id", "name", "medium", "status", ${sql.raw(ISO('"scheduled_at"'))} as "at" from "broadcast"
    where "campaign_id" = ${campaignId} and not "is_deleted" order by "scheduled_at" nulls last, "id"`);
  const out: Row[] = [];
  for (const b of found) {
    const r = await _legacyBroadcastReport(ctx, b.id as string);
    out.push({ Id: b.id, Name: b.name, Medium: b.medium ?? 'Email', Status: b.status, ScheduledAt: b.at, totals: r.totals, skips: r.skips });
  }
  return { broadcasts: out };
}

/** Per-step counts for a sequence from its enrolments' Sends and events (humans only for clicks). Needs marketing.view. */
export async function sequenceReport(ctx: Ctx, id: string): Promise<{ steps: { stepNumber: number; sent: number; replied: number; bounced: number; unsubscribed: number; clicked: number }[] }> {
  need(ctx, 'marketing.view');
  await rec.get(ctx, 'Sequence', id);
  const found = await rows<Row>(ctx.db, sql`select s."step_number" as "step",
      count(*) filter (where s."status" = 'Sent') as "sent",
      count(*) filter (where s."replied_at" is not null) as "replied",
      count(*) filter (where s."bounced_at" is not null) as "bounced",
      count(*) filter (where s."unsubscribed_at" is not null) as "unsubscribed",
      count(*) filter (where ${sql.raw(humanEvent('Clicked'))}) as "clicked"
    from "send" s join "enrollment" en on en."id" = s."enrollment_id"
    where en."sequence_id" = ${id} and s."step_number" is not null group by 1 order by 1`);
  return { steps: found.map((r) => ({ stepNumber: num(r.step), sent: num(r.sent), replied: num(r.replied), bounced: num(r.bounced), unsubscribed: num(r.unsubscribed), clicked: num(r.clicked) })) };
}

/**
 * One plain sentence for each BlockReason and DeferReason (the reason a message was skipped or is waiting). `on` is the
 * date the cause happened (an ISO date), added where known. Unknown codes get a generic sentence.
 */
export function reasonSentence(reason: string, on?: string | null): string {
  const d = niceDate(on);
  const when = d ? ` on ${d}` : '';
  switch (reason) {
    case 'invalid_address': return 'Skipped: the email address on file is not valid.';
    case 'contact_deleted': return 'Skipped: this contact was deleted before the message went out.';
    case 'domain_unverified': return 'Skipped: the sending domain is not verified yet, so nothing can be sent from it.';
    case 'mailbox_unavailable': return 'Skipped: the connected mailbox that should send this was not available.';
    case 'suppressed_hard_bounce': return `Skipped: an earlier email to this address bounced permanently${when}.`;
    case 'suppressed_soft_bounce': return `Skipped: this address kept bouncing temporarily and was suppressed${when}.`;
    case 'suppressed_complaint': return `Skipped: this address reported an earlier email as spam${when}.`;
    case 'suppressed_manual': return `Skipped: this address was added to the suppression list by hand${when}.`;
    case 'unsubscribed_all': return `Skipped: this address unsubscribed from all marketing email${when}.`;
    case 'unsubscribed_topic': return `Skipped: this address unsubscribed from this kind of email${when}.`;
    case 'not_subscribed': return 'Skipped: this contact is not subscribed to this kind of email.';
    case 'operational_to_audience': return 'Skipped: an operational email cannot be sent to a marketing audience.';
    case 'unengaged': return 'Skipped: this contact has not engaged with recent emails, so they were left out of this send.';
    case 'already_sent': return 'Skipped: this contact already received this email.';
    case 'frequency_capped': return 'Skipped: this contact already received the maximum number of marketing emails for the period.';
    case 'already_in_sequence': return 'Skipped: this contact is already in another sequence of the same kind.';
    case 'not_seed_address': return 'Skipped: test sends only go to addresses on the seed list.';
    case 'cancelled': return 'Skipped: the send was cancelled before this message went out.';
    case 'quiet_hours': return 'Waiting: quiet hours apply, so this will go out when they end.';
    case 'send_window': return "Waiting: it is outside the sequence's sending window, so this will go out when the window opens.";
    case 'mailbox_cap': return "Waiting: the mailbox reached today's sending limit, so this will go out tomorrow.";
    case 'domain_daily_limit': return "Waiting: the sending domain reached today's warm-up limit, so this will go out tomorrow.";
    case 'throttle': return 'Waiting: the broadcast is sending slowly on purpose, so this will go out shortly.';
    // Texts (Phase 4).
    case 'invalid_number': return 'Skipped: the phone number on file cannot receive texts.';
    case 'country_not_allowed': return 'Skipped: texts are not sent to numbers in this country.';
    case 'text_channel_unready': return 'Skipped: texting is not set up yet (sender number or registration missing).';
    case 'suppressed_stop': return `Skipped: this number replied STOP${when}.`;
    case 'suppressed_carrier': return `Skipped: the carrier reported this number as unreachable, a landline or blocked${when}.`;
    case 'no_text_consent': return 'Skipped: there is no written consent to text this number.';
    case 'text_opted_out': return `Skipped: this number opted out of texts${when}; the person must reply START.`;
    case 'no_conversation': return 'Skipped: this person has not texted in the last 24 hours and has not consented to texts.';
    case 'text_too_long': return 'Skipped: the text is longer than the allowed number of segments.';
    case 'awaiting_confirmation_text': return 'Waiting: the opt-in confirmation text has not gone out to this number yet.';
    case 'text_rate': return 'Waiting: texts are sending at the per-minute limit, so this will go out shortly.';
    default: return 'Skipped: the message was held back for a reason this report does not recognise.';
  }
}

function statusSentence(status: string, sentAt: unknown, text = false): string {
  const provider = text ? 'text provider' : 'email provider';
  switch (status) {
    case 'Sent': return `Sent${niceDate(sentAt) ? ` on ${niceDate(sentAt)}` : ''}.`;
    case 'Queued': return 'Waiting: queued to be sent.';
    case 'Sending': return 'Sending now.';
    case 'Failed': return text ? 'Failed: the text could not be delivered to this number.' : `Failed: the ${provider} could not send this message.`;
    case 'Unknown': return `Unknown: the ${provider} did not confirm whether this message went out.`;
    case 'Cancelled': return 'Cancelled before it was sent.';
    case 'Blocked': return 'Skipped: the message was blocked before sending.';
    default: return `${status}.`;
  }
}

/**
 * One row per Send with { Id, ContactId, ToAddress, Medium, ToPhone, Status, ReasonCode, Reason (plain sentence), LatestEvent,
 * SentAt, BroadcastId, StepNumber }; a text shows its number masked except the last four digits (ToPhone), no ToAddress; newest first, `limit` default 100, at most 500; `offset` skips that many rows (default 0). LatestEvent ignores bot and machine events.
 * Needs marketing.view.
 */
export async function recipientOutcomes(ctx: Ctx, input: { broadcastId?: string; sequenceId?: string; contactId?: string; status?: string; limit?: number; offset?: number }): Promise<Row[]> {
  need(ctx, 'marketing.view');
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 100), 1), 500);
  const offset = Math.max(Math.trunc(input.offset ?? 0) || 0, 0);
  const conds: SQL[] = [];
  if (input.broadcastId) conds.push(sql`s."broadcast_id" = ${input.broadcastId}`);
  if (input.sequenceId) conds.push(sql`s."enrollment_id" in (select "id" from "enrollment" where "sequence_id" = ${input.sequenceId})`);
  if (input.contactId) conds.push(sql`s."contact_id" = ${input.contactId}`);
  if (input.status) conds.push(sql`s."status" = ${input.status}`);
  const found = await rows<Row>(ctx.db, sql`select s."id" as "Id", s."contact_id" as "ContactId", s."to_address" as "ToAddress", s."status" as "Status",
      coalesce(s."medium", 'Email') as "Medium", s."to_phone" as "Phone",
      s."block_reason" as "BlockReason", s."defer_reason" as "DeferReason", ${sql.raw(ISO('s."sent_at"'))} as "SentAt",
      s."broadcast_id" as "BroadcastId", s."step_number" as "StepNumber", le."type" as "EventType", ${sql.raw(ISO('le."occurred_at"'))} as "EventAt"
    from "send" s
    left join lateral (select e."type", e."occurred_at" from "message_event" e where e."send_id" = s."id" and ${sql.raw(HUMAN)}
      order by e."occurred_at" desc, e."id" desc limit 1) le on true
    ${conds.length ? sql`where ${sql.join(conds, sql` and `)}` : sql``}
    order by s."created_date" desc, s."id" desc limit ${limit} offset ${offset}`);

  const email = found.filter((r) => r.Medium !== 'Text');
  const optOutFor = email.filter((r) => String(r.BlockReason ?? '').startsWith('unsubscribed_')).map((r) => String(r.ContactId));
  const suppressedFor = email.filter((r) => String(r.BlockReason ?? '').startsWith('suppressed_')).map((r) => String(r.ToAddress).toLowerCase());
  const textDates = await textCauseDates(ctx, found.filter((r) => r.Medium === 'Text'));
  const optOuts = new Map<string, string>();
  const suppressions = new Map<string, string>();
  if (optOutFor.length) {
    for (const r of await rows<{ c: string; at: string }>(ctx.db, sql`select "contact_id" as "c", ${sql.raw(ISO('max("occurred_at")'))} as "at" from "consent_event"
      where "action" = 'OptOut' and "contact_id" in (${sql.join([...new Set(optOutFor)].map((id) => sql`${id}`), sql`, `)}) group by 1`)) optOuts.set(r.c, r.at);
  }
  if (suppressedFor.length) {
    for (const r of await rows<{ a: string; at: string }>(ctx.db, sql`select lower("email_address") as "a", ${sql.raw(ISO('max("created_date")'))} as "at" from "suppression"
      where "lifted_at" is null and lower("email_address") in (${sql.join([...new Set(suppressedFor)].map((a) => sql`${a}`), sql`, `)}) group by 1`)) suppressions.set(r.a, r.at);
  }
  return found.map((r) => {
    const code = (r.BlockReason ?? r.DeferReason ?? null) as string | null;
    const text = r.Medium === 'Text';
    const on = text ? (code ? textDates.get(`${code}|${String(r.Phone)}`) : null) : code?.startsWith('unsubscribed_') ? optOuts.get(String(r.ContactId)) : code?.startsWith('suppressed_') ? suppressions.get(String(r.ToAddress).toLowerCase()) : null;
    const reasonApplies = code && (r.Status === 'Blocked' || r.Status === 'Queued' || r.Status === 'Cancelled');
    return {
      Id: r.Id, ContactId: r.ContactId, ToAddress: text ? null : r.ToAddress, Medium: r.Medium, ToPhone: text ? maskPhone(r.Phone) : null,
      Status: r.Status, ReasonCode: reasonApplies ? code : null,
      Reason: reasonApplies ? reasonSentence(code, on) : statusSentence(String(r.Status), r.SentAt, text),
      LatestEvent: r.EventType ? { Type: r.EventType, OccurredAt: r.EventAt } : null, SentAt: r.SentAt, BroadcastId: r.BroadcastId, StepNumber: r.StepNumber,
    };
  });
}

/** When a text's cause happened, keyed `<reason>|<phone>`: the live STOP or carrier suppression, the latest opt-out. */
async function textCauseDates(ctx: Ctx, found: Row[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const phones = (pred: (c: string) => boolean) => [...new Set(found.filter((r) => pred(String(r.BlockReason ?? ''))).map((r) => String(r.Phone)))];
  const stop = phones((c) => c === 'suppressed_stop' || c === 'suppressed_carrier' || c === 'suppressed_manual');
  const opted = phones((c) => c === 'text_opted_out');
  const inList = (xs: string[]) => sql`(select jsonb_array_elements_text(${JSON.stringify(xs)}::jsonb))`;
  if (stop.length) {
    const reasonOf: Record<string, string> = {
      Stop: 'suppressed_stop', CarrierInvalid: 'suppressed_carrier', Landline: 'suppressed_carrier', CarrierBlocked: 'suppressed_carrier', Manual: 'suppressed_manual',
    };
    for (const r of await rows<{ p: string; reason: string; at: string }>(ctx.db, sql`select "phone" as "p", "reason", ${sql.raw(ISO('max("created_date")'))} as "at"
      from "number_suppression" where "lifted_at" is null and "phone" in ${inList(stop)} group by 1, 2`)) out.set(`${reasonOf[r.reason] ?? ''}|${r.p}`, r.at);
  }
  if (opted.length) {
    for (const r of await rows<{ p: string; at: string }>(ctx.db, sql`select "phone" as "p", ${sql.raw(ISO('max("occurred_at")'))} as "at" from "text_consent_event"
      where "action" = 'OptOut' and "phone" in ${inList(opted)} group by 1`)) out.set(`text_opted_out|${r.p}`, r.at);
  }
  return out;
}

/** The last `days` daily rollups for a sending domain (today included), oldest first. Needs marketing.view. */
export async function senderHealth(ctx: Ctx, input: { domainId: string; days: number }): Promise<Row[]> {
  need(ctx, 'marketing.view');
  const days = Math.min(Math.max(Math.trunc(input.days), 1), 366);
  const from = new Date(ctx.now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
  return rows<Row>(ctx.db, sql`select "id" as "Id", "sending_domain_id" as "SendingDomainId", to_char("day", 'YYYY-MM-DD') as "Day",
      "sent" as "Sent", "delivered" as "Delivered", "hard_bounced" as "HardBounced", "soft_bounced" as "SoftBounced",
      "complained" as "Complained", "human_opened" as "HumanOpened", "human_clicked" as "HumanClicked"
    from "sender_health_daily" where "sending_domain_id" = ${input.domainId} and "day" >= ${from}::date order by "day", "id"`);
}

/** Timeline source: SES sends (Status Sent) to the contact, an account's contacts or a deal's primary contact, with the latest human event. */
registerTimelineSource('marketing', async (ctx, input): Promise<TimelineItem[]> => {
  if (!has(ctx, 'marketing.view')) return [];
  const co = OBJECTS.Contact!;
  if (!rec.canRead(ctx, co)) return [];
  const scope = [sql`not "is_deleted"`, ...rec.rowScope(ctx, co)];
  const who = input.type === 'Contact' ? sql`"id" = ${input.id}`
    : input.type === 'Account' ? sql`"account_id" = ${input.id}`
    : sql`"id" = (select "primary_contact_id" from "deal" where "id" = ${input.id} and not "is_deleted")`;
  const at = ISO('coalesce(s."sent_at", s."created_date")');
  const cur = input.before;
  const found = await rows<Row>(ctx.db, sql`select s."id" as "Id", s."contact_id" as "ContactId", s."to_address" as "ToAddress", s."status" as "Status",
      s."origin" as "Origin", s."broadcast_id" as "BroadcastId", s."email_id" as "EmailId", s."variant" as "Variant", em."name" as "EmailName", em."subject" as "Subject",
      ${sql.raw(at)} as "at", ${sql.raw(ISO('s."sent_at"'))} as "SentAt", ${sql.raw(ISO('s."delivered_at"'))} as "DeliveredAt",
      ${sql.raw(ISO('s."first_open_at"'))} as "FirstOpenAt", ${sql.raw(ISO('s."first_click_at"'))} as "FirstClickAt", ${sql.raw(ISO('s."bounced_at"'))} as "BouncedAt",
      ${sql.raw(ISO('s."complained_at"'))} as "ComplainedAt", ${sql.raw(ISO('s."replied_at"'))} as "RepliedAt",
      le."type" as "EventType", ${sql.raw(ISO('le."occurred_at"'))} as "EventAt"
    from "send" s
    left join "email" em on em."id" = s."email_id"
    left join lateral (select e."type", e."occurred_at" from "message_event" e where e."send_id" = s."id" and ${sql.raw(HUMAN)}
      order by e."occurred_at" desc, e."id" desc limit 1) le on true
    where s."channel" = 'Ses' and s."status" = 'Sent'
      and s."contact_id" in (select "id" from "contact" where ${sql.join([...scope, who], sql` and `)})
      ${cur ? sql`and (${sql.raw(at)}, s."id" collate "C") < (${cur.at}, ${cur.id})` : sql``}
    order by "at" desc, s."id" collate "C" desc limit ${input.limit}`);
  return found.map((r) => {
    const { at: when, EventType, EventAt, ...rest } = r;
    return { kind: 'email-send', id: String(r.Id), at: String(when), record: { ...rest, LatestEvent: EventType ? { Type: EventType, OccurredAt: EventAt } : null } };
  });
});

const RANGE_DAYS_LIVE = 31;
const RANGE_FOOTNOTE = 'Ranges over 31 days are read from hourly rollups, so the latest figures can be up to an hour behind.';
const FACTS = ['sent', 'delivered', 'opened', 'clicked', 'bounced', 'complained', 'unsubscribed', 'replied', 'failed'] as const;
const KEY_COL = { campaign: 'campaign_id', broadcast: 'broadcast_id', sequence: 'sequence_id', automation: 'automation_id', day: 'day' } as const;
const dayNum = (d: string) => Math.round(Date.parse(`${d.slice(0, 10)}T00:00:00Z`) / 86_400_000);

/**
 * Daily counts for a date range (inclusive, UTC days), grouped by campaign, broadcast, sequence, automation or day, with
 * the rollup definitions: Sent and Failed by the day the Send went out, every other count the distinct Sends with that
 * event on the event's day, bot and machine events left out. Ranges of 31 days or fewer are counted from live Sends and
 * events; longer ranges read MarketingRollupDaily (built hourly, so `footnote` says the latest figures can lag by up to
 * an hour). `force` picks the source for comparison. The two sources give identical numbers. Needs marketing.view.
 */
export async function rangeReport(ctx: Ctx, q: { from: string; to: string; by: 'campaign' | 'broadcast' | 'sequence' | 'automation' | 'day'; medium?: string; force?: 'live' | 'rollup' }): Promise<{ rows: RollupRow[]; source: 'live' | 'rollup'; footnote: string }> {
  need(ctx, 'marketing.view');
  const span = dayNum(q.to) - dayNum(q.from) + 1;
  const source = q.force ?? (span > RANGE_DAYS_LIVE ? 'rollup' : 'live');
  if (source === 'rollup') return { rows: await readRollups(ctx, q), source, footnote: RANGE_FOOTNOTE };
  const col = KEY_COL[q.by];
  if (!col) throw new Error('Group the report by campaign, broadcast, sequence, automation or day.');
  const out = new Map<string, Record<string, unknown>>();
  for (const r of await liveRollups(ctx, q.from.slice(0, 10), q.to.slice(0, 10))) {
    if (q.medium && r.medium !== q.medium) continue;
    const key = String(r[col] ?? '');
    if (!key && q.by !== 'day') continue;
    let row = out.get(key);
    if (!row) {
      row = { key, ...(q.by === 'day' ? { day: key } : {}), ...(q.medium ? { medium: q.medium } : {}), ...Object.fromEntries(FACTS.map((f) => [f, 0])) };
      out.set(key, row);
    }
    const kind = String(r.kind).toLowerCase();
    row[kind] = num(row[kind]) + num(r.n);
  }
  const sorted = [...out.values()].sort((a, b) => (String(a.key) < String(b.key) ? -1 : String(a.key) > String(b.key) ? 1 : 0));
  return { rows: sorted as unknown as RollupRow[], source, footnote: '' };
}
