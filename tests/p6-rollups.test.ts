/** Package 6.RU: daily marketing rollups equal live counts, rebuilds are idempotent, readers group like the live data. */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { buildRollups, readRollups } from '../src/marketing/rollups';
import type { Ctx } from '../src/platform/context';
import { listSchedules } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const DAYS = ['2026-11-10', '2026-11-11', '2026-11-12'];
const KINDS = ['sent', 'delivered', 'opened', 'clicked', 'bounced', 'complained', 'unsubscribed', 'replied', 'failed'] as const;
type Counts = Record<(typeof KINDS)[number], number>;
const zero = (): Counts => ({ sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, complained: 0, unsubscribed: 0, replied: 0, failed: 0 });
const TYPE_KIND: Record<string, (typeof KINDS)[number]> = { Delivered: 'delivered', Opened: 'opened', Clicked: 'clicked', Bounced: 'bounced', Undelivered: 'bounced', Complained: 'complained', Unsubscribed: 'unsubscribed', Replied: 'replied' };

interface Seed { medium: 'Email' | 'Text'; campaign?: string; broadcast?: string; sequence?: string; status: 'Sent' | 'Failed'; day: string; events: { type: string; day: string; bot?: boolean; machine?: boolean }[] }
let w: World;
let mkt: Ctx;
let plain: Ctx;
let n = 0;
let dedupe = 0;
const tag = () => `U${++n}-${Math.random().toString(36).slice(2, 8)}`;
const seeds: Seed[] = [];
let ids: { c1: string; c2: string; b1: string; b2: string; b3: string; s1: string };

async function seed(s: Seed): Promise<void> {
  const contact = await create(w.owner, 'Contact', { LastName: tag(), Email: `${tag().toLowerCase()}@example.test` });
  let enrollment: string | undefined;
  if (s.sequence) {
    enrollment = (await ledger.append(w.owner, 'Enrollment', [{ SequenceId: s.sequence, ContactId: contact.Id, Kind: 'Marketing', Status: 'Active', StepNumber: 1, EnrolledAt: '2026-11-01T00:00:00Z' }]))[0];
  }
  const text = s.medium === 'Text';
  const [sid] = await ledger.append(w.owner, 'Send', [{
    ContactId: contact.Id, ToAddress: text ? undefined : contact.Email, ToPhone: text ? '+15555550100' : undefined, Medium: s.medium,
    Origin: s.sequence ? 'Sequence' : 'Broadcast', Class: 'Marketing', Channel: text ? 'Twilio' : 'Ses', Status: s.status,
    BroadcastId: s.broadcast, EnrollmentId: enrollment, StepNumber: s.sequence ? 1 : undefined,
    SentAt: s.status === 'Sent' ? `${s.day}T10:00:00Z` : undefined, SendingAt: `${s.day}T09:59:00Z`, DedupeKey: `d${++dedupe}-${tag()}`,
  }]);
  for (const e of s.events) {
    await ledger.append(w.owner, 'MessageEvent', [{
      SendId: sid, Type: e.type, Source: text ? 'Twilio' : 'Ses', ProviderEventId: `e${++dedupe}-${tag()}`, OccurredAt: `${e.day}T11:00:00Z`, IsBot: e.bot, IsMachineOpen: e.machine,
    }]);
  }
  seeds.push(s);
}

beforeAll(async () => {
  w = await world();
  mkt = (await addUser(w, 'Marta', 'Marketing')).ctx;
  plain = (await addUser(w, 'Dana', 'Delivery lead')).ctx;
  const c1 = (await create(w.owner, 'Campaign', { Name: tag() }, SYS)).Id as string;
  const c2 = (await create(w.owner, 'Campaign', { Name: tag() }, SYS)).Id as string;
  const email = (await create(w.owner, 'Email', { Name: tag(), Kind: 'Plain', Class: 'Marketing', Subject: 'Hello' }, SYS)).Id;
  const bc = async (extra: Row) => (await create(w.owner, 'Broadcast', { Name: tag(), EmailId: email, ...extra }, SYS)).Id as string;
  const b1 = await bc({ CampaignId: c1 });
  const b2 = await bc({ CampaignId: c1 });
  const b3 = await bc({ CampaignId: c2 });
  const s1 = (await create(w.owner, 'Sequence', { Name: tag(), Kind: 'Marketing', CampaignId: c2 }, SYS)).Id as string;
  ids = { c1, c2, b1, b2, b3, s1 };
  const [d1, d2, d3] = DAYS as [string, string, string];
  await seed({ medium: 'Email', campaign: c1, broadcast: b1, status: 'Sent', day: d1, events: [{ type: 'Delivered', day: d1 }, { type: 'Opened', day: d1 }, { type: 'Opened', day: d2 }, { type: 'Clicked', day: d2 }] });
  await seed({ medium: 'Email', campaign: c1, broadcast: b1, status: 'Sent', day: d1, events: [{ type: 'Delivered', day: d1 }, { type: 'Opened', day: d1, bot: true }, { type: 'Clicked', day: d1, machine: true }, { type: 'Bounced', day: d2 }] });
  await seed({ medium: 'Email', campaign: c1, broadcast: b2, status: 'Sent', day: d2, events: [{ type: 'Delivered', day: d2 }, { type: 'Complained', day: d3 }, { type: 'Unsubscribed', day: d3 }] });
  await seed({ medium: 'Email', campaign: c1, broadcast: b2, status: 'Failed', day: d2, events: [] });
  await seed({ medium: 'Text', campaign: c2, broadcast: b3, status: 'Sent', day: d2, events: [{ type: 'Delivered', day: d2 }, { type: 'Replied', day: d3 }, { type: 'Clicked', day: d3 }] });
  await seed({ medium: 'Text', campaign: c2, broadcast: b3, status: 'Sent', day: d3, events: [{ type: 'Undelivered', day: d3 }] });
  await seed({ medium: 'Email', campaign: c2, sequence: s1, status: 'Sent', day: d3, events: [{ type: 'Delivered', day: d3 }, { type: 'Opened', day: d3 }, { type: 'Replied', day: d3 }] });
  await seed({ medium: 'Email', campaign: c2, sequence: s1, status: 'Sent', day: d2, events: [{ type: 'Opened', day: d3, bot: true }] });
});

/** Live counts by the report definitions, from the seeded model: events by their own day, bots and machine opens excluded. */
function live(keyOf: (s: Seed, day: string) => string | undefined, medium?: string): Map<string, Counts> {
  const out = new Map<string, Counts>();
  const at = (k: string) => { if (!out.has(k)) out.set(k, zero()); return out.get(k)!; };
  for (const s of seeds) {
    if (medium && s.medium !== medium) continue;
    const k0 = keyOf(s, s.day);
    if (k0 !== undefined) at(k0)[s.status === 'Sent' ? 'sent' : 'failed']++;
    const seen = new Set<string>();
    for (const e of s.events) {
      if ((e.type === 'Opened' || e.type === 'Clicked') && (e.bot || e.machine)) continue;
      const kind = TYPE_KIND[e.type];
      const k = keyOf(s, e.day);
      if (!kind || k === undefined || seen.has(`${kind}|${e.day}`)) continue;
      seen.add(`${kind}|${e.day}`);
      at(k)[kind]++;
    }
  }
  return out;
}
const counts = (r: Row): Counts => Object.fromEntries(KINDS.map((k) => [k, r[k]])) as Counts;
const asMap = (rs: Awaited<ReturnType<typeof readRollups>>) => new Map(rs.map((r) => [r.key, counts(r as unknown as Row)]));
const RANGE = { from: '2026-11-09', to: '2026-11-12' };

describe('rollups', () => {
  it('build covers the default three days back and reports the day count', async () => {
    const r = await buildRollups(w.owner);
    expect(r.days).toBe(4);
  });

  it('rollup totals equal live counts on the seed (two media, a campaign and a sequence)', async () => {
    await buildRollups(w.owner);
    const got = asMap(await readRollups(mkt, { ...RANGE, by: 'day' }));
    const want = live((_s, day) => day);
    const busy = [...got.keys()].filter((k) => KINDS.some((x) => got.get(k)![x] > 0));
    expect(busy.sort()).toEqual([...want.keys()].sort());
    for (const [k, c] of want) expect(got.get(k)).toEqual(c);
    const text = asMap(await readRollups(mkt, { ...RANGE, by: 'day', medium: 'Text' }));
    for (const [k, c] of live((_s, day) => day, 'Text')) expect(text.get(k)).toEqual(c);
  });

  it('rebuilding a day twice gives identical rows', async () => {
    const dump = async () => rows<Row>(w.owner.db, sql`select "rollup_key", "day"::text as "day", "sent", "delivered", "opened", "clicked", "bounced", "complained", "unsubscribed", "replied", "failed"
      from "marketing_rollup_daily" order by "rollup_key"`);
    await buildRollups(w.owner, new Date('2026-11-11T00:00:00Z'));
    const first = await dump();
    await buildRollups(w.owner, new Date('2026-11-11T00:00:00Z'));
    await buildRollups(w.owner);
    expect(await dump()).toEqual(first);
    expect(first.length).toBeGreaterThan(3);
  });

  it('a row whose data vanished is zeroed on rebuild', async () => {
    await buildRollups(w.owner);
    await rows(w.owner.db, sql`insert into "marketing_rollup_daily" ("id", "created_date", "rollup_key", "day", "medium", "sent", "built_at") values ('mrd_stale', now(), '2026-11-12|Email|stale|||', '2026-11-12', 'Email', 5, now())`);
    await buildRollups(w.owner);
    const [stale] = await rows<Row>(w.owner.db, sql`select "sent" from "marketing_rollup_daily" where "id" = 'mrd_stale'`);
    expect(Number(stale?.sent ?? 0)).toBe(0);
  });

  it('readRollups groups by campaign, broadcast, sequence and day like the live counts', async () => {
    await buildRollups(w.owner);
    const campaign = asMap(await readRollups(mkt, { ...RANGE, by: 'campaign' }));
    for (const [k, c] of live((s) => s.campaign)) expect(campaign.get(k)).toEqual(c);
    const broadcast = asMap(await readRollups(mkt, { ...RANGE, by: 'broadcast' }));
    for (const [k, c] of live((s) => s.broadcast)) expect(broadcast.get(k)).toEqual(c);
    const sequence = asMap(await readRollups(mkt, { ...RANGE, by: 'sequence' }));
    for (const [k, c] of live((s) => s.sequence)) expect(sequence.get(k)).toEqual(c);
    expect(sequence.get(ids.s1)).toMatchObject({ sent: 2, opened: 1, replied: 1 });
    const ranged = asMap(await readRollups(mkt, { from: '2026-11-11', to: '2026-11-11', by: 'campaign' }));
    expect(ranged.get(ids.c1)).toMatchObject({ sent: 1, failed: 1, opened: 1, clicked: 1, bounced: 1 });
  });

  it('excludes bot and machine opens and clicks', async () => {
    await buildRollups(w.owner);
    const b1 = asMap(await readRollups(mkt, { ...RANGE, by: 'broadcast' })).get(ids.b1)!;
    expect(b1.opened).toBe(2); // the first send opened on two days; the bot open is out
    expect(b1.clicked).toBe(1); // the machine click is out
  });

  it('is refused without marketing.view', async () => {
    expect(await code(readRollups(plain, { ...RANGE, by: 'day' }))).toBe('PERMISSION_DENIED');
    expect(await code(readRollups(mkt, { ...RANGE, by: 'day' }))).toBe('OK');
  });

  it('declares the hourly p6.rollups schedule', () => {
    expect(listSchedules()).toContain('p6.rollups');
  });
});
