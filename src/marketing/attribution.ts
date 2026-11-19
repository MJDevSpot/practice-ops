/** Attribution models and stored AttributionResult rows (package 5.R). */
import { sql, type SQL } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { loadParent } from '../crm/scope';
import { need, withTx, type Ctx } from '../platform/context';
import { notFound, OpsError } from '../platform/errors';
import { enqueue, register, systemCtx } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { query, registerWriteListener } from '../platform/records';
import type { AttributionModel } from './ads-types';
import { noteCampaignActivity } from './campaigns';
import { attributionSettingsRow } from './setup';

type Moment = 'Created' | 'Won';
type Weights = { first: number; middle: number; last: number };

const TOTAL = 10_000;
const DAY = 86_400_000;
const MODELS: readonly AttributionModel[] = ['FirstTouch', 'LastTouch', 'Linear', 'PositionBased'];
const DEFAULT_WEIGHTS: Weights = { first: 40, middle: 20, last: 40 };
const DEFAULT_LOOKBACK = 90;
const DEFAULT_BATCH = 250;
const MAX_BATCH = 1000;
const JOB = 'attr.deal';

const iso = (c: string) => sql.raw(`to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
/** A list of ids as one bound parameter, so a statement's shape never depends on how many ids it carries. */
const idList = (ids: string[]): SQL => sql`(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;

/**
 * Basis-point weights per touch id (null key: unattributed) summing to 10,000. Pure; ties on time break by key.
 * Only touches with a share appear, in time order; the remainder of integer division goes to the last touch.
 */
export function weights(model: AttributionModel, touches: { id: string; at: Date; key: string }[], settings: { first: number; middle: number; last: number }): Map<string | null, number> {
  const out = new Map<string | null, number>();
  const n = touches.length;
  if (n === 0) return out.set(null, TOTAL);
  const sorted = [...touches].sort((a, b) => a.at.getTime() - b.at.getTime() || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const parts: number[] = new Array(n).fill(0);
  if (model === 'FirstTouch') parts[0] = TOTAL;
  else if (model === 'LastTouch') parts[n - 1] = TOTAL;
  else if (model === 'Linear') parts.fill(Math.floor(TOTAL / n));
  else if (n === 1) parts[0] = TOTAL;
  else if (n === 2) parts.fill(TOTAL / 2);
  else {
    const share = (v: number) => (Number.isFinite(v) && v > 0 ? v : 0);
    let [f, m, l] = [share(settings.first), share(settings.middle), share(settings.last)];
    if (f + m + l <= 0) [f, m, l] = [DEFAULT_WEIGHTS.first, DEFAULT_WEIGHTS.middle, DEFAULT_WEIGHTS.last];
    const sum = f + m + l;
    parts[0] = Math.floor((TOTAL * f) / sum);
    const each = Math.floor(Math.floor((TOTAL * m) / sum) / (n - 2));
    for (let i = 1; i < n - 1; i++) parts[i] = each;
  }
  // Whatever integer division left over goes to the last touch, so every model sums to exactly 10,000.
  parts[n - 1]! += TOTAL - parts.reduce((a, b) => a + b, 0);
  // Touches with no share are left out of the map.
  sorted.forEach((t, i) => { if (parts[i]! > 0) out.set(t.id, (out.get(t.id) ?? 0) + parts[i]!); });
  return out;
}

interface Settings { lookbackMs: number; weights: Weights }
async function settings(ctx: Ctx): Promise<Settings> {
  const s = await attributionSettingsRow(ctx);
  const days = Number(s.LookbackDays);
  const pw = (s.PositionWeights ?? {}) as Partial<Weights>;
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  return {
    lookbackMs: (Number.isFinite(days) && days >= 0 ? Math.floor(days) : DEFAULT_LOOKBACK) * DAY,
    weights: { first: num(pw.first, DEFAULT_WEIGHTS.first), middle: num(pw.middle, DEFAULT_WEIGHTS.middle), last: num(pw.last, DEFAULT_WEIGHTS.last) },
  };
}

interface DealInfo { id: string; createdAt: string; primary: string | null; status: string | null; closedDate: string | null; amount: string | number | null }
const loadDeals = (ctx: Ctx, where: SQL, limit: number) => rows<DealInfo>(ctx.db, sql`select "id", ${iso('"created_date"')} as "createdAt",
  "primary_contact_id" as "primary", "status", to_char("closed_date", 'YYYY-MM-DD') as "closedDate", "amount"
  from "deal" where not "is_deleted" and ${where} order by "id" limit ${limit}`);

const cents = (v: unknown): number | null => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));

/**
 * Computes every model for the given deals and replaces their stored rows (for `only` moment, or all moments) in one
 * transaction. A fixed set of statements whatever the batch size: contacts, stage history, touchpoints, one delete,
 * then the ledger insert (500 rows per statement). Returns rows written.
 */
async function computeBatch(ctx: Ctx, deals: DealInfo[], s: Settings, only?: Moment): Promise<number> {
  if (!deals.length) return 0;
  return withTx(ctx, async (tx) => {
    const ids = deals.map((d) => d.id);
    const links = await rows<{ deal_id: string; contact_id: string }>(tx.db, sql`select "deal_id", "contact_id" from "deal_contact"
      where "deal_id" in ${idList(ids)} and not "is_deleted"`);
    const history = await rows<{ deal_id: string; at: string; amount: string | number | null; grp: string | null }>(tx.db, sql`
      select h."deal_id", ${iso('h."changed_at"')} as "at", h."amount", s."stage_group" as "grp"
      from "deal_stage_history" h left join "pipeline_stage" s on s."id" = h."to_stage_id"
      where h."deal_id" in ${idList(ids)} order by h."changed_at", h."id"`);

    const contactsOf = new Map<string, Set<string>>(deals.map((d) => [d.id, new Set(d.primary ? [d.primary] : [])]));
    for (const l of links) contactsOf.get(l.deal_id)?.add(l.contact_id);
    const historyOf = new Map<string, typeof history>();
    for (const h of history) historyOf.set(h.deal_id, [...(historyOf.get(h.deal_id) ?? []), h]);

    // One window per deal and moment: from LookbackDays before creation up to the moment, with the amount at that moment.
    const windows: { deal: string; moment: Moment; from: number; to: number; amount: number | null }[] = [];
    for (const d of deals) {
      const created = Date.parse(d.createdAt);
      const hist = historyOf.get(d.id) ?? [];
      const from = created - s.lookbackMs;
      if (!only || only === 'Created') windows.push({ deal: d.id, moment: 'Created', from, to: created, amount: cents(hist.length ? hist[0]!.amount : d.amount) });
      if ((!only || only === 'Won') && d.status === 'Won') {
        const won = hist.filter((h) => h.grp === 'Won').at(-1);
        const to = won ? Date.parse(won.at) : d.closedDate ? Date.parse(`${d.closedDate}T23:59:59.999Z`) : ctx.now.getTime();
        windows.push({ deal: d.id, moment: 'Won', from, to, amount: cents(won ? won.amount : d.amount) });
      }
    }

    const contacts = [...new Set(deals.flatMap((d) => [...contactsOf.get(d.id)!]))];
    type Touch = { id: string; contact_id: string; campaign_id: string | null; channel: string; at: string; touch_key: string };
    const touches = contacts.length && windows.length ? await rows<Touch>(tx.db, sql`select "id", "contact_id", "campaign_id", "channel",
        ${iso('"occurred_at"')} as "at", "touch_key" from "touchpoint" where "contact_id" in ${idList(contacts)}
        and "occurred_at" >= ${new Date(Math.min(...windows.map((x) => x.from))).toISOString()}::timestamptz
        and "occurred_at" <= ${new Date(Math.max(...windows.map((x) => x.to))).toISOString()}::timestamptz`) : [];
    const byContact = new Map<string, (Touch & { ms: number })[]>();
    for (const t of touches) byContact.set(t.contact_id, [...(byContact.get(t.contact_id) ?? []), { ...t, ms: Date.parse(t.at) }]);

    const computedAt = ctx.now.toISOString();
    const out: Row[] = [];
    for (const win of windows) {
      const mine = [...contactsOf.get(win.deal)!].flatMap((c) => byContact.get(c) ?? []).filter((t) => t.ms >= win.from && t.ms <= win.to);
      const touchById = new Map(mine.map((t) => [t.id, t]));
      const input = [...touchById.values()].map((t) => ({ id: t.id, at: new Date(t.ms), key: t.touch_key }));
      for (const model of MODELS) {
        for (const [id, weight] of weights(model, input, s.weights)) {
          const t = id === null ? null : touchById.get(id)!;
          out.push({
            DealId: win.deal, Moment: win.moment, Model: model, TouchpointId: id, CampaignId: t?.campaign_id ?? null,
            Channel: t ? t.channel : 'Unattributed', Weight: weight, DealAmount: win.amount, ComputedAt: computedAt,
          });
        }
      }
    }
    await clearResults(tx, ids, only);
    await ledger.append(tx, 'AttributionResult', out);
    // A won deal converts its contacts in every campaign that touched them inside the deal's window.
    const converted = new Map<string, Set<string>>();
    for (const win of windows) {
      if (win.moment !== 'Won') continue;
      for (const c of contactsOf.get(win.deal)!) {
        for (const t of byContact.get(c) ?? []) {
          if (t.campaign_id && t.ms >= win.from && t.ms <= win.to) (converted.get(t.campaign_id) ?? converted.set(t.campaign_id, new Set()).get(t.campaign_id)!).add(c);
        }
      }
    }
    for (const [campaignId, contactIds] of converted) await noteCampaignActivity(tx, { campaignId, contactIds: [...contactIds], status: 'Converted' });
    return out.length;
  });
}

/**
 * Deletes stored results for the deals (one moment or all). The ledger module has no delete verb, so this is the one
 * statement here outside `ledger.*`; it runs in the same transaction as the reinsert. Replace with a ledger delete
 * when the platform offers one.
 */
async function clearResults(ctx: Ctx, dealIds: string[], only?: Moment): Promise<void> {
  await ctx.db.execute(sql`delete from "attribution_result" where "deal_id" in ${idList(dealIds)} ${only ? sql`and "moment" = ${only}` : sql``}`);
}

/**
 * Replaces the deal's results for the moment, every model, in one transaction. Identical on replay. Touches are those
 * of the deal's primary contact and deal contacts from LookbackDays before deal creation up to the moment (creation for
 * Created; the time the deal entered its Won stage for Won, else the end of ClosedDate, else now). DealAmount is the
 * amount recorded in stage history at that moment. A deal that is not Won has its Won rows removed and none written.
 * Needs `reports.view`; reads every contact's touches regardless of the caller's row scope (results are derived data).
 */
export async function attributeDeal(ctx: Ctx, dealId: string, moment: 'Created' | 'Won'): Promise<{ rows: number }> {
  need(ctx, 'reports.view', 'compute attribution');
  const [deal] = await loadDeals(ctx, sql`"id" = ${dealId}`, 1);
  if (!deal) throw notFound('deal', dealId);
  const s = await settings(ctx);
  return { rows: await computeBatch(ctx, [deal], s, moment) };
}

/**
 * Recomputes every existing deal in bounded batches (default 250, at most 1,000 deals each), paging by Id. Each batch
 * runs a fixed set of statements and commits on its own. Needs `marketing.configure`. Returns the number of deals.
 */
export async function recomputeAll(ctx: Ctx, opts?: { batch?: number }): Promise<{ deals: number }> {
  need(ctx, 'marketing.configure', 'recompute attribution');
  const size = Math.min(Math.max(Math.trunc(opts?.batch ?? DEFAULT_BATCH) || DEFAULT_BATCH, 1), MAX_BATCH);
  const s = await settings(ctx);
  let after = '';
  let deals = 0;
  for (;;) {
    const page = await loadDeals(ctx, sql`"id" > ${after}`, size);
    if (!page.length) break;
    await computeBatch(ctx, page, s);
    deals += page.length;
    after = page.at(-1)!.id;
    if (page.length < size) break;
  }
  return { deals };
}

/**
 * The deal's attribution rows the viewer may see, by moment, model and weight (largest first). Needs `reports.view`
 * and the deal visible to the viewer (NOT_FOUND otherwise); DealAmount appears only with `money.viewRevenue`.
 */
export async function dealAttribution(ctx: Ctx, dealId: string): Promise<Row[]> {
  need(ctx, 'reports.view', 'view attribution');
  await loadParent(ctx, 'Deal', dealId, 'read');
  const out: Row[] = [];
  let cursor: string | undefined;
  do {
    const page = await query(ctx, 'AttributionResult', {
      where: [{ field: 'DealId', op: 'eq', value: dealId }],
      orderBy: [{ field: 'Moment', dir: 'asc' }, { field: 'Model', dir: 'asc' }, { field: 'Weight', dir: 'desc' }, { field: 'TouchpointId', dir: 'asc' }],
      limit: 500, cursor,
    });
    out.push(...page.records);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return out;
}

// ── Triggers ───────────────────────────────────────────────────────────────────────────────────────
interface JobPayload { dealId: string; moment: Moment }

register<JobPayload>(JOB, async (ctx, p) => {
  // Results are derived bookkeeping: compute as the System actor whoever saved the deal, inside the job's transaction.
  const sys: Ctx = { ...(await systemCtx(ctx.db, ctx.now)), inTx: ctx.inTx };
  try {
    await attributeDeal(sys, p.dealId, p.moment);
  } catch (e) {
    if (e instanceof OpsError && e.code === 'NOT_FOUND') return; // the deal was deleted before the job ran
    throw e;
  }
});

/** On Deal create, and when a deal's Status becomes Won, enqueue one attribution job (deduplicated per deal and moment). */
registerWriteListener(async (ctx, e) => {
  if (e.object !== 'Deal') return;
  if (e.action === 'Create') {
    await enqueue(ctx, JOB, { dealId: e.id, moment: 'Created' } satisfies JobPayload, { dedupeKey: `attr:${e.id}:Created` });
  } else if (e.action === 'Update' && e.after?.Status === 'Won' && e.before?.Status !== 'Won') {
    await enqueue(ctx, JOB, { dealId: e.id, moment: 'Won' } satisfies JobPayload, { dedupeKey: `attr:${e.id}:Won` });
  }
});
