/** Fixed reports: attribution, campaign revenue and margin, funnel, velocity (package 5.P). */
import { sql, type SQL } from 'drizzle-orm';
import { rows } from '../db/client';
import { has, need, type Ctx } from '../platform/context';
import { invalid } from '../platform/errors';
import type { ObjectDef } from '../platform/fields';
import { OBJECTS } from '../platform/objects';
import { canRead, rowScope } from '../platform/records';
import { spendByCampaign } from './ads-import';
import { ATTRIBUTION_MODELS } from './ads-objects';
import type { AttributionModel } from './ads-types';
import { MAX_GROUPS } from './reports-compiler';
import type { ReportResult } from './reports-types';
import { attributionSettingsRow } from './setup';

type Moment = 'Created' | 'Won';
type Column = ReportResult['columns'][number];
interface Range { from: string; to: string }

const TOTAL = 10_000;
const UNATTRIBUTED = 'Unattributed';
const UNMAPPED = 'Unmapped spend';
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FOOT_LEADS = 'Leads are contacts created in the range, counted by the campaign of their first touch (FirstTouch).';
const FOOT_REVENUE = "Contract revenue is recognised revenue in the range, not contract value, credited by each won deal's weights.";
const FOOT_MARGIN = 'Margin covers closed periods that overlap the range.';

// ── Inputs ─────────────────────────────────────────────────────────────────────────────────────────
const validDate = (d: unknown): d is string => typeof d === 'string' && DATE.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`))
  && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

function rangeOf(input: { from?: unknown; to?: unknown } | undefined): Range {
  if (!validDate(input?.from) || !validDate(input?.to)) throw invalid('Report dates must be real dates written YYYY-MM-DD.');
  if (input.from > input.to) throw invalid('The date range starts after it ends.', 'Put the earlier date first.');
  return { from: input.from, to: input.to };
}

async function modelOf(ctx: Ctx, model: unknown): Promise<AttributionModel> {
  if (model === undefined || model === null) {
    const d = (await attributionSettingsRow(ctx)).DefaultModel;
    return (ATTRIBUTION_MODELS as readonly unknown[]).includes(d) ? (d as AttributionModel) : 'PositionBased';
  }
  if (!(ATTRIBUTION_MODELS as readonly unknown[]).includes(model)) throw invalid(`Attribution models are ${ATTRIBUTION_MODELS.join(', ')}.`);
  return model as AttributionModel;
}

function momentOf(m: unknown): Moment {
  if (m === undefined || m === null) return 'Created';
  if (m !== 'Created' && m !== 'Won') throw invalid('The attribution moment is Created or Won.');
  return m;
}

function byOf(by: unknown): 'campaign' | 'channel' {
  if (by !== 'campaign' && by !== 'channel') throw invalid('Group this report by campaign or channel.');
  return by;
}

// ── SQL pieces (identifiers are fixed; every value is bound) ──────────────────────────────────────
const tzOf = (ctx: Ctx) => ctx.actor.timeZone || 'UTC';
/** The calendar day of a timestamp column in the viewer's time zone, between the range's dates. */
const dayIn = (ctx: Ctx, e: SQL, r: Range) => sql`(${e} at time zone ${tzOf(ctx)})::date between ${r.from}::date and ${r.to}::date`;
const and = (conds: SQL[]) => sql.join(conds, sql` and `);
const live = (o: ObjectDef): SQL[] => (o.ledger ? [] : [sql`not "is_deleted"`]);
/** Live rows of an object the viewer may see, as a subquery (row scope applied). */
function scoped(ctx: Ctx, name: string, extra: SQL[] = []): SQL {
  const o = OBJECTS[name]!;
  const conds = [...live(o), ...rowScope(ctx, o), ...extra];
  return sql`(select * from ${sql.raw(`"${o.table}"`)}${conds.length ? sql` where ${and(conds)}` : sql``})`;
}
/** Ids of the live deals inside the viewer's row scope. */
const dealScope = (ctx: Ctx) => sql`(select "id" from ${scoped(ctx, 'Deal')} sd)`;

/** Deals credited at a moment in the range: created in range (Created) or won in range (Won). */
const momentDeal = (ctx: Ctx, moment: Moment, r: Range): SQL => (moment === 'Created'
  ? dayIn(ctx, sql`d."created_date"`, r)
  : sql`d."status" = 'Won' and d."closed_date" between ${r.from}::date and ${r.to}::date`);

/** Recognised revenue in range per originating deal, over revenue rows the viewer may see. */
const revenueByDeal = (ctx: Ctx, r: Range) => sql`(select k."originating_deal_id" as "deal_id", sum(pr."amount")::numeric as "amount"
  from ${scoped(ctx, 'ProjectRevenue', [sql`"status" = 'Recognized'`, sql`"revenue_date" between ${r.from}::date and ${r.to}::date`])} pr
  join "project" p on p."id" = pr."project_id" and not p."is_deleted"
  join "contract" k on k."id" = p."contract_id" and not k."is_deleted" and k."originating_deal_id" is not null
  group by 1)`;

/** Current margin of closed periods overlapping the range, per originating deal, over financials the viewer may see. */
const marginByDeal = (ctx: Ctx, r: Range) => sql`(select k."originating_deal_id" as "deal_id", sum(f."margin")::numeric as "amount"
  from ${scoped(ctx, 'ProjectFinancials', [sql`"is_current"`])} f
  join "financial_period" fp on fp."id" = f."financial_period_id" and not fp."is_deleted" and fp."status" = 'Closed'
    and fp."start_date" <= ${r.to}::date and fp."end_date" >= ${r.from}::date
  join "project" p on p."id" = f."project_id" and not p."is_deleted"
  join "contract" k on k."id" = p."contract_id" and not k."is_deleted" and k."originating_deal_id" is not null
  group by 1)`;

interface Credit { key: string | null; weight: number; amount: number }
/**
 * Weighted credit per campaign or channel: summed basis points and the weighted amount (cents, rounded once per key).
 * `amounts` is a per-deal subquery (deal_id, amount); without it the amount is the result's DealAmount.
 */
async function credit(ctx: Ctx, opts: { model: AttributionModel; moment: Moment; by: 'campaign' | 'channel'; deals?: SQL; amounts?: SQL }): Promise<Map<string | null, Credit>> {
  const key = opts.by === 'campaign' ? sql`r."campaign_id"` : sql`r."channel"`;
  const amount = opts.amounts ? sql`a."amount"` : sql`coalesce(r."deal_amount", 0)`;
  const got = await rows<{ key: string | null; weight: string; amount: string | null }>(ctx.db, sql`
    select ${key} as "key", sum(r."weight")::bigint::text as "weight", sum(r."weight"::numeric * ${amount})::text as "amount"
    from "attribution_result" r
    join "deal" d on d."id" = r."deal_id" and not d."is_deleted"
    ${opts.amounts ? sql`join ${opts.amounts} a on a."deal_id" = r."deal_id"` : sql``}
    where r."model" = ${opts.model} and r."moment" = ${opts.moment} and d."id" in ${dealScope(ctx)}
      ${opts.deals ? sql`and ${opts.deals}` : sql``}
    group by 1`);
  return new Map(got.map((g) => [g.key, { key: g.key, weight: Number(g.weight), amount: Math.round(Number(g.amount ?? 0) / TOTAL) }]));
}

interface Lead { campaign: string | null; channel: string; n: number }
/** Contacts created in range, by first-touch campaign (FirstTouch utm_campaign, else the earliest touchpoint's) and channel. */
async function leads(ctx: Ctx, r: Range): Promise<Lead[]> {
  const got = await rows<{ campaign: string | null; channel: string | null; n: string }>(ctx.db, sql`
    select coalesce(cu."id", ft."campaign_id") as "campaign", ft."channel" as "channel", count(*)::text as "n"
    from ${scoped(ctx, 'Contact', [sql`"merged_into_id" is null`])} c
    left join "campaign" cu on not cu."is_deleted" and cu."utm_campaign" = c."first_touch"->'utm'->>'utm_campaign'
    left join lateral (select t."campaign_id", t."channel" from "touchpoint" t where t."contact_id" = c."id"
      order by t."occurred_at", t."touch_key" limit 1) ft on true
    where ${dayIn(ctx, sql`c."created_date"`, r)}
    group by 1, 2`);
  return got.map((g) => ({ campaign: g.campaign, channel: g.channel ?? UNATTRIBUTED, n: Number(g.n) }));
}

interface Campaigns { list: { id: string; label: string }[]; live: Set<string>; truncated: boolean }
/** Live campaigns by name (at most MAX_GROUPS rows); names only for viewers who may read campaigns. */
async function campaigns(ctx: Ctx): Promise<Campaigns> {
  const got = await rows<{ id: string; name: string | null }>(ctx.db, sql`select "id", "name" from "campaign" where not "is_deleted" order by "name", "id"`);
  const named = canRead(ctx, OBJECTS.Campaign!);
  return {
    list: got.slice(0, MAX_GROUPS).map((c) => ({ id: c.id, label: named ? c.name ?? c.id : c.id })),
    live: new Set(got.map((c) => c.id)), truncated: got.length > MAX_GROUPS,
  };
}

/** Folds keys that are not a live campaign (none, or a deleted campaign) into the null key. */
function fold<T>(m: Map<string | null, T>, liveIds: Set<string>, add: (a: T, b: T) => T): Map<string | null, T> {
  const out = new Map<string | null, T>();
  for (const [k, v] of m) {
    const key = k !== null && liveIds.has(k) ? k : null;
    const prev = out.get(key);
    out.set(key, prev === undefined ? v : add(prev, v));
  }
  return out;
}
const addCredit = (a: Credit, b: Credit): Credit => ({ key: a.key, weight: a.weight + b.weight, amount: a.amount + b.amount });
const addNum = (a: number, b: number) => a + b;

const ratio = (n: number, d: number, places: number): number | null => (d > 0 ? Number((n / d).toFixed(places)) : null);
const deals = (bp: number) => Number((bp / TOTAL).toFixed(4));

/** Builds the result from column specs, dropping (and naming) the ones the viewer may not see. */
function shape(cols: (Column & { visible: boolean })[], data: unknown[][], truncated: boolean): ReportResult {
  const keep = cols.map((c) => c.visible);
  return {
    columns: cols.filter((c) => c.visible).map(({ key, label, type }) => ({ key, label, type })),
    rows: data.map((row) => row.filter((_, i) => keep[i])),
    hidden: cols.filter((c) => !c.visible).map((c) => c.key),
    truncated,
  };
}

/** Channel keys in a stable order: alphabetical, Unattributed last. */
const channelOrder = (keys: Iterable<string | null>) => [...new Set([...keys].map((k) => k ?? UNATTRIBUTED))]
  .filter((k) => k !== UNATTRIBUTED).sort().concat(UNATTRIBUTED);

// ── Reports ────────────────────────────────────────────────────────────────────────────────────────
/**
 * Per campaign or channel: touchpoints in range, attributed deals (summed weights at `moment`, default Created, for deals
 * created or won in range) and attributed won amount (Won weights times the amount at the win, deals won in range).
 * Model defaults to AttributionSettings.DefaultModel. Only deals in the viewer's row scope count; touchpoints need
 * the Touchpoint read, the won amount `money.viewRevenue` (absent otherwise, named in `hidden`).
 */
export async function attributionReport(ctx: Ctx, input: { from: string; to: string; by: 'campaign' | 'channel'; model?: AttributionModel; moment?: 'Created' | 'Won' }): Promise<ReportResult> {
  need(ctx, 'reports.view', 'view reports');
  const r = rangeOf(input);
  const by = byOf(input?.by);
  const moment = momentOf(input?.moment);
  const model = await modelOf(ctx, input?.model);
  const seeTouches = canRead(ctx, OBJECTS.Touchpoint!);
  const seeDeals = canRead(ctx, OBJECTS.Deal!);
  const seeAmount = seeDeals && has(ctx, 'money.viewRevenue');

  const key = by === 'campaign' ? sql`"campaign_id"` : sql`"channel"`;
  const touches = new Map<string | null, number>(seeTouches ? (await rows<{ key: string | null; n: string }>(ctx.db, sql`
    select ${key} as "key", count(*)::text as "n" from ${scoped(ctx, 'Touchpoint')} t where ${dayIn(ctx, sql`t."occurred_at"`, r)} group by 1`))
    .map((g) => [g.key, Number(g.n)]) : []);
  const credited = seeDeals ? await credit(ctx, { model, moment, by, deals: momentDeal(ctx, moment, r) }) : new Map<string | null, Credit>();
  const won = seeAmount ? await credit(ctx, { model, moment: 'Won', by, deals: momentDeal(ctx, 'Won', r) }) : new Map<string | null, Credit>();

  let keys: { key: string | null; label: string }[];
  let truncated = false;
  let t = touches, c = credited, wn = won;
  if (by === 'campaign') {
    const cs = await campaigns(ctx);
    truncated = cs.truncated;
    [t, c, wn] = [fold(touches, cs.live, addNum), fold(credited, cs.live, addCredit), fold(won, cs.live, addCredit)];
    keys = [...cs.list.map((x) => ({ key: x.id as string | null, label: x.label })), { key: null, label: UNATTRIBUTED }];
  } else {
    const order = channelOrder([...touches.keys(), ...credited.keys(), ...won.keys()]);
    keys = order.map((k) => ({ key: k, label: k }));
  }
  const data = keys.map(({ key: k, label }) => [label, t.get(k) ?? 0, deals(c.get(k)?.weight ?? 0), wn.get(k)?.amount ?? 0]);
  return shape([
    { key: by, label: by === 'campaign' ? 'Campaign' : 'Channel', type: 'Text', visible: true },
    { key: 'touchpoints', label: 'Touchpoints', type: 'Integer', visible: seeTouches },
    { key: 'deals', label: 'Attributed deals', type: 'Number', visible: seeDeals },
    { key: 'wonAmount', label: 'Attributed won amount', type: 'Currency', visible: seeAmount },
  ], data, truncated);
}

/**
 * The done-when report: one row per live Example Co campaign (by name), then `Unmapped spend` and `Unattributed`. Spend
 * (`ads.view`), leads (contacts created in range by first-touch campaign), deals created and won in range (summed
 * weights under the model, default AttributionSettings.DefaultModel), won amount and contract revenue
 * (`money.viewRevenue`; revenue is recognised revenue in range on the projects of contracts whose OriginatingDealId is
 * a credited deal, times the deal's Won weight), margin (`money.viewCost`; current ProjectFinancials of closed periods
 * overlapping the range, same weights), cost per lead and return on spend (contract revenue over spend). A column the
 * viewer may not see is absent and named in `hidden`. Deals outside the viewer's row scope are excluded and counted in
 * a footnote. Money in integer cents.
 */
export async function campaignRevenueReport(ctx: Ctx, input: { from: string; to: string; model?: AttributionModel }): Promise<ReportResult & { footnotes: string[] }> {
  need(ctx, 'reports.view', 'view reports');
  const r = rangeOf(input);
  const model = await modelOf(ctx, input?.model);
  const seeSpend = has(ctx, 'ads.view');
  const seeLeads = canRead(ctx, OBJECTS.Contact!);
  const seeDeals = canRead(ctx, OBJECTS.Deal!);
  const seeRevenue = seeDeals && has(ctx, 'money.viewRevenue');
  const seeMargin = seeDeals && has(ctx, 'money.viewCost');

  const cs = await campaigns(ctx);
  const spend = new Map<string | null, number>();
  if (seeSpend) {
    for (const s of await spendByCampaign(ctx, r)) {
      const k = s.CampaignId && cs.live.has(s.CampaignId as string) ? (s.CampaignId as string) : null;
      spend.set(k, (spend.get(k) ?? 0) + Number(s.Cost ?? 0));
    }
  }
  const leadCount = new Map<string | null, number>();
  if (seeLeads) {
    for (const l of await leads(ctx, r)) {
      const k = l.campaign && cs.live.has(l.campaign) ? l.campaign : null;
      leadCount.set(k, (leadCount.get(k) ?? 0) + l.n);
    }
  }
  const none = new Map<string | null, Credit>();
  const by = 'campaign' as const;
  const f = (m: Map<string | null, Credit>) => fold(m, cs.live, addCredit);
  const created = seeDeals ? f(await credit(ctx, { model, moment: 'Created', by, deals: momentDeal(ctx, 'Created', r) })) : none;
  const won = seeDeals ? f(await credit(ctx, { model, moment: 'Won', by, deals: momentDeal(ctx, 'Won', r) })) : none;
  const revenue = seeRevenue ? f(await credit(ctx, { model, moment: 'Won', by, amounts: revenueByDeal(ctx, r) })) : none;
  const margin = seeMargin ? f(await credit(ctx, { model, moment: 'Won', by, amounts: marginByDeal(ctx, r) })) : none;

  const data: unknown[][] = [];
  const row = (label: string, k: string | null, sp: number | null) => {
    const ld = leadCount.get(k) ?? 0;
    const rev = revenue.get(k)?.amount ?? 0;
    data.push([label, sp, ld, deals(created.get(k)?.weight ?? 0), deals(won.get(k)?.weight ?? 0), won.get(k)?.amount ?? 0, rev,
      margin.get(k)?.amount ?? 0, sp === null ? null : ratio(sp, ld, 0), sp === null ? null : ratio(rev, sp, 2)]);
  };
  for (const c of cs.list) row(c.label, c.id, spend.get(c.id) ?? 0);
  if (seeSpend) data.push([UNMAPPED, spend.get(null) ?? 0, null, null, null, null, null, null, null, null]);
  row(UNATTRIBUTED, null, null);

  // Deals that would count but sit outside the viewer's row scope.
  const sets: SQL[] = [];
  if (seeDeals) {
    for (const m of ['Created', 'Won'] as const) {
      sets.push(sql`select r."deal_id" from "attribution_result" r join "deal" d on d."id" = r."deal_id" and not d."is_deleted"
        where r."model" = ${model} and r."moment" = ${m} and ${momentDeal(ctx, m, r)}`);
    }
    const credited = (amounts: SQL) => sql`select r."deal_id" from "attribution_result" r join ${amounts} a on a."deal_id" = r."deal_id"
      join "deal" d on d."id" = r."deal_id" and not d."is_deleted" where r."model" = ${model} and r."moment" = 'Won'`;
    if (seeRevenue) sets.push(credited(revenueByDeal(ctx, r)));
    if (seeMargin) sets.push(credited(marginByDeal(ctx, r)));
  }
  const [out] = sets.length ? await rows<{ n: string }>(ctx.db, sql`select count(*)::text as "n" from (${sql.join(sets, sql` union `)}) x
    where x."deal_id" not in ${dealScope(ctx)}`) : [{ n: '0' }];
  const excluded = Number(out?.n ?? 0);

  const footnotes = [FOOT_LEADS];
  if (seeRevenue) footnotes.push(FOOT_REVENUE);
  if (seeMargin) footnotes.push(FOOT_MARGIN);
  if (excluded > 0) footnotes.push(`${excluded} ${excluded === 1 ? 'deal' : 'deals'} outside your view ${excluded === 1 ? 'is' : 'are'} not included.`);
  return {
    ...shape([
      { key: 'campaign', label: 'Campaign', type: 'Text', visible: true },
      { key: 'spend', label: 'Spend', type: 'Currency', visible: seeSpend },
      { key: 'leads', label: 'Leads', type: 'Integer', visible: seeLeads },
      { key: 'dealsCreated', label: 'Deals created', type: 'Number', visible: seeDeals },
      { key: 'dealsWon', label: 'Deals won', type: 'Number', visible: seeDeals },
      { key: 'wonAmount', label: 'Won amount', type: 'Currency', visible: seeRevenue },
      { key: 'contractRevenue', label: 'Contract revenue', type: 'Currency', visible: seeRevenue },
      { key: 'margin', label: 'Margin', type: 'Currency', visible: seeMargin },
      { key: 'costPerLead', label: 'Cost per lead', type: 'Currency', visible: seeSpend && seeLeads },
      { key: 'returnOnSpend', label: 'Return on spend', type: 'Number', visible: seeSpend && seeRevenue },
    ], data, cs.truncated),
    footnotes,
  };
}

/**
 * Leads (contacts created in range) → deals (created in range) → won (won in range), by first-touch campaign or
 * channel, with lead-to-deal and deal-to-won rates (null when the denominator is zero). Deals are credited by the
 * FirstTouch model and only those in the viewer's row scope count.
 */
export async function funnelReport(ctx: Ctx, input: { from: string; to: string; by: 'campaign' | 'channel' }): Promise<ReportResult> {
  need(ctx, 'reports.view', 'view reports');
  const r = rangeOf(input);
  const by = byOf(input?.by);
  const seeLeads = canRead(ctx, OBJECTS.Contact!);
  const seeDeals = canRead(ctx, OBJECTS.Deal!);

  let leadCount = new Map<string | null, number>();
  if (seeLeads) {
    for (const l of await leads(ctx, r)) {
      const k = by === 'campaign' ? l.campaign : l.channel;
      leadCount.set(k, (leadCount.get(k) ?? 0) + l.n);
    }
  }
  let created = seeDeals ? await credit(ctx, { model: 'FirstTouch', moment: 'Created', by, deals: momentDeal(ctx, 'Created', r) }) : new Map<string | null, Credit>();
  let won = seeDeals ? await credit(ctx, { model: 'FirstTouch', moment: 'Won', by, deals: momentDeal(ctx, 'Won', r) }) : new Map<string | null, Credit>();

  let keys: { key: string | null; label: string }[];
  let truncated = false;
  if (by === 'campaign') {
    const cs = await campaigns(ctx);
    truncated = cs.truncated;
    [leadCount, created, won] = [fold(leadCount, cs.live, addNum), fold(created, cs.live, addCredit), fold(won, cs.live, addCredit)];
    keys = [...cs.list.map((x) => ({ key: x.id as string | null, label: x.label })), { key: null, label: UNATTRIBUTED }];
  } else {
    keys = channelOrder([...leadCount.keys(), ...created.keys(), ...won.keys()]).map((k) => ({ key: k, label: k }));
  }
  const data = keys.map(({ key: k, label }) => {
    const ld = leadCount.get(k) ?? 0;
    const dl = deals(created.get(k)?.weight ?? 0);
    const wn = deals(won.get(k)?.weight ?? 0);
    return [label, ld, dl, wn, ratio(dl, ld, 4), ratio(wn, dl, 4)];
  });
  return shape([
    { key: by, label: by === 'campaign' ? 'Campaign' : 'Channel', type: 'Text', visible: true },
    { key: 'leads', label: 'Leads', type: 'Integer', visible: seeLeads },
    { key: 'deals', label: 'Deals', type: 'Number', visible: seeDeals },
    { key: 'won', label: 'Won', type: 'Number', visible: seeDeals },
    { key: 'leadToDeal', label: 'Lead to deal', type: 'Number', visible: seeLeads && seeDeals },
    { key: 'dealToWon', label: 'Deal to won', type: 'Number', visible: seeDeals },
  ], data, truncated);
}

/**
 * Median days from the primary contact's creation to deal creation (deals created in range), from deal creation to
 * the win (deals won in range), and per stage the median days spent in the stage left in range (DealStageHistory),
 * in stage order. Only deals in the viewer's row scope count; optional pipeline filter. Medians to two decimals.
 */
export async function velocityReport(ctx: Ctx, input: { from: string; to: string; pipelineId?: string }): Promise<ReportResult> {
  need(ctx, 'reports.view', 'view reports');
  const r = rangeOf(input);
  const pipe = input?.pipelineId;
  if (pipe !== undefined && (typeof pipe !== 'string' || !pipe || pipe.length > 64)) throw invalid('pipelineId must be a pipeline Id.');
  const seeDeals = canRead(ctx, OBJECTS.Deal!);
  const inPipe = (e: SQL) => (pipe ? sql`and ${e} = ${pipe}` : sql``);
  const days = (e: SQL) => sql`percentile_cont(0.5) within group (order by ${e})::text`;
  const med = (v: string | null) => (v == null ? null : Number(Number(v).toFixed(2)));

  const data: unknown[][] = [];
  if (seeDeals) {
    const [ld] = await rows<{ m: string | null; n: string }>(ctx.db, sql`
      select ${days(sql`extract(epoch from (d."created_date" - c."created_date")) / 86400.0`)} as "m", count(*)::text as "n"
      from ${scoped(ctx, 'Deal')} d join "contact" c on c."id" = d."primary_contact_id" and not c."is_deleted"
      where ${dayIn(ctx, sql`d."created_date"`, r)} ${inPipe(sql`d."pipeline_id"`)}`);
    const [dw] = await rows<{ m: string | null; n: string }>(ctx.db, sql`
      select ${days(sql`extract(epoch from (coalesce(d."stage_entered_at", d."closed_date"::timestamptz) - d."created_date")) / 86400.0`)} as "m", count(*)::text as "n"
      from ${scoped(ctx, 'Deal')} d where ${momentDeal(ctx, 'Won', r)} ${inPipe(sql`d."pipeline_id"`)}`);
    data.push(['Lead to deal', med(ld?.m ?? null), Number(ld?.n ?? 0)], ['Deal to won', med(dw?.m ?? null), Number(dw?.n ?? 0)]);
    const stages = await rows<{ name: string | null; id: string; m: string | null; n: string }>(ctx.db, sql`
      select s."name", h."from_stage_id" as "id", ${days(sql`h."minutes_in_from_stage" / 1440.0`)} as "m", count(*)::text as "n"
      from "deal_stage_history" h
      join "pipeline_stage" s on s."id" = h."from_stage_id"
      where h."from_stage_id" is not null and h."minutes_in_from_stage" is not null and h."deal_id" in ${dealScope(ctx)}
        and ${dayIn(ctx, sql`h."changed_at"`, r)} ${inPipe(sql`h."pipeline_id"`)}
      group by s."name", s."sort_order", h."from_stage_id" order by s."sort_order", s."name", h."from_stage_id"`);
    for (const s of stages) data.push([s.name ?? s.id, med(s.m), Number(s.n)]);
  }
  return shape([
    { key: 'step', label: 'Step', type: 'Text', visible: true },
    { key: 'medianDays', label: 'Median days', type: 'Number', visible: seeDeals },
    { key: 'deals', label: 'Deals', type: 'Integer', visible: seeDeals },
  ], data, false);
}
