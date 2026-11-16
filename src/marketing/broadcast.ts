/** Broadcasts: draft, approve, snapshot, A/B winner, auto-pause (package 2.7). */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { need, withTx, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { enqueue, register, schedule } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import * as rec from '../platform/records';
import { noteCampaignActivity } from './campaigns';
import { consentState } from './consent';
import { defaultSendingDomain } from './domains';
import { evaluate } from './gate';
import { audienceContactIds } from './segments';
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
 * Creates a Draft broadcast (marketing.edit) to exactly one segment or list, minus any exclude lists. Medium Email (the
 * default) sends `emailId`; Medium Text sends the text template `textTemplateId` (no email). Medium never changes later.
 */
export async function createBroadcast(ctx: Ctx, input: { name: string; emailId?: string; medium?: 'Email' | 'Text'; textTemplateId?: string; segmentId?: string; listId?: string; excludeListIds?: string[]; campaignId?: string }): Promise<Row> {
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
    if (input.campaignId) await rec.get(tx, 'Campaign', input.campaignId);
    return rec.create(tx, 'Broadcast', {
      Name: name, ...content, SegmentId: input.segmentId ?? null, ListId: input.listId ?? null, ExcludeListIds: exclude.length ? exclude : null,
      CampaignId: input.campaignId ?? null, Status: 'Draft',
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
}

/**
 * Edits schedule, time zone mode, throttle, A/B test (null switches it off) and unengaged inclusion (marketing.edit),
 * only while Draft or Paused. emailId, segmentId, listId and excludeListIds change only while Draft. A text broadcast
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
      || patch.excludeListIds !== undefined;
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
 * mode, throttle, variants and the approver. The same inputs give the same text.
 */
export async function prepareSchedule(ctx: Ctx, id: string): Promise<{ summary: string; audience: number; defaultConsentOnly: number; skips: Record<string, number> }> {
  need(ctx, 'marketing.view', 'view broadcasts');
  const b = await loadBroadcast(ctx, id);
  if (isText(b)) return prepareTextSchedule(ctx, b);
  const email = await raw(ctx, 'Email', b.EmailId);
  if (!email) throw notFound('email', String(b.EmailId));
  const version = await raw(ctx, 'EmailVersion', b.EmailVersionId ?? email.CurrentVersionId);
  const audience = await audienceOf(ctx, b);
  const scheduled = b.ScheduledAt ? new Date(b.ScheduledAt) : ctx.now;
  const when = scheduled > ctx.now ? scheduled : ctx.now;
  const contacts = await contactRows(ctx, audience);
  const skips: Record<string, number> = {};
  const sendable: string[] = [];
  for (let i = 0; i < contacts.length; i += GATE_BATCH) {
    const chunk = contacts.slice(i, i + GATE_BATCH);
    const ds = await evaluate(ctx, chunk.map((c): GateInput => ({ source: { broadcastId: id }, contactId: c.id, address: c.email ?? '', channel: 'Ses', now: when })));
    ds.forEach((d, k) => {
      if (d.outcome === 'block') skips[d.reason] = (skips[d.reason] ?? 0) + 1;
      else sendable.push(chunk[k]!.email ?? '');
    });
  }
  const typeId = (email.SubscriptionTypeId as string | null) ?? null;
  let defaultConsentOnly = 0;
  for (let i = 0; i < sendable.length; i += GATE_BATCH) {
    const states = await consentState(ctx, sendable.slice(i, i + GATE_BATCH));
    for (const a of sendable.slice(i, i + GATE_BATCH)) {
      const st = states[a.trim().toLowerCase()];
      if (!st || (typeId ? (st.types[typeId] ?? st.all) : st.all) === 'default') defaultConsentOnly += 1;
    }
  }
  const sortedSkips = Object.fromEntries(Object.entries(skips).sort(([a], [b2]) => (a < b2 ? -1 : 1)));
  const ab = parseAb(b.AbTest);
  const settings = await settingsRow(ctx);
  const audienceName = b.SegmentId ? `segment "${(await raw(ctx, 'Segment', b.SegmentId))?.Name ?? b.SegmentId}"` : `list "${(await raw(ctx, 'List', b.ListId))?.Name ?? b.ListId}"`;
  const excl = Array.isArray(b.ExcludeListIds) && b.ExcludeListIds.length ? `, excluding ${b.ExcludeListIds.length} list${b.ExcludeListIds.length === 1 ? '' : 's'}` : '';
  const skipText = Object.keys(sortedSkips).length ? Object.entries(sortedSkips).map(([r, k]) => `${r} ${k}`).join(', ') : 'none';
  const lines = [
    `Broadcast "${b.Name}": email "${email.Name}"${version ? ` version ${version.VersionNumber}` : ''}, subject "${version?.Subject ?? email.Subject ?? ''}".`,
    `Audience: ${audience.length} contacts in ${audienceName}${excl}.`,
    `Expected skips: ${skipText}. About ${sendable.length} would be sent.`,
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

/** The confirm summary for a text broadcast: the text gate without writing; texts never go on default consent. */
async function prepareTextSchedule(ctx: Ctx, b: Row): Promise<{ summary: string; audience: number; defaultConsentOnly: number; skips: Record<string, number> }> {
  const t = await raw(ctx, 'TextTemplate', b.TextTemplateId);
  const audience = await audienceOf(ctx, b);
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
  const excl = Array.isArray(b.ExcludeListIds) && b.ExcludeListIds.length ? `, excluding ${b.ExcludeListIds.length} list${b.ExcludeListIds.length === 1 ? '' : 's'}` : '';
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
 * Job. Runs only for a Scheduled (or interrupted Snapshotting) broadcast; otherwise does nothing. Writes one Send per
 * audience contact with an address (DedupeKey b:<id>:<contactId>; existing ones are skipped, so a retry adds none):
 * Blocked with the gate's reason, else Queued with ScheduledFor (the same local wall-clock time per contact with
 * RecipientTimeZone). A/B: an even split of a SamplePercent sample; the rest are held for the winner. Status → Sending.
 */
export async function snapshotBroadcast(ctx: Ctx, id: string, now?: Date): Promise<{ queued: number; blocked: number }> {
  const c: Ctx = { ...ctx, now: now ?? ctx.now };
  return withTx(c, async (tx) => {
    const [lock] = await rows(tx.db, sql`select "status" from "broadcast" where "id" = ${id} and not "is_deleted" for update`);
    if (!lock) throw notFound('broadcast', id);
    if (lock.status !== 'Scheduled' && lock.status !== 'Snapshotting') return { queued: 0, blocked: 0 };
    let b = await loadBroadcast(tx, id);
    if (b.Status === 'Scheduled') b = { ...b, ...(await rec.update(tx, 'Broadcast', id, { Status: 'Snapshotting' }, SYS)) };
    if (isText(b)) return snapshotText(tx, b);
    const email = await raw(tx, 'Email', b.EmailId);
    if (!email) throw notFound('email', String(b.EmailId));
    const settings = await settingsRow(tx);
    const domain = await defaultSendingDomain(tx);
    const defaultZone = zoneOr(settings.DefaultTimeZone as string | undefined, 'America/Chicago');
    const scheduled = b.ScheduledAt ? new Date(b.ScheduledAt) : tx.now;
    const base = scheduled > tx.now ? scheduled : tx.now;

    const audience = await audienceOf(tx, b);
    const have = new Set((await rows<{ c: string }>(tx.db, sql`select "contact_id" as "c" from "send" where "broadcast_id" = ${id}`)).map((r) => r.c));
    const todo = (await contactRows(tx, audience.filter((x) => !have.has(x)))).filter((x) => x.email);

    const common = {
      Origin: 'Broadcast', BroadcastId: id, EmailId: b.EmailId, EmailVersionId: b.EmailVersionId, Class: 'Marketing', Channel: 'Ses',
      SubscriptionTypeId: email.SubscriptionTypeId ?? null, SendingDomainId: domain?.Id ?? null,
    };
    const blocked: Row[] = [];
    const ok: { contact: ContactLite; at: Date }[] = [];
    for (let i = 0; i < todo.length; i += GATE_BATCH) {
      const chunk = todo.slice(i, i + GATE_BATCH);
      const ds = await evaluate(tx, chunk.map((x): GateInput => ({ source: { broadcastId: id }, contactId: x.id, address: x.email!, channel: 'Ses', now: tx.now })));
      ds.forEach((d, k) => {
        const x = chunk[k]!;
        if (d.outcome === 'block') {
          blocked.push({ ...common, ContactId: x.id, ToAddress: x.email, Status: 'Blocked', BlockReason: d.reason, BlockDetail: d.detail.slice(0, 1000), DedupeKey: `b:${id}:${x.id}` });
        } else {
          const at = b.RecipientTimeZone ? sameLocalTime(base, defaultZone, zoneOr(x.timeZone ?? undefined, defaultZone)) : base;
          ok.push({ contact: x, at });
        }
      });
    }

    // A/B: a deterministic shuffle, an even split of the sample, the rest held (no Variant) until the winner is picked.
    const ab = parseAb(b.AbTest);
    const winnerAt = ab ? new Date(base.getTime() + ab.waitMinutes * MIN) : null;
    const queued: Row[] = [];
    const order = ab ? [...ok].sort((p, q) => (rank(id, p.contact.id) < rank(id, q.contact.id) ? -1 : 1)) : ok;
    const sample = ab ? (ab.samplePercent >= 100 ? order.length : Math.round((order.length * ab.samplePercent) / 100)) : order.length;
    order.forEach((o, i) => {
      const row: Row = { ...common, ContactId: o.contact.id, ToAddress: o.contact.email, Status: 'Queued', ScheduledFor: o.at.toISOString(), DedupeKey: `b:${id}:${o.contact.id}` };
      if (ab) {
        if (i < sample) {
          const v = ab.variants[i % ab.variants.length]!;
          row.Variant = v.key;
          if (v.emailVersionId) row.EmailVersionId = v.emailVersionId;
        } else {
          row.ScheduledFor = new Date(Math.max(o.at.getTime(), winnerAt!.getTime())).toISOString();
        }
      }
      queued.push(row);
    });

    // Insert-if-absent on DedupeKey: a racing or retried snapshot never makes a second Send.
    const inserted = new Set(await ledger.upsert(tx, 'Send', [...blocked, ...queued], ['DedupeKey']));
    const added = await rows<{ id: string; status: string; contact_id: string }>(tx.db, sql`select "id", "status", "contact_id" from "send"
      where "broadcast_id" = ${id} and "id" in (select jsonb_array_elements_text(${JSON.stringify([...inserted])}::jsonb))`);
    const nQueued = added.filter((r) => r.status === 'Queued').length;
    const nBlocked = added.length - nQueued;

    if (b.CampaignId && nQueued) {
      await noteCampaignActivity(tx, { campaignId: b.CampaignId as string, contactIds: added.filter((r) => r.status === 'Queued').map((r) => r.contact_id), status: 'Targeted' });
    }
    await rec.update(tx, 'Broadcast', id, { Status: 'Sending' }, { ...SYS, action: 'Snapshot' });
    if (ab && winnerAt) await enqueue(tx, 'mkt.broadcast.winner', { broadcastId: id }, { dedupeKey: `w:${id}`, runAt: winnerAt });
    await refreshCounters(tx, [id]);
    await settleBroadcasts(tx, [id]);
    return { queued: nQueued, blocked: nBlocked };
  });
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
  if (b.CampaignId && queuedIds.length) await noteCampaignActivity(tx, { campaignId: b.CampaignId as string, contactIds: queuedIds, status: 'Targeted' });
  await rec.update(tx, 'Broadcast', id, { Status: 'Sending' }, { ...SYS, action: 'Snapshot' });
  await refreshCounters(tx, [id]);
  await settleBroadcasts(tx, [id]);
  return { queued: queuedIds.length, blocked: added.length - queuedIds.length };
}

interface ContactLite { id: string; email: string | null; timeZone: string | null; phone: string | null }

async function audienceOf(ctx: Ctx, b: Row): Promise<string[]> {
  const exclude = Array.isArray(b.ExcludeListIds) ? (b.ExcludeListIds as string[]) : [];
  return audienceContactIds(ctx, b.SegmentId ? { segmentId: b.SegmentId, excludeListIds: exclude } : { listId: b.ListId, excludeListIds: exclude });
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

register<{ broadcastId: string }>('mkt.broadcast.snapshot', async (ctx, p) => { await snapshotBroadcast(ctx, p.broadcastId); });
register('mkt.broadcast.texts', async (ctx) => { await refreshTextBroadcasts(ctx); });
schedule('mkt.broadcast.texts', 1, 'mkt.broadcast.texts');
register<{ broadcastId: string }>('mkt.broadcast.winner', async (ctx, p) => {
  const b = await rec.loadRaw(ctx, OBJECTS.Broadcast!, p.broadcastId, { unscoped: true });
  if (b && !FINAL.has(b.Status) && parseAb(b.AbTest)) await pickWinner(ctx, p.broadcastId);
});

