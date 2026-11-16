/**
 * Package 5.P: fixed reports. A hand-computed fixture (3 campaigns, 2 ad accounts, 6 deals, 3 contracts with recognised
 * revenue and closed-period financials) reproduces every cell of the campaign revenue report under each model.
 *
 * Range: 2026-10-01 to 2026-10-31. Every timestamp is 12:00 UTC (the same calendar day in every user's time zone).
 *
 * Campaigns: Alpha (utm alpha, PaidSearch), Beta (utm beta, Email), Gamma (utm gamma, PaidSocial).
 * Spend (Campaign level, October): Google g-100→Alpha 30,000 + 20,000; g-200→Beta 40,000; Meta m-300→Gamma 25,000 + 5,000;
 *   m-999 unmapped 12,000. Not counted: g-100 on 09-30 (99,999) and an AdGroup row in range (77,777).
 * Leads (contacts created in October, by FirstTouch campaign): L1 Alpha, L2 Alpha, L3 Beta, L4 Gamma, L5 none.
 *   L6 (Beta, created 09-20) and L7 (Gamma, created 11-02) are outside the range.
 * Touches: L1 Alpha 10-01, Beta 10-05, Gamma 10-15 · L2 Alpha 09-01 · L3 Beta 10-02 · L4 Gamma 10-03, Alpha 10-08 ·
 *   L5 none · L6 Beta 09-19, Gamma 10-19.
 * Deals: D1 L1 created 10-10 won 10-20 $1,000 · D2 L3 created 10-12 won 10-25 $2,000 · D3 L4 created 10-14 open $3,000 ·
 *   D4 L5 created 10-16 won 10-28 $500 · D5 L2 created 09-15 won 10-18 $4,000 · D6 L6 created 10-20 won 11-05 $1,500 (Sam's).
 * Contracts: K1 from D1 (recognised 10-15 50,000 + 10-31 30,000; scheduled 10-20 77,777 not counted), K2 from D5 (10-05
 *   120,000), K3 from D2 (10-28 80,000). Margin (current rows, closed October): P1 40,000 (stale v1 11,111 not counted;
 *   September 9,999 outside), P2 70,000, P3 25,000; November is open (P1 5,555 never counted).
 */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { moveDeal } from '../src/crm/deals';
import { rows } from '../src/db/client';
import { revokePermission } from '../src/domain/access';
import { periodFor } from '../src/domain/core';
import type { AttributionModel } from '../src/marketing/ads-types';
import { attributeDeal } from '../src/marketing/attribution';
import { attributionReport, campaignRevenueReport, funnelReport, velocityReport } from '../src/marketing/reports-revenue';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const at = (day: string) => new Date(`${day}T12:00:00Z`);
const later = (ctx: Ctx, day: string): Ctx => ({ ...ctx, now: at(day) });
const OCT = { from: '2026-10-01', to: '2026-10-31' };

let w: World;
let sam: Ctx;
let mia: Ctx;
let pia: Ctx;
const db = () => w.handle.db;
const camp: Record<string, string> = {};

async function stage(name: string): Promise<{ pipelineId: string; stageId: string }> {
  const [r] = await rows<{ pid: string; sid: string }>(db(), sql`select p."id" as pid, s."id" as sid from "pipeline" p
    join "pipeline_stage" s on s."pipeline_id" = p."id" where p."name" = 'Sales' and s."name" = ${name} and not s."is_deleted"`);
  return { pipelineId: r!.pid, stageId: r!.sid };
}

async function lead(name: string, day: string, utm?: string): Promise<string> {
  const c = await create(later(w.owner, day), 'Contact', { LastName: name, Email: `${name.toLowerCase()}@example.com` });
  if (utm) {
    await rows(db(), sql`update "contact" set "first_touch" = ${JSON.stringify({ utm: { utm_source: 'x', utm_campaign: utm }, at: at(day).toISOString() })}::jsonb
      where "id" = ${c.Id as string}`);
  }
  return c.Id as string;
}

let touchSeq = 0;
async function touch(contactId: string, day: string, campaign: string, channel: string): Promise<void> {
  const sid = `p5p-${++touchSeq}`;
  await ledger.append(w.owner, 'Touchpoint', [{
    ContactId: contactId, Kind: 'UtmVisit', Channel: channel, CampaignId: camp[campaign], SourceType: 'WebSession', SourceId: sid,
    OccurredAt: at(day).toISOString(), TouchKey: `WebSession:${sid}`,
  }]);
}

async function deal(ctx: Ctx, name: string, contactId: string, day: string, amount: number): Promise<string> {
  const s = await stage('Qualification');
  return (await create(later(ctx, day), 'Deal', {
    Name: name, PrimaryContactId: contactId, PipelineId: s.pipelineId, StageId: s.stageId, CloseDate: '2026-12-15', Amount: amount,
  })).Id as string;
}

async function contract(name: string, dealId: string, accountId: string): Promise<string> {
  const k = await create(w.owner, 'Contract', { Name: name, AccountId: accountId, StartDate: '2026-10-01', OriginatingDealId: dealId });
  return (await create(w.owner, 'Project', { Name: `${name} project`, ContractId: k.Id })).Id as string;
}

async function revenue(projectId: string, day: string, amount: number, recognised = true): Promise<void> {
  const r = await create(w.owner, 'ProjectRevenue', { ProjectId: projectId, RevenueDate: day, Amount: amount });
  if (recognised) await rows(db(), sql`update "project_revenue" set "status" = 'Recognized' where "id" = ${r.Id as string}`);
}

async function financials(projectId: string, periodId: string, version: number, margin: number, current = true): Promise<void> {
  await create(w.owner, 'ProjectFinancials', {
    Name: `fin ${version}`, ProjectId: projectId, FinancialPeriodId: periodId, PeriodVersion: version, IsCurrent: current,
    Revenue: margin * 2, LaborCost: margin, ExpenseCost: 0, TotalCost: margin, Margin: margin,
  }, { system: true });
}

beforeAll(async () => {
  w = await world();
  const s = await addUser(w, 'Sam', 'Sales');
  await revokePermission(w.owner, { user: s.user.Id as string, permission: 'crm.viewAll' });
  sam = await w.as('sam@example.test');
  mia = (await addUser(w, 'Mia', 'Marketing')).ctx;
  pia = (await addUser(w, 'Pia', 'Contributor')).ctx;

  for (const [key, name] of [['alpha', 'Alpha Search'], ['beta', 'Beta Email'], ['gamma', 'Gamma Social']] as const) {
    camp[key] = (await create(w.owner, 'Campaign', { Name: name, UtmCampaign: key, Status: 'Active' }, { system: true })).Id as string;
  }

  // Two ad accounts, four campaign-level entities (one unmapped), spend in and around October.
  const google = (await create(w.owner, 'AdAccount', { Name: 'Google main', Platform: 'Google', ExternalAccountId: '111-222-3333', Currency: 'USD' }, { system: true })).Id;
  const meta = (await create(w.owner, 'AdAccount', { Name: 'Meta main', Platform: 'Meta', ExternalAccountId: 'act_4455', Currency: 'USD' }, { system: true })).Id;
  const entity = (account: unknown, ext: string, campaign?: string) => create(w.owner, 'AdEntity', {
    Name: ext, AdAccountId: account, Level: 'Campaign', ExternalId: ext, ...(campaign ? { CampaignId: camp[campaign], MappedBy: 'Manual' } : {}),
  }, { system: true });
  await entity(google, 'g-100', 'alpha');
  await entity(google, 'g-200', 'beta');
  await entity(meta, 'm-300', 'gamma');
  await entity(meta, 'm-999');
  const spend = (account: unknown, ext: string, date: string, cost: number, level = 'Campaign', entityExt = ext) => ({
    AdAccountId: account, Level: level, EntityExternalId: entityExt, CampaignExternalId: ext, Date: date, Currency: 'USD', Cost: cost,
    Impressions: 1000, Clicks: 10, ImportedAt: at('2026-11-01').toISOString(),
  });
  await ledger.append(w.owner, 'AdSpendDaily', [
    spend(google, 'g-100', '2026-10-03', 30_000), spend(google, 'g-100', '2026-10-17', 20_000), spend(google, 'g-100', '2026-09-30', 99_999),
    spend(google, 'g-100', '2026-10-03', 77_777, 'AdGroup', 'g-100-ag1'),
    spend(google, 'g-200', '2026-10-09', 40_000),
    spend(meta, 'm-300', '2026-10-01', 25_000), spend(meta, 'm-300', '2026-10-31', 5_000),
    spend(meta, 'm-999', '2026-10-12', 12_000),
  ]);

  // Leads and touches.
  const L1 = await lead('Lead1', '2026-10-02', 'alpha');
  const L2 = await lead('Lead2', '2026-10-03', 'alpha');
  const L3 = await lead('Lead3', '2026-10-04', 'beta');
  const L4 = await lead('Lead4', '2026-10-05', 'gamma');
  const L5 = await lead('Lead5', '2026-10-06');
  const L6 = await lead('Lead6', '2026-09-20', 'beta');
  await lead('Lead7', '2026-11-02', 'gamma');
  await touch(L1, '2026-10-01', 'alpha', 'PaidSearch');
  await touch(L1, '2026-10-05', 'beta', 'Email');
  await touch(L1, '2026-10-15', 'gamma', 'PaidSocial');
  await touch(L2, '2026-09-01', 'alpha', 'PaidSearch');
  await touch(L3, '2026-10-02', 'beta', 'Email');
  await touch(L4, '2026-10-03', 'gamma', 'PaidSocial');
  await touch(L4, '2026-10-08', 'alpha', 'PaidSearch');
  await touch(L6, '2026-09-19', 'beta', 'Email');
  await touch(L6, '2026-10-19', 'gamma', 'PaidSocial');

  // Deals: five of the owner's, one of Sam's.
  const D1 = await deal(w.owner, 'D1', L1, '2026-10-10', 100_000);
  const D2 = await deal(w.owner, 'D2', L3, '2026-10-12', 200_000);
  const D3 = await deal(w.owner, 'D3', L4, '2026-10-14', 300_000);
  const D4 = await deal(w.owner, 'D4', L5, '2026-10-16', 50_000);
  const D5 = await deal(w.owner, 'D5', L2, '2026-09-15', 400_000);
  const D6 = await deal(sam, 'D6', L6, '2026-10-20', 150_000);
  await moveDeal(later(w.owner, '2026-10-20'), { deal: D1, stage: 'Won' });
  await moveDeal(later(w.owner, '2026-10-25'), { deal: D2, stage: 'Won' });
  await moveDeal(later(w.owner, '2026-10-28'), { deal: D4, stage: 'Won' });
  await moveDeal(later(w.owner, '2026-10-18'), { deal: D5, stage: 'Won' });
  await moveDeal(later(sam, '2026-11-05'), { deal: D6, stage: 'Won' });
  for (const d of [D1, D2, D3, D4, D5, D6]) {
    await attributeDeal(w.owner, d, 'Created');
    await attributeDeal(w.owner, d, 'Won');
  }

  // Contracts, recognised revenue, closed-period financials.
  const account = (await create(w.owner, 'Account', { Name: 'Revenue Client' })).Id as string;
  const P1 = await contract('K1', D1, account);
  const P2 = await contract('K2', D5, account);
  const P3 = await contract('K3', D2, account);
  await revenue(P1, '2026-10-15', 50_000);
  await revenue(P1, '2026-10-31', 30_000);
  await revenue(P1, '2026-10-20', 77_777, false);
  await revenue(P1, '2026-11-10', 99_999, false);
  await revenue(P2, '2026-10-05', 120_000);
  await revenue(P3, '2026-10-28', 80_000);
  const sep = (await periodFor(w.owner, '2026-09-15')).Id as string;
  const oct = (await periodFor(w.owner, '2026-10-15')).Id as string;
  const nov = (await periodFor(w.owner, '2026-11-15')).Id as string;
  await financials(P1, sep, 1, 9_999);
  await financials(P1, oct, 1, 11_111, false);
  await financials(P1, oct, 2, 40_000);
  await financials(P2, oct, 1, 70_000);
  await financials(P3, oct, 1, 25_000);
  await financials(P1, nov, 1, 5_555);
  await rows(db(), sql`update "financial_period" set "status" = 'Closed' where "id" in (${sep}, ${oct})`);
}, 180_000);

const ALL = ['campaign', 'spend', 'leads', 'dealsCreated', 'dealsWon', 'wonAmount', 'contractRevenue', 'margin', 'costPerLead', 'returnOnSpend'];
type Cells = [string, ...(number | null)[]];
const UNMAPPED: Cells = ['Unmapped spend', 12_000, null, null, null, null, null, null, null, null];

// campaign, spend, leads, dealsCreated, dealsWon, wonAmount, contractRevenue, margin, costPerLead, returnOnSpend
const EXPECTED: Record<AttributionModel, Cells[]> = {
  FirstTouch: [
    ['Alpha Search', 50_000, 2, 1, 2, 500_000, 200_000, 110_000, 25_000, 4],
    ['Beta Email', 40_000, 1, 2, 1, 200_000, 80_000, 25_000, 40_000, 2],
    ['Gamma Social', 30_000, 1, 1, 0, 0, 0, 0, 30_000, 0],
    UNMAPPED,
    ['Unattributed', null, 1, 1, 1, 50_000, 0, 0, null, null],
  ],
  LastTouch: [
    ['Alpha Search', 50_000, 2, 1, 1, 400_000, 120_000, 70_000, 25_000, 2.4],
    ['Beta Email', 40_000, 1, 2, 1, 200_000, 80_000, 25_000, 40_000, 2],
    ['Gamma Social', 30_000, 1, 1, 1, 100_000, 80_000, 40_000, 30_000, 2.67],
    UNMAPPED,
    ['Unattributed', null, 1, 1, 1, 50_000, 0, 0, null, null],
  ],
  Linear: [
    ['Alpha Search', 50_000, 2, 1, 1.3333, 433_330, 146_664, 83_332, 25_000, 2.93],
    ['Beta Email', 40_000, 1, 2, 1.3333, 233_330, 106_664, 38_332, 40_000, 2.67],
    ['Gamma Social', 30_000, 1, 1, 0.3334, 33_340, 26_672, 13_336, 30_000, 0.89],
    UNMAPPED,
    ['Unattributed', null, 1, 1, 1, 50_000, 0, 0, null, null],
  ],
  PositionBased: [
    ['Alpha Search', 50_000, 2, 1, 1.4, 440_000, 152_000, 86_000, 25_000, 3.04],
    ['Beta Email', 40_000, 1, 2, 1.2, 220_000, 96_000, 33_000, 40_000, 2.4],
    ['Gamma Social', 30_000, 1, 1, 0.4, 40_000, 32_000, 16_000, 30_000, 1.07],
    UNMAPPED,
    ['Unattributed', null, 1, 1, 1, 50_000, 0, 0, null, null],
  ],
};

describe('campaignRevenueReport', () => {
  for (const model of ['FirstTouch', 'LastTouch', 'Linear', 'PositionBased'] as AttributionModel[]) {
    it(`reproduces every hand-computed cell under ${model}`, async () => {
      const r = await campaignRevenueReport(w.owner, { ...OCT, model });
      expect(r.columns.map((c) => c.key)).toEqual(ALL);
      expect(r.hidden).toEqual([]);
      expect(r.truncated).toBe(false);
      expect(r.rows).toEqual(EXPECTED[model]);
    });
  }

  it('uses AttributionSettings.DefaultModel (PositionBased) when no model is given', async () => {
    expect((await campaignRevenueReport(w.owner, OCT)).rows).toEqual(EXPECTED.PositionBased);
  });

  it('footnotes say leads are by first-touch campaign and revenue is recognised, not contract value', async () => {
    const { footnotes } = await campaignRevenueReport(w.owner, { ...OCT, model: 'Linear' });
    expect(footnotes.some((f) => /first.touch/i.test(f) && /lead/i.test(f))).toBe(true);
    expect(footnotes.some((f) => /recognised revenue/i.test(f) && /not contract value/i.test(f))).toBe(true);
    expect(footnotes.some((f) => /outside your view/i.test(f))).toBe(false);
  });

  it('counts margin from closed periods only, current rows only', async () => {
    const r = await campaignRevenueReport(w.owner, { from: '2026-10-01', to: '2026-11-30', model: 'FirstTouch' });
    const m = ALL.indexOf('margin');
    const rev = ALL.indexOf('contractRevenue');
    expect(r.rows.map((x) => x[m])).toEqual([110_000, 25_000, 0, null, 0]);
    expect(r.rows.map((x) => x[rev])).toEqual([200_000, 80_000, 0, null, 0]);
    // September alone: the closed September financials (9,999 on D1's project) count; no recognised revenue that month.
    const sep = await campaignRevenueReport(w.owner, { from: '2026-09-01', to: '2026-09-30', model: 'FirstTouch' });
    expect(sep.rows.map((x) => x[m])).toEqual([9_999, 0, 0, null, 0]);
    expect(sep.rows.map((x) => x[rev])).toEqual([0, 0, 0, null, 0]);
  });

  it('drops margin, spend and the figures built on spend for a Sales user, and only counts their own deals', async () => {
    const r = await campaignRevenueReport(sam, { ...OCT, model: 'FirstTouch' });
    expect(r.columns.map((c) => c.key)).toEqual(['campaign', 'leads', 'dealsCreated', 'dealsWon', 'wonAmount', 'contractRevenue']);
    expect(r.hidden).toEqual(['spend', 'margin', 'costPerLead', 'returnOnSpend']);
    expect(r.rows).toEqual([
      ['Alpha Search', 2, 0, 0, 0, 0],
      ['Beta Email', 1, 1, 0, 0, 0],
      ['Gamma Social', 1, 0, 0, 0, 0],
      ['Unattributed', 1, 0, 0, 0, 0],
    ]);
    expect(r.footnotes.some((f) => /^5 deals outside your view/.test(f))).toBe(true);
  });

  it('names contract revenue and margin in the footnote only when those columns are visible', async () => {
    const full = await campaignRevenueReport(w.owner, { ...OCT, model: 'FirstTouch' });
    const all = full.footnotes.join(' ');
    expect(all).toMatch(/contract revenue/i);
    expect(all).toMatch(/margin/i);
    const sales = await campaignRevenueReport(sam, { ...OCT, model: 'FirstTouch' }); // margin hidden, revenue visible
    expect(sales.footnotes.join(' ')).toMatch(/contract revenue/i);
    expect(sales.footnotes.join(' ')).not.toMatch(/margin/i);
    const ads = await campaignRevenueReport(mia, { ...OCT, model: 'FirstTouch' }); // both hidden
    const text = ads.footnotes.join(' ');
    expect(text).not.toMatch(/contract revenue|margin|recognised/i);
    expect(ads.footnotes.some((f) => /first.touch/i.test(f) && /lead/i.test(f))).toBe(true);
  });

  it('drops amount, revenue, margin and return on spend without money permissions, keeping spend with ads.view', async () => {
    const r = await campaignRevenueReport(mia, { ...OCT, model: 'FirstTouch' });
    expect(r.columns.map((c) => c.key)).toEqual(['campaign', 'spend', 'leads', 'dealsCreated', 'dealsWon', 'costPerLead']);
    expect(r.hidden).toEqual(['wonAmount', 'contractRevenue', 'margin', 'returnOnSpend']);
    expect(r.rows).toEqual([
      ['Alpha Search', 50_000, 2, 1, 2, 25_000],
      ['Beta Email', 40_000, 1, 2, 1, 40_000],
      ['Gamma Social', 30_000, 1, 1, 0, 30_000],
      ['Unmapped spend', 12_000, null, null, null, null],
      ['Unattributed', null, 1, 1, 1, null],
    ]);
  });

  it('refuses without reports.view and refuses bad ranges and models', async () => {
    expect(await code(campaignRevenueReport(pia, OCT))).toBe('PERMISSION_DENIED');
    expect(await code(campaignRevenueReport(w.owner, { from: '2026-10-31', to: '2026-10-01' }))).toBe('VALIDATION');
    expect(await code(campaignRevenueReport(w.owner, { from: '2026-02-30', to: '2026-03-01' }))).toBe('VALIDATION');
    expect(await code(campaignRevenueReport(w.owner, { ...OCT, model: 'Mystery' as AttributionModel }))).toBe('VALIDATION');
  });
});

describe('attributionReport', () => {
  it('per campaign: touchpoints in range, attributed deals at the moment, attributed won amount', async () => {
    const r = await attributionReport(w.owner, { ...OCT, by: 'campaign', model: 'Linear', moment: 'Created' });
    expect(r.columns.map((c) => c.key)).toEqual(['campaign', 'touchpoints', 'deals', 'wonAmount']);
    expect(r.hidden).toEqual([]);
    expect(r.rows).toEqual([
      ['Alpha Search', 2, 1, 433_330],
      ['Beta Email', 2, 2, 233_330],
      ['Gamma Social', 3, 1, 33_340],
      ['Unattributed', 0, 1, 50_000],
    ]);
    const won = await attributionReport(w.owner, { ...OCT, by: 'campaign', model: 'PositionBased', moment: 'Won' });
    expect(won.rows.map((x) => x[2])).toEqual([1.4, 1.2, 0.4, 1]);
  });

  it('per channel, and without revenue permission the won amount is absent', async () => {
    const r = await attributionReport(w.owner, { ...OCT, by: 'channel', model: 'FirstTouch', moment: 'Won' });
    expect(r.columns.map((c) => c.key)).toEqual(['channel', 'touchpoints', 'deals', 'wonAmount']);
    expect(r.rows).toEqual([
      ['Email', 2, 1, 200_000],
      ['PaidSearch', 2, 2, 500_000],
      ['PaidSocial', 3, 0, 0],
      ['Unattributed', 0, 1, 50_000],
    ]);
    const m = await attributionReport(mia, { ...OCT, by: 'channel', model: 'FirstTouch', moment: 'Won' });
    expect(m.hidden).toEqual(['wonAmount']);
    expect(m.columns.map((c) => c.key)).toEqual(['channel', 'touchpoints', 'deals']);
  });
});

describe('funnelReport', () => {
  it('leads, deals and won by first-touch campaign with conversion rates', async () => {
    const r = await funnelReport(w.owner, { ...OCT, by: 'campaign' });
    expect(r.columns.map((c) => c.key)).toEqual(['campaign', 'leads', 'deals', 'won', 'leadToDeal', 'dealToWon']);
    expect(r.rows).toEqual([
      ['Alpha Search', 2, 1, 2, 0.5, 2],
      ['Beta Email', 1, 2, 1, 2, 0.5],
      ['Gamma Social', 1, 1, 0, 1, 0],
      ['Unattributed', 1, 1, 1, 1, 1],
    ]);
  });

  it('by first-touch channel', async () => {
    const r = await funnelReport(w.owner, { ...OCT, by: 'channel' });
    expect(r.rows).toEqual([
      ['Email', 1, 2, 1, 2, 0.5],
      ['PaidSearch', 2, 1, 2, 0.5, 2],
      ['PaidSocial', 1, 1, 0, 1, 0],
      ['Unattributed', 1, 1, 1, 1, 1],
    ]);
  });
});

describe('velocityReport', () => {
  it('median days lead to deal, deal to won, and per stage from stage history', async () => {
    const r = await velocityReport(w.owner, OCT);
    expect(r.columns.map((c) => c.key)).toEqual(['step', 'medianDays', 'deals']);
    expect(r.rows).toEqual([
      ['Lead to deal', 9, 5],
      ['Deal to won', 12.5, 4],
      ['Qualification', 12.5, 4],
    ]);
  });

  it('only counts the viewer\'s deals, and filters by pipeline', async () => {
    const s = await velocityReport(sam, { from: '2026-10-01', to: '2026-11-30' });
    expect(s.rows).toEqual([['Lead to deal', 30, 1], ['Deal to won', 16, 1], ['Qualification', 16, 1]]);
    const { pipelineId } = await stage('Qualification');
    expect((await velocityReport(w.owner, { ...OCT, pipelineId })).rows).toEqual([['Lead to deal', 9, 5], ['Deal to won', 12.5, 4], ['Qualification', 12.5, 4]]);
    const other = (await create(w.owner, 'Pipeline', { Name: 'Empty pipeline' })).Id as string;
    expect((await velocityReport(w.owner, { ...OCT, pipelineId: other })).rows).toEqual([['Lead to deal', null, 0], ['Deal to won', null, 0]]);
  });
});

