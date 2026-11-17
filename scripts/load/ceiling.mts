/**
 * Load test at the ceiling (package 6.L). One command:
 *
 *   npx tsx scripts/load/ceiling.mts                      # local PGlite under .data-load/, scale LOAD_SCALE (default 0.1)
 *   LOAD_DATABASE_URL=... LOAD_SCALE=1 npx tsx scripts/load/ceiling.mts   # a schema-only Neon branch, full scale
 *
 * Seeds synthetic rows only (see seed.mts), then times the app's hot paths by calling the real service functions with
 * fake providers. Every statement is timed by the driver tap (db.mts); slow reads get `explain (analyze, buffers)`.
 * Writes timings, counts and masked plans as JSON to LOAD_OUT (default .data-load/results.json). No row content, person
 * data or connection string is ever printed or written.
 *
 * Against a server it refuses to run unless every contact row is synthetic (ids starting `ld_`), so it cannot run on a
 * branch that carries production data.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { sql } from 'drizzle-orm';
import '../../src/services';
import { migrate, rows, type Db } from '../../src/db/client';
import { applyPreset } from '../../src/domain/access';
import { bootstrap } from '../../src/domain/seed';
import { ensureCrmSetup } from '../../src/crm/grants';
import { ensureMarketingSetup, ensureP3Setup, brandKitRow, settingsRow } from '../../src/marketing/setup';
import { ensureAutomationSetup } from '../../src/automation/setup';
import { ensureP4Setup } from '../../src/marketing/sms-setup';
import { ensureP6Setup } from '../../src/ops/setup';
import { makeCtx, type Ctx } from '../../src/platform/context';
import { create, update } from '../../src/platform/records';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { previewSegment, refreshSegment, type SegmentRule } from '../../src/marketing/segments';
import { evaluate, type GateInput } from '../../src/marketing/gate';
import { createBroadcast, scheduleBroadcast, snapshotBroadcast, updateBroadcast, prepareSchedule } from '../../src/marketing/broadcast';
import { dispatchDue } from '../../src/marketing/dispatch';
import { timeline } from '../../src/crm/timeline';
import { webActivity } from '../../src/marketing/identity';
import { broadcastReport, campaignReport, recipientOutcomes } from '../../src/marketing/reports';
import { buildRollups, readRollups } from '../../src/marketing/rollups';
import { runRetentionBatches, previewRetention, RETENTION_BATCH } from '../../src/ops/retention';
import { PERSON_HANDLERS, countRows, findBatch } from '../../src/ops/person-data';
import { openRequest } from '../../src/ops/privacy';
import { readyEmail, setEnv } from '../../tests/acceptance/kit';
import { openLoadDb, type Tap } from './db.mts';
import { seed, sizes, type SeedIds } from './seed.mts';

const NOW = new Date('2026-11-12T15:00:00Z');
const SYS = { system: true } as const;
const scale = Number(process.env.LOAD_SCALE ?? 0.1);
const dataDir = resolve(process.env.LOAD_DIR ?? '.data-load/db');
const out = resolve(process.env.LOAD_OUT ?? '.data-load/results.json');
const only = process.env.LOAD_ONLY ? new Set(process.env.LOAD_ONLY.split(',')) : null;
const log = (s: string) => console.error(`[load ${((Date.now() - started) / 1000).toFixed(0)}s] ${s}`);
const started = Date.now();

interface ScenarioResult { name: string; ms: number; note?: string; counts?: Record<string, unknown> }
const results: ScenarioResult[] = [];
let tap: Tap;

async function scenario<T>(name: string, fn: () => Promise<T>, counts?: (r: T) => Record<string, unknown>): Promise<T | undefined> {
  if (only && !only.has(name.split('.')[0]!)) return undefined;
  tap.scenario = name;
  const t0 = performance.now();
  try {
    const r = await fn();
    const ms = Math.round(performance.now() - t0);
    results.push({ name, ms, counts: counts?.(r) });
    log(`${name}: ${ms} ms`);
    return r;
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    results.push({ name, ms, note: `failed: ${e instanceof Error ? `${(e as { code?: string }).code ?? ''} ${e.message}`.slice(0, 200) : 'error'}` });
    log(`${name}: FAILED after ${ms} ms`);
    return undefined;
  } finally {
    tap.scenario = 'between';
  }
}

async function main() {
  const z = sizes(scale);
  const opened = await openLoadDb(dataDir);
  tap = opened.tap;
  const { handle } = opened;
  const db: Db = handle.db;
  log(`database: ${opened.kind}, scale ${scale}`);

  // ── Schema and first-run setup ──────────────────────────────────────────────────────────────────────────────────
  const hasSchema = !!(await rows<{ t: string | null }>(db, sql`select to_regclass('"contact"')::text as t`))[0]?.t;
  if (opened.kind === 'postgres') {
    if (!hasSchema) throw new Error('The target database has no schema. Use a schema-only branch of production.');
    const [{ n }] = (await rows<{ n: number }>(db, sql`select count(*)::int as n from "contact" where "id" not like 'ld\\_%'`)) as [{ n: number }];
    if (n > 0) throw new Error('The target database holds contact rows that are not synthetic. Use a schema-only branch; nothing was written.');
  } else {
    await migrate(handle);
  }
  await bootstrap(db, { firstName: 'Load', email: 'load-owner@example.test' });
  await ensureCrmSetup(db); await ensureMarketingSetup(db); await ensureP3Setup(db); await ensureAutomationSetup(db); await ensureP4Setup(db); await ensureP6Setup(db);
  const [owner] = await rows<{ id: string }>(db, sql`select "id" from "app_user" where lower("email") = 'load-owner@example.test'`);
  const { loadActor } = await import('../../src/domain/access');
  const actor = await loadActor(db, { email: 'load-owner@example.test' });
  if (!actor || !owner) throw new Error('no load owner');
  void applyPreset;
  const ctx: Ctx = { ...makeCtx(db, actor, 'Screen'), now: NOW };
  setEnv();

  // ── Fixtures made through services (settings, domain, email, campaign, list, 10 sent broadcasts) ──────────────────
  const seeded = (await rows(db, sql`select 1 from "contact" where "id" = 'ld_con1'`)).length > 0;
  let ids: SeedIds;
  const idsFile = resolve(dirname(out), 'ids.json');
  if (seeded) {
    ids = JSON.parse((await import('node:fs')).readFileSync(idsFile, 'utf8')) as SeedIds;
    log('reusing seeded database');
  } else {
    const s = await settingsRow(ctx);
    await update(ctx, 'MarketingSettings', s.Id as string, { QuietStartMinute: 0, QuietEndMinute: 0 }, SYS);
    await update(ctx, 'BrandKit', (await brandKitRow(ctx)).Id as string, { PostalAddress: '1 Load Way, Austin, TX 78701' }, SYS);
    const domainId = (await create(ctx, 'SendingDomain', { Name: 'mail.load.example.test', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS)).Id as string;
    const typeId = (await create(ctx, 'SubscriptionType', { Name: 'Load news', PublicLabel: 'News', DefaultState: 'Subscribed', SortOrder: -1 }, SYS)).Id as string;
    const { emailId, versionId } = await readyEmail(ctx, typeId);
    const campaignId = (await create(ctx, 'Campaign', { Name: 'Load campaign', Status: 'Active' }, SYS)).Id as string;
    const listId = (await create(ctx, 'List', { Name: 'Load list', Kind: 'Static' }, SYS)).Id as string;
    const broadcastIds: string[] = [];
    for (let k = 1; k <= z.broadcasts; k++) {
      const b = await createBroadcast(ctx, { name: `Load broadcast ${k}`, emailId, listId, campaignId });
      await db.execute(sql`update "broadcast" set "status" = 'Sent', "email_version_id" = ${versionId},
        "scheduled_at" = ${new Date(NOW.getTime() - (28 - 3 * (k - 1)) * 86_400_000).toISOString()}::timestamptz where "id" = ${b.Id as string}`);
      broadcastIds.push(b.Id as string);
    }
    ids = { emailId, versionId, domainId, typeId, campaignId, broadcastIds, listId };
    mkdirSync(dirname(idsFile), { recursive: true });
    writeFileSync(idsFile, JSON.stringify(ids));
    tap.scenario = 'seed';
    const took = await seed(db, NOW, z, ids, log, Number(process.env.LOAD_CHUNK ?? 50_000));
    results.push({ name: 'seed', ms: Object.values(took).reduce((a, b) => a + b, 0) * 1000, counts: took });
    const t = performance.now();
    await db.execute(sql`analyze`);
    results.push({ name: 'seed.analyze', ms: Math.round(performance.now() - t) });
  }
  if (process.env.LOAD_APPLY_INDEXES) {
    // The hand-written index migrations (all `if not exists`), applied to a seeded database for an after-index comparison
    // run (LOAD_ONLY): 6.L rollups and send address; the Phase 8 close-out's indexes and send auto-analyze thresholds.
    const { sql0160P61IndexRollups } = await import('../../src/db/migrations/0160_p6_1_index_rollups');
    const { sql0160P62IndexSendAddress } = await import('../../src/db/migrations/0160_p6_2_index_send_address');
    const { sql0180P83IndexSendContactQueued } = await import('../../src/db/migrations/0180_p8_3_index_send_contact_queued');
    const { sql0180P84IndexFormSubmissionPerson } = await import('../../src/db/migrations/0180_p8_4_index_form_submission_person');
    const { sql0180P85SendAutoanalyze } = await import('../../src/db/migrations/0180_p8_5_send_autoanalyze');
    const { sql0180P86IndexSendMailbox } = await import('../../src/db/migrations/0180_p8_6_index_send_mailbox');
    const t = performance.now();
    for (const s of [sql0160P61IndexRollups, sql0160P62IndexSendAddress, sql0180P83IndexSendContactQueued, sql0180P84IndexFormSubmissionPerson,
      sql0180P85SendAutoanalyze, sql0180P86IndexSendMailbox]) await handle.exec(s);
    await db.execute(sql`analyze "send"`);
    await db.execute(sql`analyze "form_submission"`);
    results.push({ name: 'indexes.apply', ms: Math.round(performance.now() - t) });
  }
  if (seeded && process.env.LOAD_RESET_LIVE) {
    // A rerun on a reused database: remove the Sends that earlier runs' live broadcast wrote (the fake provider records no
    // message events), so the gate, snapshot and dispatch scenarios start from the seeded state. Seeded rows (`ld_`) stay.
    const t = performance.now();
    await db.execute(sql`delete from "send" where "id" not like 'ld\\_%'`);
    await db.execute(sql`analyze "send"`);
    results.push({ name: 'reset.live', ms: Math.round(performance.now() - t) });
  }
  const counts = Object.fromEntries(await Promise.all(['contact', 'send', 'message_event', 'web_event', 'visitor', 'automation_run', 'automation_step_log', 'list_member']
    .map(async (t) => [t, (await rows<{ n: number }>(db, sql.raw(`select count(*)::int as n from "${t}" where "id" like 'ld\\_%'`)))[0]!.n] as const)));
  log(`seeded counts ${JSON.stringify(counts)}`);

  // ── Segments ────────────────────────────────────────────────────────────────────────────────────────────────────
  const rules: Record<string, SegmentRule> = {
    field: { field: 'LifecycleStage', op: 'eq', value: 'Lead' } as SegmentRule,
    engagement: { all: [{ field: 'LifecycleStage', op: 'in', value: ['Lead', 'Qualified'] }, { engagement: { kind: 'opened', days: 30 } }] } as SegmentRule,
    account: { all: [{ field: 'Account.Industry', op: 'eq', value: 'Software' }, { engagement: { kind: 'clicked', days: 30 } }] } as SegmentRule,
    web: { web: { match: { type: 'PageView', pathPrefix: '/pricing' }, minCount: 2, days: 30 } } as SegmentRule,
  };
  for (const [k, r] of Object.entries(rules)) {
    await scenario(`segment.preview.${k}`, () => previewSegment(ctx, { rules: r, sample: 10 }), (x) => ({ matched: x.count }));
  }
  // The web rule rewritten as one set-based semi-join (proposal in load-test.md; the service is unchanged).
  const since30 = new Date(NOW.getTime() - 30 * 86_400_000).toISOString();
  const webConds = sql`not coalesce(e."is_bot", false) and e."type" = 'PageView' and e."path" like '/pricing%'
    and e."occurred_at" >= ${since30}::timestamptz and e."occurred_at" <= ${NOW.toISOString()}::timestamptz`;
  await scenario('segment.proposed.web', async () => (await rows<{ n: number }>(db, sql`select count(*)::int as n from "contact" where not "is_deleted" and "id" in (
      select x."cid" from (
        select e."contact_id" as "cid", e."id" from "web_event" e where e."contact_id" is not null and ${webConds}
        union
        select v."contact_id", e."id" from "web_event" e join "visitor" v on v."visitor_id" = e."visitor_id" where v."contact_id" is not null and ${webConds}
      ) x group by x."cid" having count(*) >= 2)`))[0]!.n, (n) => ({ matched: n }));
  const seg = await create(ctx, 'Segment', { Name: `Load segment ${Date.now()}`, Rules: rules.engagement }, SYS);
  await scenario('segment.refresh.engagement', () => refreshSegment(ctx, seg.Id as string, NOW), (x) => x);
  if (process.env.LOAD_WEB_REFRESH) {
    const segWeb = await create(ctx, 'Segment', { Name: `Load web segment ${Date.now()}`, Rules: rules.web }, SYS);
    await scenario('segment.refresh.web', () => refreshSegment(ctx, segWeb.Id as string, NOW), (x) => x);
  }

  // ── Gate, broadcast snapshot, dispatch claim ────────────────────────────────────────────────────────────────────
  if (!only || ['gate', 'broadcast', 'dispatch'].some((g) => only.has(g))) {
  // A new email: every seeded send used ids.emailId, and the no-repeat rule would block all of them.
  const live = await readyEmail(ctx, ids.typeId);
  const b = await createBroadcast(ctx, { name: `Load broadcast live ${Date.now()}`, emailId: live.emailId, listId: ids.listId, campaignId: ids.campaignId });
  const bid = b.Id as string;
  const inputs: GateInput[] = Array.from({ length: 500 }, (_, i) => ({ source: { broadcastId: bid }, contactId: `ld_con${i + 1}`, address: `ld${i + 1}@example.test`, channel: 'Ses', now: NOW }));
  await scenario('gate.evaluate.500', () => evaluate(ctx, inputs), (ds) => {
    const by: Record<string, number> = {};
    for (const d of ds) by[d.outcome] = (by[d.outcome] ?? 0) + 1;
    return by;
  });
  await updateBroadcast(ctx, bid, { scheduledAt: NOW.toISOString() });
  await scenario('broadcast.prepareSchedule', () => prepareSchedule(ctx, bid), (x) => ({ audience: x.audience }));
  await scheduleBroadcast(ctx, bid);
  await scenario('broadcast.snapshot', () => snapshotBroadcast(ctx, bid, NOW), (x) => x);
  const fake = fakeProvider();
  setEmailChannel(fake);
  await scenario('dispatch.round.5000', () => dispatchDue(ctx, { now: NOW, limit: 5000 }), (x) => x);
  fake.reset();
  await scenario('dispatch.round.5000.second', () => dispatchDue(ctx, { now: new Date(NOW.getTime() + 60_000), limit: 5000 }), (x) => x);
  fake.reset();
  setEmailChannel(null);
  }

  // ── Contact timeline and web activity for the heavy contact ─────────────────────────────────────────────────────
  await scenario('timeline.heavy', () => timeline(ctx, { type: 'Contact', id: 'ld_con1', limit: 50 }), (x) => ({ items: x.items.length }));
  await scenario('timeline.heavy.webActivity', () => webActivity(ctx, 'ld_con1', { limit: 50 }), (x) => ({ items: x.length }));
  // The contact-or-visitor condition with the visitor ids as an array (proposal in load-test.md; services unchanged): an
  // array lets the planner OR two index scans instead of filtering every web event against a hashed subquery.
  const ofContactArray = sql`(e."contact_id" = 'ld_con1' or e."visitor_id" = any(array(select "visitor_id" from "visitor" where "contact_id" = 'ld_con1')))`;
  await scenario('timeline.proposed.webActivity', async () => (await rows(db, sql`select e."id", e."occurred_at" from "web_event" e
    where not coalesce(e."is_bot", false) and ${ofContactArray} order by e."occurred_at" desc, e."id" collate "C" desc limit 51`)).length, (n) => ({ items: n }));
  await scenario('timeline.proposed.eraseCount', async () => Number((await rows<{ n: number }>(db, sql`select count(*)::int as n from "web_event" e where ${ofContactArray}`))[0]!.n),
    (n) => ({ rows: n }));
  await scenario('timeline.heavy.recipientOutcomes', () => recipientOutcomes(ctx, { contactId: 'ld_con1', limit: 100 }), (x) => ({ items: x.length }));

  // ── Reports ─────────────────────────────────────────────────────────────────────────────────────────────────────
  await scenario('report.broadcast', () => broadcastReport(ctx, ids.broadcastIds[0]!), () => ({}));
  await scenario('report.campaign', () => campaignReport(ctx, ids.campaignId), (x) => ({ broadcasts: x.broadcasts.length }));
  await scenario('report.recipientOutcomes.broadcast', () => recipientOutcomes(ctx, { broadcastId: ids.broadcastIds[0]!, limit: 100 }), (x) => ({ items: x.length }));
  await scenario('report.recipientOutcomes.broadcast.blocked', () => recipientOutcomes(ctx, { broadcastId: ids.broadcastIds[0]!, status: 'Blocked', limit: 100 }), (x) => ({ items: x.length }));

  // ── Rollups: one day, the 3-day default, a 30-day backfill; then the readers at 30 and 365 days ─────────────────
  const dayStart = new Date(`${NOW.toISOString().slice(0, 10)}T00:00:00Z`);
  await scenario('rollups.build.oneDay', () => buildRollups(ctx, dayStart), (x) => x);
  await scenario('rollups.build.default3Days', () => buildRollups(ctx), (x) => x);
  await scenario('rollups.build.backfill30Days', () => buildRollups(ctx, new Date(NOW.getTime() - 30 * 86_400_000)), (x) => x);
  const from = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString().slice(0, 10);
  for (const d of [30, 365]) {
    await scenario(`report.rollups.byCampaign.${d}d`, () => readRollups(ctx, { from: from(d), to: NOW.toISOString(), by: 'campaign' }), (x) => ({ rows: x.length }));
    await scenario(`report.rollups.byDay.${d}d`, () => readRollups(ctx, { from: from(d), to: NOW.toISOString(), by: 'day' }), (x) => ({ rows: x.length }));
  }

  // ── Erase: the find and count queries of every person-data handler, for the heavy contact ───────────────────────
  const keys = { contactId: 'ld_con1', emails: ['ld1@example.test'], phones: ['+15125550100', '5125550100'], names: ['Load Person1', 'Load', 'Person1'] };
  for (const h of PERSON_HANDLERS) {
    if (h.mode === 'none') continue;
    await scenario(`erase.count.${h.object}`, () => countRows(h, ctx, keys), (n) => ({ rows: n }));
    await scenario(`erase.find.${h.object}`, () => findBatch(h, ctx, keys, 500), (x) => ({ rows: x.length }));
  }
  await scenario('erase.openRequest.preview', () => openRequest(ctx, { kind: 'Erase', contactId: 'ld_con1' }), (x) => ({ objects: Object.keys(x.preview).length }));

  // ── Retention: WebEvent at 365 days (the oldest month of 13 goes); one batch explained, then the whole backlog ───
  await scenario('retention.setup', async () => {
    const [p] = await rows<{ id: string }>(db, sql`select "id" from "retention_policy" where "target" = 'WebEvent' and not "is_deleted"`);
    await update(ctx, 'RetentionPolicy', p!.id, { Days: 365, Enabled: true }, SYS);
    return p!.id;
  });
  await scenario('retention.preview.WebEvent', () => previewRetention(ctx, 'WebEvent'), (x) => ({ wouldRemove: x.wouldRemove }));
  await scenario('retention.explain.batch', async () => {
    const cutoff = new Date(NOW.getTime() - 365 * 86_400_000).toISOString();
    let plan = '';
    try {
      await db.transaction(async (t) => {
        await t.execute(sql`set local ops.erasure = 'on'`);
        const r = await rows<Record<string, unknown>>(t as unknown as Db, sql`explain (analyze, buffers, format text) delete from "web_event" where "id" in (
          select "id" from "web_event" where "created_date" < ${cutoff}::timestamptz order by "created_date" limit ${RETENTION_BATCH}) returning "id"`);
        plan = r.map((x) => String(Object.values(x)[0])).join('\n');
        throw new Error('rollback');
      });
    } catch { /* rolled back on purpose */ }
    retentionPlan = plan.replace(/'(?:[^']|'')*'/g, "'?'");
    return plan.length;
  });
  const batchMs: number[] = [];
  let last = performance.now();
  await scenario('retention.backlog.WebEvent', () => runRetentionBatches(ctx, NOW, {
    onBatch: () => { const t = performance.now(); batchMs.push(Math.round(t - last)); last = t; },
  }), (x) => ({ removed: x.reduce((a, r) => a + r.removed, 0), batches: x.reduce((a, r) => a + r.batches, 0) }));
  if (batchMs.length) results.push({ name: 'retention.batchMs', ms: batchMs.length ? Math.round(batchMs.reduce((a, b) => a + b, 0) / batchMs.length) : 0,
    counts: { batches: batchMs.length, min: Math.min(...batchMs), max: Math.max(...batchMs) } });
  await scenario('retention.dailyRerun.WebEvent', () => runRetentionBatches(ctx, new Date(NOW.getTime() + 86_400_000)), (x) => ({ removed: x.reduce((a, r) => a + r.removed, 0) }));

  // ── Output ──────────────────────────────────────────────────────────────────────────────────────────────────────
  const statements = [...tap.stats.values()].filter((s) => s.scenario !== 'setup' && s.scenario !== 'between' && s.scenario !== 'seed')
    .sort((a, b) => b.maxMs - a.maxMs).slice(0, 60)
    .map((s) => ({ scenario: s.scenario, calls: s.calls, totalMs: Math.round(s.totalMs), maxMs: Math.round(s.maxMs), text: s.text.slice(0, 400), plan: s.plan }));
  // Per scenario: time spent in SQL, statement count, and the statements with the most total time.
  const byScenario = results.map((x) => {
    const st = tap.of(x.name);
    return { name: x.name, ms: x.ms, sqlMs: Math.round(st.reduce((a, s) => a + s.totalMs, 0)), statements: st.reduce((a, s) => a + s.calls, 0),
      top: st.slice(0, 6).map((s) => ({ calls: s.calls, totalMs: Math.round(s.totalMs), maxMs: Math.round(s.maxMs), text: s.text.slice(0, 160) })) };
  });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify({ kind: opened.kind, scale, sizes: z, counts, results, retentionPlan, statements, byScenario }, null, 1));
  log(`wrote ${out}`);
  await handle.close();
}
let retentionPlan = '';

main().catch((e) => { console.error(`[load] failed: ${e instanceof Error ? e.message.slice(0, 300) : 'error'}`); process.exit(1); });
