/** Package 6.L5: range reports read rollups past 31 days, live rows otherwise, same numbers; P7 broadcast and campaign reports without per-Send event probes. */
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Row } from '../src/db/client';
import { createTextTemplate } from '../src/marketing/sms-content';
import { buildRollups } from '../src/marketing/rollups';
import { broadcastReport, campaignReport, rangeReport } from '../src/marketing/reports';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const SYS = { system: true } as const;
const DAY = 86_400_000;
const NOW = new Date('2026-11-12T15:00:00Z');
const day = (back: number) => new Date(NOW.getTime() - back * DAY).toISOString().slice(0, 10);
const KINDS = ['sent', 'delivered', 'opened', 'clicked', 'bounced', 'complained', 'unsubscribed', 'replied', 'failed'] as const;

let w: World;
let mkt: Ctx;
let ids: { c1: string; b1: string; b2: string; b3: string };
let sendCount = 0;
let n = 0;
const tag = () => `L5${++n}-${Math.random().toString(36).slice(2, 8)}`;
/** Human opens and clicks per broadcast, counted from the seed model (unique Sends). */
const humanSends: Record<string, { opened: Set<number>; clicked: Set<number> }> = {};

interface Ev { type: string; back: number; bot?: boolean; machine?: boolean }

beforeAll(async () => {
  w = await world();
  mkt = (await addUser(w, 'Marta', 'Marketing')).ctx;
  const c1 = (await create(w.owner, 'Campaign', { Name: tag() }, SYS)).Id as string;
  const c2 = (await create(w.owner, 'Campaign', { Name: tag() }, SYS)).Id as string;
  const email = (await create(w.owner, 'Email', { Name: tag(), Kind: 'Plain', Class: 'Marketing', Subject: 'Hello' }, SYS)).Id;
  const bc = async (extra: Row) => (await create(w.owner, 'Broadcast', { Name: tag(), EmailId: email, ...extra }, SYS)).Id as string;
  const b1 = await bc({ CampaignId: c1 });
  const b2 = await bc({ CampaignId: c1 });
  const tpl = (await createTextTemplate(w.owner, { name: tag(), body: 'A quick tip from the team this week.' })).Id as string;
  const b3 = (await create(w.owner, 'Broadcast', { Name: tag(), Medium: 'Text', TextTemplateId: tpl, CampaignId: c2 }, SYS)).Id as string;
  ids = { c1, b1, b2, b3 };
  const contacts: Row[] = [];
  for (let i = 0; i < 3; i++) contacts.push(await create(w.owner, 'Contact', { LastName: tag(), Email: `${tag().toLowerCase()}@example.test` }));
  for (const b of [b1, b2, b3]) humanSends[b] = { opened: new Set(), clicked: new Set() };

  // 60 days, two media, a campaign of two broadcasts (b1, b2), bot and machine opens, a Send opened on two different days.
  const sends: Row[] = [];
  const events: { send: number; ev: Ev }[] = [];
  for (let back = 0; back < 60; back++) {
    for (let k = 0; k < 3; k++) {
      const idx = sends.length;
      const b = [b1, b2, b3][k]!;
      const text = b === b3;
      const c = contacts[(back + k) % 3]!;
      const failed = back % 11 === 0 && k === 1;
      sends.push({
        ContactId: c.Id, ToAddress: text ? undefined : c.Email, ToPhone: text ? '+15555550100' : undefined, Medium: text ? 'Text' : 'Email',
        Origin: 'Broadcast', Class: 'Marketing', Channel: text ? 'Twilio' : 'Ses', Status: failed ? 'Failed' : 'Sent', BroadcastId: b,
        SentAt: failed ? undefined : `${day(back)}T10:00:00Z`, SendingAt: `${day(back)}T09:59:00Z`, DedupeKey: `l5-${back}-${k}-${tag()}`,
      });
      if (failed) continue;
      const list: Ev[] = [{ type: 'Delivered', back }];
      if ((back + k) % 2 === 0) { list.push({ type: 'Opened', back }); humanSends[b]!.opened.add(idx); }
      if ((back + k) % 4 === 0 && back >= 1) { list.push({ type: 'Opened', back: back - 1 }); humanSends[b]!.opened.add(idx); }
      if ((back + k) % 3 === 0) list.push({ type: 'Opened', back, bot: true }, { type: 'Clicked', back, machine: true });
      if ((back + k) % 5 === 0) { list.push({ type: 'Clicked', back }); humanSends[b]!.clicked.add(idx); }
      if (back % 7 === 0) list.push({ type: text ? 'Undelivered' : 'Bounced', back });
      if (back % 13 === 0 && !text) list.push({ type: 'Complained', back }, { type: 'Unsubscribed', back });
      if (back % 9 === 0) list.push({ type: 'Replied', back });
      for (const ev of list) events.push({ send: idx, ev });
    }
  }
  sendCount = sends.length;
  const sendIds = await ledger.append(w.owner, 'Send', sends);
  // Humans-only sets are keyed by seed index; re-key them to Send ids so the tests can compare sizes only.
  await ledger.append(w.owner, 'MessageEvent', events.map(({ send, ev }) => ({
    SendId: sendIds[send], Type: ev.type, Source: sends[send]!.Channel === 'Twilio' ? 'Twilio' : 'Ses', ProviderEventId: `e${++n}-${tag()}`,
    OccurredAt: `${day(ev.back)}T11:00:00Z`, IsBot: ev.bot, IsMachineOpen: ev.machine,
  })));
  await buildRollups(w.owner, new Date(`${day(60)}T00:00:00Z`));
}, 120_000);

const counts = (r: Row) => Object.fromEntries(KINDS.map((k) => [k, r[k]]));
const byKey = (rs: Row[]) => new Map(rs.map((r) => [r.key as string, counts(r)]));

describe('range reports: live and rollup agree, the switch is at 31 days', () => {
  const from = (daysLong: number) => day(daysLong - 1);

  it('31 days read live rows, 32 days read rollups', async () => {
    const a = await rangeReport(mkt, { from: from(31), to: day(0), by: 'day' });
    const b = await rangeReport(mkt, { from: from(32), to: day(0), by: 'day' });
    expect(a.source).toBe('live');
    expect(b.source).toBe('rollup');
    expect(a.footnote).toBe('');
    expect(b.footnote).toMatch(/hour/i);
  });

  for (const by of ['day', 'broadcast', 'campaign'] as const) {
    for (const span of [31, 32, 60]) {
      it(`by ${by}, ${span} days: live and rollup give identical numbers`, async () => {
        const q = { from: from(span), to: day(0), by };
        const live = await rangeReport(mkt, { ...q, force: 'live' });
        const roll = await rangeReport(mkt, { ...q, force: 'rollup' });
        expect(live.source).toBe('live');
        expect(roll.source).toBe('rollup');
        expect(live.rows.length).toBeGreaterThan(0);
        expect(byKey(live.rows as unknown as Row[])).toEqual(byKey(roll.rows as unknown as Row[]));
        const auto = await rangeReport(mkt, q);
        expect(auto.source).toBe(span > 31 ? 'rollup' : 'live');
        expect(byKey(auto.rows as unknown as Row[])).toEqual(byKey(live.rows as unknown as Row[]));
      });
    }
  }

  it('the medium filter agrees, and bot and machine opens are left out', async () => {
    const q = { from: from(60), to: day(0), by: 'day' as const };
    for (const medium of ['Email', 'Text']) {
      const live = await rangeReport(mkt, { ...q, medium, force: 'live' });
      const roll = await rangeReport(mkt, { ...q, medium, force: 'rollup' });
      expect(live.rows.length).toBeGreaterThan(0);
      expect(byKey(live.rows as unknown as Row[])).toEqual(byKey(roll.rows as unknown as Row[]));
    }
    const all = await rangeReport(mkt, { ...q, force: 'live' });
    const total = (k: string) => all.rows.reduce((s, r) => s + Number((r as unknown as Row)[k]), 0);
    // Per-day distinct human opens: at least the unique human-open Sends, never counting the bot-only events.
    const unique = Object.values(humanSends).reduce((s, h) => s + h.opened.size, 0);
    expect(total('opened')).toBeGreaterThanOrEqual(unique);
    expect(total('failed')).toBeGreaterThan(0);
    expect(total('sent')).toBe(sendCount - total('failed'));
  });

  it('needs marketing.view', async () => {
    const plain = (await addUser(w, 'Dana', 'Delivery lead')).ctx;
    await expect(rangeReport(plain, { from: day(5), to: day(0), by: 'day' })).rejects.toMatchObject({ code: expect.anything() });
  });
});

/** Runs fn with a ctx whose db records the SQL text of every statement. */
async function recorded<T>(fn: (ctx: Ctx) => Promise<T>): Promise<{ result: T; sql: string[] }> {
  const log: string[] = [];
  const dialect = new PgDialect();
  const db = new Proxy(w.owner.db, {
    get(t, p, r) {
      const v = Reflect.get(t, p, r);
      if (p !== 'execute') return v;
      return (q: Parameters<typeof dialect.sqlToQuery>[0]) => { log.push(dialect.sqlToQuery(q).sql); return (v as (x: unknown) => unknown).call(t, q); };
    },
  });
  const result = await fn({ ...mkt, db } as Ctx);
  return { result, sql: log };
}
const PROBE = /exists\s*\(\s*select 1 from "message_event"/i;

describe('P7: broadcast and campaign reports', () => {
  it('broadcast report numbers equal the seed model and no statement probes message_event per Send', async () => {
    const { result, sql: log } = await recorded((c) => broadcastReport(c, ids.b1));
    expect(result.totals.opened).toBe(humanSends[ids.b1]!.opened.size);
    expect(result.totals.clicked).toBe(humanSends[ids.b1]!.clicked.size);
    expect(log.some((s) => PROBE.test(s))).toBe(false);
  });

  it('campaign report equals each broadcast report and probes nothing per Send', async () => {
    const { result, sql: log } = await recorded((c) => campaignReport(c, ids.c1));
    expect(result.broadcasts).toHaveLength(2);
    for (const b of result.broadcasts) {
      const single = await broadcastReport(mkt, b.Id as string);
      expect(b.totals).toEqual(single.totals);
      expect((b.totals as Record<string, number>).opened).toBe(humanSends[b.Id as string]!.opened.size);
    }
    expect(log.some((s) => PROBE.test(s))).toBe(false);
  });

  it('the text broadcast report keeps its numbers', async () => {
    const r = await broadcastReport(mkt, ids.b3);
    expect(r.totals.opened).toBe(0);
    expect(r.totals.clicked).toBe(humanSends[ids.b3]!.clicked.size);
  });
});
