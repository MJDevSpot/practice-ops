/**
 * Ad spend import into AdSpendDaily and AdEntity, and spend by campaign (package 5.1). Platforms are reached only
 * through `adAdapter(platform)` inside `withTokens`. Ad names and statuses are third-party text: capped, never
 * interpreted. Job `ads.import` is registered only when at least one platform is configured.
 */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { has, need, withTx, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { enqueue, register, schedule } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { create, loadRaw, update } from '../platform/records';
import { validZone, withTokens } from './ads';
import { AD_LEVELS, AD_PLATFORMS } from './ads-objects';
import { adAdapter, type AdPlatform, type SpendRow } from './ads-types';

/** The daily sweep runs in this UTC hour (the schedule ticks hourly; other hours are no-ops). */
export const IMPORT_HOUR_UTC = 7;
/** Days fetched on a routine import (platforms restate recent days) and on the first import. */
export const ROUTINE_DAYS = 7;
export const BACKFILL_DAYS = 90;
const MAX_WINDOW_DAYS = 400;
const DAY_MS = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const cap = (v: unknown, n: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
const addDays = (d: string, k: number) => new Date(Date.parse(`${d}T00:00:00Z`) + k * DAY_MS).toISOString().slice(0, 10);
const localDate = (now: Date, tz: string) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
const validDate = (d: unknown): d is string => typeof d === 'string' && DATE.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;

/** Micros to cents, rounded half to even. */
export function microsToCents(micros: number): number {
  const m = Math.max(0, Math.round(Number(micros) || 0));
  const q = Math.floor(m / 10_000);
  const r = m - q * 10_000;
  return r > 5_000 || (r === 5_000 && q % 2 === 1) ? q + 1 : q;
}
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.round(v)) : null);

function window(input: { from?: string; to?: string }, yesterday: string, firstImport: boolean): { from: string; to: string } {
  const to = input.to ?? yesterday;
  const from = input.from ?? addDays(to, -((firstImport ? BACKFILL_DAYS : ROUTINE_DAYS) - 1));
  if (!validDate(from) || !validDate(to)) throw invalid('Dates must be real dates written YYYY-MM-DD.');
  if (from > to) throw invalid('The import window starts after it ends.', 'Put the earlier date first.');
  if ((Date.parse(to) - Date.parse(from)) / DAY_MS >= MAX_WINDOW_DAYS) throw invalid(`An import covers at most ${MAX_WINDOW_DAYS} days.`, 'Import a shorter window.');
  return { from, to };
}

interface Campaign { id: string; name: string; utm: string | null }

/** Utm (tracking template's utm_campaign, else the ad campaign's own name, equal to Campaign.UtmCampaign), then exact Name. */
function autoMap(campaigns: Campaign[], name: string, utm: string | null): { CampaignId: string | null; MappedBy: string | null } {
  for (const cand of [utm, name]) {
    const c = cand?.trim().toLowerCase();
    if (!c) continue;
    const hits = campaigns.filter((x) => x.utm?.toLowerCase() === c);
    if (hits.length === 1) return { CampaignId: hits[0]!.id, MappedBy: 'Utm' };
  }
  const named = campaigns.filter((x) => x.name === name);
  if (named.length === 1) return { CampaignId: named[0]!.id, MappedBy: 'Name' };
  return { CampaignId: null, MappedBy: null };
}

/** Imports one account's spend for the window (default: last 7 days through yesterday; first import 90 days). Idempotent. */
export async function importSpend(ctx: Ctx, accountId: string, opts?: { from?: string; to?: string; now?: Date }): Promise<{ upserted: number; entities: number }> {
  need(ctx, 'ads.connect', 'run an ad spend import');
  const c: Ctx = opts?.now ? { ...ctx, now: opts.now } : ctx;
  const acct = await loadRaw(c, OBJECTS.AdAccount!, accountId);
  if (!acct) throw notFound('ad account', accountId);
  if (!acct.TokenCiphertext || acct.Status === 'Disconnected') throw new OpsError('UNAVAILABLE', 'This ad account is disconnected.', 'Reconnect it on the Ads screen.');
  const p = acct.Platform as AdPlatform;
  const tz = validZone(acct.TimeZone) ?? 'UTC';
  const { from, to } = window(opts ?? {}, addDays(localDate(c.now, tz), -1), !acct.LastImportDate);
  const fetched = await withTokens(c, accountId, (t) => adAdapter(p).fetchSpend(t, String(acct.ExternalAccountId), from, to));

  // One row per unique key (last wins), inside the window, at a known level.
  const byKey = new Map<string, SpendRow>();
  for (const r of Array.isArray(fetched) ? fetched : []) {
    if (!r || !(AD_LEVELS as readonly string[]).includes(r.level) || !validDate(r.date) || r.date < from || r.date > to) continue;
    const ext = cap(r.externalId, 256);
    const cmp = cap(r.campaignExternalId, 256);
    if (!ext || !cmp) continue;
    byKey.set(`${r.level}|${ext}|${r.date}`, { ...r, externalId: ext, campaignExternalId: cmp });
  }
  const spend = [...byKey.values()];

  return withTx(c, async (tx) => {
    const entities = await syncEntities(tx, accountId, spend);
    const upserted = await upsertSpend(tx, accountId, spend, from, to);
    const last = acct.LastImportDate && String(acct.LastImportDate) > to ? String(acct.LastImportDate) : to;
    await update(tx, 'AdAccount', accountId, { LastImportDate: last, LastImportAt: tx.now.toISOString() }, { system: true });
    return { upserted, entities };
  });
}

/** Creates or updates AdEntity rows seen in the import; returns how many changed. Manual mappings are never touched. */
async function syncEntities(tx: Ctx, accountId: string, spend: SpendRow[]): Promise<number> {
  const latest = new Map<string, SpendRow>();
  for (const r of spend) {
    const k = `${r.level}|${r.externalId}`;
    const prev = latest.get(k);
    if (!prev || r.date >= prev.date) latest.set(k, r);
  }
  if (latest.size === 0) return 0;
  const existing = new Map((await rows(tx.db, sql`select "id", "level", "external_id", "name", "parent_external_id", "external_status", "campaign_id", "mapped_by"
    from "ad_entity" where "ad_account_id" = ${accountId} and not "is_deleted"`)).map((e) => [`${e.level}|${e.external_id}`, e]));
  const needsCampaigns = [...latest.values()].some((r) => r.level === 'Campaign' && existing.get(`Campaign|${r.externalId}`)?.mapped_by !== 'Manual');
  const campaigns: Campaign[] = needsCampaigns
    ? (await rows<Campaign>(tx.db, sql`select "id", "name", "utm_campaign" as "utm" from "campaign" where not "is_deleted"`))
    : [];
  let changed = 0;
  for (const [k, r] of latest) {
    const name = cap(r.name, 256) ?? r.externalId;
    const want: Row = { Name: name, ParentExternalId: cap(r.parentExternalId, 256), ExternalStatus: cap(r.status, 64) };
    const prev = existing.get(k);
    if (r.level === 'Campaign' && prev?.mapped_by !== 'Manual') {
      Object.assign(want, autoMap(campaigns, name, cap((r as SpendRow & { utmCampaign?: unknown }).utmCampaign, 256)));
    }
    if (!prev) {
      await create(tx, 'AdEntity', { ...want, AdAccountId: accountId, Level: r.level, ExternalId: r.externalId }, { system: true });
      changed++;
      continue;
    }
    const same = want.Name === prev.name && want.ParentExternalId === prev.parent_external_id && want.ExternalStatus === prev.external_status
      && (!('CampaignId' in want) || (want.CampaignId === prev.campaign_id && want.MappedBy === prev.mapped_by));
    if (same) continue;
    await update(tx, 'AdEntity', prev.id, want, { system: true });
    changed++;
  }
  return changed;
}

/** Upserts AdSpendDaily on (AdAccountId, Level, EntityExternalId, Date), writing only new or changed rows. */
async function upsertSpend(tx: Ctx, accountId: string, spend: SpendRow[], from: string, to: string): Promise<number> {
  if (spend.length === 0) return 0;
  const have = new Map((await rows(tx.db, sql`select "level", "entity_external_id", to_char("date", 'YYYY-MM-DD') as "date", "campaign_external_id", "currency",
      "cost", "impressions", "clicks", "platform_conversions"
    from "ad_spend_daily" where "ad_account_id" = ${accountId} and "date" between ${from}::date and ${to}::date`))
    .map((r) => [`${r.level}|${r.entity_external_id}|${r.date}`, r]));
  const now = tx.now.toISOString();
  const write: Row[] = [];
  for (const r of spend) {
    const v = {
      CampaignExternalId: r.campaignExternalId, Currency: (cap(r.currency, 3) ?? 'USD').toUpperCase(), Cost: microsToCents(r.costMicros),
      Impressions: count(r.impressions), Clicks: count(r.clicks), PlatformConversions: typeof r.conversions === 'number' && Number.isFinite(r.conversions) ? Math.max(0, Math.round(r.conversions * 100)) : null,
    };
    const h = have.get(`${r.level}|${r.externalId}|${r.date}`);
    if (h && h.campaign_external_id === v.CampaignExternalId && h.currency === v.Currency && Number(h.cost) === v.Cost
      && (h.impressions ?? null) === v.Impressions && (h.clicks ?? null) === v.Clicks && (h.platform_conversions ?? null) === v.PlatformConversions) continue;
    write.push({ AdAccountId: accountId, Level: r.level, EntityExternalId: r.externalId, Date: r.date, ImportedAt: now, ...v });
  }
  if (write.length === 0) return 0;
  const ids = await ledger.upsert(tx, 'AdSpendDaily', write, ['AdAccountId', 'Level', 'EntityExternalId', 'Date'],
    ['CampaignExternalId', 'Currency', 'Cost', 'Impressions', 'Clicks', 'PlatformConversions', 'ImportedAt']);
  return ids.length;
}

/**
 * Spend per mapped Example Co campaign (plus unmapped, CampaignId null) for the date range; needs `ads.view`. Campaign-level
 * rows only, so ad and ad-group rows are not counted twice. Costs are summed as if USD; NonUsd flags a bucket holding
 * spend from an account (or row) whose currency is not USD, and NonUsdAccounts names those accounts.
 */
export async function spendByCampaign(ctx: Ctx, input: { from: string; to: string }): Promise<Row[]> {
  need(ctx, 'ads.view', 'view ad spend');
  if (!validDate(input?.from) || !validDate(input?.to)) throw invalid('Dates must be real dates written YYYY-MM-DD.');
  if (input.from > input.to) throw invalid('The date range starts after it ends.', 'Put the earlier date first.');
  const showName = has(ctx, 'marketing.view');
  const got = await rows(ctx.db, sql`
    select e."campaign_id" as "campaign_id", c."name" as "campaign_name", a."id" as "account_id", a."name" as "account_name",
      coalesce(a."currency", s."currency") as "account_currency", s."currency" as "currency",
      sum(s."cost")::bigint as "cost", sum(s."impressions")::bigint as "impressions", sum(s."clicks")::bigint as "clicks", sum(s."platform_conversions")::bigint as "conversions"
    from "ad_spend_daily" s
    join "ad_account" a on a."id" = s."ad_account_id" and not a."is_deleted"
    left join "ad_entity" e on e."ad_account_id" = s."ad_account_id" and e."level" = 'Campaign' and e."external_id" = s."campaign_external_id" and not e."is_deleted"
    left join "campaign" c on c."id" = e."campaign_id"
    where s."level" = 'Campaign' and s."date" between ${input.from}::date and ${input.to}::date
    group by e."campaign_id", c."name", a."id", a."name", a."currency", s."currency"`);
  const out = new Map<string, Row>();
  for (const r of got) {
    const key = r.campaign_id ?? '';
    const row = out.get(key) ?? {
      CampaignId: r.campaign_id ?? null, Campaign: r.campaign_id ? (showName ? r.campaign_name : null) : 'Unmapped',
      Cost: 0, Impressions: 0, Clicks: 0, PlatformConversions: 0, Currencies: [] as string[], NonUsd: false, NonUsdAccounts: [] as string[],
    };
    row.Cost += Number(r.cost ?? 0);
    row.Impressions += Number(r.impressions ?? 0);
    row.Clicks += Number(r.clicks ?? 0);
    row.PlatformConversions += Number(r.conversions ?? 0);
    for (const cur of [r.currency, r.account_currency]) if (cur && !row.Currencies.includes(cur)) row.Currencies.push(cur);
    if ((r.currency && r.currency !== 'USD') || (r.account_currency && r.account_currency !== 'USD')) {
      row.NonUsd = true;
      if (!row.NonUsdAccounts.includes(r.account_name)) row.NonUsdAccounts.push(r.account_name);
    }
    out.set(key, row);
  }
  return [...out.values()].sort((a, b) => (a.CampaignId === null ? 1 : 0) - (b.CampaignId === null ? 1 : 0) || b.Cost - a.Cost);
}

// ── Job ──────────────────────────────────────────────────────────────────────────────────────────────
/**
 * `ads.import`: with `{ accountId }` imports that account (a refused sign-in is recorded on the account and not retried;
 * an unconfigured platform or disconnected account is skipped). With no account, the hourly schedule's run in the 07:00
 * UTC hour enqueues one import per connected account, once per day.
 */
async function runImport(ctx: Ctx, payload: { accountId?: unknown } | null): Promise<void> {
  const id = payload?.accountId;
  if (typeof id === 'string') {
    const [a] = await rows(ctx.db, sql`select "platform", "status", "token_ciphertext" is not null as "sealed" from "ad_account" where "id" = ${id} and not "is_deleted"`);
    if (!a || !a.sealed || a.status === 'Disconnected') return;
    try {
      adAdapter(a.platform as AdPlatform);
    } catch {
      return; // not configured on this deployment
    }
    try {
      await importSpend(ctx, id);
    } catch (e) {
      if (e instanceof OpsError && e.code === 'TOKEN_REVOKED') return; // Needs attention and the notice are already written
      throw e;
    }
    return;
  }
  if (ctx.now.getUTCHours() !== IMPORT_HOUR_UTC) return;
  const date = ctx.now.toISOString().slice(0, 10);
  const due = await rows<{ id: string }>(ctx.db, sql`select "id" from "ad_account"
    where not "is_deleted" and "token_ciphertext" is not null and "status" <> 'Disconnected' order by "id"`);
  for (const a of due) await enqueue(ctx, 'ads.import', { accountId: a.id }, { dedupeKey: `ads.import:${a.id}:${date}` });
}

let registered = false;
/**
 * Registers job `ads.import` and its hourly schedule `ads-import` when at least one platform's adapter is registered and
 * configured; otherwise does nothing. Idempotent; returns whether the job is registered. Runs at module load; call it
 * again after registering adapters.
 */
export function registerImportJob(): boolean {
  if (registered) return true;
  const configured = AD_PLATFORMS.some((p) => {
    try {
      adAdapter(p);
      return true;
    } catch {
      return false;
    }
  });
  if (!configured) return false;
  register<{ accountId?: unknown } | null>('ads.import', runImport);
  schedule('ads-import', 60, 'ads.import');
  registered = true;
  return true;
}
registerImportJob();
