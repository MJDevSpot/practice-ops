/** 6.F5: conversion uploads are committed Sending before the platform call, sent outside any transaction, and recorded per row. */
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Db, type Row } from '../src/db/client';
import { chooseAccounts, finishConnect, setConversionSettings, startConnect } from '../src/marketing/ads';
import { planConversions, sendClaimed, sendNow, sendPending, SENDING_TIMEOUT_MINUTES } from '../src/marketing/ads-conversions';
import { AD_PLATFORMS } from '../src/marketing/ads-objects';
import { fakeAdAdapter, setAdAdapter, type AdAdapter, type AdPlatform, type ConversionMap, type FakeSeed } from '../src/marketing/ads-types';
import type { Ctx } from '../src/platform/context';
import { enqueue, tick, type JobInfo } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

let w: World;
let seq = 0;
const uniq = (s: string) => `${s}${++seq}`;
const NOW = new Date('2026-11-12T15:00:00Z');
const MIN = 60_000;
const DAY = 86_400_000;
const daysAgo = (d: number) => new Date(NOW.getTime() - d * DAY).toISOString();
const later = (ms: number) => new Date(NOW.getTime() + ms);
const gclid = () => `Cj0KCQiA${uniq('x')}_${'AbCdEfGhIj0123456789'.repeat(4)}BwE`;

const accounts = {} as Record<AdPlatform, string>;
const savedEnv = process.env.VERCEL_ENV;
const MAPS: Record<AdPlatform, ConversionMap> = {
  Google: { won: { action: 'customers/1234567890/conversionActions/987654321' } },
  Meta: { won: { action: 'Purchase' } },
  LinkedIn: { won: { action: 'urn:lla:llaPartnerConversion:13579' } },
};

/** Installs a fake adapter whose sendConversions runs `around` (which may delay, probe or hang) before the real fake answers. */
function install(p: AdPlatform, around?: (keys: string[]) => Promise<void>, seed: Partial<FakeSeed> = {}) {
  const real = fakeAdAdapter(p, seed);
  const keys: string[][] = [];
  const a: AdAdapter = {
    ...real,
    async sendConversions(t, req) {
      const ks = ((req.body as { rows: { id: string }[] }).rows).map((r) => r.id);
      keys.push(ks);
      if (around) await around(ks);
      return real.sendConversions(t, req);
    },
  };
  setAdAdapter(p, a);
  return { keys, sentKeys: () => keys.flat() };
}

beforeAll(async () => {
  w = await world();
  await addUser(w, 'Marketa', 'Marketing');
  for (const p of AD_PLATFORMS) {
    setAdAdapter(p, fakeAdAdapter(p));
    const { url } = await startConnect(w.owner, p);
    const done = await finishConnect(w.handle.db, { platform: p, code: uniq('code'), state: new URL(url).searchParams.get('state')!, now: w.owner.now });
    const [acct] = await chooseAccounts(w.owner, done.pendingId, [done.accounts[0]!.externalId]);
    accounts[p] = acct!.Id as string;
    await setConversionSettings(w.owner, accounts[p], { map: MAPS[p], enabled: true, dryRun: true });
  }
  await setConversionSettings(w.owner, accounts.Google, { enabled: true, dryRun: false });
  process.env.VERCEL_ENV = 'production';
});

afterEach(async () => {
  for (const p of AD_PLATFORMS) setAdAdapter(p, fakeAdAdapter(p));
  // Leave nothing claimable for the next test: earlier rows are settled by a run far in the future.
  await sendPending(w.owner, { now: later(30 * DAY), limit: 5000 });
});

afterAll(() => {
  if (savedEnv === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = savedEnv;
});

async function googleDeal(): Promise<{ dealId: string; key: string; id: string }> {
  const c = await create(w.owner, 'Contact', { LastName: uniq('Buyer'), Email: `${uniq('buyer')}@example.com` });
  const visitorId = uniq('vis').padEnd(22, 'v');
  await ledger.append(w.owner, 'Visitor', [{ VisitorId: visitorId, ContactId: c.Id, FirstSeenAt: daysAgo(400) }]);
  await ledger.append(w.owner, 'WebSession', [{
    SessionId: uniq('ses').padEnd(22, 's'), VisitorId: visitorId, StartedAt: daysAgo(3), LastAt: daysAgo(3), UserAgent: 'Mozilla/5.0', LandingPath: '/',
    IsBot: false, PageViews: 1, ClickIds: { gclid: gclid(), capturedAt: daysAgo(3) },
  }]);
  const [pl] = await rows<{ id: string }>(w.handle.db, sql`select "id" from "pipeline" where "name" = 'Sales'`);
  const [st] = await rows<{ id: string }>(w.handle.db, sql`select s."id" from "pipeline_stage" s where s."pipeline_id" = ${pl!.id} and s."name" = 'Qualification'`);
  const d = await create(w.owner, 'Deal', { Name: uniq('Deal'), PrimaryContactId: c.Id, PipelineId: pl!.id, StageId: st!.id, Amount: 1_250_000, CloseDate: '2026-12-01' });
  const [g] = (await planConversions(w.owner, d.Id as string, 'Won', NOW)).filter((u) => u.Platform === 'Google');
  return { dealId: d.Id as string, key: g!.UploadKey as string, id: g!.Id as string };
}
const row = async (id: string) => (await rows<Row>(w.handle.db, sql`select * from "conversion_upload" where "id" = ${id}`))[0]!;

/** A ctx whose db counts open transactions, so a probe can tell whether the caller holds one. */
function counting(ctx: Ctx) {
  const state = { open: 0, opened: 0 };
  const base = ctx.db as unknown as Record<PropertyKey, unknown>;
  const db = new Proxy(base, {
    get(t, k) {
      if (k === 'transaction') {
        return (fn: (tx: unknown) => Promise<unknown>, ...rest: unknown[]) =>
          (t.transaction as (...a: unknown[]) => Promise<unknown>).call(t, async (tx: unknown) => {
            state.open++; state.opened++;
            try { return await fn(tx); } finally { state.open--; }
          }, ...rest);
      }
      const v = Reflect.get(t, k, t);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  }) as unknown as Db;
  return { ctx: { ...ctx, db, inTx: false }, state };
}

describe('sendPending: claim, send outside a transaction, record per row', () => {
  it('no transaction is open during the platform call; the rows are already committed as Sending and another run skips them', async () => {
    const a = await googleDeal();
    const b = await googleDeal();
    const probe: { open: number; statuses: string[]; concurrent: { sent: number; failed: number } | null; openedBefore: number } = { open: -1, statuses: [], concurrent: null, openedBefore: 0 };
    const c = counting(w.owner);
    let inner = false;
    const g = install('Google', async () => {
      if (inner) return;
      probe.open = c.state.open;
      probe.openedBefore = c.state.opened;
      if (probe.open !== 0) return; // a held transaction would block the reads below on a single-connection database
      probe.statuses = (await rows<{ status: string }>(w.handle.db, sql`select "status" from "conversion_upload" where "id" in (${a.id}, ${b.id}) order by "id"`)).map((r) => r.status);
      inner = true;
      probe.concurrent = await sendPending(w.owner, { now: NOW }); // a concurrent run: does not block, does not claim the Sending rows
      inner = false;
    }, { failKeys: [b.key] });
    const r = await sendPending(c.ctx, { now: NOW });
    expect(probe.open).toBe(0);
    expect(probe.statuses).toEqual(['Sending', 'Sending']);
    expect(probe.concurrent).toMatchObject({ sent: 0, failed: 0 });
    expect(g.sentKeys().filter((k) => k === a.key || k === b.key).sort()).toEqual([a.key, b.key].sort());
    // Outcomes per row, each in its own transaction after the call.
    expect(c.state.opened - probe.openedBefore).toBeGreaterThanOrEqual(2);
    expect(await row(a.id)).toMatchObject({ status: 'Sent', attempts: 1, response_code: 200, error: null });
    expect(await row(b.id)).toMatchObject({ status: 'Failed', attempts: 1 });
    expect(String((await row(b.id)).error)).toContain('Rejected');
    expect(r).toMatchObject({ sent: 1, failed: 1 });
  });

  it('a crash after the commit leaves Sending; nothing re-sends it before the timeout, one run after it re-sends with the same UploadKey', async () => {
    const a = await googleDeal();
    let hung!: () => void;
    const reached = new Promise<void>((res) => { hung = res; });
    let first = true;
    const g = install('Google', async (ks) => {
      if (first && ks.includes(a.key)) { first = false; hung(); await new Promise(() => {}); } // the process dies mid-call
    });
    void sendPending(w.owner, { now: NOW });
    await reached;
    expect(await row(a.id)).toMatchObject({ status: 'Sending', attempts: 1 });
    expect(new Date((await row(a.id)).sent_at as string).toISOString()).toBe(NOW.toISOString());

    await sendPending(w.owner, { now: later(MIN) });
    await sendPending(w.owner, { now: later((SENDING_TIMEOUT_MINUTES - 1) * MIN) });
    expect(g.sentKeys().filter((k) => k === a.key)).toHaveLength(1); // only the crashed attempt
    expect(await row(a.id)).toMatchObject({ status: 'Sending' });
    expect(await sendNow(w.owner, a.id)).toMatchObject({ Status: 'Sending' }); // in flight: a person cannot send it twice either
    expect(g.sentKeys().filter((k) => k === a.key)).toHaveLength(1);

    await sendPending(w.owner, { now: later((SENDING_TIMEOUT_MINUTES + 1) * MIN) });
    expect(g.sentKeys().filter((k) => k === a.key)).toHaveLength(2); // the re-send carries the same UploadKey
    expect(await row(a.id)).toMatchObject({ status: 'Sent', attempts: 2 });
    await sendPending(w.owner, { now: later(DAY) });
    expect(g.sentKeys().filter((k) => k === a.key)).toHaveLength(2);
  });

  it('a stale Sending row that has used every attempt becomes Failed and is not re-sent', async () => {
    const a = await googleDeal();
    await ledger.update(w.owner, 'ConversionUpload', [a.id], { Status: 'Sending', Attempts: 5, SentAt: NOW.toISOString() });
    const g = install('Google');
    await sendPending(w.owner, { now: later((SENDING_TIMEOUT_MINUTES + 1) * MIN) });
    expect(g.sentKeys()).not.toContain(a.key);
    expect(await row(a.id)).toMatchObject({ status: 'Failed', attempts: 5 });
    expect(String((await row(a.id)).error)).toMatch(/answer/i);
  });

  it('outside production the rows are dry runs and nothing is claimed Sending or sent', async () => {
    process.env.VERCEL_ENV = 'preview';
    try {
      const a = await googleDeal();
      const g = install('Google');
      expect(await sendPending(w.owner, { now: NOW })).toMatchObject({ dryRun: 1, sent: 0 });
      expect(g.keys).toEqual([]);
      expect(await row(a.id)).toMatchObject({ status: 'DryRun' });
    } finally {
      process.env.VERCEL_ENV = 'production';
    }
  });
});

describe('the ads.convert job', () => {
  it('claims and commits Sending; ads.convert.send makes the call and records the outcome', async () => {
    const a = await googleDeal();
    const g = install('Google');
    await enqueue(w.owner, 'ads.convert', { dealId: a.dealId, event: 'Won', at: NOW.toISOString() }, { dedupeKey: uniq('f5job') });
    await tick(w.handle.db, { now: NOW, limit: 50 });
    await tick(w.handle.db, { now: NOW, limit: 50 });
    expect(await row(a.id)).toMatchObject({ status: 'Sent', attempts: 1 });
    expect(g.sentKeys().filter((k) => k === a.key)).toHaveLength(1);
    const jobs = await rows<{ kind: string; status: string; payload: { ids: string[] } }>(w.handle.db,
      sql`select "kind", "status", "payload" from "job" where "kind" = 'ads.convert.send' order by "created_date" desc`);
    expect(jobs.find((j) => j.payload.ids.includes(a.id))).toMatchObject({ status: 'Done' });
  });

  it('a retried send job sends nothing (the row waits for the timeout); a send job past the timeout sends nothing either', async () => {
    const a = await googleDeal();
    let release!: () => void;
    const reached = new Promise<void>((res) => { release = res; });
    let first = true;
    const g = install('Google', async (ks) => { if (first && ks.includes(a.key)) { first = false; release(); await new Promise(() => {}); } });
    void sendPending(w.owner, { now: NOW });
    await reached;
    const payload = { ids: [a.id], claimedAt: NOW.toISOString() };
    const job = (attempt: number): JobInfo => ({ id: 'job_test', kind: 'ads.convert.send', attempt, maxAttempts: 2, runAt: NOW.toISOString(), dedupeKey: null });
    await sendClaimed({ ...w.owner, now: later(MIN) }, payload, job(2));
    await sendClaimed({ ...w.owner, now: later((SENDING_TIMEOUT_MINUTES + 1) * MIN) }, payload, job(1));
    expect(g.sentKeys().filter((k) => k === a.key)).toHaveLength(1);
    expect(await row(a.id)).toMatchObject({ status: 'Sending' });
    await sendClaimed({ ...w.owner, now: later(MIN) }, payload, job(1));
    expect(g.sentKeys().filter((k) => k === a.key)).toHaveLength(2);
    expect(await row(a.id)).toMatchObject({ status: 'Sent' });
  });
});
