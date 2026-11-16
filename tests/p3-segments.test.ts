/** Package 3.6: behavioural (web) and score segment rules, compiler, segment entry and exit signals. */
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { activateAutomation, createAutomation, pauseAutomation, updateAutomationSettings } from '../src/automation/versions';
import type { TriggerSpec } from '../src/automation/types';
import { compileSegment, refreshSegment, segmentsWatchedByAutomations, validateRules } from '../src/marketing/segments';
import type { SegmentRule } from '../src/marketing/types';
import type { Ctx } from '../src/platform/context';
import { col } from '../src/platform/fields';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z');
const D = 86_400_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const syncErr = (fn: () => unknown) => { try { fn(); } catch (e) { return e as { code?: string; details?: Record<string, unknown> }; } throw new Error('expected a throw'); };

let w: World;
let o: Ctx;
let mkt: Ctx;
let n = 0;
const tag = () => `t${++n}x${Math.random().toString(36).slice(2, 7)}`;

beforeAll(async () => {
  w = await world();
  o = w.owner;
  mkt = (await addUser(w, 'Marta', 'Marketing')).ctx;
}, 60_000);

const contact = async (extra: Row = {}) => create(o, 'Contact', { LastName: `C ${tag()}`, Email: `${tag()}@example.test`, ...extra });
async function ids(ctx: Ctx, rules: SegmentRule, now = NOW): Promise<string[]> {
  return (await rows<{ id: string }>(ctx.db, compileSegment({ ...ctx, now }, rules))).map((r) => r.id).sort();
}
/** One web event; `contactId` sets the event's own ContactId, `visitorId` links through Visitor. */
async function event(input: { type?: string; name?: string; path?: string; contactId?: string; visitorId?: string; bot?: boolean; at?: Date; props?: Row }) {
  const type = input.type ?? 'PageView';
  const path = input.path ?? '/';
  await ledger.append(o, 'WebEvent', [{
    VisitorId: input.visitorId ?? null, ContactId: input.contactId ?? null, SessionId: null, Type: type, Name: input.name ?? type,
    Url: `https://www.example.com${path}`, Path: path, Properties: input.props ?? null, IsBot: input.bot ?? false,
    Source: 'Script', EventKey: `k:${tag()}`, OccurredAt: (input.at ?? at(-D)).toISOString(), ReceivedAt: (input.at ?? at(-D)).toISOString(),
  }]);
}
async function visitor(contactId: string | null): Promise<string> {
  const vid = `v${tag()}`.padEnd(22, '0').slice(0, 22);
  await ledger.append(o, 'Visitor', [{ VisitorId: vid, ContactId: contactId, FirstSeenAt: at(-30 * D).toISOString() }]);
  return vid;
}
const segment = async (rules: SegmentRule) => (await create(mkt, 'Segment', { Name: `Seg ${tag()}`, Rules: rules })).Id as string;
const exitGraph = { start: 'end', steps: { end: { id: 'end', type: 'exit' as const, config: {} } } };
async function automation(triggers: TriggerSpec[], settings?: Parameters<typeof updateAutomationSettings>[2]): Promise<Row> {
  const a = await createAutomation(o, { name: `Auto ${tag()}`, kind: 'Journey', subjectType: 'Contact', triggers, graph: exitGraph });
  if (settings) await updateAutomationSettings(o, a.Id as string, settings);
  return activateAutomation(o, a.Id as string);
}
const signalsFor = (segmentId: string) => rows<Row>(o.db, sql`select "kind", "subject_id", "contact_id", "payload", "dedupe_key", "occurred_at"
  from "automation_signal" where "dedupe_key" like ${`seg:${segmentId}:%`} order by "kind", "subject_id"`);

// ── Validation ─────────────────────────────────────────────────────────────────────────────────────

describe('web and score rule validation', () => {
  it('accepts web and score rules and returns clean copies', () => {
    expect(validateRules({ web: { match: { type: 'PageView', pathPrefix: '/pricing' }, minCount: 2, days: 14 } }))
      .toEqual({ web: { match: { type: 'PageView', pathPrefix: '/pricing' }, minCount: 2, days: 14 } });
    expect(validateRules({ all: [{ score: { dimension: 'fit', op: 'gte', value: 40 } }, { score: { modelId: 'scm_abc', label: 'Hot' } }] }))
      .toEqual({ all: [{ score: { dimension: 'fit', op: 'gte', value: 40 } }, { score: { modelId: 'scm_abc', label: 'Hot' } }] });
  });

  it('names the path of a bad web or score node', () => {
    const p = (r: unknown) => syncErr(() => validateRules(r)).details?.path;
    expect(p({ web: { match: { type: 'Teleport' }, minCount: 1, days: 1 } })).toBe('web.match.type');
    expect(p({ web: { match: { type: 'EmailOpen' }, minCount: 1, days: 1 } })).toBe('web.match.type'); // email opens are engagement rules
    expect(p({ web: { match: { type: 'PageView', bogus: 'x' }, minCount: 1, days: 1 } })).toBe('web.match.bogus');
    expect(p({ web: { match: { type: 'PageView' }, minCount: 0, days: 1 } })).toBe('web.minCount');
    expect(p({ web: { match: { type: 'PageView' }, minCount: 1, days: 9999 } })).toBe('web.days');
    expect(p({ web: { match: { type: 'PageView', pathPrefix: 'x'.repeat(600) }, minCount: 1, days: 1 } })).toBe('web.match.pathPrefix');
    expect(p({ any: [{ score: { dimension: 'fit', op: 'gt', value: 1 } }] })).toBe('any[0].score.op');
    expect(p({ score: { dimension: 'mood', op: 'gte', value: 1 } })).toBe('score.dimension');
    expect(p({ score: { dimension: 'fit', op: 'gte', value: 'ten' } })).toBe('score.value');
    expect(p({ score: { dimension: 'fit', op: 'gte', value: 1, label: 'Hot' } })).toBe('score');
    expect(p({ score: { label: 'Hot', modelId: 'not an id' } })).toBe('score.modelId');
    expect(p({ web: { match: { type: 'PageView' }, minCount: 1, days: 1 }, score: { label: 'Hot' } })).toBe('');
  });
});

// ── Web rules ──────────────────────────────────────────────────────────────────────────────────────

describe('web rules', () => {
  it('"visited a path prefix twice in 14 days" enters on refresh and exits after the window passes, with signals when watched', async () => {
    const prefix = `/p${tag()}/`;
    const both = await contact();          // one event by ContactId, one through its Visitor
    const once = await contact();          // only one visit
    const old = await contact();           // two visits, one outside the window
    const vid = await visitor(both.Id as string);
    await event({ path: `${prefix}a`, contactId: both.Id as string, at: at(-3 * D) });
    await event({ path: `${prefix}b`, visitorId: vid, at: at(-2 * D) });
    await event({ path: `${prefix}a`, contactId: once.Id as string, at: at(-1 * D) });
    await event({ path: `${prefix}a`, contactId: old.Id as string, at: at(-1 * D) });
    await event({ path: `${prefix}a`, contactId: old.Id as string, at: at(-20 * D) });

    const segId = await segment({ web: { match: { type: 'PageView', pathPrefix: prefix }, minCount: 2, days: 14 } });
    await automation([{ id: 't1', kind: 'segment.entered', segmentId: segId }]);
    expect((await segmentsWatchedByAutomations(o)).has(segId)).toBe(true);

    expect(await refreshSegment(mkt, segId, NOW)).toEqual({ entered: 1, exited: 0, total: 1 });
    const entered = await signalsFor(segId);
    expect(entered).toHaveLength(1);
    expect(entered[0]).toMatchObject({ kind: 'segment.entered', subject_id: both.Id, contact_id: both.Id, dedupe_key: `seg:${segId}:${both.Id}:${NOW.toISOString()}` });
    expect((entered[0]!.payload as Row).segmentId).toBe(segId);

    // A second refresh at the same moment changes nothing and emits nothing new.
    expect(await refreshSegment(mkt, segId, NOW)).toEqual({ entered: 0, exited: 0, total: 1 });
    expect(await signalsFor(segId)).toHaveLength(1);

    // 12 days later the older visit (3 days before NOW) has left the 14-day window.
    const later = at(12 * D);
    expect(await refreshSegment(mkt, segId, later)).toEqual({ entered: 0, exited: 1, total: 0 });
    const all = await signalsFor(segId);
    expect(all).toHaveLength(2);
    expect(all.find((s) => s.kind === 'segment.exited')).toMatchObject({ subject_id: both.Id, dedupe_key: `seg:${segId}:${both.Id}:${later.toISOString()}` });
  });

  it('bot events never count', async () => {
    const prefix = `/b${tag()}/`;
    const human = await contact();
    const botty = await contact();
    const vid = await visitor(botty.Id as string);
    await event({ path: `${prefix}x`, contactId: human.Id as string });
    await event({ path: `${prefix}x`, contactId: botty.Id as string, bot: true });
    await event({ path: `${prefix}y`, visitorId: vid, bot: true });
    await event({ path: `${prefix}z`, visitorId: vid, bot: true });
    expect(await ids(o, { web: { match: { type: 'PageView', pathPrefix: prefix }, minCount: 1, days: 30 } })).toEqual([human.Id]);
  });

  it('counts only events of the contact, by its own ContactId or its visitors, not other visitors', async () => {
    const prefix = `/v${tag()}/`;
    const a = await contact();
    const b = await contact();
    const anon = await visitor(null);
    const va = await visitor(a.Id as string);
    await event({ path: prefix, visitorId: va });
    await event({ path: prefix, visitorId: anon });
    await event({ path: prefix, visitorId: anon });
    const rule: SegmentRule = { web: { match: { type: 'PageView', pathPrefix: prefix }, minCount: 1, days: 30 } };
    expect(await ids(o, rule)).toEqual([a.Id]);
    expect(await ids(o, { all: [rule, { field: 'Id', op: 'eq', value: b.Id }] })).toEqual([]);
    // Future events (after the injected now) do not count either.
    const c = await contact();
    await event({ path: prefix, contactId: c.Id as string, at: at(2 * D) });
    expect(await ids(o, rule)).toEqual([a.Id]);
    expect(await ids(o, rule, at(3 * D))).toEqual([a.Id, c.Id].sort());
  });

  it('matches type, custom event name, formId and linkId as the writers store them', async () => {
    const t = tag();
    const formId = `frm_${t}`;
    const linkId = `tlk_${t}`;
    const filler = await contact();
    const viewer = await contact();
    const custom = await contact();
    await event({ type: 'FormSubmit', contactId: filler.Id as string, props: { formId, submissionId: `fsb_${t}` } });
    await event({ type: 'FormView', contactId: viewer.Id as string, props: { formId } });
    await event({ type: 'LinkClick', contactId: viewer.Id as string, props: { linkId } });
    await event({ type: 'Custom', name: `demo_${t}`, contactId: custom.Id as string });
    const web = (match: Row): SegmentRule => ({ web: { match: match as never, minCount: 1, days: 30 } });
    expect(await ids(o, web({ type: 'FormSubmit', formId }))).toEqual([filler.Id]);
    expect(await ids(o, web({ type: 'FormView', formId }))).toEqual([viewer.Id]);
    expect(await ids(o, web({ type: 'LinkClick', linkId }))).toEqual([viewer.Id]);
    expect(await ids(o, web({ type: 'LinkClick', linkId: `tlk_other${t}` }))).toEqual([]);
    expect(await ids(o, web({ type: 'Custom', name: `demo_${t}` }))).toEqual([custom.Id]);
    expect(await ids(o, web({ type: 'PageView', name: `demo_${t}` }))).toEqual([]);
  });

  it('keeps web values as bound values: injection strings and LIKE wildcards stay literal', async () => {
    const t = tag();
    const evil = `/x${t}' or 1=1; drop table "contact"; --`;
    const exact = await contact();
    const wild = await contact();
    await event({ path: `${evil}/page`, contactId: exact.Id as string });
    await event({ path: `/a${t}xb/page`, contactId: wild.Id as string });
    await event({ path: `/c${t}%d`, contactId: wild.Id as string });
    const rule = (match: Row): SegmentRule => ({ web: { match: match as never, minCount: 1, days: 30 } });

    const evilRule = rule({ type: 'PageView', pathPrefix: evil, name: `n'); delete from "web_event"; --` });
    const q = new PgDialect().sqlToQuery(compileSegment({ ...o, now: NOW }, evilRule));
    expect(q.sql).not.toContain('drop table');
    expect(q.sql).not.toContain('delete from');
    expect(q.params).toContain(`${evil.replace(/[%_\\]/g, '\\$&')}%`);
    expect(await ids(o, rule({ type: 'PageView', pathPrefix: evil }))).toEqual([exact.Id]);
    expect(await ids(o, evilRule)).toEqual([]);
    // `_` and `%` in a prefix match only themselves.
    expect(await ids(o, rule({ type: 'PageView', pathPrefix: `/a${t}_b` }))).toEqual([]);
    expect(await ids(o, rule({ type: 'PageView', pathPrefix: `/c${t}%` }))).toEqual([wild.Id]);
    expect(await ids(o, rule({ type: 'PageView', pathPrefix: `/c${t}` }))).toEqual([wild.Id]);
    expect((await rows<{ n: number }>(o.db, sql`select count(*)::int as n from "contact"`))[0]!.n).toBeGreaterThan(0);
  });

  it('is refused for a caller who cannot read web events', async () => {
    const contrib = (await addUser(w, 'Cora', 'Contributor')).ctx;
    const e = syncErr(() => compileSegment(contrib, { web: { match: { type: 'PageView' }, minCount: 1, days: 7 } }));
    expect(e.code).toBe('VALIDATION');
  });
});

// ── Score rules ────────────────────────────────────────────────────────────────────────────────────

describe('score rules', () => {
  it('compares the default model through the Contact columns and a named model through ContactScore, by dimension and label', async () => {
    const t = tag();
    const model = (await create(o, 'ScoringModel', { Name: `M ${t}`, Status: 'Active', Thresholds: [] }, { system: true })).Id as string;
    const hot = await contact({ Title: `T${t}` });
    const cold = await contact({ Title: `T${t}` });
    const none = await contact({ Title: `T${t}` });
    const setCols = (id: string, fit: number, eng: number, label: string) => o.db.execute(sql`update "contact" set ${sql.raw(`"${col('FitScore')}"`)} = ${fit},
      ${sql.raw(`"${col('EngagementScore')}"`)} = ${eng}, ${sql.raw(`"${col('ScoreLabel')}"`)} = ${label} where "id" = ${id}`);
    await setCols(hot.Id as string, 80, 30, 'Hot');
    await setCols(cold.Id as string, 10, 5, 'Cold');
    await ledger.append(o, 'ContactScore', [
      { ContactId: hot.Id, ModelId: model, Fit: 5, Engagement: 90, Label: `Warm${t}`, UpdatedAt: NOW.toISOString() },
      { ContactId: cold.Id, ModelId: model, Fit: 60, Engagement: 0, Label: 'Cold', UpdatedAt: NOW.toISOString() },
    ]);
    const within = (r: SegmentRule): SegmentRule => ({ all: [{ field: 'Title', op: 'eq', value: `T${t}` }, r] });

    expect(await ids(o, within({ score: { dimension: 'fit', op: 'gte', value: 50 } }))).toEqual([hot.Id]);
    // No score counts as zero, so "below" includes the unscored contact.
    expect(await ids(o, within({ score: { dimension: 'fit', op: 'lt', value: 50 } }))).toEqual([cold.Id, none.Id].sort());
    expect(await ids(o, within({ score: { dimension: 'engagement', op: 'gte', value: 30 } }))).toEqual([hot.Id]);
    expect(await ids(o, within({ score: { label: 'Hot' } }))).toEqual([hot.Id]);

    expect(await ids(o, within({ score: { modelId: model, dimension: 'fit', op: 'gte', value: 50 } }))).toEqual([cold.Id]);
    expect(await ids(o, within({ score: { modelId: model, dimension: 'engagement', op: 'gte', value: 50 } }))).toEqual([hot.Id]);
    expect(await ids(o, within({ score: { modelId: model, dimension: 'engagement', op: 'lt', value: 50 } }))).toEqual([cold.Id, none.Id].sort());
    expect(await ids(o, within({ score: { modelId: model, label: `Warm${t}` } }))).toEqual([hot.Id]);
    expect(await ids(o, within({ score: { modelId: model, label: `x' or '1'='1` } }))).toEqual([]);
  });
});

// ── Watched segments ───────────────────────────────────────────────────────────────────────────────

describe('entry and exit signals', () => {
  it('are emitted only for segments named by an Active automation trigger', async () => {
    const t = tag();
    const c = await contact({ Title: `W${t}` });
    const rules: SegmentRule = { field: 'Title', op: 'eq', value: `W${t}` };
    const unwatched = await segment(rules);
    const suppressOnly = await segment(rules);
    const paused = await segment(rules);
    const exitWatch = await segment(rules);

    const other = await segment({ field: 'Title', op: 'eq', value: `none${t}` });
    await automation([{ id: 't', kind: 'segment.entered', segmentId: other }], { suppressionSegmentId: suppressOnly });
    const p = await automation([{ id: 't', kind: 'segment.entered', segmentId: paused }]);
    await pauseAutomation(o, p.Id as string);
    await automation([{ id: 't', kind: 'segment.exited', segmentId: exitWatch }]);

    const watched = await segmentsWatchedByAutomations(o);
    expect(watched.has(other)).toBe(true);
    expect(watched.has(exitWatch)).toBe(true);
    expect(watched.has(unwatched)).toBe(false);
    expect(watched.has(suppressOnly)).toBe(false);
    expect(watched.has(paused)).toBe(false);

    for (const s of [unwatched, suppressOnly, paused, exitWatch]) expect((await refreshSegment(mkt, s, NOW)).entered).toBe(1);
    expect(await signalsFor(unwatched)).toEqual([]);
    expect(await signalsFor(suppressOnly)).toEqual([]);
    expect(await signalsFor(paused)).toEqual([]);
    expect(await signalsFor(exitWatch)).toMatchObject([{ kind: 'segment.entered', subject_id: c.Id }]);
  });
});
