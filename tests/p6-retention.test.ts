/** Package 6.RT: retention policies and the batched retention job. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { floorFor, previewRetention, RETENTION_BATCH, runRetention, runRetentionBatches } from '../src/ops/retention';
import { RETENTION_TARGETS } from '../src/ops/p6-objects';
import type { Ctx } from '../src/platform/context';
import { listSchedules, tick, unschedule } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const DAY = 86_400_000;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
const rejects = (p: Promise<unknown>) => p.then(() => 'OK', () => 'REJECTED');

let w: World;
beforeAll(async () => { w = await world(); }, 60_000);

const NOW = () => w.owner.now;
const ago = (days: number, from = NOW()) => new Date(from.getTime() - days * DAY);
const at = (d: Date): Ctx => ({ ...w.owner, now: d });
const n = { i: 0 };
const uniq = (p: string) => `${p}-${++n.i}`;
const count = async (table: string, where = sql`true`) =>
  Number((await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as n from ${sql.raw(`"${table}"`)} where ${where}`))[0]!.n);
const policyRow = async (target: string) => {
  const r = await rows<{ id: string; last_run_at: string | Date | null; last_removed: number | null; days: number }>(w.handle.db,
    sql`select "id", "last_run_at", "last_removed", "days" from "retention_policy" where "target" = ${target} and not "is_deleted"`);
  return r[0]!;
};
const setPolicy = async (target: string, patch: { Enabled?: boolean; Days?: number }) =>
  update(w.owner, 'RetentionPolicy', (await policyRow(target)).id, patch);
const disableAll = async () => {
  for (const t of RETENTION_TARGETS) await setPolicy(t, { Enabled: false });
};

const webEvents = async (num: number, created: Date) => {
  const tag = uniq('wev');
  const rs = Array.from({ length: num }, (_, i) => ({
    Type: 'PageView', Name: 'PageView', Source: 'Script', EventKey: `${tag}-${i}`, VisitorId: 'v'.repeat(22),
    OccurredAt: created.toISOString(), ReceivedAt: created.toISOString(), Path: '/pricing',
  }));
  await ledger.append(at(created), 'WebEvent', rs);
  return tag;
};

beforeEach(async () => { await disableAll(); });

describe('policies', () => {
  it('a disabled policy removes nothing', async () => {
    const tag = await webEvents(10, ago(800));
    const before = await count('web_event', sql`"event_key" like ${tag + '%'}`);
    const res = await runRetention(w.owner, NOW());
    expect(res).toEqual([]);
    expect(await count('web_event', sql`"event_key" like ${tag + '%'}`)).toBe(before);
    expect(before).toBe(10);
    // Clean up for the batch tests.
    await setPolicy('WebEvent', { Enabled: true, Days: 395 });
    await runRetention(w.owner, NOW());
    expect(await count('web_event', sql`"event_key" like ${tag + '%'}`)).toBe(0);
  });

  it('deletes only rows older than Days, in batches of 5,000, all committed; preview matches; LastRunAt and LastRemoved set; second run removes nothing', async () => {
    expect(RETENTION_BATCH).toBe(5000);
    const now = new Date(NOW().getTime() + 1 * DAY);
    const old = await webEvents(12_000, ago(400, now));
    const young = await webEvents(5, ago(100, now));
    await setPolicy('WebEvent', { Enabled: true, Days: 395 });

    const p = await previewRetention(at(now), 'WebEvent');
    expect(p.wouldRemove).toBe(12_000);
    expect(new Date(p.oldest!).toISOString()).toBe(ago(400, now).toISOString());

    const batches: number[] = [];
    const res = await runRetentionBatches(at(now), now, { onBatch: (target, removed) => { if (target === 'WebEvent') batches.push(removed); } });
    expect(batches).toEqual([5000, 5000, 2000]);
    expect(res).toEqual([{ target: 'WebEvent', removed: 12_000, batches: 3 }]);
    // Committed: visible from a fresh read outside any transaction.
    expect(await count('web_event', sql`"event_key" like ${old + '%'}`)).toBe(0);
    expect(await count('web_event', sql`"event_key" like ${young + '%'}`)).toBe(5);

    const pol = await policyRow('WebEvent');
    expect(new Date(pol.last_run_at!).toISOString()).toBe(now.toISOString());
    expect(pol.last_removed).toBe(12_000);

    expect(await runRetention(at(now), now)).toEqual([{ target: 'WebEvent', removed: 0 }]);
    expect((await policyRow('WebEvent')).last_removed).toBe(0);
    expect((await previewRetention(at(now), 'WebEvent')).wouldRemove).toBe(0);
  }, 120_000);

  it('each batch is its own transaction: a failure after two batches keeps the first 10,000 removed', async () => {
    const now = new Date(NOW().getTime() + 2 * DAY);
    const old = await webEvents(12_000, ago(400, now));
    await setPolicy('WebEvent', { Enabled: true, Days: 395 });
    let seen = 0;
    const r = await rejects(runRetentionBatches(at(now), now, { onBatch: () => { if (++seen === 2) throw new Error('stop'); } }));
    expect(r).toBe('REJECTED');
    expect(await count('web_event', sql`"event_key" like ${old + '%'}`)).toBe(2000);
    expect(await runRetention(at(now), now)).toEqual([{ target: 'WebEvent', removed: 2000 }]);
  }, 120_000);

  it('preview count equals removed count', async () => {
    const now = new Date(NOW().getTime() + 3 * DAY);
    await webEvents(37, ago(500, now));
    await webEvents(4, ago(10, now));
    await setPolicy('WebEvent', { Enabled: true, Days: 395 });
    const p = await previewRetention(at(now), 'WebEvent');
    const [res] = await runRetention(at(now), now);
    expect(p.wouldRemove).toBe(37);
    expect(res).toEqual({ target: 'WebEvent', removed: p.wouldRemove });
  });

  it('Days below 30 behaves as 30', async () => {
    const now = NOW();
    const run = uniq('aur');
    const mk = (days: number, i: number) => ({ RunId: run, AutomationId: 'aut_x', StepId: 's1', VersionNumber: 1, Outcome: 'Done', OccurredAt: ago(days, now).toISOString(), StepKey: `${run}:${i}` });
    await ledger.append(at(ago(20, now)), 'AutomationStepLog', [mk(20, 1)]);
    await ledger.append(at(ago(40, now)), 'AutomationStepLog', [mk(40, 2)]);
    await w.handle.db.execute(sql`update "retention_policy" set "days" = 10, "enabled" = true where "target" = 'AutomationStepLog'`);
    expect((await previewRetention(at(now), 'AutomationStepLog')).wouldRemove).toBe(1);
    expect(await runRetention(at(now), now)).toEqual([{ target: 'AutomationStepLog', removed: 1 }]);
    expect(await count('automation_step_log', sql`"run_id" = ${run}`)).toBe(1);
    expect(await count('automation_step_log', sql`"step_key" = ${run + ':1'}`)).toBe(1);
  });

  it('needs ops.configure', async () => {
    const { ctx } = await addUser(w, 'Rita', 'Contributor');
    expect(await code(previewRetention(ctx, 'WebEvent'))).toBe('PERMISSION_DENIED');
    expect(await code(runRetention(ctx))).toBe('PERMISSION_DENIED');
  });
});

describe('what retention never removes', () => {
  it('Send rows still queued, sending or awaiting dispatch are kept; terminal ones go', async () => {
    const now = NOW();
    const created = ago(1200, now);
    const tag = uniq('snd');
    const send = (status: string, extra: Record<string, unknown> = {}) => ({
      ContactId: 'con_x', ToAddress: 'someone@example.com', Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: status,
      DedupeKey: `${tag}:${status}:${String(extra.BlockReason ?? '')}`, ...extra,
    });
    await ledger.append(at(created), 'Send', [
      send('Queued'), send('Sending'), send('Blocked', { BlockReason: 'awaiting_confirmation_text' }), send('Blocked', { BlockReason: 'doi_pending' }),
      send('Sent'), send('Failed'), send('Cancelled'), send('Unknown'), send('Blocked', { BlockReason: 'suppressed_manual' }),
    ]);
    await setPolicy('Send', { Enabled: true, Days: 1095 });
    expect((await previewRetention(at(now), 'Send')).wouldRemove).toBe(5);
    expect(await runRetention(at(now), now)).toEqual([{ target: 'Send', removed: 5 }]);
    const left = await rows<{ status: string; block_reason: string | null }>(w.handle.db,
      sql`select "status", "block_reason" from "send" where "dedupe_key" like ${tag + '%'} order by "status", "block_reason"`);
    expect(left).toEqual([
      { status: 'Blocked', block_reason: 'awaiting_confirmation_text' }, { status: 'Blocked', block_reason: 'doi_pending' },
      { status: 'Queued', block_reason: null }, { status: 'Sending', block_reason: null },
    ]);
  });

  it('AutomationSignal: only processed signals go', async () => {
    const now = NOW();
    const tag = uniq('sig');
    const sig = (status: string) => ({ Kind: 'record.created', SubjectType: 'Contact', SubjectId: 'con_x', Status: status,
      OccurredAt: ago(200, now).toISOString(), ProcessedAt: status === 'Pending' ? null : ago(200, now).toISOString(), DedupeKey: `${tag}:${status}` });
    await ledger.append(at(ago(200, now)), 'AutomationSignal', [sig('Pending'), sig('Matched'), sig('Ignored')]);
    await setPolicy('AutomationSignal', { Enabled: true, Days: 90 });
    expect(await runRetention(at(now), now)).toEqual([{ target: 'AutomationSignal', removed: 2 }]);
    expect((await rows<{ status: string }>(w.handle.db, sql`select "status" from "automation_signal" where "dedupe_key" like ${tag + '%'}`)).map((r) => r.status)).toEqual(['Pending']);
  });

  it('WebSession: sessions go, visitors stay', async () => {
    const now = NOW();
    const vis = uniq('v').padEnd(22, 'x');
    const old = ago(500, now);
    await ledger.append(at(old), 'Visitor', [{ VisitorId: vis, FirstSeenAt: old.toISOString() }]);
    await ledger.append(at(old), 'WebSession', [{ SessionId: uniq('s'), VisitorId: vis, StartedAt: old.toISOString(), LastAt: old.toISOString() }]);
    await setPolicy('WebSession', { Enabled: true, Days: 395 });
    const [res] = await runRetention(at(now), now);
    expect(res!.removed).toBeGreaterThanOrEqual(1);
    expect(await count('web_session', sql`"visitor_id" = ${vis}`)).toBe(0);
    expect(await count('visitor', sql`"visitor_id" = ${vis}`)).toBe(1);
  });

  it('suppression, consent and audit rows are untouched even with every policy at its floor; a forbidden target is refused', async () => {
    const old = ago(2000);
    const email = `${uniq('kept')}@example.com`;
    await ledger.append(at(old), 'Suppression', [{ EmailAddress: email, Reason: 'Manual' }]);
    await ledger.append(at(old), 'ConsentEvent', [{ EmailAddress: email, Action: 'OptOut', Source: 'Manual', Wording: 'Asked by phone.', OccurredAt: old.toISOString() }]);
    await ledger.append(at(old), 'NumberSuppression', [{ Phone: '+15125550100', Reason: 'Manual' }]);
    await ledger.append(at(old), 'TextConsentEvent', [{ Phone: '+15125550100', Action: 'OptOut', Source: 'Manual', Wording: 'STOP', OccurredAt: old.toISOString() }]);
    const tables = ['suppression', 'number_suppression', 'consent_event', 'text_consent_event'];
    const before = await Promise.all(tables.map((t) => count(t)));
    const auditBefore = await count('audit_event');
    for (const t of RETENTION_TARGETS) await setPolicy(t, { Enabled: true, Days: floorFor(t) });
    const auditAfterSetup = await count('audit_event');
    await runRetention(w.owner, NOW());
    expect(await Promise.all(tables.map((t) => count(t)))).toEqual(before);
    // The run adds audit events (policy bookkeeping) but never removes one.
    expect(await count('audit_event')).toBeGreaterThanOrEqual(auditAfterSetup);
    expect(auditAfterSetup).toBeGreaterThan(auditBefore);

    for (const t of ['Suppression', 'NumberSuppression', 'ConsentEvent', 'TextConsentEvent', 'AuditEvent']) {
      expect(await code(previewRetention(w.owner, t)), t).toBe('UNSUPPORTED');
    }
    expect(await code(previewRetention(w.owner, 'Contact'))).toBe('VALIDATION');
    // A policy row pointed at a forbidden table (bypassing the picklist) stops the run.
    await w.handle.db.execute(sql`update "retention_policy" set "target" = 'Suppression' where "target" = 'InboundText'`);
    try {
      expect(await code(runRetention(w.owner, NOW()))).toBe('UNSUPPORTED');
    } finally {
      await w.handle.db.execute(sql`update "retention_policy" set "target" = 'InboundText' where "target" = 'Suppression'`);
    }
    expect(await Promise.all(tables.map((t) => count(t)))).toEqual(before);
  });
});

describe('duplicate protection holds after a run', () => {
  it('a replayed MessageEvent and a replayed AutomationSignal inside the window are still rejected', async () => {
    const now = NOW();
    const pid = uniq('0100018c5f6e7d8a-1b2c3d4e-5f60-7182-93a4-b5c6d7e8f9a0-000000');
    const ev = { SendId: 'snd_x', Type: 'Delivered', Source: 'Ses', ProviderEventId: pid, OccurredAt: ago(10, now).toISOString() };
    await ledger.append(at(ago(10, now)), 'MessageEvent', [ev]);
    await ledger.append(at(ago(900, now)), 'MessageEvent', [{ ...ev, ProviderEventId: `${pid}-old`, OccurredAt: ago(900, now).toISOString() }]);
    const key = uniq('sig-dedupe');
    const sig = { Kind: 'record.created', SubjectType: 'Contact', SubjectId: 'con_x', Status: 'Matched', OccurredAt: ago(5, now).toISOString(),
      ProcessedAt: ago(5, now).toISOString(), DedupeKey: key };
    await ledger.append(at(ago(5, now)), 'AutomationSignal', [sig]);
    await setPolicy('MessageEvent', { Enabled: true, Days: 760 });
    await setPolicy('AutomationSignal', { Enabled: true, Days: 90 });
    await runRetention(at(now), now);
    expect(await count('message_event', sql`"provider_event_id" = ${pid + '-old'}`)).toBe(0);

    // MessageEvent is append-only, so the provider path appends and relies on the unique index (ledger.upsert refuses it).
    expect(await rejects(ledger.append(at(now), 'MessageEvent', [ev]))).toBe('REJECTED');
    expect(await count('message_event', sql`"provider_event_id" = ${pid}`)).toBe(1);
    expect(await ledger.upsert(at(now), 'AutomationSignal', [sig], ['DedupeKey'], [])).toEqual([]);
    expect(await count('automation_signal', sql`"dedupe_key" = ${key}`)).toBe(1);
  });
});

describe('job', () => {
  it('registers p6.retention on a daily schedule and runs it through the queue, one batch per transaction', async () => {
    expect(listSchedules()).toContain('p6.retention');
    for (const name of listSchedules()) if (name !== 'p6.retention') unschedule(name);
    const now = new Date(NOW().getTime() + 10 * DAY);
    const old = await webEvents(7_000, ago(400, now));
    await setPolicy('WebEvent', { Enabled: true, Days: 395 });
    const r = await tick(w.handle.db, { now });
    expect(r.scheduled).toBe(1);
    expect(await count('job', sql`"kind" = 'p6.retention' and "status" <> 'Done'`)).toBe(0);
    expect(await count('web_event', sql`"event_key" like ${old + '%'}`)).toBe(0);
    // One run, then a continuation for the second batch.
    expect(await count('job', sql`"kind" = 'p6.retention' and "status" = 'Done'`)).toBeGreaterThanOrEqual(2);
    expect((await policyRow('WebEvent')).last_removed).toBe(7_000);
    // Same slot: nothing new.
    expect((await tick(w.handle.db, { now: new Date(now.getTime() + 60_000) })).scheduled).toBe(0);
  }, 120_000);
});

describe('ops.erasure is set only by privacy.ts and retention.ts (R3)', () => {
  it('greps src', () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|mts)$/.test(name) && readFileSync(p, 'utf8').includes('ops.erasure')) hits.push(p.replace(/\\/g, '/'));
      }
    };
    walk(join(process.cwd(), 'src'));
    const allowed = ['src/ops/privacy.ts', 'src/ops/retention.ts', 'src/db/migrations/0160_p6_guards.ts'];
    for (const h of hits) expect(allowed.some((a) => h.endsWith(a)), h).toBe(true);
    const src = readFileSync(join(process.cwd(), 'src/ops/retention.ts'), 'utf8');
    for (const m of src.matchAll(/[^\n]*ops\.erasure[^\n]*/g)) {
      if (/^\s*(\*|\/\/)/.test(m[0])) continue;
      expect(m[0]).toMatch(/set local ops\.erasure/);
    }
  });
});

describe('per-target floors (R9)', () => {
  it('floors: Send, FormSubmission and the Phase 5 ledgers 365 days, every other target 30', () => {
    const long = new Set(['Send', 'FormSubmission', 'Touchpoint', 'AttributionResult', 'ConversionUpload', 'AdSpendDaily']);
    for (const t of RETENTION_TARGETS) expect(floorFor(t), t).toBe(long.has(t) ? 365 : 30);
  });

  it('saving a policy below its floor is refused with a message naming the floor', async () => {
    const err = await setPolicy('Send', { Days: 100 }).then(() => null, (e: { code?: string; message?: string }) => e);
    expect(err?.code).toBe('VALIDATION');
    expect(err?.message).toMatch(/365 days/);
    expect(await code(setPolicy('FormSubmission', { Days: 364 }))).toBe('VALIDATION');
    expect(await code(setPolicy('FormSubmission', { Days: 365 }))).toBe('OK');
    expect((await policyRow('FormSubmission')).days).toBe(365);
    const web = await setPolicy('WebEvent', { Days: 29 }).then(() => null, (e: { code?: string; message?: string }) => e);
    expect(web?.code).toBe('VALIDATION');
    expect(web?.message).toMatch(/30 days/);
    expect(await code(setPolicy('WebEvent', { Days: 30 }))).toBe('OK');
    await setPolicy('WebEvent', { Days: 395 });
    await setPolicy('FormSubmission', { Days: 1095 });
  });

  it('a Send policy written below the floor by raw SQL still runs at 365 days', async () => {
    const now = NOW();
    const tag = uniq('floor');
    const mk = (k: string) => ({ ContactId: 'con_x', ToAddress: 'someone@example.com', Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent', DedupeKey: `${tag}:${k}` });
    await ledger.append(at(ago(200, now)), 'Send', [mk('young')]);
    await ledger.append(at(ago(400, now)), 'Send', [mk('old')]);
    await w.handle.db.execute(sql`update "retention_policy" set "days" = 100, "enabled" = true where "target" = 'Send'`);
    try {
      const p = await previewRetention(at(now), 'Send');
      await runRetention(at(now), now);
      expect(await count('send', sql`"dedupe_key" = ${tag + ':old'}`)).toBe(0);
      expect(await count('send', sql`"dedupe_key" = ${tag + ':young'}`)).toBe(1);
      expect(p.wouldRemove).toBe((await policyRow('Send')).last_removed);
    } finally {
      await w.handle.db.execute(sql`update "retention_policy" set "days" = 1095 where "target" = 'Send'`);
    }
  });
});

describe('Sends still referenced by MessageEvents (R9)', () => {
  const sendRow = (tag: string, k: string) => ({ ContactId: 'con_x', ToAddress: 'someone@example.com', Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses',
    Status: 'Sent', DedupeKey: `${tag}:${k}` });
  const idOf = async (tag: string, k: string) => (await rows<{ id: string }>(w.handle.db, sql`select "id" from "send" where "dedupe_key" = ${`${tag}:${k}`}`))[0]!.id;
  const event = (sendId: string, created: Date) => ({ SendId: sendId, Type: 'Delivered', Source: 'Ses', ProviderEventId: uniq('0100018c5f6e7d8a-ev'), OccurredAt: created.toISOString() });

  it('MessageEvent policy enabled: a Send whose events are all past the MessageEvent cutoff goes with its events; one with a newer event is skipped', async () => {
    const now = new Date(NOW().getTime() + 30 * DAY);
    const tag = uniq('ref');
    await ledger.append(at(ago(1200, now)), 'Send', [sendRow(tag, 'a'), sendRow(tag, 'b')]);
    const a = await idOf(tag, 'a');
    const b = await idOf(tag, 'b');
    // a: both events older than the MessageEvent cutoff (760 days). b: one old event, one inside the window.
    await ledger.append(at(ago(1190, now)), 'MessageEvent', [event(a, ago(1190, now)), event(b, ago(1190, now))]);
    await ledger.append(at(ago(1000, now)), 'MessageEvent', [event(a, ago(1000, now))]);
    await ledger.append(at(ago(100, now)), 'MessageEvent', [event(b, ago(100, now))]);
    await setPolicy('Send', { Enabled: true, Days: 1095 });
    await setPolicy('MessageEvent', { Enabled: true, Days: 760 });

    const p = await previewRetention(at(now), 'Send');
    const res = await runRetentionBatches(at(now), now);
    expect(await count('send', sql`"id" = ${a}`)).toBe(0);
    expect(await count('message_event', sql`"send_id" = ${a}`)).toBe(0);
    expect(await count('send', sql`"id" = ${b}`)).toBe(1);
    // b's old event went by the MessageEvent policy itself; the recent one stays with its Send.
    expect(await count('message_event', sql`"send_id" = ${b}`)).toBe(1);
    const sendRes = res.find((r) => r.target === 'Send')!;
    expect(sendRes.removed).toBe(p.wouldRemove);
    expect((await policyRow('Send')).last_removed).toBe(sendRes.removed);
    expect(res.next).toBeUndefined();
  });

  it('no MessageEvent policy enabled: the Send goes with all its events in one transaction', async () => {
    const now = new Date(NOW().getTime() + 31 * DAY);
    const tag = uniq('ref');
    await ledger.append(at(ago(1200, now)), 'Send', [sendRow(tag, 'c')]);
    const c = await idOf(tag, 'c');
    await ledger.append(at(ago(5, now)), 'MessageEvent', [event(c, ago(5, now)), event(c, ago(5, now))]);
    await setPolicy('Send', { Enabled: true, Days: 1095 });
    await runRetention(at(now), now);
    expect(await count('send', sql`"id" = ${c}`)).toBe(0);
    expect(await count('message_event', sql`"send_id" = ${c}`)).toBe(0);
  });

  it('the job still completes and LastRemoved is right when some Sends are skipped', async () => {
    for (const name of listSchedules()) if (name !== 'p6.retention') unschedule(name);
    const now = new Date(NOW().getTime() + 40 * DAY);
    const tag = uniq('job');
    const keys = Array.from({ length: 12 }, (_, i) => `s${i}`);
    await ledger.append(at(ago(1200, now)), 'Send', keys.map((k) => sendRow(tag, k)));
    const ids = await Promise.all(keys.map((k) => idOf(tag, k)));
    // Every third Send has a recent event, so it is skipped while the MessageEvent policy keeps that event.
    const kept = ids.filter((_, i) => i % 3 === 0);
    await ledger.append(at(ago(3, now)), 'MessageEvent', kept.map((id) => event(id, ago(3, now))));
    await ledger.append(at(ago(1100, now)), 'MessageEvent', ids.map((id) => event(id, ago(1100, now))));
    await setPolicy('Send', { Enabled: true, Days: 1095 });
    await setPolicy('MessageEvent', { Enabled: true, Days: 760 });
    const p = await previewRetention(at(now), 'Send');
    expect(p.wouldRemove).toBeGreaterThanOrEqual(ids.length - kept.length);

    const r = await tick(w.handle.db, { now });
    expect(r.scheduled).toBe(1);
    expect(await count('job', sql`"kind" = 'p6.retention' and "status" <> 'Done'`)).toBe(0);
    expect(await count('send', sql`"dedupe_key" like ${tag + ':%'}`)).toBe(kept.length);
    for (const id of kept) expect(await count('send', sql`"id" = ${id}`)).toBe(1);
    expect((await policyRow('Send')).last_removed).toBe(p.wouldRemove);
    expect((await previewRetention(at(now), 'Send')).wouldRemove).toBe(0);
  }, 120_000);
});
