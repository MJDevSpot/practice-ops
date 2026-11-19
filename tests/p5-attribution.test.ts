/** Package 5.R: attribution models, stored results, triggers, batched recompute and the deal read. */
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeAll, describe, expect, it } from 'vitest';
import { moveDeal } from '../src/crm/deals';
import { addDealContact } from '../src/crm/quotes';
import { rows, type Db, type Row } from '../src/db/client';
import { grantPermission } from '../src/domain/access';
import type { AttributionModel } from '../src/marketing/ads-types';
import { attributeDeal, dealAttribution, recomputeAll, weights } from '../src/marketing/attribution';
import type { Ctx } from '../src/platform/context';
import { tick } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const MODELS: AttributionModel[] = ['FirstTouch', 'LastTouch', 'Linear', 'PositionBased'];
const POS = { first: 40, middle: 20, last: 40 };
const DAY = 86_400_000;

let w: World;
let seq = 0;
const uniq = (p: string) => `${p}${++seq}-${Date.now().toString(36)}`;
const db = () => w.handle.db;
const T0 = new Date('2026-09-01T12:00:00Z');
const at = (days: number, base = T0) => new Date(base.getTime() + days * DAY);
const later = (ctx: Ctx, d: Date): Ctx => ({ ...ctx, now: d });

beforeAll(async () => { w = await world(); }, 120_000);

const contact = async () => (await create(w.owner, 'Contact', { LastName: uniq('Attr'), Email: `${uniq('a')}@example.com` })).Id as string;
async function stage(name: string): Promise<{ pipelineId: string; stageId: string }> {
  const [r] = await rows<{ pid: string; sid: string }>(db(), sql`select p."id" as pid, s."id" as sid from "pipeline" p
    join "pipeline_stage" s on s."pipeline_id" = p."id" where p."name" = 'Sales' and s."name" = ${name} and not s."is_deleted"`);
  return { pipelineId: r!.pid, stageId: r!.sid };
}
async function newDeal(primary: string | null, when = T0, values: Row = {}): Promise<string> {
  const s = await stage('Qualification');
  const account = primary ? {} : { AccountId: (await create(w.owner, 'Account', { Name: uniq('Acct') })).Id };
  return (await create(later(w.owner, when), 'Deal', {
    Name: uniq('Deal'), PrimaryContactId: primary, PipelineId: s.pipelineId, StageId: s.stageId, CloseDate: '2026-12-15', Amount: 100_000, ...account, ...values,
  })).Id as string;
}
async function touch(contactId: string, when: Date, over: Row = {}): Promise<string> {
  const sid = uniq('src');
  const [id] = await ledger.append(w.owner, 'Touchpoint', [{
    ContactId: contactId, Kind: 'UtmVisit', Channel: 'Referral', SourceType: 'WebSession', SourceId: sid, OccurredAt: when.toISOString(), TouchKey: `WebSession:${sid}`, ...over,
  }]);
  return id!;
}
const stored = (dealId: string, moment?: string) => rows<Row>(db(), sql`select * from "attribution_result" where "deal_id" = ${dealId}
  ${moment ? sql`and "moment" = ${moment}` : sql``} order by "moment", "model", "touchpoint_id" nulls first`);
const comparable = (list: Row[]) => list.map(({ id: _id, created_date: _c, computed_at: _a, ...rest }) => rest);
function sums(list: Row[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of list) out[`${r.moment}:${r.model}`] = (out[`${r.moment}:${r.model}`] ?? 0) + Number(r.weight);
  return out;
}
const sumOf = (m: Map<string | null, number>) => [...m.values()].reduce((a, b) => a + b, 0);
const touches = (n: number, base = T0) => Array.from({ length: n }, (_, i) => ({ id: `t${i}`, at: at(i, base), key: `k${i}` }));

describe('weights', () => {
  for (const model of MODELS) {
    for (const n of [0, 1, 2, 5]) {
      it(`${model} on ${n} touches sums to 10,000`, () => {
        const m = weights(model, touches(n), POS);
        expect(sumOf(m)).toBe(10_000);
        for (const v of m.values()) expect(Number.isInteger(v)).toBe(true);
        if (n === 0) expect([...m.entries()]).toEqual([[null, 10_000]]);
        else expect(m.has(null)).toBe(false);
      });
    }
  }

  it('gives FirstTouch and LastTouch all the credit', () => {
    expect([...weights('FirstTouch', touches(5), POS)]).toEqual([['t0', 10_000]]);
    expect([...weights('LastTouch', touches(5), POS)]).toEqual([['t4', 10_000]]);
  });

  it('splits Linear equally with the remainder to the last touch', () => {
    expect([...weights('Linear', touches(5), POS)]).toEqual([['t0', 2000], ['t1', 2000], ['t2', 2000], ['t3', 2000], ['t4', 2000]]);
    expect([...weights('Linear', touches(3), POS)]).toEqual([['t0', 3333], ['t1', 3333], ['t2', 3334]]);
    const seven = weights('Linear', touches(7), POS);
    expect(sumOf(seven)).toBe(10_000);
    expect(seven.get('t6')).toBe(10_000 - 6 * 1428);
  });

  it('weights PositionBased by first, middle and last shares', () => {
    expect([...weights('PositionBased', touches(1), POS)]).toEqual([['t0', 10_000]]);
    expect([...weights('PositionBased', touches(2), POS)]).toEqual([['t0', 5000], ['t1', 5000]]);
    expect([...weights('PositionBased', touches(3), POS)]).toEqual([['t0', 4000], ['t1', 2000], ['t2', 4000]]);
    expect([...weights('PositionBased', touches(5), POS)]).toEqual([['t0', 4000], ['t1', 666], ['t2', 666], ['t3', 666], ['t4', 4002]]);
    const custom = weights('PositionBased', touches(4), { first: 30, middle: 40, last: 30 });
    expect([...custom]).toEqual([['t0', 3000], ['t1', 2000], ['t2', 2000], ['t3', 3000]]);
  });

  it('orders ties on time by key, whatever the input order', () => {
    const same = new Date('2026-09-01T00:00:00Z');
    const a = { id: 'A', at: same, key: 'WebSession:b' };
    const b = { id: 'B', at: same, key: 'WebSession:a' };
    const c = { id: 'C', at: new Date('2026-08-01T00:00:00Z'), key: 'WebSession:z' };
    for (const model of MODELS) {
      const one = [...weights(model, [a, b, c], POS)];
      const two = [...weights(model, [c, b, a], POS)];
      const three = [...weights(model, [b, a, c], POS)];
      expect(two).toEqual(one);
      expect(three).toEqual(one);
    }
    expect([...weights('FirstTouch', [a, b, c], POS)]).toEqual([['C', 10_000]]);
    expect([...weights('LastTouch', [a, b, c], POS)]).toEqual([['A', 10_000]]);
  });
});

describe('attributeDeal', () => {
  it('stores Unattributed rows for a deal whose contacts have no touches', async () => {
    const deal = await newDeal(await contact());
    expect(await attributeDeal(w.owner, deal, 'Created')).toEqual({ rows: 4 });
    const list = await stored(deal);
    expect(list).toHaveLength(4);
    for (const r of list) {
      expect(r).toMatchObject({ moment: 'Created', channel: 'Unattributed', weight: 10_000, touchpoint_id: null, campaign_id: null });
    }
    expect(list.map((r) => r.model).sort()).toEqual([...MODELS].sort());
  });

  it('respects the lookback window and stops at the moment', async () => {
    const c = await contact();
    const tooOld = await touch(c, at(-91));
    const inside = await touch(c, at(-89));
    const justBefore = await touch(c, at(-1));
    const after = await touch(c, at(2));
    const deal = await newDeal(c);
    await attributeDeal(w.owner, deal, 'Created');
    const ids = new Set((await stored(deal, 'Created')).map((r) => r.touchpoint_id));
    expect(ids.has(inside)).toBe(true);
    expect(ids.has(justBefore)).toBe(true);
    expect(ids.has(tooOld)).toBe(false);
    expect(ids.has(after)).toBe(false);
    expect(Object.values(sums(await stored(deal)))).toEqual([10_000, 10_000, 10_000, 10_000]);
  });

  it('honours a shorter LookbackDays setting', async () => {
    await db().execute(sql`update "attribution_settings" set "lookback_days" = 30`);
    try {
      const c = await contact();
      const old = await touch(c, at(-45));
      const recent = await touch(c, at(-10));
      const deal = await newDeal(c);
      await attributeDeal(w.owner, deal, 'Created');
      const ids = (await stored(deal, 'Created')).map((r) => r.touchpoint_id);
      expect(ids).toContain(recent);
      expect(ids).not.toContain(old);
    } finally {
      await db().execute(sql`update "attribution_settings" set "lookback_days" = 90`);
    }
  });

  it('stores Created and Won separately with the deal amount at each moment', async () => {
    const c = await contact();
    const first = await touch(c, at(-20), { Channel: 'PaidSearch' });
    const deal = await newDeal(c, T0, { Amount: 120_000 });
    const between = await touch(c, at(3), { Channel: 'Email' });
    const wonAt = at(10);
    await update(later(w.owner, at(5)), 'Deal', deal, { Amount: 250_000 });
    await moveDeal(later(w.owner, wonAt), { deal, stage: 'Won' });
    await update(later(w.owner, at(12)), 'Deal', deal, { Amount: 999_999 });
    const afterWon = await touch(c, at(11));

    await attributeDeal(later(w.owner, at(20)), deal, 'Created');
    await attributeDeal(later(w.owner, at(20)), deal, 'Won');
    const created = await stored(deal, 'Created');
    const won = await stored(deal, 'Won');
    expect(new Set(created.map((r) => r.touchpoint_id))).toEqual(new Set([first]));
    expect(new Set(won.map((r) => r.touchpoint_id))).toEqual(new Set([first, between]));
    expect(won.map((r) => r.touchpoint_id)).not.toContain(afterWon);
    expect(new Set(created.map((r) => Number(r.deal_amount)))).toEqual(new Set([120_000]));
    expect(new Set(won.map((r) => Number(r.deal_amount)))).toEqual(new Set([250_000]));
    expect(won.find((r) => r.model === 'LastTouch')).toMatchObject({ touchpoint_id: between, channel: 'Email', weight: 10_000 });
    expect(won.find((r) => r.model === 'FirstTouch')).toMatchObject({ touchpoint_id: first, channel: 'PaidSearch', weight: 10_000 });

    // Recomputing Won leaves Created alone.
    const before = comparable(created);
    await attributeDeal(later(w.owner, at(30)), deal, 'Won');
    expect(comparable(await stored(deal, 'Created'))).toEqual(before);
  });

  it('carries each touch campaign and channel onto its rows', async () => {
    const c = await contact();
    const camp = (await create(w.owner, 'Campaign', { Name: uniq('Camp') }, { system: true })).Id as string;
    const t = await touch(c, at(-3), { CampaignId: camp, Channel: 'PaidSocial' });
    const deal = await newDeal(c);
    await attributeDeal(w.owner, deal, 'Created');
    for (const r of await stored(deal, 'Created')) expect(r).toMatchObject({ touchpoint_id: t, campaign_id: camp, channel: 'PaidSocial', weight: 10_000 });
  });

  it('a won deal marks its contact Converted in the campaigns that touched it; a deal that is only created does not', async () => {
    const c = await contact();
    const camp = (await create(w.owner, 'Campaign', { Name: uniq('Camp') }, { system: true })).Id as string;
    await touch(c, at(-3), { CampaignId: camp, Channel: 'Email' });
    const deal = await newDeal(c);
    await attributeDeal(w.owner, deal, 'Created');
    const member = () => rows<{ status: string }>(db(), sql`select "status" from "campaign_member" where "campaign_id" = ${camp} and "contact_id" = ${c}`);
    expect(await member()).toHaveLength(0);
    await moveDeal(later(w.owner, at(5)), { deal, stage: 'Won' });
    await attributeDeal(later(w.owner, at(6)), deal, 'Won');
    expect(await member()).toEqual([{ status: 'Converted' }]);
  });

  it('merges the touches of every deal contact', async () => {
    const c1 = await contact();
    const c2 = await contact();
    const c3 = await contact();
    const t1 = await touch(c1, at(-5));
    const t2 = await touch(c2, at(-4));
    const t3 = await touch(c3, at(-3));
    const deal = await newDeal(c1);
    await addDealContact(w.owner, { deal, contact: c2 });
    await attributeDeal(w.owner, deal, 'Created');
    const linear = (await stored(deal, 'Created')).filter((r) => r.model === 'Linear');
    expect(linear.map((r) => [r.touchpoint_id, r.weight]).sort()).toEqual([[t1, 5000], [t2, 5000]].sort());
    expect(linear.map((r) => r.touchpoint_id)).not.toContain(t3);

    // A deal with no primary contact still reads its deal contacts.
    const noPrimary = await newDeal(null);
    await addDealContact(w.owner, { deal: noPrimary, contact: c3 });
    await attributeDeal(w.owner, noPrimary, 'Created');
    expect(new Set((await stored(noPrimary, 'Created')).map((r) => r.touchpoint_id))).toEqual(new Set([t3]));
  });

  it('is identical on replay and replaces the previous rows', async () => {
    const c = await contact();
    for (let i = 0; i < 5; i++) await touch(c, at(-10 + i));
    const deal = await newDeal(c);
    await attributeDeal(w.owner, deal, 'Created');
    const first = comparable(await stored(deal));
    expect(first.length).toBeGreaterThan(4);
    await attributeDeal(later(w.owner, at(1)), deal, 'Created');
    await attributeDeal(later(w.owner, at(2)), deal, 'Created');
    expect(comparable(await stored(deal))).toEqual(first);

    // A late-arriving touch inside the window changes the set; no stale row survives.
    const late = await touch(c, at(-30));
    await attributeDeal(w.owner, deal, 'Created');
    const next = await stored(deal);
    expect(next.find((r) => r.model === 'FirstTouch')!.touchpoint_id).toBe(late);
    expect(next.filter((r) => r.model === 'FirstTouch')).toHaveLength(1);
    expect(Object.values(sums(next))).toEqual([10_000, 10_000, 10_000, 10_000]);
  });

  it('replaces atomically: a failure while inserting keeps the old rows', async () => {
    const c = await contact();
    await touch(c, at(-2));
    const deal = await newDeal(c);
    await attributeDeal(w.owner, deal, 'Created');
    const before = comparable(await stored(deal));
    await touch(c, at(-1));
    const failing: Ctx = { ...w.owner, db: failOn(db(), /insert into "attribution_result"/i) };
    expect(await code(attributeDeal(failing, deal, 'Created'))).not.toBe('OK');
    expect(comparable(await stored(deal))).toEqual(before);
  });

  it('refuses a deal that does not exist', async () => {
    expect(await code(attributeDeal(w.owner, 'dea_missing', 'Created'))).toBe('NOT_FOUND');
  });
});

describe('triggers', () => {
  const jobsFor = (deal: string) => rows<Row>(db(), sql`select "kind", "dedupe_key", "payload" from "job" where "dedupe_key" like ${'attr:' + deal + ':%'} order by "dedupe_key"`);

  it('enqueues Created on deal create and Won when the deal is won, then the jobs compute', async () => {
    const c = await contact();
    await touch(c, at(-2));
    const deal = await newDeal(c);
    expect((await jobsFor(deal)).map((j) => [j.kind, j.dedupe_key])).toEqual([['attr.deal', `attr:${deal}:Created`]]);

    await update(later(w.owner, at(1)), 'Deal', deal, { NextStep: 'Call back' });
    expect(await jobsFor(deal)).toHaveLength(1);

    await moveDeal(later(w.owner, at(2)), { deal, stage: 'Won' });
    expect((await jobsFor(deal)).map((j) => [j.kind, j.dedupe_key])).toEqual([['attr.deal', `attr:${deal}:Created`], ['attr.deal', `attr:${deal}:Won`]]);

    // A second save while Won enqueues nothing more.
    await update(later(w.owner, at(3)), 'Deal', deal, { NextStep: 'Kick-off' });
    expect(await jobsFor(deal)).toHaveLength(2);

    for (let i = 0; i < 20 && (await rows(db(), sql`select 1 from "job" where "dedupe_key" like ${'attr:' + deal + ':%'} and "status" <> 'Done'`)).length; i++) {
      await tick(db(), { now: at(4), limit: 50 });
    }
    const list = await stored(deal);
    expect(sums(list)).toEqual({
      'Created:FirstTouch': 10_000, 'Created:LastTouch': 10_000, 'Created:Linear': 10_000, 'Created:PositionBased': 10_000,
      'Won:FirstTouch': 10_000, 'Won:LastTouch': 10_000, 'Won:Linear': 10_000, 'Won:PositionBased': 10_000,
    });
  });
});

describe('dealAttribution', () => {
  async function userWith(name: string, perms: string[]): Promise<Ctx> {
    const email = `${uniq(name).toLowerCase()}@example.test`;
    const u = await create(w.owner, 'User', { FirstName: name, Email: email, UserType: 'Employee' });
    for (const permission of perms) await grantPermission(w.owner, { user: u.Id as string, permission });
    return w.as(email);
  }

  it('returns the deal rows to a viewer who may see the deal, with revenue only when allowed', async () => {
    const c = await contact();
    const t = await touch(c, at(-2));
    const deal = await newDeal(c);
    await attributeDeal(w.owner, deal, 'Created');
    const mine = await dealAttribution(w.owner, deal);
    expect(mine).toHaveLength(4);
    expect(mine.every((r) => r.DealId === deal && r.TouchpointId === t && r.DealAmount === 100_000)).toBe(true);

    const noMoney = await userWith('Viewer', ['reports.view', 'crm.view', 'crm.viewAll']);
    const seen = await dealAttribution(noMoney, deal);
    expect(seen).toHaveLength(4);
    expect(seen.every((r) => !('DealAmount' in r))).toBe(true);
  });

  it('refuses without reports.view and hides deals the viewer cannot see', async () => {
    const deal = await newDeal(await contact());
    await attributeDeal(w.owner, deal, 'Created');
    const noReports = await userWith('NoReports', ['crm.view', 'crm.viewAll']);
    expect(await code(dealAttribution(noReports, deal))).toBe('PERMISSION_DENIED');
    const ownOnly = await userWith('OwnOnly', ['reports.view', 'crm.view']);
    expect(await code(dealAttribution(ownOnly, deal))).toBe('NOT_FOUND');
    expect(await code(dealAttribution(w.owner, 'dea_missing'))).toBe('NOT_FOUND');
  });
});

describe('recomputeAll', () => {
  it('batches over 5,000 existing deals with a fixed number of queries per batch', async () => {
    const tag = uniq('bulk');
    const contacts = [await contact(), await contact(), await contact()];
    const [t0] = [await touch(contacts[0]!, at(-3)), await touch(contacts[1]!, at(-2)), await touch(contacts[1]!, at(-1))];
    const s = await stage('Qualification');
    const iso = T0.toISOString();
    await db().execute(sql`insert into "deal" ("id", "name", "owner_id", "created_date", "created_by_id", "last_modified_date", "last_modified_by_id",
        "system_modstamp", "is_deleted", "primary_contact_id", "pipeline_id", "stage_id", "amount", "close_date", "status")
      select ${tag} || '-' || lpad(g::text, 5, '0'), 'Bulk ' || g, ${w.owner.actor.userId}, ${iso}::timestamptz, ${w.owner.actor.userId},
        ${iso}::timestamptz, ${w.owner.actor.userId}, ${iso}::timestamptz, false,
        (array[${contacts[0]!}, ${contacts[1]!}, ${contacts[2]!}])[1 + g % 3], ${s.pipelineId}, ${s.stageId}, 5000, '2026-12-15', 'Open'
      from generate_series(1, 5000) g`);
    const [{ n: total }] = await rows<{ n: number }>(db(), sql`select count(*)::int as n from "deal" where not "is_deleted"`) as [{ n: number }];

    const counter = { n: 0 };
    const counted: Ctx = { ...w.owner, db: countQueries(db(), counter), inTx: true };
    const batch = 500;
    const res = await recomputeAll(counted, { batch });
    expect(res.deals).toBe(total);

    const batches = Math.ceil(total / batch) + 1; // the last, empty page ends the loop
    expect(counter.n).toBeLessThanOrEqual(batches * 12 + 4);
    expect(counter.n).toBeLessThan(total / 20);

    const [{ n }] = await rows<{ n: number }>(db(), sql`select count(*)::int as n from "attribution_result" where "deal_id" like ${tag + '-%'} and "moment" = 'Created'`) as [{ n: number }];
    expect(n).toBeGreaterThanOrEqual(5000 * 4);
    const bad = await rows(db(), sql`select "deal_id", "model", sum("weight") as s from "attribution_result" where "deal_id" like ${tag + '-%'}
      group by "deal_id", "moment", "model" having sum("weight") <> 10000 limit 1`);
    expect(bad).toEqual([]);
    const firstOfC0 = await rows<Row>(db(), sql`select "touchpoint_id" from "attribution_result" where "deal_id" = ${tag + '-00003'} and "model" = 'FirstTouch'`);
    expect(firstOfC0.map((r) => r.touchpoint_id)).toEqual([t0]);

    // A second run yields the same rows (replay) and the same query count.
    const snapshot = comparable(await stored(`${tag}-00002`));
    const again = { n: 0 };
    await recomputeAll({ ...w.owner, db: countQueries(db(), again), inTx: true }, { batch });
    expect(again.n).toBe(counter.n);
    expect(comparable(await stored(`${tag}-00002`))).toEqual(snapshot);
  }, 180_000);

  it('needs marketing.configure', async () => {
    const email = `${uniq('rc').toLowerCase()}@example.test`;
    const u = await create(w.owner, 'User', { FirstName: 'Rc', Email: email, UserType: 'Employee' });
    await grantPermission(w.owner, { user: u.Id as string, permission: 'reports.view' });
    expect(await code(recomputeAll(await w.as(email)))).toBe('PERMISSION_DENIED');
  });
});

// ── db wrappers ───────────────────────────────────────────────────────────────────────────────────
const dialect = new PgDialect();
const textOf = (q: unknown) => (q && typeof q === 'object' && 'queryChunks' in (q as object) ? dialect.sqlToQuery(q as SQL).sql : String(q));

/** Counts every statement run through execute, on the db and inside any transaction it opens. */
function countQueries(base: Db, counter: { n: number }): Db {
  return wrap(base, () => { counter.n++; });
}
/** Throws on the first statement matching `re`, inside or outside a transaction. */
function failOn(base: Db, re: RegExp): Db {
  return wrap(base, (q) => { if (re.test(textOf(q))) throw new Error('injected failure'); });
}
function wrap(base: Db, before: (q: unknown) => void): Db {
  return new Proxy(base, {
    get(target, prop, recv) {
      if (prop === 'execute') return async (q: unknown) => { before(q); return target.execute(q as SQL); };
      if (prop === 'transaction') {
        const run = target.transaction.bind(target) as (f: (tx: Db) => Promise<unknown>, c?: unknown) => Promise<unknown>;
        return (fn: (tx: Db) => Promise<unknown>, cfg?: unknown) => run((tx) => fn(wrap(tx, before)), cfg);
      }
      return Reflect.get(target, prop, recv);
    },
  });
}
