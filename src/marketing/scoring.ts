/** Lead scoring: models, rules, fit and engagement, caps, decay, history, reset, labels (package 3.7). */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { emitSignal } from '../automation/signals';
import type { Signal } from '../automation/types';
import { need, withTx, type Ctx } from '../platform/context';
import { invalid } from '../platform/errors';
import { col } from '../platform/fields';
import { newId } from '../platform/ids';
import { enqueue, register, schedule } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { create, get, query, update } from '../platform/records';
import type { EventMatch } from './p3-types';
import { compileSegment, validateRules } from './segments';
import type { SegmentRule } from './types';

/** How the module reaches the automation engine; replaced in tests. */
export type SignalEmitter = (ctx: Ctx, signal: Signal) => Promise<void>;
let emitter: SignalEmitter = (ctx, signal) => emitSignal(ctx, signal);
/** Replaces the signal emitter (tests capture calls); pass nothing to restore the real `emitSignal`. */
export function setSignalEmitter(fn?: SignalEmitter): void {
  emitter = fn ?? ((ctx, signal) => emitSignal(ctx, signal));
}

const DAY = 86_400_000;
const EVENT_TYPES = ['PageView', 'FormView', 'FormSubmit', 'LinkClick', 'Download', 'EmailClick', 'Booking', 'Custom', 'EmailOpen', 'EmailReply'];
const MATCH_KEYS = ['type', 'name', 'pathPrefix', 'formId', 'linkId', 'emailId'] as const;
const CHUNK = 500;
const c = (f: string) => sql.raw(`"${col(f)}"`);
const at = (d: Date) => d.toISOString();
const ids = (list: string[]) => sql.join(list.map((i) => sql`${i}`), sql`, `);

interface Threshold { label: string; fitMin: number; engagementMin: number }
interface Model { id: string; isDefault: boolean; fitCap: number; engagementCap: number; thresholds: Threshold[] }
interface RuleRow { id: string; modelId: string; dimension: 'Fit' | 'Engagement'; rule: unknown; points: number; decayDays: number; max30: number | null }

async function loadModels(ctx: Ctx, modelId?: string): Promise<Model[]> {
  const rs = await rows<Row>(ctx.db, sql`select * from "scoring_model" where not "is_deleted" and "status" = 'Active'${modelId ? sql` and "id" = ${modelId}` : sql``} order by "id"`);
  return rs.map((r) => ({
    id: r.id as string, isDefault: !!r[col('IsDefault')], fitCap: (r[col('FitCap')] as number | null) ?? 100,
    engagementCap: (r[col('EngagementCap')] as number | null) ?? 100,
    thresholds: Array.isArray(r[col('Thresholds')]) ? (r[col('Thresholds')] as Threshold[]) : [],
  }));
}

async function loadRules(ctx: Ctx, modelIds: string[]): Promise<RuleRow[]> {
  if (modelIds.length === 0) return [];
  const rs = await rows<Row>(ctx.db, sql`select * from "score_rule" where not "is_deleted" and "is_active" and "model_id" in (${ids(modelIds)}) order by "id"`);
  return rs.map((r) => ({
    id: r.id as string, modelId: r[col('ModelId')] as string, dimension: r[col('Dimension')] as 'Fit' | 'Engagement', rule: r[col('Rule')],
    points: r[col('Points')] as number, decayDays: (r[col('DecayDays')] as number | null) ?? 0, max30: (r[col('MaxPointsPer30Days')] as number | null) ?? null,
  }));
}

function validateMatch(rule: unknown): EventMatch {
  const bad = (m: string) => invalid(`The engagement rule is not valid: ${m}`, 'Use { type, name?, pathPrefix?, formId?, linkId?, emailId? } with a known event type.');
  if (!rule || typeof rule !== 'object' || Array.isArray(rule)) throw bad('it must be an object.');
  const r = rule as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!(MATCH_KEYS as readonly string[]).includes(k)) throw bad(`"${k}" is not a matching field.`);
  if (typeof r.type !== 'string' || !EVENT_TYPES.includes(r.type)) throw bad('type must be a known event type.');
  const out: Record<string, string> = { type: r.type };
  for (const k of MATCH_KEYS.slice(1)) {
    if (r[k] == null || r[k] === '') continue;
    if (typeof r[k] !== 'string' || (r[k] as string).length > 512) throw bad(`${k} must be text of at most 512 characters.`);
    out[k] = r[k] as string;
  }
  return out as unknown as EventMatch;
}

/**
 * Creates or changes a score rule (marketing.edit), found by (model, name). Fit rules are checked as segment rules,
 * Engagement rules as event matches; a Fit rule queues score.recompute for the model.
 */
export async function saveScoreRule(ctx: Ctx, input: { modelId: string; name: string; dimension: 'Fit' | 'Engagement'; rule: unknown; points: number; decayDays?: number; maxPointsPer30Days?: number }): Promise<Row> {
  need(ctx, 'marketing.edit', 'edit score rules');
  if (!Number.isInteger(input.points)) throw invalid('Points must be a whole number.', 'Use a positive or negative integer.');
  if (input.dimension !== 'Fit' && input.dimension !== 'Engagement') throw invalid('Dimension must be Fit or Engagement.');
  const rule = input.dimension === 'Fit' ? validateRules(input.rule) : validateMatch(input.rule);
  return withTx(ctx, async (tx) => {
    await get(tx, 'ScoringModel', input.modelId);
    const patch = {
      Dimension: input.dimension, Rule: rule, Points: input.points, DecayDays: Math.max(0, input.decayDays ?? 0),
      MaxPointsPer30Days: input.maxPointsPer30Days ?? null, IsActive: true,
    };
    const [hit] = await rows<{ id: string }>(tx.db, sql`select "id" from "score_rule" where "model_id" = ${input.modelId} and "name" = ${input.name} and not "is_deleted"`);
    const row = hit ? await update(tx, 'ScoreRule', hit.id, patch) : await create(tx, 'ScoreRule', { Name: input.name, ModelId: input.modelId, ...patch });
    if (input.dimension === 'Fit') {
      await enqueue(tx, 'score.recompute', { modelId: input.modelId }, { dedupeKey: `score.recompute:${input.modelId}:${row.Id as string}:${at(tx.now)}` });
    }
    return row;
  });
}

// ── Computation ────────────────────────────────────────────────────────────────────────────────────

/** Fit totals for the contacts, by model: each matching Fit rule adds its points (0 when none match). */
async function fitTotals(ctx: Ctx, rules: RuleRow[], contactIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const r of rules) {
    const q = compileSegment(ctx, r.rule as SegmentRule);
    for (let i = 0; i < contactIds.length; i += CHUNK) {
      const hit = await rows<{ id: string }>(ctx.db, sql`select t."id" from (${q}) t where t."id" in (${ids(contactIds.slice(i, i + CHUNK))})`);
      for (const h of hit) out.set(h.id, (out.get(h.id) ?? 0) + r.points);
    }
  }
  return out;
}

/** Live engagement points per contact: not expired at `now`, and after the latest Reset for the contact and model. */
async function engagementTotals(ctx: Ctx, modelId: string, contactIds: string[], now: Date): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (let i = 0; i < contactIds.length; i += CHUNK) {
    const rs = await rows<{ cid: string; total: number }>(ctx.db, sql`
      select e."contact_id" as "cid", coalesce(sum(e."points"), 0)::int as "total" from "score_event" e
      where e."model_id" = ${modelId} and e."dimension" = 'Engagement' and e."kind" in ('Rule', 'Cap', 'Decay')
        and e."contact_id" in (${ids(contactIds.slice(i, i + CHUNK))})
        and (e."expires_at" is null or e."expires_at" > ${at(now)}::timestamptz)
        and e."occurred_at" > coalesce((select max(r."occurred_at") from "score_event" r where r."contact_id" = e."contact_id"
          and r."model_id" = e."model_id" and r."dimension" = 'Engagement' and r."kind" = 'Reset'), '-infinity'::timestamptz)
      group by e."contact_id"`);
    for (const r of rs) out.set(r.cid, Number(r.total));
  }
  return out;
}

/** The first threshold the scores meet, else null. */
function labelFor(m: Model, fit: number, eng: number): string | null {
  return m.thresholds.find((t) => fit >= (t.fitMin ?? 0) && eng >= (t.engagementMin ?? 0))?.label ?? null;
}

const clamp = (n: number, cap: number) => Math.max(0, Math.min(n, cap));

/**
 * Recomputes ContactScore for the contacts in one model and writes the default model's columns on Contact (a direct UPDATE of the
 * computed columns, no audit: the CONVENTIONS bookkeeping exception). A label change on the default model emits record.changed
 * for ScoreLabel once, deduped by `score:<contact>:<model>:<token>`. Returns the contacts whose fit, engagement or label changed.
 * Only the default model's label is signalled: Contact.ScoreLabel belongs to it, and service-line labels stay inside their model.
 */
async function settle(ctx: Ctx, model: Model, rules: RuleRow[], contactIds: string[], now: Date, token: (contactId: string) => string, forceZero = false): Promise<number> {
  if (contactIds.length === 0) return 0;
  const fits = forceZero ? new Map<string, number>() : await fitTotals(ctx, rules.filter((r) => r.modelId === model.id && r.dimension === 'Fit'), contactIds);
  const engs = forceZero ? new Map<string, number>() : await engagementTotals(ctx, model.id, contactIds, now);
  const before = new Map<string, Row>();
  for (let i = 0; i < contactIds.length; i += CHUNK) {
    const rs = await rows<Row>(ctx.db, sql`select * from "contact_score" where "model_id" = ${model.id} and "contact_id" in (${ids(contactIds.slice(i, i + CHUNK))})`);
    for (const r of rs) before.set(r[col('ContactId')] as string, r);
  }
  let changed = 0;
  for (const cid of contactIds) {
    const fit = clamp(fits.get(cid) ?? 0, model.fitCap);
    const eng = clamp(engs.get(cid) ?? 0, model.engagementCap);
    const label = labelFor(model, fit, eng);
    const prev = before.get(cid);
    const prevLabel = (prev?.[col('Label')] as string | null | undefined) ?? null;
    if (!prev || prev[col('Fit')] !== fit || prev[col('Engagement')] !== eng || prevLabel !== label) changed++;
    await ledger.upsert(ctx, 'ContactScore', [{ ContactId: cid, ModelId: model.id, Fit: fit, Engagement: eng, Label: label, UpdatedAt: at(now) }],
      ['ContactId', 'ModelId'], ['Fit', 'Engagement', 'Label', 'UpdatedAt']);
    if (!model.isDefault) continue;
    await ctx.db.execute(sql`update "contact" set ${c('FitScore')} = ${fit}, ${c('EngagementScore')} = ${eng}, ${c('ScoreLabel')} = ${label} where "id" = ${cid}`);
    if (prevLabel !== label) {
      await emitter(ctx, {
        kind: 'record.changed', subjectType: 'Contact', subjectId: cid, contactId: cid,
        payload: { object: 'Contact', id: cid, changes: { ScoreLabel: { from: prevLabel ?? null, to: label ?? null } } }, dedupeKey: `score:${cid}:${model.id}:${token(cid)}`, at: now,
      });
    }
  }
  return changed;
}

/**
 * Engagement: one ScoreEvent per (rule, source event); a replay is a no-op. A rule's MaxPointsPer30Days limits the positive points it
 * awards in the 30 days up to the event (the remainder is awarded; nothing left records a zero-point Cap event, so a replay stays a no-op).
 * Model cap: the engagement TOTAL is clamped to EngagementCap and floored at 0 when ContactScore is written; individual events are never
 * rewritten and no Cap event is recorded for it. DecayDays sets ExpiresAt. Fit is not event-based: it is recomputed from the rule trees.
 * Bots never score: callers pass only non-bot events, and an event carrying `isBot: true` is refused here (nothing is written).
 * Writes ContactScore and, for the default model, the Contact columns without audit; emits record.changed for ScoreLabel when it changes.
 */
export async function applyEvent(ctx: Ctx, input: { contactId: string; match: EventMatch & { sourceKey: string }; at: Date }): Promise<{ changed: boolean }> {
  const m = input.match as EventMatch & { sourceKey: string; isBot?: boolean };
  if (m.isBot || !m.sourceKey) return { changed: false };
  return withTx(ctx, async (tx) => {
    const models = await loadModels(tx);
    const rules = (await loadRules(tx, models.map((x) => x.id))).filter((r) => r.dimension === 'Engagement' && matches(r.rule as EventMatch, m));
    let changed = false;
    const touched = new Map<string, string>();
    for (const r of rules) {
      const [dup] = await rows(tx.db, sql`select 1 from "score_event" where "rule_id" = ${r.id} and "source_key" = ${m.sourceKey}`);
      if (dup) continue;
      let points = r.points;
      let kind: 'Rule' | 'Cap' = 'Rule';
      if (r.max30 != null && points > 0) {
        const since = new Date(input.at.getTime() - 30 * DAY);
        const [{ used }] = (await rows<{ used: number }>(tx.db, sql`select coalesce(sum("points"), 0)::int as "used" from "score_event"
          where "contact_id" = ${input.contactId} and "rule_id" = ${r.id} and "kind" = 'Rule' and "points" > 0
            and "occurred_at" > ${at(since)}::timestamptz and "occurred_at" <= ${at(input.at)}::timestamptz`)) as [{ used: number }];
        points = Math.max(0, Math.min(points, r.max30 - Number(used)));
        if (points === 0) kind = 'Cap';
      }
      const [eventId] = await ledger.append(tx, 'ScoreEvent', [{
        ContactId: input.contactId, ModelId: r.modelId, RuleId: r.id, Dimension: 'Engagement', Kind: kind, Points: points,
        Reason: kind === 'Cap' ? 'Per-rule 30-day cap reached' : `Matched ${m.type}`, SourceKey: m.sourceKey, OccurredAt: at(input.at),
        ExpiresAt: r.decayDays > 0 && kind === 'Rule' ? at(new Date(input.at.getTime() + r.decayDays * DAY)) : null,
      }]);
      if (points !== 0) changed = true;
      touched.set(r.modelId, eventId!);
    }
    for (const [modelId, eventId] of touched) {
      const model = models.find((x) => x.id === modelId)!;
      await settle(tx, model, [], [input.contactId], input.at, () => eventId);
    }
    return { changed };
  });
}

/** True when the event satisfies every field the rule names (pathPrefix by prefix, the rest exactly). */
function matches(rule: EventMatch, ev: EventMatch): boolean {
  if (rule.type !== ev.type) return false;
  if (rule.name && rule.name !== ev.name) return false;
  if (rule.pathPrefix && !(ev.pathPrefix ?? '').startsWith(rule.pathPrefix)) return false;
  if (rule.formId && rule.formId !== ev.formId) return false;
  if (rule.linkId && rule.linkId !== ev.linkId) return false;
  if (rule.emailId && rule.emailId !== ev.emailId) return false;
  return true;
}

/** Recomputes fit, engagement and label for the contacts in every active model; returns how many contacts changed. */
export async function recomputeContact(ctx: Ctx, contactIds: string[], now?: Date): Promise<number> {
  const when = now ?? ctx.now;
  const unique = [...new Set(contactIds)];
  if (unique.length === 0) return 0;
  return withTx(ctx, async (tx) => {
    const models = await loadModels(tx);
    const rules = await loadRules(tx, models.map((m) => m.id));
    const changed = new Set<string>();
    for (const model of models) {
      const before = await settleChanged(tx, model, rules, unique, when);
      for (const id of before) changed.add(id);
    }
    return changed.size;
  });
}

/** settle(), but reports which contacts changed (for counting across models). */
async function settleChanged(ctx: Ctx, model: Model, rules: RuleRow[], contactIds: string[], now: Date): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < contactIds.length; i += CHUNK) {
    for (const id of contactIds.slice(i, i + CHUNK)) {
      if ((await settle(ctx, model, rules, [id], now, () => `recompute:${at(now)}`)) > 0) out.push(id);
    }
  }
  return out;
}

/** Applies expired points (job score.decay, daily): recomputes the contacts with points that expired since their score was last written. */
export async function decayScores(ctx: Ctx, now?: Date): Promise<{ contacts: number }> {
  const when = now ?? ctx.now;
  return withTx(ctx, async (tx) => {
    const due = await rows<{ cid: string; mid: string }>(tx.db, sql`
      select distinct e."contact_id" as "cid", e."model_id" as "mid" from "score_event" e
      left join "contact_score" s on s."contact_id" = e."contact_id" and s."model_id" = e."model_id"
      where e."expires_at" is not null and e."expires_at" <= ${at(when)}::timestamptz and (s."id" is null or e."expires_at" > s."updated_at")`);
    const models = await loadModels(tx);
    const rules = await loadRules(tx, models.map((m) => m.id));
    const touched = new Set<string>();
    for (const model of models) {
      for (const d of due.filter((x) => x.mid === model.id)) {
        await settle(tx, model, rules, [d.cid], when, () => `decay:${at(when)}`);
        touched.add(d.cid);
      }
    }
    return { contacts: touched.size };
  });
}

/**
 * Writes Reset events (Fit and Engagement) and zeroes the contacts' scores in the model (default: every active model); returns contacts
 * reset. Engagement points before the reset stop counting. Fit is derived from the rule trees, so a later recompute restores it.
 */
export async function resetScores(ctx: Ctx, input: { contactIds: string[]; modelId?: string; reason: string }): Promise<number> {
  need(ctx, 'marketing.edit', 'reset scores');
  const unique = [...new Set(input.contactIds)];
  if (unique.length === 0) return 0;
  return withTx(ctx, async (tx) => {
    const models = await loadModels(tx, input.modelId);
    const reason = (input.reason ?? '').slice(0, 500);
    for (const model of models) {
      const events = unique.flatMap((cid) => (['Fit', 'Engagement'] as const).map((dimension) => ({
        ContactId: cid, ModelId: model.id, Dimension: dimension, Kind: 'Reset', Points: 0, Reason: reason, OccurredAt: at(tx.now),
      })));
      await ledger.append(tx, 'ScoreEvent', events);
      const token = newId('sce');
      await settle(tx, model, [], unique, tx.now, () => `reset:${token}`, true);
    }
    return models.length === 0 ? 0 : unique.length;
  });
}

/** A contact's score events, newest first. */
export async function scoreHistory(ctx: Ctx, input: { contactId: string; modelId?: string; limit?: number }): Promise<Row[]> {
  need(ctx, 'marketing.view', 'see score history');
  const where = [{ field: 'ContactId', op: 'eq' as const, value: input.contactId }, ...(input.modelId ? [{ field: 'ModelId', op: 'eq' as const, value: input.modelId }] : [])];
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50), 1), 500);
  const res = await query(ctx, 'ScoreEvent', { where, orderBy: [{ field: 'OccurredAt', dir: 'desc' }, { field: 'Id', dir: 'desc' }], limit });
  return res.records;
}

// ── Jobs ───────────────────────────────────────────────────────────────────────────────────────────

register('score.decay', async (ctx) => { await decayScores(ctx); });
schedule('score.decay', 1440, 'score.decay');

/** Payload `{ modelId?, contactIds? }`: recomputes the listed contacts, or every contact (a Fit rule changed). */
register<{ contactIds?: string[] } | undefined>('score.recompute', async (ctx, p) => {
  if (p?.contactIds?.length) { await recomputeContact(ctx, p.contactIds); return; }
  let after = '';
  for (;;) {
    const page = await rows<{ id: string }>(ctx.db, sql`select "id" from "contact" where not "is_deleted" and "id" > ${after} order by "id" limit 200`);
    if (page.length === 0) return;
    await recomputeContact(ctx, page.map((r) => r.id));
    after = page[page.length - 1]!.id;
  }
});
