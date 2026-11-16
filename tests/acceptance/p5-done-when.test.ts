/**
 * Phase 5 acceptance check 1 (package 5.X): the done-when. Three fake accounts are connected and 30 days of October spend
 * imported twice (identical rows). A visitor lands from a Google ad (gclid, utm) and later a LinkedIn ad, fills a form and
 * becomes a contact with both touches. A deal is created, won and converted to a contract; revenue is recognised and
 * October closed with labour cost. The campaign revenue report shows spend, leads, deals, contract revenue and margin
 * per campaign, equal to hand-computed values under each of the four models.
 *
 * Hand computation. Spend (campaign level, 10-01..10-30): Google 40,000 + 500·i → 1,417,500; LinkedIn 30,000 + 1,000·(i mod 4)
 * → 943,000; Meta 20,000 + 250·i → 708,750 (cents). Leads: one contact created 10-08, first touch Google → Google 1.
 * Touches, in order: Google ad click (10-05), LinkedIn ad click (10-08 15:00), form submit with LinkedIn utm (10-08 15:05).
 * Weights (basis points) at Created and Won (no touch between): FirstTouch G 10,000; LastTouch L 10,000; Linear G 3,333,
 * L 3,333 + 3,334 = 6,667; PositionBased G 4,000, L 2,000 + 4,000 = 6,000. Deal $12,000 = contract value = October revenue
 * recognised at the close; cost 20 h × $90 = $1,800, margin 1,020,000. Credited amount = value × weight / 10,000.
 * Cost per lead = spend / leads (none without leads); return on spend = contract revenue / spend, 2 places.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../../src/db/client';
import { importSpend } from '../../src/marketing/ads-import';
import { AD_PLATFORMS } from '../../src/marketing/ads-objects';
import type { AttributionModel } from '../../src/marketing/ads-types';
import { attributeDeal } from '../../src/marketing/attribution';
import { campaignRevenueReport } from '../../src/marketing/reports-revenue';
import { NOW, restoreEnv, setEnv, setup, tableHashes, type Kit } from './kit';
import { enableTracking, restoreP3Env, setP3Env } from './p3-helpers';
import { CAMPAIGNS, story, STORY, uninstall, type Story } from './p5-helpers';

let k: Kit;
let s: Story;
const OCT = { from: '2026-10-01', to: '2026-10-31' };

beforeAll(async () => {
  setEnv();
  setP3Env();
  k = await setup();
  await enableTracking(k.ctx);
  s = await story(k);
}, 180_000);
afterAll(() => { uninstall(); restoreP3Env(); restoreEnv(); });

const G = CAMPAIGNS.Google.name;
const L = CAMPAIGNS.LinkedIn.name;
const M = CAMPAIGNS.Meta.name;
const SP = STORY.spend;
const COLS = ['campaign', 'spend', 'leads', 'dealsCreated', 'dealsWon', 'wonAmount', 'contractRevenue', 'margin', 'costPerLead', 'returnOnSpend'];
const credit = (v: number, bp: number) => Math.round((v * bp) / 10_000);
const ros = (rev: number, spend: number) => Number((rev / spend).toFixed(2));
/** One campaign row given the campaign's weight (basis points) and its leads. */
const cells = (label: string, spend: number, leads: number, bp: number) => [
  label, spend, leads, bp / 10_000, bp / 10_000, credit(STORY.amount, bp), credit(STORY.amount, bp), credit(STORY.margin, bp),
  leads ? spend / leads : null, ros(credit(STORY.amount, bp), spend),
];
const tail = [['Unmapped spend', 0, null, null, null, null, null, null, null, null], ['Unattributed', null, 0, 0, 0, 0, 0, 0, null, null]];
const MODELS: AttributionModel[] = ['FirstTouch', 'LastTouch', 'Linear', 'PositionBased'];
const WEIGHTS: Record<AttributionModel, [number, number, number]> = {
  FirstTouch: [10_000, 0, 0], LastTouch: [0, 10_000, 0], Linear: [3_333, 6_667, 0], PositionBased: [4_000, 6_000, 0],
};

describe('done when: one report shows spend, leads, deals, contract revenue and margin by campaign', () => {
  it('30 days of spend from three accounts, imported twice, leaves identical rows', async () => {
    const db = k.w.handle.db;
    const [n] = await rows<{ level: string; n: number }>(db, sql`select count(*)::int as n, count(*) filter (where "level" = 'Campaign')::int as "level" from "ad_spend_daily"`);
    expect(n).toEqual({ n: 3 * 30 * 7, level: 3 * 30 }); // campaign, 2 ad groups, 4 ads per account per day
    const before = await tableHashes(db, ['ad_spend_daily', 'ad_entity']);
    for (const p of AD_PLATFORMS) await importSpend(k.ctx, s.accounts[p], { from: '2026-10-01', to: '2026-10-30', now: NOW });
    expect(await tableHashes(db, ['ad_spend_daily', 'ad_entity'])).toEqual(before);
    const mapped = await rows<Row>(db, sql`select "external_id", "campaign_id", "mapped_by" from "ad_entity" where "level" = 'Campaign' order by "external_id"`);
    expect(mapped).toEqual(expect.arrayContaining(AD_PLATFORMS.map((p) => ({ external_id: CAMPAIGNS[p].ext, campaign_id: s.campaigns[p], mapped_by: 'Utm' }))));
  });

  it('the visitor became one contact with the Google first touch, the LinkedIn latest touch and three touchpoints', async () => {
    const db = k.w.handle.db;
    const [c] = await rows<Row>(db, sql`select * from "contact" where "id" = ${s.contactId}`);
    expect(c!.first_touch).toMatchObject({ utm: { utm_source: 'google', utm_campaign: CAMPAIGNS.Google.utm }, clickIds: { gclid: expect.stringMatching(/^Cj0KCQjw/) } });
    expect(c!.latest_touch).toMatchObject({ utm: { utm_source: 'linkedin', utm_campaign: CAMPAIGNS.LinkedIn.utm } });
    const t = await rows<Row>(db, sql`select "kind", "channel", "platform", "campaign_id" from "touchpoint" where "contact_id" = ${s.contactId} order by "occurred_at", "touch_key"`);
    expect(t).toEqual([
      { kind: 'AdClick', channel: 'PaidSearch', platform: 'Google', campaign_id: s.campaigns.Google },
      { kind: 'AdClick', channel: 'PaidSocial', platform: 'LinkedIn', campaign_id: s.campaigns.LinkedIn },
      { kind: 'FormSubmit', channel: 'PaidSocial', platform: null, campaign_id: s.campaigns.LinkedIn },
    ]);
  });

  it('the deal was won, converted, its revenue recognised and October closed with cost', async () => {
    const db = k.w.handle.db;
    const [rev] = await rows<{ n: number; amount: number }>(db, sql`select count(*)::int as n, sum("amount")::int as amount from "project_revenue"
      where "project_id" = ${s.projectId} and "status" = 'Recognized' and not "is_deleted"`);
    expect(rev).toEqual({ n: 1, amount: STORY.amount });
    const [fin] = await rows<Row>(db, sql`select f."revenue", f."labor_cost", f."margin", fp."status" from "project_financials" f
      join "financial_period" fp on fp."id" = f."financial_period_id" where f."project_id" = ${s.projectId} and f."is_current"`);
    expect(fin).toMatchObject({ status: 'Closed' });
    expect([Number(fin!.revenue), Number(fin!.labor_cost), Number(fin!.margin)]).toEqual([STORY.amount, STORY.cost, STORY.margin]);
  });

  // Regression: attr.deal and ads.convert once shared the global job dedupe key `<dealId>:Won`; attr.deal now uses `attr:`.
  it('a win enqueues both the Won attribution job and the Won conversion job', async () => {
    const jobs = await rows<{ kind: string }>(k.w.handle.db, sql`select "kind" from "job" where "payload"->>'dealId' = ${s.dealId} order by 1`);
    expect(jobs.map((j) => j.kind)).toEqual(['ads.convert', 'attr.deal', 'attr.deal']);
  });
});

describe('done when: the report (Won attribution recomputed through attributeDeal, which the job runs, so the result does not depend on the bug)', () => {
  beforeAll(async () => { await attributeDeal(k.ctx, s.dealId, 'Won'); });

  it('attribution exists at both moments under all four models', async () => {
    const [att] = await rows<{ n: number }>(k.w.handle.db, sql`select count(distinct ("moment", "model"))::int as n from "attribution_result" where "deal_id" = ${s.dealId}`);
    expect(att!.n).toBe(8);
  });

  for (const model of MODELS) {
    it(`the campaign revenue report equals the hand-computed cells under ${model}`, async () => {
      const r = await campaignRevenueReport(k.ctx, { ...OCT, model });
      expect(r.columns.map((c) => c.key)).toEqual(COLS);
      expect(r.hidden).toEqual([]);
      const [g, l, m] = WEIGHTS[model];
      expect(r.rows).toEqual([cells(G, SP.Google, 1, g), cells(L, SP.LinkedIn, 0, l), cells(M, SP.Meta, 0, m), ...tail]);
      expect(r.footnotes.join(' ')).toMatch(/recognised revenue/i);
    });
  }

  it('the hand computation in figures (PositionBased, the default model)', async () => {
    const r = await campaignRevenueReport(k.ctx, OCT);
    expect(r.rows.slice(0, 2)).toEqual([
      [G, 1_417_500, 1, 0.4, 0.4, 480_000, 480_000, 408_000, 1_417_500, 0.34],
      [L, 943_000, 0, 0.6, 0.6, 720_000, 720_000, 612_000, null, 0.76],
    ]);
  });
});
