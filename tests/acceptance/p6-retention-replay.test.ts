/**
 * Phase 6 acceptance check 4 (package 6.X): with every retention policy on at its floor, the retention job removes old
 * rows in batches of 5,000 (each batch committed), a second run removes nothing, and suppression, consent and audit rows
 * are never touched. Duplicate protection holds after the run: a provider event and an automation signal whose rows
 * are inside the window, replayed through their real writers, are still rejected.
 */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { emitSignal } from '../../src/automation/signals';
import { rows } from '../../src/db/client';
import { recordEvent } from '../../src/marketing/events';
import { RETENTION_TARGETS } from '../../src/ops/p6-objects';
import { floorFor, RETENTION_BATCH, runRetention, runRetentionBatches } from '../../src/ops/retention';
import type { Ctx } from '../../src/platform/context';
import * as ledger from '../../src/platform/ledger';
import { update } from '../../src/platform/records';
import { world, type World } from '../helpers';
import { tableHashes } from './kit';

const DAY = 86_400_000;
let w: World;
let now: Date;
const at = (d: Date): Ctx => ({ ...w.owner, now: d });
const ago = (days: number) => new Date(now.getTime() - days * DAY);
const count = async (table: string, where = sql`true`) =>
  Number((await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as n from ${sql.raw(`"${table}"`)} where ${where}`))[0]!.n);
const KEPT_TABLES = ['suppression', 'number_suppression', 'consent_event', 'text_consent_event'];
const auditIds = async () => new Set((await rows<{ id: string }>(w.handle.db, sql`select "id" from "audit_event"`)).map((r) => r.id));

const PROVIDER_ID = '0100018c5f6e7d8a-1b2c3d4e-5f60-7182-93a4-b5c6d7e8f9a0-000000';
const SIGNAL_KEY = 'rch:Contact:con_accept:2026-11-10T12:00:00.000Z';
let sendId = '';
const delivered = () => ({ SendId: sendId, Type: 'Delivered', Source: 'Ses', ProviderEventId: PROVIDER_ID, OccurredAt: ago(10).toISOString() });
const signal = () => ({ kind: 'record.changed' as const, subjectType: 'Contact' as const, subjectId: 'con_accept', contactId: 'con_accept', payload: { object: 'Contact' },
  dedupeKey: SIGNAL_KEY, at: ago(5) });

beforeAll(async () => {
  w = await world();
  now = w.owner.now;
  // Old rows past every floor, young rows inside every window.
  const web = (n: number, d: Date, tag: string) => ledger.append(at(d), 'WebEvent', Array.from({ length: n }, (_, i) => ({
    Type: 'PageView', Name: 'PageView', Source: 'Script', EventKey: `${tag}-${i}`, VisitorId: 'v'.repeat(22), Path: '/pricing', OccurredAt: d.toISOString(), ReceivedAt: d.toISOString(),
  })));
  await web(RETENTION_BATCH + 1_234, ago(800), 'old');
  await web(25, ago(10), 'young');
  const oldSig = { Kind: 'record.created', SubjectType: 'Contact', SubjectId: 'con_old', Status: 'Matched', OccurredAt: ago(800).toISOString(), ProcessedAt: ago(800).toISOString() };
  await ledger.append(at(ago(800)), 'AutomationSignal', [{ ...oldSig, DedupeKey: 'old-sig' }]);
  // A recent Send whose Delivered event arrives through the provider path, and a recent signal.
  [sendId] = await ledger.append(at(ago(10)), 'Send', [{ ContactId: 'con_accept', ToAddress: 'accept@example.test', Origin: 'Operational', Class: 'Operational', Channel: 'Ses',
    Status: 'Sent', SentAt: ago(10).toISOString(), DedupeKey: 'accept-send' }]) as [string];
  expect(await recordEvent(w.handle.db, delivered(), { now: ago(10) })).toBe(true);
  await emitSignal(at(ago(5)), signal());
  // The legal record, far older than any floor.
  await ledger.append(at(ago(2000)), 'Suppression', [{ EmailAddress: 'kept@example.test', Reason: 'Manual' }]);
  await ledger.append(at(ago(2000)), 'ConsentEvent', [{ EmailAddress: 'kept@example.test', Action: 'OptOut', Source: 'Manual', Wording: 'Asked by phone.', OccurredAt: ago(2000).toISOString() }]);
  await ledger.append(at(ago(2000)), 'NumberSuppression', [{ Phone: '+15125550100', Reason: 'Stop' }]);
  await ledger.append(at(ago(2000)), 'TextConsentEvent', [{ Phone: '+15125550100', Action: 'OptOut', Source: 'Keyword', Wording: 'STOP', OccurredAt: ago(2000).toISOString() }]);
  // Every policy on, at its floor.
  const policies = await rows<{ id: string; target: string }>(w.handle.db, sql`select "id", "target" from "retention_policy" where not "is_deleted"`);
  expect(policies.map((p) => p.target).sort()).toEqual(expect.arrayContaining([...RETENTION_TARGETS].sort()));
  for (const p of policies) await update(w.owner, 'RetentionPolicy', p.id, { Enabled: true, Days: floorFor(p.target) });
}, 120_000);

describe('check 4: retention runs idempotently in batches and never touches the legal record or the audit log', () => {
  let keptBefore: Record<string, string> = {};
  let auditBefore = new Set<string>();

  it('removes the old rows in committed batches of 5,000 and keeps the young ones', async () => {
    keptBefore = await tableHashes(w.handle.db, KEPT_TABLES);
    auditBefore = await auditIds();
    const batches: number[] = [];
    const res = await runRetentionBatches(at(now), now, { onBatch: (target, removed) => { if (target === 'WebEvent') batches.push(removed); } });
    expect(batches).toEqual([RETENTION_BATCH, 1_234]);
    expect(res.find((r) => r.target === 'WebEvent')).toEqual({ target: 'WebEvent', removed: RETENTION_BATCH + 1_234, batches: 2 });
    expect(res.find((r) => r.target === 'AutomationSignal')?.removed).toBe(1);
    expect(await count('web_event', sql`"event_key" like 'old-%'`)).toBe(0);
    expect(await count('web_event', sql`"event_key" like 'young-%'`)).toBe(25);
    expect(await count('message_event', sql`"provider_event_id" = ${PROVIDER_ID}`)).toBe(1);
  });

  it('a second run removes nothing', async () => {
    const again = await runRetention(at(now), now);
    expect(again.length).toBeGreaterThan(0);
    for (const r of again) expect(r, r.target).toEqual({ target: r.target, removed: 0 });
  });

  it('suppression and consent rows are unchanged, and every audit row from before is still there', async () => {
    expect(await tableHashes(w.handle.db, KEPT_TABLES)).toEqual(keptBefore);
    expect(await count('suppression', sql`"email_address" = 'kept@example.test'`)).toBe(1);
    const after = await auditIds();
    expect([...auditBefore].filter((id) => !after.has(id))).toEqual([]);
  });

  it('a replayed provider event and a replayed signal inside the window are still rejected', async () => {
    expect(await recordEvent(w.handle.db, delivered(), { now })).toBe(false);
    expect(await count('message_event', sql`"provider_event_id" = ${PROVIDER_ID}`)).toBe(1);
    await emitSignal(at(now), signal());
    expect(await count('automation_signal', sql`"dedupe_key" = ${SIGNAL_KEY}`)).toBe(1);
  });
});
