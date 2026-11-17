/** Broadcasts: draft, approve, snapshot, A/B winner, auto-pause (package 2.7). */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { onOperationalEvent } from '../ops/alerts';
import { need, withTx, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { enqueue, register, schedule } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import * as rec from '../platform/records';
import { refreshContentSegments } from './audience-rules';
import { noteCampaignActivity } from './campaigns';
import { consentState } from './consent';
import { saveVersion } from './content';
import { defaultSendingDomain } from './domains';
import { evaluate } from './gate';
import { audienceContactIds, refreshSegment } from './segments';
import { settingsRow } from './setup';
import { parsePhone } from './sms-phone';
import { queueTexts } from './sms-send';
import { textSettingsRow } from './sms-setup';
import type { AbTest, AbVariant, GateInput } from './types';

const MIN = 60_000;
const SYS = { system: true } as const;
const GATE_BATCH = 2000;
/** With RecipientTimeZone on, the snapshot runs this long before ScheduledAt so the earliest zones are not late. */
const ZONE_LEAD_MS = 14 * 60 * MIN;
const EDITABLE = new Set(['Draft', 'Paused']);
const FINAL = new Set(['Sent', 'Cancelled']);
const RESUMED = /^Resumed by .* at (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/;

// ── Loading and validation ───────────────────────────────────────────────────────────────────────────

async function loadBroadcast(ctx: Ctx, id: string): Promise<Row> {
  const b = await rec.loadRaw(ctx, OBJECTS.Broadcast!, id, { unscoped: true });
  if (!b) throw notFound('broadcast', id);
  return b;
}
const raw = (ctx: Ctx, name: string, id: unknown) =>
  (typeof id === 'string' && id ? rec.loadRaw(ctx, OBJECTS[name]!, id, { unscoped: true }) : Promise.resolve(null));

/** The email's current version, refused unless the email is Ready and the version has no check error. */
async function readyVersion(ctx: Ctx, emailId: string): Promise<{ email: Row; version: Row }> {
  const email = await raw(ctx, 'Email', emailId);
  if (!email) throw notFound('email', emailId);
  if (email.Class !== 'Marketing') throw invalid(`"${email.Name}" is an operational email; a broadcast sends marketing email only.`);
  const version = await raw(ctx, 'EmailVersion', email.CurrentVersionId);
  if (email.Status !== 'Ready' || !version) {
    throw invalid(`"${email.Name}" is not ready to send.`, 'Save a version of the email that passes the pre-send checks, then schedule again.');
  }
  const errors = (Array.isArray(version.CheckResults) ? version.CheckResults : []).filter((r: { level?: string }) => r?.level === 'error');
  if (errors.length) {
    throw invalid(`The current version of "${email.Name}" has ${errors.length} check error${errors.length === 1 ? '' : 's'}.`,
      'Fix the errors the pre-send checks list, save a new version, then schedule again.', { errors: errors.map((e: { code?: string }) => e.code) });
  }
  return { email, version };
}

const isText = (b: Row) => b.Medium === 'Text';

/** A text template that exists; with `ready`, it must also be approved (Ready). */
async function textTemplate(ctx: Ctx, id: unknown, ready: boolean): Promise<Row> {
  const t = await raw(ctx, 'TextTemplate', id);
  if (!t) throw notFound('text template', String(id));
  if (t.Status === 'Archived') throw invalid(`The text template "${t.Name}" is archived.`, 'Choose a current text template.');
  if (ready && t.Status !== 'Ready') {
    throw invalid(`The text template "${t.Name}" is not approved (Ready).`, 'Mark the template Ready once its checks pass, then schedule again.');
  }
  return t;
}

/** Email-only options a text broadcast refuses. */
function refuseEmailOnly(what: string): never {
  throw invalid(`A text broadcast has no ${what}; that option is for email broadcasts only.`, 'Leave it out for a text broadcast.');
}

function parseAb(v: unknown): AbTest | null {
  if (!v || typeof v !== 'object') return null;
  const a = v as AbTest;
  return Array.isArray(a.variants) && a.variants.length >= 2 ? a : null;
}

function validateAb(ab: AbTest): AbTest {
  if (!ab || !Array.isArray(ab.variants) || ab.variants.length < 2 || ab.variants.length > 5) {
    throw invalid('An A/B test needs between 2 and 5 variants.', 'Give each variant a key and a subject or sender name.');
  }
  const keys = ab.variants.map((v) => (typeof v?.key === 'string' ? v.key.trim() : ''));
  if (keys.some((k) => !/^[A-Za-z0-9_-]{1,20}$/.test(k)) || new Set(keys).size !== keys.length) {
    throw invalid('Each A/B variant needs a different short key (letters, digits, - or _).');
  }
  const pct = Number(ab.samplePercent);
  const wait = Number(ab.waitMinutes);
  if (!Number.isInteger(pct) || pct < 1 || pct > 100) throw invalid('The A/B sample must be a whole percent from 1 to 100.');
  if (!Number.isInteger(wait) || wait < 1 || wait > 7 * 24 * 60) throw invalid('The A/B wait must be between 1 minute and 7 days.');
  const variants: AbVariant[] = ab.variants.map((v, i) => ({
    key: keys[i]!,
    ...(typeof v.subject === 'string' && v.subject.trim() ? { subject: v.subject.trim() } : {}),
    ...(typeof v.fromName === 'string' && v.fromName.trim() ? { fromName: v.fromName.trim() } : {}),
    ...(typeof v.emailVersionId === 'string' && v.emailVersionId ? { emailVersionId: v.emailVersionId } : {}),
  }));
  return { variants, samplePercent: pct, waitMinutes: wait };
}

// ── Drafts ───────────────────────────────────────────────────────────────────────────────────────────

/**
 * Creates a Draft broadcast (marketing.edit) to exactly one segment or list, minus any exclude lists and exclude segments.
 * Medium Email (the default) sends `emailId`; Medium Text sends the text template `textTemplateId` (no email). Medium
 * never changes later.
 */
export async function createBroadcast(ctx: Ctx, input: {
  name: string; emailId?: string; medium?: 'Email' | 'Text'; textTemplateId?: string; segmentId?: string; listId?: string; excludeListIds?: string[];
  excludeSegmentIds?: string[]; campaignId?: string;
}): Promise<Row> {
  need(ctx, 'marketing.edit', 'create broadcasts');
  const name = (input.name ?? '').trim();
  if (!name) throw invalid('A broadcast needs a name.');
  if (!!input.segmentId === !!input.listId) throw invalid('A broadcast goes to exactly one segment or one list.', 'Pass segmentId or listId.');
  const medium = input.medium ?? 'Email';
  if (medium !== 'Email' && medium !== 'Text') throw invalid('A broadcast medium is Email or Text.');
  if (medium === 'Text') {
    if (input.emailId) throw invalid('A text broadcast sends a text template, not an email.', 'Pass textTemplateId and leave emailId out.');
    if (!input.textTemplateId) throw invalid('A text broadcast needs a text template.', 'Pass textTemplateId.');
  } else if (input.textTemplateId) {
    throw invalid('An email broadcast sends an email, not a text template.', 'Pass medium Text for a text broadcast.');
  }
  return withTx(ctx, async (tx) => {
    let content: Row;
    if (medium === 'Text') {
      const t = await textTemplate(tx, input.textTemplateId, false);
      content = { Medium: 'Text', TextTemplateId: t.Id, EmailId: null };
    } else {
      const email = await rec.get(tx, 'Email', input.emailId ?? '');
      if (email.Class !== 'Marketing') throw invalid(`"${email.Name}" is an operational email; a broadcast sends marketing email only.`);
      content = { EmailId: email.Id };
    }
    if (input.segmentId) await rec.get(tx, 'Segment', input.segmentId);
    if (input.listId) await rec.get(tx, 'List', input.listId);
    const exclude = [...new Set(input.excludeListIds ?? [])];
    for (const l of exclude) await rec.get(tx, 'List', l);
    const excludeSegs = await excludeSegmentsChecked(tx, input.excludeSegmentIds);
    if (input.campaignId) await rec.get(tx, 'Campaign', input.campaignId);
    return rec.create(tx, 'Broadcast', {
      Name: name, ...content, SegmentId: input.segmentId ?? null, ListId: input.listId ?? null, ExcludeListIds: exclude.length ? exclude : null,
      ExcludeSegmentIds: excludeSegs, CampaignId: input.campaignId ?? null, Status: 'Draft',
    }, SYS);
  });
}

/** Changes that pick the audience or content; allowed only while the broadcast is still a Draft. */
export interface BroadcastDraftPatch {
  emailId?: string;
  /** Text broadcasts only: the text template to send. */
  textTemplateId?: string;
  segmentId?: string | null;
  listId?: string | null;
  excludeListIds?: string[] | null;
  /** Segments whose current members are left out at snapshot (#41). */
  excludeSegmentIds?: string[] | null;
}

/** De-duplicated exclude segment ids, each a segment the caller can see (NOT_FOUND otherwise); null when none. */
async function excludeSegmentsChecked(tx: Ctx, idsIn: string[] | null | undefined): Promise<string[] | null> {
  const list = [...new Set((idsIn ?? []).filter((x) => typeof x === 'string' && x))];
  for (const s of list) await rec.get(tx, 'Segment', s);
  return list.length ? list : null;
}

/**
 * Edits schedule, time zone mode, throttle, A/B test (null switches it off) and unengaged inclusion (marketing.edit),
 * only while Draft or Paused. emailId, segmentId, listId, excludeListIds and excludeSegmentIds change only while Draft. A text broadcast
 * takes textTemplateId (Draft only) instead of emailId and refuses the email-only options (an A/B test, unengaged inclusion).
 */
export async function updateBroadcast(
  ctx: Ctx, id: string,
  patch: { scheduledAt?: string; recipientTimeZone?: boolean; throttlePerHour?: number; abTest?: AbTest | null; includeUnengaged?: boolean } & BroadcastDraftPatch,
): Promise<Row> {
  need(ctx, 'marketing.edit', 'edit broadcasts');
  return withTx(ctx, async (tx) => {
    const b = await loadBroadcast(tx, id);
    if (!EDITABLE.has(b.Status)) throw new OpsError('CONFLICT', `The broadcast is ${String(b.Status).toLowerCase()}; it can be edited only as a draft or while paused.`, 'Pause it first.');
    const data: Row = {};
    if (isText(b)) {
      if (patch.emailId !== undefined) throw invalid('A text broadcast sends a text template, not an email; its medium cannot change.', 'Create an email broadcast instead.');
      if (patch.abTest != null) refuseEmailOnly('A/B test or subject variants');
      if (patch.includeUnengaged) refuseEmailOnly('unengaged inclusion (unengaged is measured on email)');
      if (patch.throttlePerHour) refuseEmailOnly('hourly throttle (texts follow the per-minute rate in text settings)');
    } else if (patch.textTemplateId !== undefined) {
      throw invalid('An email broadcast sends an email, not a text template; its medium cannot change.', 'Create a text broadcast instead.');
    }
    const draftOnly = patch.emailId !== undefined || patch.textTemplateId !== undefined || patch.segmentId !== undefined || patch.listId !== undefined
      || patch.excludeListIds !== undefined || patch.excludeSegmentIds !== undefined;
    if (draftOnly) {
      if (b.Status !== 'Draft') throw new OpsError('CONFLICT', `The broadcast is ${String(b.Status).toLowerCase()}; its email and audience can be changed only while it is a draft.`, 'Create a new broadcast instead.');
      if (patch.textTemplateId !== undefined) {
        if (!patch.textTemplateId) throw invalid('A text broadcast needs a text template.');
        data.TextTemplateId = (await textTemplate(tx, patch.textTemplateId, false)).Id;
      }
      if (patch.emailId !== undefined) {
        if (!patch.emailId) throw invalid('A broadcast needs an email.');
        const email = await rec.get(tx, 'Email', patch.emailId);
        if (email.Class !== 'Marketing') throw invalid(`"${email.Name}" is an operational email; a broadcast sends marketing email only.`);
        data.EmailId = email.Id;
      }
      if (patch.segmentId !== undefined || patch.listId !== undefined) {
        const segmentId = patch.segmentId !== undefined ? patch.segmentId || null : (b.SegmentId as string | null) ?? null;
        const listId = patch.listId !== undefined ? patch.listId || null : (b.ListId as string | null) ?? null;
        if (!!segmentId === !!listId) throw invalid('A broadcast goes to exactly one segment or one list.', 'Set segmentId or listId, and clear the other.');
        if (segmentId) await rec.get(tx, 'Segment', segmentId);
        if (listId) await rec.get(tx, 'List', listId);
        data.SegmentId = segmentId;
        data.ListId = listId;
      }
      if (patch.excludeListIds !== undefined) {
        const exclude = [...new Set(patch.excludeListIds ?? [])];
        for (const l of exclude) await rec.get(tx, 'List', l);
        data.ExcludeListIds = exclude.length ? exclude : null;
      }
      if (patch.excludeSegmentIds !== undefined) data.ExcludeSegmentIds = await excludeSegmentsChecked(tx, patch.excludeSegmentIds);
    }
    if (patch.scheduledAt !== undefined) {
      if (Number.isNaN(Date.parse(patch.scheduledAt))) throw invalid('The schedule time is not a valid date and time.', 'Use ISO 8601, e.g. 2026-11-20T15:00:00Z.');
      data.ScheduledAt = new Date(patch.scheduledAt).toISOString();
    }
    if (patch.recipientTimeZone !== undefined) data.RecipientTimeZone = !!patch.recipientTimeZone;
    if (patch.throttlePerHour !== undefined) {
      const t = Number(patch.throttlePerHour);
      if (!Number.isInteger(t) || t < 0) throw invalid('The throttle must be a whole number of emails per hour (0 for none).');
      data.ThrottlePerHour = t || null;
    }
    if (patch.abTest !== undefined) data.AbTest = patch.abTest === null ? null : validateAb(patch.abTest);
    if (patch.includeUnengaged !== undefined) data.IncludeUnengaged = !!patch.includeUnengaged;
    return rec.update(tx, 'Broadcast', id, data, SYS);
  });
}

// ── Approve ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * Deterministic summary for the confirm step (marketing.view): audience size, expected skips by block reason (the gate,
 * without writing), how many would-be recipients have only default consent (no recorded opt-in), schedule, time zone
 * mode, throttle, variants and the approver. The same inputs give the same text. The skips come from set-based
 * queries (one per audience chunk) that apply the gate's audience rules in the gate's order (6.LF2); the gate itself still runs for every Send.
 */
export async function prepareSchedule(ctx: Ctx, id: string): Promise<{ summary: string; audience: number; defaultConsentOnly: number; skips: Record<string, number> }> {
  need(ctx, 'marketing.view', 'view broadcasts');
  const b = await loadBroadcast(ctx, id);
  if (isText(b)) return prepareTextSchedule(ctx, b);
  const email = await raw(ctx, 'Email', b.EmailId);
  if (!email) throw notFound('email', String(b.EmailId));
  const version = await raw(ctx, 'EmailVersion', b.EmailVersionId ?? email.CurrentVersionId);
  await refuseDeletedExcludes(ctx, b);
  const { audience, counts } = await countedAudience(ctx, b);
  const scheduled = b.ScheduledAt ? new Date(b.ScheduledAt) : ctx.now;
  const when = scheduled > ctx.now ? scheduled : ctx.now;
  const { skips, sendable, defaultConsentOnly } = await expectedSkips(ctx, id, audience, when);
  const sortedSkips = Object.fromEntries(Object.entries(skips).sort(([a], [b2]) => (a < b2 ? -1 : 1)));
  const ab = parseAb(b.AbTest);
  const settings = await settingsRow(ctx);
  const audienceName = b.ResendOfId ? await resendAudienceName(ctx, b)
    : b.SegmentId ? `segment "${(await raw(ctx, 'Segment', b.SegmentId))?.Name ?? b.SegmentId}"` : `list "${(await raw(ctx, 'List', b.ListId))?.Name ?? b.ListId}"`;
  const excl = exclusionText(b, counts);
  const skipText = Object.keys(sortedSkips).length ? Object.entries(sortedSkips).map(([r, k]) => `${r} ${k}`).join(', ') : 'none';
  const lines = [
    `Broadcast "${b.Name}": email "${email.Name}"${version ? ` version ${version.VersionNumber}` : ''}, subject "${version?.Subject ?? email.Subject ?? ''}".`,
    `Audience: ${audience.length} contacts in ${audienceName}${excl}.`,
    `Expected skips: ${skipText}. About ${sendable} would be sent.`,
    `${defaultConsentOnly} of those recipients have only default consent (no recorded opt-in).`,
    b.RecipientTimeZone
      ? `Sends at the local time of ${scheduled.toISOString()} in ${settings.DefaultTimeZone ?? 'America/Chicago'}, in each recipient's local time zone (default ${settings.DefaultTimeZone ?? 'America/Chicago'}).`
      : `Sends at ${scheduled.toISOString()} (UTC).`,
    `Throttle: ${b.ThrottlePerHour ? `${b.ThrottlePerHour} emails an hour` : 'none'}. Unengaged contacts: ${b.IncludeUnengaged ? 'included' : 'skipped'}. Frequency cap: ${b.CapExempt ? 'exempt' : 'applies'}.`,
    ab ? `A/B test: variants ${ab.variants.map((v) => v.key).join(', ')}; a ${ab.samplePercent}% sample, then the winner by unique human clicks after ${ab.waitMinutes} minutes goes to the rest.` : 'No A/B test.',
    `Approver: ${ctx.actor.name}.`,
  ];
  return { summary: lines.join('\n'), audience: audience.length, defaultConsentOnly, skips: sortedSkips };
}

/** The gate's suppression reasons (gate.ts SUPPRESSED); any other live suppression is reported as suppressed_manual. */
const SUPPRESSED: Record<string, string> = {
  HardBounce: 'suppressed_hard_bounce', RepeatedSoftBounce: 'suppressed_soft_bounce', Complaint: 'suppressed_complaint', Manual: 'suppressed_manual',
  Invalid: 'invalid_address',
};
/** The gate's address rule (gate.ts ADDRESS), as a Postgres regular expression. */
const ADDRESS_RE = '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$';

/**
 * The confirm step's expected skips for an email broadcast, set-based (no per-recipient gate): per contact, the
 * first block the gate's audience column would give at `when` (order: cancelled source, address, merged contact, sending
 * domain, suppression, consent, class, unengaged, no-repeat, frequency cap), counted by reason. Deferrals (quiet hours,
 * volume) are not skips. `defaultConsentOnly` counts would-be recipients with no consent event for all marketing or for
 * the email's subscription type (consentState's 'default'). Counted per chunk of `snapshotTuning.chunk` contacts and
 * summed. Never writes.
 */
async function expectedSkips(ctx: Ctx, id: string, audience: string[], when: Date): Promise<{ skips: Record<string, number>; sendable: number; defaultConsentOnly: number }> {
  const capFrom = (days: number) => new Date(when.getTime() - days * 86_400_000);
  const [st] = await rows<{ cap_days: number | null; cap_count: number | null; unengaged: number | null }>(ctx.db, sql`select "frequency_cap_days" as "cap_days",
    "frequency_cap_count" as "cap_count", "unengaged_sends" as "unengaged" from "marketing_settings" where "name" = 'default' and not "is_deleted" limit 1`);
  if (!st) throw new OpsError('UNAVAILABLE', 'Marketing settings are missing.', 'Run the migration, which creates the marketing defaults.');
  const capDays = st.cap_days == null ? 7 : Number(st.cap_days);
  const capCount = st.cap_count == null ? 4 : Number(st.cap_count);
  const unengaged = st.unengaged == null ? 11 : Number(st.unengaged);
  const [src] = await rows<{ status: string; include_unengaged: boolean | null; cap_exempt: boolean | null; email_id: string | null; class: string | null;
    type_id: string | null; allow_repeat: boolean | null; type_default: string | null; domain_status: string | null; has_domain: boolean }>(ctx.db, sql`
    select b."status", b."include_unengaged", b."cap_exempt", e."id" as "email_id", e."class", e."subscription_type_id" as "type_id", e."allow_repeat",
      t."default_state" as "type_default", d."status" as "domain_status", d."id" is not null as "has_domain"
    from "broadcast" b left join "email" e on e."id" = b."email_id" and not e."is_deleted"
      left join "subscription_type" t on t."id" = e."subscription_type_id" and not t."is_deleted"
      left join lateral (select "id", "status" from "sending_domain" where "purpose" = 'Sending' and not "is_deleted"
        order by coalesce("is_default", false) desc, "created_date" limit 1) d on true
    where b."id" = ${id} and not b."is_deleted"`);
  const typeId = src?.type_id ?? '';
  const capTo = new Date(when.getTime() + capDays * 86_400_000);
  // Per chunk of the audience (the snapshot's size): every reason reads only the contact's own rows (its address's
  // suppressions and consent, its own sends), so per-chunk counts add up to the whole audience's. One statement over
  // 100,000 ids was misestimated and took a minute at full scale.
  const unique = [...new Set(audience)];
  const counted: { reason: string | null; n: number; dco: number }[] = [];
  const size = Math.max(1, snapshotTuning.chunk);
  for (let i = 0; i < unique.length; i += size) counted.push(...await countSkips(JSON.stringify(unique.slice(i, i + size))));
  const skips: Record<string, number> = {};
  let sendable = 0;
  let defaultConsentOnly = 0;
  for (const r of counted) {
    if (r.reason == null) { sendable += r.n; defaultConsentOnly += r.dco; continue; }
    const reason = r.reason.startsWith('sup:') ? (SUPPRESSED[r.reason.slice(4)] ?? 'suppressed_manual') : r.reason;
    skips[reason] = (skips[reason] ?? 0) + r.n;
  }
  return { skips, sendable, defaultConsentOnly };

  function countSkips(ids: string) {
    return rows<{ reason: string | null; n: number; dco: number }>(ctx.db, sql`
    with c as (
      select c."id", lower(btrim(coalesce(c."email", ''))) as "addr", c."merged_into_id" is not null as "merged",
        coalesce(c."sends_since_engagement", 0) as "sse"
      from "contact" c where c."id" = any(array(select jsonb_array_elements_text(${ids}::jsonb))) and not c."is_deleted"),
    sup as (
      select lower("email_address") as "a", max("reason") as "reason" from "suppression"
      where lower("email_address") = any(array(select "addr" from c)) and "lifted_at" is null group by 1),
    ce as (
      select lower("email_address") as "a", coalesce("subscription_type_id", '') as "t",
        max("occurred_at") filter (where "action" = 'OptOut') as "last_out",
        max("occurred_at") filter (where ("action" = 'Resubscribe' and "source" not in ('Import', 'Agent', 'Default'))
          or ("action" = 'OptIn' and "source" = 'Manual')) as "lift_all",
        max("occurred_at") filter (where "action" in ('OptIn', 'Resubscribe') and "source" not in ('Import', 'Agent', 'Default')) as "lift_type",
        bool_or("action" in ('OptIn', 'Resubscribe')) as "any_in"
      from "consent_event" where lower("email_address") = any(array(select "addr" from c)) and coalesce("subscription_type_id", '') in ('', ${typeId})
      group by 1, 2),
    sent as (
      select distinct "contact_id" from "send" where "status" = 'Sent' and "email_id" = ${src?.email_id ?? ''}
        and "contact_id" = any(array(select "id" from c))),
    cap as (
      select "contact_id", count(*)::int as "n" from "send"
      where "contact_id" = any(array(select "id" from c)) and "class" = 'Marketing' and "channel" = 'Ses'
        and (("status" = 'Sent' and "sent_at" >= ${capFrom(capDays).toISOString()}::timestamptz)
          or ("status" = 'Queued' and coalesce("scheduled_for", "created_date") >= ${capFrom(capDays).toISOString()}::timestamptz
            and coalesce("scheduled_for", "created_date") < ${capTo.toISOString()}::timestamptz))
      group by 1),
    v as (
      select c.*, s."reason" as "sup", a."last_out" as "all_out", a."lift_all", tc."last_out" as "type_out", tc."lift_type", tc."any_in" as "type_in",
        tc."a" is not null as "type_seen", a."a" is not null as "all_seen", x."contact_id" is not null as "repeat", coalesce(k."n", 0) as "capn"
      from c left join sup s on s."a" = c."addr" left join ce a on a."a" = c."addr" and a."t" = ''
        left join ce tc on ${typeId} <> '' and tc."a" = c."addr" and tc."t" = ${typeId}
        left join sent x on x."contact_id" = c."id" left join cap k on k."contact_id" = c."id")
    select r."reason", count(*)::int as "n", count(*) filter (where not r."all_seen" and not r."type_seen")::int as "dco" from (
      select case
        when ${!src || src.status === 'Cancelled' || !src.email_id} then 'cancelled'
        when not ("addr" ~ ${ADDRESS_RE}) or length("addr") > 254 then 'invalid_address'
        when "merged" then 'contact_deleted'
        when ${src?.domain_status !== 'Verified'} then 'domain_unverified'
        when "sup" is not null then 'sup:' || "sup"
        when "all_out" is not null and ("lift_all" is null or "lift_all" <= "all_out") then 'unsubscribed_all'
        when "type_out" is not null and ("lift_type" is null or "lift_type" <= "type_out") then 'unsubscribed_topic'
        when ${src?.type_default === 'NotSubscribed'} and not ("type_seen" and ("type_in" is true or "type_out" is not null)) then 'not_subscribed'
        when ${src?.class !== 'Marketing'} then 'operational_to_audience'
        when ${src?.include_unengaged !== true} and "sse" >= ${unengaged} then 'unengaged'
        when ${src?.allow_repeat !== true} and "repeat" then 'already_sent'
        when ${src?.cap_exempt !== true} and "capn" >= ${capCount} then 'frequency_capped'
      end as "reason", "all_seen", "type_seen" from v) r
    group by 1`);
  }
}

/** The confirm summary for a text broadcast: the text gate without writing; texts never go on default consent. */
async function prepareTextSchedule(ctx: Ctx, b: Row): Promise<{ summary: string; audience: number; defaultConsentOnly: number; skips: Record<string, number> }> {
  const t = await raw(ctx, 'TextTemplate', b.TextTemplateId);
  await refuseDeletedExcludes(ctx, b);
  const { audience, counts } = await countedAudience(ctx, b);
  const scheduled = b.ScheduledAt ? new Date(b.ScheduledAt) : ctx.now;
  const when = scheduled > ctx.now ? scheduled : ctx.now;
  const contacts = await contactRows(ctx, audience);
  const skips: Record<string, number> = {};
  let sendable = 0;
  for (let i = 0; i < contacts.length; i += GATE_BATCH) {
    const chunk = contacts.slice(i, i + GATE_BATCH);
    const ds = await evaluate(ctx, chunk.map((c): GateInput => ({
      source: { broadcastId: b.Id as string }, contactId: c.id, address: c.phone ?? '', channel: 'Twilio', now: when, medium: 'Text',
    })));
    ds.forEach((d) => {
      if (d.outcome === 'block') skips[d.reason] = (skips[d.reason] ?? 0) + 1;
      else sendable += 1;
    });
  }
  const sortedSkips = Object.fromEntries(Object.entries(skips).sort(([a], [b2]) => (a < b2 ? -1 : 1)));
  const settings = await settingsRow(ctx);
  const texts = await textSettingsRow(ctx);
  const zone = settings.DefaultTimeZone ?? 'America/Chicago';
  const audienceName = b.SegmentId ? `segment "${(await raw(ctx, 'Segment', b.SegmentId))?.Name ?? b.SegmentId}"` : `list "${(await raw(ctx, 'List', b.ListId))?.Name ?? b.ListId}"`;
  const excl = exclusionText(b, counts);
  const skipText = Object.keys(sortedSkips).length ? Object.entries(sortedSkips).map(([r, k]) => `${r} ${k}`).join(', ') : 'none';
  const lines = [
    `Text broadcast "${b.Name}": text template "${t?.Name ?? b.TextTemplateId}"${t ? ` version ${t.Version ?? 1}` : ''}.`,
    `Audience: ${audience.length} contacts in ${audienceName}${excl}.`,
    `Expected skips: ${skipText}. About ${sendable} would be sent.`,
    'Texts go only to numbers with recorded written consent.',
    b.RecipientTimeZone
      ? `Sends at the local time of ${scheduled.toISOString()} in ${zone}, in each recipient's local time zone; anyone in quiet hours then gets it when they end.`
      : `Sends at ${scheduled.toISOString()} (UTC); anyone in quiet hours then gets it when they end.`,
    `Rate: at most ${texts.PerMinute ?? 60} texts a minute (text settings). Frequency cap: applies.`,
    `Approver: ${ctx.actor.name}.`,
  ];
  return { summary: lines.join('\n'), audience: audience.length, defaultConsentOnly: 0, skips: sortedSkips };
}

/**
 * Human (marketing.send). Freezes EmailVersionId, records the approver and time, sets Status Scheduled and enqueues the
 * snapshot job (dedupeKey b:<id>) at ScheduledAt (14 hours earlier with RecipientTimeZone, never before now). Scheduling
 * an already Scheduled broadcast again changes nothing. A text broadcast needs its text template Ready (no email version).
 */
export async function scheduleBroadcast(ctx: Ctx, id: string): Promise<Row> {
  need(ctx, 'marketing.send', 'schedule broadcasts');
  return withTx(ctx, async (tx) => {
    const b = await loadBroadcast(tx, id);
    if (b.Status === 'Scheduled') return rec.get(tx, 'Broadcast', id);
    if (b.Status !== 'Draft') throw new OpsError('CONFLICT', `The broadcast is ${String(b.Status).toLowerCase()}; only a draft can be scheduled.`);
    await refuseDeletedExcludes(tx, b);
    if (b.ResendOfId) await refuseRepeatEmail(tx, b);
    const versionId = isText(b) ? (await textTemplate(tx, b.TextTemplateId, true), null) : (await readyVersion(tx, b.EmailId)).version.Id;
    if (!b.SegmentId && !b.ListId) throw invalid('The broadcast has no audience.', 'Pick a segment or a list.');
    const scheduled = b.ScheduledAt ? new Date(b.ScheduledAt) : tx.now;
    const out = await rec.update(tx, 'Broadcast', id, {
      EmailVersionId: versionId, ApprovedById: tx.actor.userId, ApprovedAt: tx.now.toISOString(), Status: 'Scheduled', ScheduledAt: scheduled.toISOString(),
    }, { ...SYS, action: 'Schedule' });
    await enqueue(tx, 'mkt.broadcast.snapshot', { broadcastId: id }, { dedupeKey: `b:${id}`, runAt: snapshotAt(b, scheduled, tx.now) });
    return out;
  });
}

function snapshotAt(b: Row, scheduled: Date, now: Date): Date {
  const t = b.RecipientTimeZone ? scheduled.getTime() - ZONE_LEAD_MS : scheduled.getTime();
  return new Date(Math.max(t, now.getTime()));
}

/**
 * Human (marketing.exemptCap). Sets CapExempt; the reason is kept in the audit log. Refused once Sent or Cancelled, and
 * for text broadcasts (the text frequency cap has no exemption).
 */
export async function exemptFromCap(ctx: Ctx, id: string, reason: string): Promise<Row> {
  need(ctx, 'marketing.exemptCap', 'exempt broadcasts from the frequency cap');
  const why = (reason ?? '').trim();
  if (!why) throw invalid('Say why this broadcast should skip the frequency cap.', 'Give a short reason; it is kept in the audit log.');
  return withTx(ctx, async (tx) => {
    const b = await loadBroadcast(tx, id);
    if (isText(b)) refuseEmailOnly('frequency cap exemption');
    if (FINAL.has(b.Status)) throw new OpsError('CONFLICT', `The broadcast is ${String(b.Status).toLowerCase()}.`);
    const out = await rec.update(tx, 'Broadcast', id, { CapExempt: true }, { ...SYS, action: 'ExemptFromCap' });
    await rec.audit(tx, 'ExemptFromCapReason', OBJECTS.Broadcast!, id, b.Name, { CapExempt: b.CapExempt ?? false }, { CapExempt: true, Reason: why.slice(0, 500) });
    return out;
  });
}

/** Pauses (marketing.edit) at any time before Sent; queued sends wait. */
export async function pauseBroadcast(ctx: Ctx, id: string, reason: string): Promise<Row> {
  need(ctx, 'marketing.edit', 'pause broadcasts');
  return withTx(ctx, async (tx) => {
    const b = await loadBroadcast(tx, id);
    if (FINAL.has(b.Status)) throw new OpsError('CONFLICT', `The broadcast is already ${String(b.Status).toLowerCase()}.`);
    if (b.Status === 'Paused') return rec.get(tx, 'Broadcast', id);
    return rec.update(tx, 'Broadcast', id, { Status: 'Paused', PausedReason: (reason ?? '').trim().slice(0, 500) || 'Paused by a person.' }, { ...SYS, action: 'Pause' });
  });
}

/**
 * Human (marketing.send). A paused broadcast with sends goes back to Sending; one paused before its snapshot goes back
 * to Scheduled and its snapshot is enqueued again. Auto-pause then judges only sends after the resume.
 */
export async function resumeBroadcast(ctx: Ctx, id: string): Promise<Row> {
  need(ctx, 'marketing.send', 'resume broadcasts');
  return withTx(ctx, async (tx) => {
    const b = await loadBroadcast(tx, id);
    if (b.Status !== 'Paused') throw new OpsError('CONFLICT', `The broadcast is ${String(b.Status).toLowerCase()}, not paused.`);
    const [has] = await rows(tx.db, sql`select 1 from "send" where "broadcast_id" = ${id} limit 1`);
    const status = has ? 'Sending' : 'Scheduled';
    const out = await rec.update(tx, 'Broadcast', id, { Status: status, PausedReason: `Resumed by ${tx.actor.name} at ${tx.now.toISOString()}` }, { ...SYS, action: 'Resume' });
    if (!has) {
      const scheduled = b.ScheduledAt ? new Date(b.ScheduledAt) : tx.now;
      await enqueue(tx, 'mkt.broadcast.snapshot', { broadcastId: id }, { dedupeKey: `b:${id}:resume:${tx.now.toISOString()}`, runAt: snapshotAt(b, scheduled, tx.now) });
    }
    return out;
  });
}

/** Cancels (marketing.edit) at any time before Sent: queued sends become Cancelled; sends already handed over are left. */
export async function cancelBroadcast(ctx: Ctx, id: string): Promise<Row> {
  need(ctx, 'marketing.edit', 'cancel broadcasts');
  return withTx(ctx, async (tx) => {
    const b = await loadBroadcast(tx, id);
    if (FINAL.has(b.Status)) throw new OpsError('CONFLICT', `The broadcast is already ${String(b.Status).toLowerCase()}.`);
    const out = await rec.update(tx, 'Broadcast', id, { Status: 'Cancelled' }, { ...SYS, action: 'Cancel' });
    const q = (await rows<{ id: string }>(tx.db, sql`select "id" from "send" where "broadcast_id" = ${id} and "status" = 'Queued' for update`)).map((r) => r.id);
    await ledger.update(tx, 'Send', q, { Status: 'Cancelled', BlockReason: 'cancelled', BlockDetail: `The broadcast was cancelled before this ${isText(b) ? 'text' : 'email'} was sent.` });
    await refreshCounters(tx, [id]);
    return out;
  });
}

// ── Snapshot ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * Snapshot sizes (a test seam): `chunk` audience contacts are gated and written per committed transaction; a snapshot
 * job commits at most `perJob` contacts and then continues in a follow-up job. After `analyzeAfter` queued sends the
 * snapshot runs `analyze "send"` once, so the gate's frequency-cap read sees the new queue in the table statistics.
 */
export const snapshotTuning = { chunk: GATE_BATCH, perJob: 10_000, analyzeAfter: 10_000 };

/**
 * Job. Runs only for a Scheduled (or interrupted Snapshotting) broadcast; otherwise does nothing. Writes one Send per
 * audience contact with an address (DedupeKey b:<id>:<contactId>; existing ones are skipped, so a retry adds none):
 * Blocked with the gate's reason, else Queued with ScheduledFor (the same local wall-clock time per contact with
 * RecipientTimeZone). A/B: an even split of a SamplePercent sample; the rest are held for the winner. Status → Sending.
 * The audience is written in committed chunks while the broadcast stays Snapshotting (nothing of it is dispatched), so
 * a crash keeps the chunks already written and the next run resumes; the A/B split and Status Sending come last, in
 * one transaction, so the result equals one pass. Called inside a transaction (the job), it commits at most
 * `snapshotTuning.perJob` contacts and enqueues its own continuation. A pause part-way through does not stop it: as when
 * a pause waited for the one-pass snapshot, the snapshot completes and the broadcast stays Paused (resume sends it).
 * Returns the Sends it added.
 */
export async function snapshotBroadcast(ctx: Ctx, id: string, now?: Date): Promise<{ queued: number; blocked: number }> {
  return runSnapshot(ctx, id, now, false);
}

/** snapshotBroadcast; `continuing` (the snapshot job) also continues a snapshot that was paused part-way through. */
async function runSnapshot(ctx: Ctx, id: string, now: Date | undefined, continuing: boolean): Promise<{ queued: number; blocked: number }> {
  const c: Ctx = { ...ctx, now: now ?? ctx.now };
  const total = { queued: 0, blocked: 0 };
  const start = await withTx(c, (tx) => beginSnapshot(tx, id, continuing));
  if (start.done) return start.done;
  let todo = start.todo;
  let budget = c.inTx ? Math.max(1, snapshotTuning.perJob) : Infinity;
  // Statistics taken before the queue existed make the cap read scan every queued send (load-test.md, B2). Outside a
  // transaction each chunk has committed, so the snapshot analyzes as soon as enough are queued; inside the snapshot job
  // it analyzes once at the end of the pass, after its last insert (the statistics commit with the job).
  let unanalyzed = 0;
  // A failed analyze must not cost the pass its sends: inside the job's transaction it runs in a savepoint, so only the
  // analyze rolls back; either way it is logged once (broadcast id and error code only) and not retried this pass.
  const analyzeIfDue = async () => {
    if (unanalyzed < Math.max(1, snapshotTuning.analyzeAfter)) return;
    unanalyzed = 0;
    try {
      if (c.inTx) await c.db.transaction((sp) => (sp as unknown as Db).execute(sql`analyze "send"`));
      else await c.db.execute(sql`analyze "send"`);
    } catch (e) {
      const x = e as { code?: string; cause?: { code?: string } };
      console.error(`[broadcast ${id}] analyze "send" after a snapshot pass failed: ${x.code ?? x.cause?.code ?? 'error'}`);
    }
  };
  while (todo.length && budget > 0) {
    const size = Math.max(1, Math.min(snapshotTuning.chunk, budget));
    const chunk = todo.slice(0, size);
    const step = await withTx(c, (tx) => snapshotChunk(tx, id, chunk));
    if (!step) return total; // cancelled meanwhile
    total.queued += step.queued;
    total.blocked += step.blocked;
    unanalyzed += step.queued;
    if (!c.inTx) await analyzeIfDue();
    todo = todo.slice(size);
    budget -= size;
  }
  if (c.inTx) await analyzeIfDue();
  if (todo.length) {
    // Inside the snapshot job: commit this much with the job and continue in the next one.
    await enqueue(c, 'mkt.broadcast.snapshot', { broadcastId: id }, { dedupeKey: `b:${id}:snap:${todo[0]!.id}`, runAt: c.now });
    return total;
  }
  await withTx(c, (tx) => finishSnapshot(tx, id));
  return total;
}

/**
 * Locks the broadcast and marks it Snapshotting. A text broadcast is snapshotted whole here. For email, returns the
 * audience contacts with an address that have no Send yet, in id order.
 */
async function beginSnapshot(tx: Ctx, id: string, continuing: boolean): Promise<{ done?: { queued: number; blocked: number }; todo: ContactLite[] }> {
  const [lock] = await rows(tx.db, sql`select "status" from "broadcast" where "id" = ${id} and not "is_deleted" for update`);
  if (!lock) throw notFound('broadcast', id);
  // Paused part-way through a snapshot (Sends written, Recipients never counted): the job still finishes it.
  const midPause = continuing && lock.status === 'Paused' && (await rows(tx.db, sql`select 1 from "broadcast" b where b."id" = ${id} and b."recipients" is null
    and b."medium" is distinct from 'Text' and exists (select 1 from "send" s where s."broadcast_id" = b."id")`)).length > 0;
  if (lock.status !== 'Scheduled' && lock.status !== 'Snapshotting' && !midPause) return { done: { queued: 0, blocked: 0 }, todo: [] };
  let b = await loadBroadcast(tx, id);
  const first = b.Status === 'Scheduled';
  // #41: an exclude segment deleted after scheduling would change who is left out, so nothing is sent; a person decides.
  const gone = await deletedExcludeSegments(tx, b);
  if (gone.length) {
    await rec.update(tx, 'Broadcast', id, { Status: 'Paused', PausedReason: `Paused before sending: ${deletedText(gone)} Cancel this broadcast and create a new one.` },
      { ...SYS, action: 'AutoPause' });
    await onOperationalEvent(tx, { kind: 'BroadcastPaused', id });
    return { done: { queued: 0, blocked: 0 }, todo: [] };
  }
  // #41: exclude segments leave out their current members, so they are refreshed once, on the first pass, before the
  // audience is read. A refresh that fails pauses the broadcast: nothing is sent on stale exclusion membership.
  if (first) {
    const failed = await refreshExcludeSegments(tx, excludeSegmentIdsOf(b));
    if (failed.length) {
      const names = failed.map((f) => `"${f.name}"`).join(', ');
      await rec.update(tx, 'Broadcast', id, {
        Status: 'Paused',
        PausedReason: `Paused before sending: the exclude segment${failed.length === 1 ? '' : 's'} ${names} could not be brought up to date, so who to leave out is not known. Resume to try again.`,
      }, { ...SYS, action: 'AutoPause' });
      await onOperationalEvent(tx, { kind: 'BroadcastPaused', id });
      return { done: { queued: 0, blocked: 0 }, todo: [] };
    }
  }
  if (b.Status === 'Scheduled') b = { ...b, ...(await rec.update(tx, 'Broadcast', id, { Status: 'Snapshotting' }, SYS)) };
  if (isText(b)) return { done: await snapshotText(tx, b), todo: [] };
  // R2 (#35): the segments this email's content rules name are refreshed once, at snapshot, before any send resolves them.
  if (first) await refreshContentSegments(tx, [b.EmailVersionId, ...((b.AbTest as AbTest | null)?.variants ?? []).map((v) => v.emailVersionId)].filter((x): x is string => typeof x === 'string'));
  const email = await raw(tx, 'Email', b.EmailId);
  if (!email) throw notFound('email', String(b.EmailId));
  const audience = await audienceOf(tx, b);
  const have = new Set((await rows<{ c: string }>(tx.db, sql`select "contact_id" as "c" from "send" where "broadcast_id" = ${id}`)).map((r) => r.c));
  return { todo: (await contactRows(tx, audience.filter((x) => !have.has(x)))).filter((x) => x.email) };
}

/**
 * Gates one chunk of contacts and writes their Sends (insert-if-absent on DedupeKey): Blocked with the gate's reason,
 * else Queued at the contact's time, without a variant (the A/B split is made by finishSnapshot). Null when the
 * broadcast is no longer Snapshotting.
 */
async function snapshotChunk(tx: Ctx, id: string, todo: ContactLite[]): Promise<{ queued: number; blocked: number } | null> {
  const [lock] = await rows(tx.db, sql`select "status" from "broadcast" where "id" = ${id} and not "is_deleted" for update`);
  if (!lock || (lock.status !== 'Snapshotting' && lock.status !== 'Paused')) return null;
  const b = await loadBroadcast(tx, id);
  const email = await raw(tx, 'Email', b.EmailId);
  if (!email) throw notFound('email', String(b.EmailId));
  const settings = await settingsRow(tx);
  const domain = await defaultSendingDomain(tx);
  const defaultZone = zoneOr(settings.DefaultTimeZone as string | undefined, 'America/Chicago');
  const scheduled = b.ScheduledAt ? new Date(b.ScheduledAt) : tx.now;
  const base = scheduled > tx.now ? scheduled : tx.now;
  const common = {
    Origin: 'Broadcast', BroadcastId: id, EmailId: b.EmailId, EmailVersionId: b.EmailVersionId, Class: 'Marketing', Channel: 'Ses',
    SubscriptionTypeId: email.SubscriptionTypeId ?? null, SendingDomainId: (email.SendingDomainId as string | null | undefined) || (domain?.Id ?? null),
  };
  const out: Row[] = [];
  for (let i = 0; i < todo.length; i += GATE_BATCH) {
    const chunk = todo.slice(i, i + GATE_BATCH);
    const ds = await evaluate(tx, chunk.map((x): GateInput => ({ source: { broadcastId: id }, contactId: x.id, address: x.email!, channel: 'Ses', now: tx.now })));
    ds.forEach((d, k) => {
      const x = chunk[k]!;
      if (d.outcome === 'block') {
        out.push({ ...common, ContactId: x.id, ToAddress: x.email, Status: 'Blocked', BlockReason: d.reason, BlockDetail: d.detail.slice(0, 1000), DedupeKey: `b:${id}:${x.id}` });
      } else {
        const at = b.RecipientTimeZone ? sameLocalTime(base, defaultZone, zoneOr(x.timeZone ?? undefined, defaultZone)) : base;
        out.push({ ...common, ContactId: x.id, ToAddress: x.email, Status: 'Queued', ScheduledFor: at.toISOString(), DedupeKey: `b:${id}:${x.id}` });
      }
    });
  }
  // Insert-if-absent on DedupeKey: a racing or retried snapshot never makes a second Send.
  const inserted = await ledger.upsert(tx, 'Send', out, ['DedupeKey']);
  const added = await rows<{ status: string; contact_id: string }>(tx.db, sql`select "status", "contact_id" from "send"
    where "broadcast_id" = ${id} and "id" in (select jsonb_array_elements_text(${JSON.stringify(inserted)}::jsonb))`);
  const queued = added.filter((r) => r.status === 'Queued').map((r) => r.contact_id);
  if (b.CampaignId && queued.length) await noteCampaignActivity(tx, { campaignId: b.CampaignId as string, contactIds: queued, status: 'Targeted', source: 'Send' });
  return { queued: queued.length, blocked: added.length - queued.length };
}

/**
 * The last step, in one transaction: the A/B split over every Queued Send of the broadcast (a deterministic shuffle;
 * the sample split evenly across variants; the rest held until the winner time), then Status Sending, the winner job,
 * counters and settlement.
 */
async function finishSnapshot(tx: Ctx, id: string): Promise<void> {
  const [lock] = await rows(tx.db, sql`select "status" from "broadcast" where "id" = ${id} and not "is_deleted" for update`);
  if (!lock || (lock.status !== 'Snapshotting' && lock.status !== 'Paused')) return;
  const b = await loadBroadcast(tx, id);
  const ab = parseAb(b.AbTest);
  const scheduled = b.ScheduledAt ? new Date(b.ScheduledAt) : tx.now;
  const base = scheduled > tx.now ? scheduled : tx.now;
  const winnerAt = ab ? new Date(base.getTime() + ab.waitMinutes * MIN) : null;
  if (ab && winnerAt) {
    const queued = await rows<{ id: string; contact_id: string; at: string }>(tx.db, sql`select "id", "contact_id", "scheduled_for" as "at" from "send"
      where "broadcast_id" = ${id} and "status" = 'Queued' and "variant" is null`);
    const order = queued.map((q) => ({ ...q, r: rank(id, q.contact_id) })).sort((p, q) => (p.r < q.r ? -1 : 1));
    const sample = ab.samplePercent >= 100 ? order.length : Math.round((order.length * ab.samplePercent) / 100);
    const groups = new Map<string, { patch: Row; ids: string[] }>();
    const put = (patch: Row, sendId: string) => {
      const key = JSON.stringify(patch);
      (groups.get(key) ?? groups.set(key, { patch, ids: [] }).get(key)!).ids.push(sendId);
    };
    order.forEach((o, i) => {
      if (i < sample) {
        const v = ab.variants[i % ab.variants.length]!;
        put({ Variant: v.key, ...(v.emailVersionId ? { EmailVersionId: v.emailVersionId } : {}) }, o.id);
      } else {
        const held = new Date(Math.max(new Date(o.at).getTime(), winnerAt.getTime())).toISOString();
        if (held !== new Date(o.at).toISOString()) put({ ScheduledFor: held }, o.id);
      }
    });
    for (const { patch, ids } of groups.values()) await ledger.update(tx, 'Send', ids, patch);
  }
  // A pause made part-way through stands: resume then sends it.
  if (lock.status === 'Snapshotting') await rec.update(tx, 'Broadcast', id, { Status: 'Sending' }, { ...SYS, action: 'Snapshot' });
  if (ab && winnerAt) await enqueue(tx, 'mkt.broadcast.winner', { broadcastId: id }, { dedupeKey: `w:${id}`, runAt: winnerAt });
  await refreshCounters(tx, [id]);
  await settleBroadcasts(tx, [id]);
}

/**
 * The text snapshot: every audience contact with a text number goes through queueTexts (Queued, deferred by the gate,
 * or Blocked with the reason); contacts without a number get no row. With RecipientTimeZone each contact gets the same
 * local wall-clock time (zone: Contact.TimeZone, else the number's area-code zone, else the default), and the gate's quiet
 * hours are judged at that time. A retry adds nothing (queueTexts dedupes per broadcast and contact).
 */
async function snapshotText(tx: Ctx, b: Row): Promise<{ queued: number; blocked: number }> {
  const id = b.Id as string;
  const settings = await settingsRow(tx);
  const defaultZone = zoneOr(settings.DefaultTimeZone as string | undefined, 'America/Chicago');
  const scheduled = b.ScheduledAt ? new Date(b.ScheduledAt) : tx.now;
  const base = scheduled > tx.now ? scheduled : tx.now;
  const audience = await audienceOf(tx, b);
  const have = new Set((await rows<{ c: string }>(tx.db, sql`select "contact_id" as "c" from "send" where "broadcast_id" = ${id}`)).map((r) => r.c));
  const todo = (await contactRows(tx, audience.filter((x) => !have.has(x)))).filter((x) => x.phone);
  const groups = new Map<number, string[]>();
  for (const x of todo) {
    let at = base;
    if (b.RecipientTimeZone) {
      const p = parsePhone(x.phone!);
      const zone = zoneOr(x.timeZone ?? (!('error' in p) ? p.timeZone : undefined) ?? undefined, defaultZone);
      at = sameLocalTime(base, defaultZone, zone);
      if (at < tx.now) at = tx.now;
    }
    groups.set(at.getTime(), [...(groups.get(at.getTime()) ?? []), x.id]);
  }
  for (const [t, contactIds] of [...groups].sort(([a], [c]) => a - c)) {
    for (let i = 0; i < contactIds.length; i += GATE_BATCH) {
      // The gate judges quiet hours, caps and windows at the moment the text is due to go.
      const when = new Date(t);
      await queueTexts({ ...tx, now: when > tx.now ? when : tx.now }, { source: { broadcastId: id }, contactIds: contactIds.slice(i, i + GATE_BATCH), scheduledFor: when });
    }
  }
  const added = await rows<{ status: string; contact_id: string }>(tx.db, sql`select "status", "contact_id" from "send"
    where "broadcast_id" = ${id} and "contact_id" in (select jsonb_array_elements_text(${JSON.stringify(todo.map((x) => x.id))}::jsonb))`);
  const queuedIds = added.filter((r) => r.status === 'Queued').map((r) => r.contact_id);
  if (b.CampaignId && queuedIds.length) await noteCampaignActivity(tx, { campaignId: b.CampaignId as string, contactIds: queuedIds, status: 'Targeted', source: 'Send' });
  await rec.update(tx, 'Broadcast', id, { Status: 'Sending' }, { ...SYS, action: 'Snapshot' });
  await refreshCounters(tx, [id]);
  await settleBroadcasts(tx, [id]);
  return { queued: queuedIds.length, blocked: added.length - queuedIds.length };
}

interface ContactLite { id: string; email: string | null; timeZone: string | null; phone: string | null }

const excludeListIdsOf = (b: Row): string[] => (Array.isArray(b.ExcludeListIds) ? (b.ExcludeListIds as string[]) : []);
const excludeSegmentIdsOf = (b: Row): string[] => (Array.isArray(b.ExcludeSegmentIds) ? (b.ExcludeSegmentIds as string[]) : []);
const sourceOf = (b: Row): { segmentId: string } | { listId: string } => (b.SegmentId ? { segmentId: b.SegmentId as string } : { listId: b.ListId as string });

/**
 * The broadcast's audience: its segment or list, minus the exclude lists, then minus the exclude segments' live members.
 * A resend (P8.3) has the original's non-openers (or non-clickers) instead of its segment or list (resendAudience).
 */
async function audienceOf(ctx: Ctx, b: Row): Promise<string[]> {
  if (b.ResendOfId) return resendAudience(ctx, b, excludeListIdsOf(b), excludeSegmentIdsOf(b));
  return audienceContactIds(ctx, { ...sourceOf(b), excludeListIds: excludeListIdsOf(b), excludeSegmentIds: excludeSegmentIdsOf(b) });
}

/** How many contacts each kind of exclusion leaves out of a broadcast's segment or list. */
export interface AudienceCounts { base: number; excludedByLists: number; excludedBySegments: number; audience: number }

/** The audience and how many each kind of exclusion removed, lists first (someone in both counts under lists). */
async function countedAudience(ctx: Ctx, b: Row): Promise<{ audience: string[]; counts: AudienceCounts }> {
  const lists = excludeListIdsOf(b);
  const segs = excludeSegmentIdsOf(b);
  const audience = await audienceOf(ctx, b);
  const pick = (excludeListIds: string[]) => (b.ResendOfId ? resendAudience(ctx, b, excludeListIds, []) : audienceContactIds(ctx, { ...sourceOf(b), excludeListIds }));
  const base = lists.length || segs.length ? (await pick([])).length : audience.length;
  const afterLists = !lists.length ? base : !segs.length ? audience.length : (await pick(lists)).length;
  return { audience, counts: { base, excludedByLists: base - afterLists, excludedBySegments: afterLists - audience.length, audience: audience.length } };
}

/**
 * The review counts (marketing.view): contacts in the segment or list now, how many the exclude lists leave out, how
 * many the exclude segments then leave out (their stored membership; the snapshot refreshes them first), and the
 * audience left. CONFLICT when an exclude segment has been deleted.
 */
export async function audienceCounts(ctx: Ctx, id: string): Promise<AudienceCounts> {
  need(ctx, 'marketing.view', 'view broadcasts');
  const b = await loadBroadcast(ctx, id);
  await refuseDeletedExcludes(ctx, b);
  return (await countedAudience(ctx, b)).counts;
}

/** The summary's exclusion clause, e.g. ` (6 before exclusions: 1 left out by 1 exclude list, then 2 left out by 1 exclude segment)`. */
function exclusionText(b: Row, c: AudienceCounts): string {
  const lists = excludeListIdsOf(b).length;
  const segs = excludeSegmentIdsOf(b).length;
  if (!lists && !segs) return '';
  const parts: string[] = [];
  if (lists) parts.push(`${c.excludedByLists} left out by ${lists} exclude list${lists === 1 ? '' : 's'}`);
  if (segs) parts.push(`${c.excludedBySegments} left out by ${segs} exclude segment${segs === 1 ? '' : 's'}`);
  return ` (${c.base} before exclusions: ${parts.join(', then ')})`;
}

/** Exclude segments of the broadcast that are deleted or gone, with their last name. */
async function deletedExcludeSegments(ctx: Ctx, b: Row): Promise<{ id: string; name: string }[]> {
  const want = excludeSegmentIdsOf(b);
  if (!want.length) return [];
  const found = await rows<{ id: string; name: string | null; is_deleted: boolean }>(ctx.db, sql`select "id", "name", "is_deleted" from "segment"
    where "id" in (${sql.join(want.map((x) => sql`${x}`), sql`, `)})`);
  const byId = new Map(found.map((r) => [r.id, r]));
  return want.filter((x) => !byId.get(x) || byId.get(x)!.is_deleted).map((x) => ({ id: x, name: byId.get(x)?.name ?? x }));
}
const deletedText = (gone: { name: string }[]) => (gone.length === 1
  ? `the exclude segment "${gone[0]!.name}" was deleted.`
  : `the exclude segments ${gone.map((g) => `"${g.name}"`).join(', ')} were deleted.`);

/** CONFLICT with a plain message when an exclude segment has been deleted: who is left out would no longer be known. */
async function refuseDeletedExcludes(ctx: Ctx, b: Row): Promise<void> {
  const gone = await deletedExcludeSegments(ctx, b);
  if (!gone.length) return;
  throw new OpsError('CONFLICT', `This broadcast cannot be scheduled: ${deletedText(gone)}`,
    'Take it out of the segments to leave out (or pick another), then review again.');
}

/** Test seam: how one exclude segment is refreshed at snapshot. */
export const snapshotSeams = {
  refreshExcludeSegment: (ctx: Ctx, segmentId: string, now: Date): Promise<unknown> => refreshSegment(ctx, segmentId, now),
};

/**
 * Refreshes each exclude segment in its own savepoint. Fails closed: returns the segments that could not be refreshed
 * (logged), and the caller sends nothing on their stale membership.
 */
async function refreshExcludeSegments(ctx: Ctx, segmentIds: string[]): Promise<{ id: string; name: string }[]> {
  const failed: { id: string; name: string }[] = [];
  for (const id of segmentIds) {
    try {
      await ctx.db.transaction((t) => snapshotSeams.refreshExcludeSegment({ ...ctx, db: t as unknown as Db, inTx: true }, id, ctx.now));
    } catch (e) {
      console.error(`[mkt.broadcast ${ctx.requestId}] exclude segment ${id}: refresh before snapshot failed (${e instanceof Error ? e.message : String(e)})`);
      const [s] = await rows<{ name: string | null }>(ctx.db, sql`select "name" from "segment" where "id" = ${id}`);
      failed.push({ id, name: s?.name ?? id });
    }
  }
  return failed;
}

async function contactRows(ctx: Ctx, idsIn: string[]): Promise<ContactLite[]> {
  const out: ContactLite[] = [];
  for (let i = 0; i < idsIn.length; i += 5000) {
    const chunk = idsIn.slice(i, i + 5000);
    out.push(...await rows<ContactLite>(ctx.db, sql`select "id", "email", "time_zone" as "timeZone", "text_number" as "phone" from "contact"
      where "id" in (select jsonb_array_elements_text(${JSON.stringify(chunk)}::jsonb)) and not "is_deleted" order by "id"`));
  }
  return out;
}

const rank = (id: string, contactId: string) => createHash('sha256').update(`${id}|${contactId}`).digest('hex');

// ── A/B winner ───────────────────────────────────────────────────────────────────────────────────────

/**
 * Job (after WaitMinutes). The variant with the most unique human clicks (Own click events not flagged bot or machine
 * open, counted once per send) wins; a tie goes to the earliest listed variant. Held sends get the winner. Idempotent:
 * once WinnerVariant is set it stays.
 */
export async function pickWinner(ctx: Ctx, id: string, now?: Date): Promise<{ winner: string; byVariant: Record<string, { sent: number; humanClicks: number }> }> {
  const c: Ctx = { ...ctx, now: now ?? ctx.now };
  return withTx(c, async (tx) => {
    const b = await loadBroadcast(tx, id);
    const ab = parseAb(b.AbTest);
    if (!ab) throw invalid('This broadcast has no A/B test.');
    const stats = await rows<{ v: string; sent: number; clicks: number }>(tx.db, sql`
      select s."variant" as "v", count(*) filter (where s."status" = 'Sent')::int as "sent",
        count(*) filter (where exists (select 1 from "message_event" e where e."send_id" = s."id" and e."type" = 'Clicked'
          and not coalesce(e."is_bot", false) and not coalesce(e."is_machine_open", false)))::int as "clicks"
      from "send" s where s."broadcast_id" = ${id} and s."variant" is not null group by s."variant"`);
    const byVariant: Record<string, { sent: number; humanClicks: number }> = {};
    for (const v of ab.variants) {
      const r = stats.find((x) => x.v === v.key);
      byVariant[v.key] = { sent: r?.sent ?? 0, humanClicks: r?.clicks ?? 0 };
    }
    let winner = typeof b.WinnerVariant === 'string' && b.WinnerVariant ? b.WinnerVariant : '';
    if (!winner) {
      winner = ab.variants[0]!.key;
      for (const v of ab.variants) if (byVariant[v.key]!.humanClicks > byVariant[winner]!.humanClicks) winner = v.key;
      await rec.update(tx, 'Broadcast', id, { WinnerVariant: winner }, { ...SYS, action: 'PickWinner' });
    }
    const v = ab.variants.find((x) => x.key === winner)!;
    const held = (await rows<{ id: string }>(tx.db, sql`select "id" from "send" where "broadcast_id" = ${id} and "status" = 'Queued' and "variant" is null for update`)).map((r) => r.id);
    await ledger.update(tx, 'Send', held, { Variant: winner, EmailVersionId: v.emailVersionId ?? b.EmailVersionId });
    return { winner, byVariant };
  });
}

// ── Counters, completion, auto-pause ─────────────────────────────────────────────────────────────────

/**
 * Recomputes Recipients, Queued, Blocked and Sent from the ledger (computed bookkeeping columns, no audit). Text
 * broadcasts also get Delivered, Bounced (undelivered), Clicked and Unsubscribed (STOPs after the send) from text events.
 */
export async function refreshCounters(ctx: Ctx, broadcastIds: string[]): Promise<void> {
  const all = [...new Set(broadcastIds)];
  if (!all.length) return;
  const texts = new Set((await rows<{ id: string }>(ctx.db, sql`select "id" from "broadcast" where "medium" = 'Text'
    and "id" in (select jsonb_array_elements_text(${JSON.stringify(all)}::jsonb))`)).map((r) => r.id));
  if (texts.size) await refreshTextCounters(ctx, [...texts]);
  const list = all.filter((x) => !texts.has(x));
  if (!list.length) return;
  await ctx.db.execute(sql`update "broadcast" b set "recipients" = x."total", "queued" = x."queued", "blocked" = x."blocked", "sent" = x."sent"
    from (select "broadcast_id", count(*)::int as "total", count(*) filter (where "status" = 'Queued')::int as "queued",
      count(*) filter (where "status" = 'Blocked')::int as "blocked", count(*) filter (where "status" = 'Sent')::int as "sent"
      from "send" where "broadcast_id" in (select jsonb_array_elements_text(${JSON.stringify(list)}::jsonb)) group by "broadcast_id") x
    where b."id" = x."broadcast_id"`);
}

/** SQL conditions on a text Send `s` (shared with the reports). STOP: a keyword opt-out from its number after it was sent. */
export const TEXT_EVENT_SQL = {
  sent: `s."sent_at" is not null`,
  delivered: `exists (select 1 from "message_event" e where e."send_id" = s."id" and e."type" = 'Delivered' and e."source" = 'Twilio')`,
  bounced: `exists (select 1 from "message_event" e where e."send_id" = s."id" and e."type" = 'Undelivered')`,
  clicked: `exists (select 1 from "message_event" e where e."send_id" = s."id" and e."type" = 'Clicked'
    and not coalesce(e."is_bot", false) and not coalesce(e."is_machine_open", false))`,
  replied: `(s."replied_at" is not null or exists (select 1 from "message_event" e where e."send_id" = s."id" and e."type" = 'Replied'))`,
  stopped: `(s."sent_at" is not null and exists (select 1 from "text_consent_event" c where c."phone" = s."to_phone" and c."action" = 'OptOut'
    and c."source" = 'Keyword' and c."occurred_at" >= s."sent_at"))`,
} as const;

async function refreshTextCounters(ctx: Ctx, list: string[]): Promise<void> {
  const T = TEXT_EVENT_SQL;
  await ctx.db.execute(sql`update "broadcast" b set "recipients" = x."total", "queued" = x."queued", "blocked" = x."blocked", "sent" = x."sent",
      "delivered" = x."delivered", "bounced" = x."bounced", "clicked" = x."clicked", "unsubscribed" = x."stopped", "complained" = 0, "opened" = 0
    from (select s."broadcast_id", count(*)::int as "total", count(*) filter (where s."status" = 'Queued')::int as "queued",
      count(*) filter (where s."status" = 'Blocked')::int as "blocked", count(*) filter (where ${sql.raw(T.sent)})::int as "sent",
      count(*) filter (where ${sql.raw(T.delivered)})::int as "delivered", count(*) filter (where ${sql.raw(T.bounced)})::int as "bounced",
      count(*) filter (where ${sql.raw(T.clicked)})::int as "clicked", count(*) filter (where ${sql.raw(T.stopped)})::int as "stopped"
      from "send" s where s."broadcast_id" in (select jsonb_array_elements_text(${JSON.stringify(list)}::jsonb)) group by s."broadcast_id") x
    where b."id" = x."broadcast_id"`);
}

/**
 * Text broadcast bookkeeping (dispatch leaves it to this package): recomputes the counters of text broadcasts that are
 * Sending or Paused, or sent a text in the last 7 days (late delivery receipts, clicks, replies and STOPs), and marks a
 * Sending one Sent once nothing is Queued or Sending (only a broadcast a person approved, so a snapshot in progress or a
 * row never scheduled is left alone). Runs every minute as `mkt.broadcast.texts`.
 */
export async function refreshTextBroadcasts(ctx: Ctx): Promise<{ refreshed: number }> {
  const since = new Date(ctx.now.getTime() - 7 * 24 * 60 * MIN).toISOString();
  const ids = (await rows<{ id: string; approved: boolean }>(ctx.db, sql`select b."id", b."approved_at" is not null as "approved" from "broadcast" b where b."medium" = 'Text' and not b."is_deleted"
    and (b."status" in ('Sending', 'Paused') or exists (select 1 from "send" s where s."broadcast_id" = b."id" and s."sent_at" > ${since}::timestamptz))
    order by b."id"`));
  if (!ids.length) return { refreshed: 0 };
  await withTx(ctx, async (tx) => {
    await refreshCounters(tx, ids.map((r) => r.id));
    await settleBroadcasts(tx, ids.filter((r) => r.approved).map((r) => r.id));
  });
  return { refreshed: ids.length };
}

/** A Sending broadcast with nothing Queued or Sending left becomes Sent. */
export async function settleBroadcasts(ctx: Ctx, broadcastIds: string[]): Promise<void> {
  const list = [...new Set(broadcastIds)];
  if (!list.length) return;
  const done = await rows<{ id: string }>(ctx.db, sql`select b."id" from "broadcast" b where b."id" in (select jsonb_array_elements_text(${JSON.stringify(list)}::jsonb))
    and b."status" = 'Sending' and not exists (select 1 from "send" s where s."broadcast_id" = b."id" and s."status" in ('Queued', 'Sending'))`);
  for (const d of done) await rec.update(ctx, 'Broadcast', d.id, { Status: 'Sent' }, { ...SYS, action: 'Complete' });
}

/**
 * Once Sent >= PauseMinSample, pauses a Sending broadcast when complaints exceed PauseComplaintPermille per thousand
 * sent or hard bounces exceed PauseHardBouncePercent. After a person resumes, only sends since the resume count.
 */
export async function checkAutoPause(ctx: Ctx, id: string): Promise<{ paused: boolean; reason?: string }> {
  const b = await loadBroadcast(ctx, id);
  if (b.Status !== 'Sending') return { paused: false };
  const s = await settingsRow(ctx);
  const since = RESUMED.exec(String(b.PausedReason ?? ''))?.[1] ?? null;
  const [r] = await rows<{ sent: number; complained: number; hard: number }>(ctx.db, sql`select count(*)::int as "sent",
      count(*) filter (where "complained_at" is not null)::int as "complained", count(*) filter (where "bounce_type" = 'Hard')::int as "hard"
    from "send" where "broadcast_id" = ${id} and "status" = 'Sent' ${since ? sql`and "sent_at" > ${since}::timestamptz` : sql``}`);
  const sent = r?.sent ?? 0;
  const min = num(s.PauseMinSample, 500);
  if (sent < Math.max(1, min)) return { paused: false };
  const permille = num(s.PauseComplaintPermille, 1);
  const pct = num(s.PauseHardBouncePercent, 2);
  let reason: string | null = null;
  if ((r!.complained * 1000) / sent > permille) {
    reason = `Paused automatically: ${r!.complained} spam complaints in ${sent} sends is ${round((r!.complained * 1000) / sent)} per thousand, above the limit of ${permille}.`;
  } else if ((r!.hard * 100) / sent > pct) {
    reason = `Paused automatically: ${r!.hard} hard bounces in ${sent} sends is ${round((r!.hard * 100) / sent)}%, above the limit of ${pct}%.`;
  }
  if (!reason) return { paused: false };
  await rec.update(ctx, 'Broadcast', id, { Status: 'Paused', PausedReason: reason }, { ...SYS, action: 'AutoPause' });
  await onOperationalEvent(ctx, { kind: 'BroadcastPaused', id });
  return { paused: true, reason };
}

const num = (v: unknown, d: number) => (v == null || Number.isNaN(Number(v)) ? d : Number(v));
const round = (x: number) => Math.round(x * 10) / 10;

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
function zoneOr(tz: string | undefined, fallback: string): string {
  return tz && fmt(tz) ? tz : fmt(fallback) ? fallback : 'America/Chicago';
}
/** Minutes to add to UTC to get wall-clock time in `tz` at instant `t`. */
function offsetMin(tz: string, t: number): number {
  const p = Object.fromEntries(fmt(tz)!.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const wall = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour! % 24, +p.minute!);
  return Math.round((wall - Math.floor(t / MIN) * MIN) / MIN);
}
/** The instant in `to` whose wall-clock time equals `at`'s wall-clock time in `from` (seconds kept). */
export function sameLocalTime(at: Date, from: string, to: string): Date {
  const t = at.getTime();
  const secs = t - Math.floor(t / MIN) * MIN;
  const local = Math.floor(t / MIN) + offsetMin(from, t);
  let guess = (local - offsetMin(to, t)) * MIN;
  guess = (local - offsetMin(to, guess)) * MIN;
  return new Date(guess + secs);
}

// ── Jobs ─────────────────────────────────────────────────────────────────────────────────────────────

register<{ broadcastId: string }>('mkt.broadcast.snapshot', async (ctx, p) => { await runSnapshot(ctx, p.broadcastId, undefined, true); });
register('mkt.broadcast.texts', async (ctx) => { await refreshTextBroadcasts(ctx); });
schedule('mkt.broadcast.texts', 1, 'mkt.broadcast.texts');
register<{ broadcastId: string }>('mkt.broadcast.winner', async (ctx, p) => {
  const b = await rec.loadRaw(ctx, OBJECTS.Broadcast!, p.broadcastId, { unscoped: true });
  if (b && !FINAL.has(b.Status) && parseAb(b.AbTest)) await pickWinner(ctx, p.broadcastId);
});

// ── Resend to people who did not open (P8.3) ─────────────────────────────────────────────────────────

const RESEND_WAIT_MS = 24 * 60 * MIN;
const RESEND_RULES = new Set(['NotOpened', 'NotClicked']);
const sameSubject = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string'
  && a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Prepares a resend (marketing.edit): a new Draft email broadcast with ResendOfId and ResendRule, never scheduled here
 * (a person schedules and confirms it like any broadcast). Allowed only once the original is Sent and its last send is
 * at least 24 hours old, and once per original (a cancelled resend that sent nothing does not count); a resend is not
 * resent again. The content must differ from what the original sent: `emailId` alone picks another email (the original's
 * own email is refused); `subject` copies the email (`emailId`, else the original's as sent) into a new email with that
 * subject and saves its version, and the original's own subject is refused. The gate's no-repeat rule is per email, so a
 * different email meets it by design. At snapshot the audience is the original's recipients whose Send was Sent, not
 * suppressed or unsubscribed since, with no human open or click (NotOpened) or no human click (NotClicked), minus the
 * resend's own exclude lists and segments; the gate still judges every one. The original is never written.
 */
export async function prepareResend(ctx: Ctx, input: { broadcastId: string; rule: 'NotOpened' | 'NotClicked'; emailId?: string; subject?: string }): Promise<Row> {
  need(ctx, 'marketing.edit', 'prepare resends');
  if (!RESEND_RULES.has(input.rule)) throw invalid('A resend goes to people who did not open (NotOpened) or did not click (NotClicked).');
  const subject = typeof input.subject === 'string' ? input.subject.trim().replace(/\s+/g, ' ') : '';
  if (input.subject !== undefined && !subject) throw invalid('The new subject is empty.', 'Write the subject the resend should use, or leave it out and pick another email.');
  if (subject.length > 300) throw invalid('The new subject is longer than 300 characters.', 'Shorten it.');
  if (!input.emailId && !subject) {
    throw invalid('A resend needs a different email or a new subject; the same email again would be skipped for everyone as already sent.',
      'Pick another email, or give a new subject and the email is copied with it.');
  }
  return withTx(ctx, async (tx) => {
    const [lock] = await rows(tx.db, sql`select "id" from "broadcast" where "id" = ${input.broadcastId} and not "is_deleted" for update`);
    if (!lock) throw notFound('broadcast', input.broadcastId);
    const o = await rec.get(tx, 'Broadcast', input.broadcastId);
    if (isText(o)) throw invalid('A text broadcast cannot be resent to people who did not open it; texts have no opens.', 'Resend is for email broadcasts.');
    if (o.ResendOfId) throw new OpsError('CONFLICT', 'This broadcast is itself a resend; it cannot be resent again.', 'Each broadcast gets one resend.');
    if (o.Status !== 'Sent') {
      throw new OpsError('CONFLICT', `The broadcast is ${String(o.Status).toLowerCase()}; only a sent broadcast can be resent.`, 'Wait until it has finished sending.');
    }
    const [last] = await rows<{ at: string | null }>(tx.db, sql`select max("sent_at") as "at" from "send" where "broadcast_id" = ${o.Id} and "status" = 'Sent'`);
    if (!last?.at) throw new OpsError('CONFLICT', 'Nobody received this broadcast, so there is nobody to resend it to.');
    const from = new Date(new Date(last.at).getTime() + RESEND_WAIT_MS);
    if (tx.now < from) {
      throw new OpsError('CONFLICT', `It is less than 24 hours since this broadcast was last sent; people need a day to open it.`,
        `Prepare the resend after ${from.toISOString().slice(0, 16).replace('T', ' ')} UTC.`);
    }
    const [taken] = await rows<{ name: string }>(tx.db, sql`select r."name" from "broadcast" r where r."resend_of_id" = ${o.Id} and not r."is_deleted"
      and not (r."status" = 'Cancelled' and not exists (select 1 from "send" s where s."broadcast_id" = r."id")) limit 1`);
    if (taken) throw new OpsError('CONFLICT', `This broadcast already has a resend, "${taken.name}". Each broadcast gets one resend.`, 'Open that resend instead.');
    const original = await raw(tx, 'EmailVersion', o.EmailVersionId);
    let emailId: string;
    if (!subject) {
      if (input.emailId === o.EmailId) {
        throw invalid('That is the email the original sent; the resend needs a different email or a new subject.',
          'Pick another email, or give a new subject and the email is copied with it.');
      }
      const e = await rec.get(tx, 'Email', input.emailId!);
      if (e.Class !== 'Marketing') throw invalid(`"${e.Name}" is an operational email; a broadcast sends marketing email only.`);
      emailId = e.Id as string;
    } else {
      const src = await rec.get(tx, 'Email', input.emailId ?? (o.EmailId as string));
      if (src.Class !== 'Marketing') throw invalid(`"${src.Name}" is an operational email; a broadcast sends marketing email only.`);
      const own = src.Id === o.EmailId;
      const version = own ? original : await raw(tx, 'EmailVersion', src.CurrentVersionId);
      if (!version) throw invalid(`"${src.Name}" has no saved version to copy.`, 'Save a version of the email first.');
      const used = own ? [original?.Subject, ...((parseAb(o.AbTest)?.variants ?? []).map((v) => v.subject))] : [];
      if (used.some((x) => sameSubject(x, subject))) {
        throw invalid('That is the subject the original sent; the resend needs a different subject or a different email.', 'Change the subject.');
      }
      emailId = (await copyEmailForResend(tx, src, version, subject)).Id as string;
    }
    const people = input.rule === 'NotOpened' ? 'did not open' : 'did not click';
    return rec.create(tx, 'Broadcast', {
      Name: `${String(o.Name)} (resend: ${people})`.slice(0, 200), Medium: 'Email', EmailId: emailId, SegmentId: o.SegmentId ?? null, ListId: o.ListId ?? null,
      CampaignId: o.CampaignId ?? null, RecipientTimeZone: !!o.RecipientTimeZone, ThrottlePerHour: o.ThrottlePerHour ?? null, IncludeUnengaged: !!o.IncludeUnengaged,
      ResendOfId: o.Id, ResendRule: input.rule, Status: 'Draft',
    }, SYS);
  });
}

/**
 * For the broadcast screen (marketing.view): when a resend of this broadcast may be prepared (24 hours after its last
 * Sent send; null when nobody received it) and the resend that already counts as its one resend, if any.
 */
export async function resendStatus(ctx: Ctx, broadcastId: string): Promise<{ readyAt: string | null; resend: { id: string; name: string; status: string } | null }> {
  need(ctx, 'marketing.view', 'view broadcasts');
  const b = await rec.get(ctx, 'Broadcast', broadcastId);
  const [last] = await rows<{ at: string | null }>(ctx.db, sql`select max("sent_at") as "at" from "send" where "broadcast_id" = ${b.Id} and "status" = 'Sent'`);
  const [r] = await rows<{ id: string; name: string; status: string }>(ctx.db, sql`select r."id", r."name", r."status" from "broadcast" r
    where r."resend_of_id" = ${b.Id} and not r."is_deleted"
      and not (r."status" = 'Cancelled' and not exists (select 1 from "send" s where s."broadcast_id" = r."id")) limit 1`);
  return { readyAt: last?.at ? new Date(new Date(last.at).getTime() + RESEND_WAIT_MS).toISOString() : null, resend: r ?? null };
}

/** A new marketing email with the source version's content and settings and a new subject, saved (checked) as its first version. */
async function copyEmailForResend(tx: Ctx, src: Row, version: Row, subject: string): Promise<Row> {
  const e = await rec.create(tx, 'Email', {
    Name: `${String(src.Name)} (resend)`.slice(0, 200), Kind: src.Kind, Class: 'Marketing', SubscriptionTypeId: src.SubscriptionTypeId ?? null,
    Subject: subject, PreviewText: version.PreviewText ?? src.PreviewText ?? null, FromName: src.FromName ?? null, ReplyTo: src.ReplyTo ?? null,
    Document: structuredClone(version.Document ?? src.Document ?? { version: 1, root: [], blocks: {} }), CampaignId: src.CampaignId ?? null,
    SendingDomainId: src.SendingDomainId ?? null, FromLocalPart: src.FromLocalPart ?? null, SendAsOwner: !!src.SendAsOwner, IsTemplate: false, AllowRepeat: false,
  }, SYS);
  await saveVersion(tx, e.Id as string);
  return e;
}

/** Checked at schedule: a resend must not send the email its original sent (the gate would skip everyone). */
async function refuseRepeatEmail(tx: Ctx, b: Row): Promise<void> {
  const o = await raw(tx, 'Broadcast', b.ResendOfId);
  if (o && o.EmailId === b.EmailId) {
    throw invalid('This resend uses the email the original sent; everyone would be skipped as already sent.', 'Pick a different email for the resend.');
  }
}

/** The summary's audience clause for a resend. */
async function resendAudienceName(ctx: Ctx, b: Row): Promise<string> {
  const o = await raw(ctx, 'Broadcast', b.ResendOfId);
  return `the people who ${b.ResendRule === 'NotClicked' ? 'did not click' : 'did not open'} broadcast "${o?.Name ?? b.ResendOfId}"`;
}

/**
 * A resend's audience, read now: the original's recipients whose Send is Sent (not blocked, failed or unknown), whose
 * contact still exists, with no unsubscribe or complaint on that Send, no live suppression and no opt-out (all marketing
 * or the email's topic) since it was sent, and no human open or click (NotOpened) or human click (NotClicked) on it (bot
 * and machine opens and clicks do not count); then minus `excludeListIds` and `excludeSegmentIds` members. Id order.
 */
async function resendAudience(ctx: Ctx, b: Row, excludeListIds: string[], excludeSegmentIds: string[]): Promise<string[]> {
  const types = b.ResendRule === 'NotClicked' ? ['Clicked'] : ['Opened', 'Clicked'];
  const lists = [...new Set(excludeListIds)];
  const segs = [...new Set(excludeSegmentIds)];
  const found = await rows<{ id: string }>(ctx.db, sql`select distinct s."contact_id" as "id" from "send" s
    join "contact" c on c."id" = s."contact_id" and not c."is_deleted"
    where s."broadcast_id" = ${b.ResendOfId as string} and s."status" = 'Sent' and s."unsubscribed_at" is null and s."complained_at" is null
      and not exists (select 1 from "message_event" e where e."send_id" = s."id" and e."type" in (${sql.join(types.map((t) => sql`${t}`), sql`, `)})
        and not coalesce(e."is_bot", false) and not coalesce(e."is_machine_open", false))
      and not exists (select 1 from "suppression" p where p."lifted_at" is null
        and lower(p."email_address") in (lower(s."to_address"), lower(coalesce(c."email", ''))))
      and not exists (select 1 from "consent_event" k where k."action" = 'OptOut' and k."occurred_at" >= s."sent_at"
        and lower(k."email_address") in (lower(s."to_address"), lower(coalesce(c."email", '')))
        and coalesce(k."subscription_type_id", '') in ('', coalesce(s."subscription_type_id", '')))
      ${lists.length ? sql`and s."contact_id" not in (select "contact_id" from "list_member" where "removed_at" is null
        and "list_id" in (${sql.join(lists.map((x) => sql`${x}`), sql`, `)}))` : sql``}
      ${segs.length ? sql`and s."contact_id" not in (select "contact_id" from "segment_member" where "exited_at" is null
        and "segment_id" in (${sql.join(segs.map((x) => sql`${x}`), sql`, `)}))` : sql``}
    order by 1`);
  return found.map((r) => r.id);
}
