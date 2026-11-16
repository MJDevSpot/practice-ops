/** Package 3.7: lead scoring (models, rules, fit and engagement, caps, decay, history, reset, labels). */
import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Signal } from '../src/automation/types';
import { rows, type Row } from '../src/db/client';
import {
  applyEvent, decayScores, recomputeContact, resetScores, saveScoreRule, scoreHistory, setSignalEmitter,
} from '../src/marketing/scoring';
import { listSchedules } from '../src/platform/jobs';
import { create, update } from '../src/platform/records';
import { world, type World } from './helpers';

let w: World;
let seq = 0;
const uniq = (p: string) => `${p}${++seq}-${Date.now().toString(36)}`;
const db = () => w.handle.db;
const NOW = new Date('2026-11-12T15:00:00Z');
const DAY = 86_400_000;
const plus = (days: number) => new Date(NOW.getTime() + days * DAY);
const signals: Signal[] = [];
const bad = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

beforeAll(async () => { w = await world(); });
beforeEach(() => {
  signals.length = 0;
  setSignalEmitter(async (_ctx, s) => { signals.push(s); });
});

const contact = async (over: Row = {}) =>
  (await create(w.owner, 'Contact', { LastName: uniq('Lead'), Email: `${uniq('s')}@example.com`, ...over })).Id as string;
const model = async (over: Row = {}) =>
  (await create(w.owner, 'ScoringModel', { Name: uniq('Model'), Status: 'Active', Thresholds: [], ...over }, { system: true })).Id as string;
const defaultModel = async () => (await rows<{ id: string }>(db(), sql`select "id" from "scoring_model" where "is_default" and not "is_deleted"`))[0]!.id;
const contactRow = async (id: string) => (await rows<Row>(db(), sql`select * from "contact" where "id" = ${id}`))[0]!;
const scoreOf = async (c: string, m: string) =>
  (await rows<Row>(db(), sql`select * from "contact_score" where "contact_id" = ${c} and "model_id" = ${m}`))[0];
const engage = (c: string, name: string, key: string, at = NOW) =>
  applyEvent(w.owner, { contactId: c, match: { type: 'Custom', name, sourceKey: key }, at });
const engRule = (modelId: string, name: string, points: number, extra: Record<string, number> = {}) =>
  saveScoreRule(w.owner, { modelId, name: uniq('rule'), dimension: 'Engagement', rule: { type: 'Custom', name }, points, ...extra });
const fitRule = (modelId: string, rule: unknown, points: number) =>
  saveScoreRule(w.owner, { modelId, name: uniq('fit'), dimension: 'Fit', rule, points });

describe('fit', () => {
  it('adds points for contact and account field rules, clamps to FitCap and mirrors the default model without audit', async () => {
    const m = await defaultModel();
    const title = uniq('Title');
    const acct = (await create(w.owner, 'Account', { Name: uniq('Acme') })).Id as string;
    await fitRule(m, { field: 'Title', op: 'eq', value: title }, 30);
    await fitRule(m, { field: 'Account.Name', op: 'contains', value: 'Acme' }, 25);
    const a = await contact({ Title: title, AccountId: acct });
    const b = await contact({ Title: 'Other' });
    const auditCount = async () => (await rows(db(), sql`select 1 from "audit_event" where "record_id" = ${a}`)).length;
    const auditedBefore = await auditCount();
    expect(await recomputeContact(w.owner, [a, b], NOW)).toBeGreaterThanOrEqual(1);
    expect((await contactRow(a)).fit_score).toBe(55);
    expect((await contactRow(b)).fit_score ?? 0).toBe(0);
    expect((await scoreOf(a, m))!.fit).toBe(55);
    expect(await auditCount()).toBe(auditedBefore);
    // The cap clamps the total.
    const capped = await model({ FitCap: 40 });
    const t2 = uniq('Cap');
    await fitRule(capped, { field: 'Title', op: 'eq', value: t2 }, 30);
    await fitRule(capped, { field: 'Title', op: 'notNull' }, 30);
    const c = await contact({ Title: t2 });
    await recomputeContact(w.owner, [c], NOW);
    expect((await scoreOf(c, capped))!.fit).toBe(40);
  });

  it('keeps a service-line model separate from the Contact columns', async () => {
    const sl = await model({ ServiceLine: 'Advisory' });
    const t = uniq('SL');
    await fitRule(sl, { field: 'Title', op: 'eq', value: t }, 70);
    const c = await contact({ Title: t });
    await recomputeContact(w.owner, [c], NOW);
    expect((await scoreOf(c, sl))!.fit).toBe(70);
    expect((await contactRow(c)).fit_score ?? 0).toBe(0);
  });

  it('refuses an invalid fit rule and an invalid engagement rule', async () => {
    const m = await model();
    expect(await bad(fitRule(m, { field: 'nope!', op: 'eq', value: 1 }, 1))).toBe('VALIDATION');
    expect(await bad(saveScoreRule(w.owner, { modelId: m, name: uniq('r'), dimension: 'Engagement', rule: { type: 'Nonsense' }, points: 1 }))).toBe('VALIDATION');
  });
});

describe('engagement', () => {
  it('scores once per (rule, source event); a replay is a no-op', async () => {
    const m = await model();
    const name = uniq('demo');
    await engRule(m, name, 10);
    const c = await contact();
    expect((await engage(c, name, 'evt-1')).changed).toBe(true);
    expect((await engage(c, name, 'evt-1')).changed).toBe(false);
    expect((await engage(c, name, 'evt-2')).changed).toBe(true);
    expect((await scoreOf(c, m))!.engagement).toBe(20);
    expect(await scoreHistory(w.owner, { contactId: c, modelId: m })).toHaveLength(2);
    expect((await engage(c, uniq('unmatched'), 'evt-3')).changed).toBe(false);
  });

  it('matches pathPrefix and event type, not just names', async () => {
    const m = await model();
    const p = `/${uniq('pricing')}`;
    await saveScoreRule(w.owner, { modelId: m, name: uniq('r'), dimension: 'Engagement', rule: { type: 'PageView', pathPrefix: p }, points: 5 });
    const c = await contact();
    const ev = (type: 'PageView' | 'Download', pathPrefix: string, sourceKey: string) =>
      applyEvent(w.owner, { contactId: c, match: { type, pathPrefix, sourceKey }, at: NOW });
    expect((await ev('PageView', `${p}/enterprise`, 'pv1')).changed).toBe(true);
    expect((await ev('PageView', '/blog', 'pv2')).changed).toBe(false);
    expect((await ev('Download', p, 'pv3')).changed).toBe(false);
  });

  it('never scores a bot event', async () => {
    const m = await model();
    const name = uniq('bot');
    await engRule(m, name, 10);
    const c = await contact();
    const match = { type: 'Custom', name, sourceKey: 'b1', isBot: true } as never;
    expect((await applyEvent(w.owner, { contactId: c, match, at: NOW })).changed).toBe(false);
    expect(await scoreOf(c, m)).toBeUndefined();
    expect(await scoreHistory(w.owner, { contactId: c, modelId: m })).toHaveLength(0);
  });

  it('caps points per rule in any 30 days, and the model total at EngagementCap', async () => {
    const m = await model({ EngagementCap: 35 });
    const a = uniq('capA');
    const b = uniq('capB');
    await engRule(m, a, 10, { maxPointsPer30Days: 25 });
    await engRule(m, b, 20);
    const c = await contact();
    for (let i = 0; i < 5; i++) await engage(c, a, `a${i}`, plus(i));
    expect((await scoreOf(c, m))!.engagement).toBe(25);
    // A replay of a capped event does not sneak points in later.
    await engage(c, a, 'a4', plus(40));
    expect((await scoreOf(c, m))!.engagement).toBe(25);
    // Outside the 30-day window the rule scores again.
    await engage(c, a, 'late', plus(45));
    expect((await scoreOf(c, m))!.engagement).toBeGreaterThan(25);
    // The model cap clamps the total.
    await engage(c, b, 'b0', plus(45));
    await engage(c, b, 'b1', plus(45));
    expect((await scoreOf(c, m))!.engagement).toBe(35);
  });

  it('negative points reduce the score and the score never goes below zero', async () => {
    const m = await model();
    const up = uniq('up');
    const down = uniq('down');
    await engRule(m, up, 10);
    await engRule(m, down, -30);
    const c = await contact();
    await engage(c, up, 'u1');
    await engage(c, down, 'd1');
    expect((await scoreOf(c, m))!.engagement).toBe(0);
  });
});

describe('decay, reset and history', () => {
  it('expires points after DecayDays and decayScores recomputes only affected contacts', async () => {
    const m = await model();
    const name = uniq('decay');
    await engRule(m, name, 20, { decayDays: 10 });
    const c = await contact();
    const other = await contact();
    await engage(c, name, 'd1', NOW);
    expect((await scoreOf(c, m))!.engagement).toBe(20);
    const [ev] = await rows<Row>(db(), sql`select * from "score_event" where "contact_id" = ${c} and "model_id" = ${m}`);
    expect(new Date(ev!.expires_at as string).getTime()).toBe(plus(10).getTime());
    expect((await decayScores(w.owner, plus(5))).contacts).toBe(0);
    expect((await scoreOf(c, m))!.engagement).toBe(20);
    expect((await decayScores(w.owner, plus(11))).contacts).toBeGreaterThanOrEqual(1);
    expect((await scoreOf(c, m))!.engagement).toBe(0);
    expect(await scoreOf(other, m)).toBeUndefined();
    // Idempotent: nothing is left to decay.
    expect((await decayScores(w.owner, plus(12))).contacts).toBe(0);
  });

  it('reset writes a Reset event and zeroes the scores; later events count again', async () => {
    const m = await model();
    const name = uniq('reset');
    await engRule(m, name, 15);
    const c = await contact();
    await engage(c, name, 'r1', NOW);
    expect((await scoreOf(c, m))!.engagement).toBe(15);
    expect(await resetScores({ ...w.owner, now: plus(1) }, { contactIds: [c], modelId: m, reason: 'Re-qualified' })).toBe(1);
    expect((await scoreOf(c, m))!.engagement).toBe(0);
    expect((await scoreOf(c, m))!.fit).toBe(0);
    const history = await scoreHistory(w.owner, { contactId: c, modelId: m });
    expect(history.some((h) => h.Kind === 'Reset')).toBe(true);
    await engage(c, name, 'r2', plus(2));
    expect((await scoreOf(c, m))!.engagement).toBe(15);
  });

  it('history is newest first, limited and filtered by model', async () => {
    const m = await model();
    const name = uniq('hist');
    await engRule(m, name, 1);
    const c = await contact();
    for (let i = 0; i < 4; i++) await engage(c, name, `h${i}`, plus(i));
    const h = await scoreHistory(w.owner, { contactId: c, modelId: m, limit: 3 });
    expect(h).toHaveLength(3);
    const times = h.map((r) => new Date(r.OccurredAt as string).getTime());
    expect(times).toEqual([...times].sort((x, y) => y - x));
    expect(await scoreHistory(w.owner, { contactId: c, modelId: await model() })).toHaveLength(0);
  });
});

describe('labels and signals', () => {
  it('labels by thresholds (first match wins), mirrors to Contact and emits one record.changed per change', async () => {
    const m = await defaultModel();
    await update(w.owner, 'ScoringModel', m, {
      Thresholds: [{ label: 'Hot', fitMin: 0, engagementMin: 50 }, { label: 'Warm', fitMin: 0, engagementMin: 20 }],
    }, { system: true });
    const name = uniq('lbl');
    await engRule(m, name, 25);
    const c = await contact();
    await engage(c, name, 'l1');
    expect((await contactRow(c)).score_label).toBe('Warm');
    expect((await contactRow(c)).engagement_score).toBe(25);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({ kind: 'record.changed', subjectType: 'Contact', subjectId: c, payload: { object: 'Contact', id: c, changes: { ScoreLabel: { from: null, to: 'Warm' } } } });
    expect(signals[0]!.dedupeKey.startsWith(`score:${c}:${m}:`)).toBe(true);
    // Replay: no new label, no new signal.
    await engage(c, name, 'l1');
    expect(signals).toHaveLength(1);
    // Moving to Hot emits exactly one more, from Warm.
    await engage(c, name, 'l2');
    expect((await contactRow(c)).score_label).toBe('Hot');
    expect(signals).toHaveLength(2);
    expect(signals[1]!.payload).toEqual({ object: 'Contact', id: c, changes: { ScoreLabel: { from: 'Warm', to: 'Hot' } } });
    // Same label, more points: no signal.
    await engage(c, name, 'l3');
    expect(signals).toHaveLength(2);
    // Reset drops the label and signals the change.
    await resetScores({ ...w.owner, now: plus(1) }, { contactIds: [c], reason: 'test' });
    expect((await contactRow(c)).score_label ?? null).toBeNull();
    expect(signals).toHaveLength(3);
    expect(signals[2]!.payload).toEqual({ object: 'Contact', id: c, changes: { ScoreLabel: { from: 'Hot', to: null } } });
  });

  it('registers the daily decay job', () => {
    expect(listSchedules()).toContain('score.decay');
  });
});
