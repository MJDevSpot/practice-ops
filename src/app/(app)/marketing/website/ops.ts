import { sql } from 'drizzle-orm';
import { rows } from '../../../../db/client';
import { need } from '../../../../platform/context';
import { marketing, records, type Ctx } from '../../../../services';

/**
 * What the website screen does, with the caller's context passed in (kept apart from the 'use server' file so tests can call it).
 * Reads go straight to the ledger tables with bots excluded; writes go through the links service.
 */
type Row = Record<string, unknown>;

export interface WebsiteReport {
  from: string; to: string;
  pageViews: number; sessions: number; visitors: number; identified: number; anonymous: number;
  topPages: { path: string; views: number }[];
  sources: { source: string; views: number }[];
  byDay: { day: string; views: number }[];
}

const DAY = 86_400_000;
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

/** Page views, sessions, top pages, sources and identified versus anonymous visitors for a date range (marketing.view). Bots are excluded. */
export async function websiteReport(ctx: Ctx, input: { from?: string; to?: string }): Promise<WebsiteReport> {
  need(ctx, 'marketing.view', 'see website data');
  const toDay = input.to && isDate(input.to) ? input.to : ctx.now.toISOString().slice(0, 10);
  const fromDay = input.from && isDate(input.from) ? input.from : new Date(Date.parse(`${toDay}T00:00:00Z`) - 29 * DAY).toISOString().slice(0, 10);
  const from = `${fromDay}T00:00:00Z`;
  const to = new Date(Date.parse(`${toDay}T00:00:00Z`) + DAY).toISOString();
  const range = sql`"type" = 'PageView' and not "is_bot" and "occurred_at" >= ${from} and "occurred_at" < ${to}`;
  const [tot] = await rows<{ views: number; sessions: number; visitors: number }>(ctx.db,
    sql`select count(*)::int as views, count(distinct "session_id")::int as sessions, count(distinct "visitor_id")::int as visitors from "web_event" where ${range}`);
  const [who] = await rows<{ identified: number }>(ctx.db, sql`select count(distinct e."visitor_id")::int as identified from "web_event" e
    join "visitor" v on v."visitor_id" = e."visitor_id" and v."contact_id" is not null
    where e."type" = 'PageView' and not e."is_bot" and e."occurred_at" >= ${from} and e."occurred_at" < ${to}`);
  const top = await rows<{ path: string | null; views: number }>(ctx.db, sql`select "path", count(*)::int as views from "web_event" where ${range}
    group by "path" order by views desc, "path" limit 15`);
  const src = await rows<{ source: string; views: number }>(ctx.db, sql`select
      case when coalesce("utm"->>'utm_source', '') <> '' then "utm"->>'utm_source' || case when coalesce("utm"->>'utm_medium', '') <> '' then ' / ' || ("utm"->>'utm_medium') else '' end
        when coalesce(substring("referrer" from '^https?://([^/:?#]+)'), '') <> '' then substring("referrer" from '^https?://([^/:?#]+)')
        else '(direct)' end as source, count(*)::int as views
    from "web_event" where ${range} group by 1 order by views desc, 1 limit 15`);
  const days = await rows<{ day: string; views: number }>(ctx.db, sql`select to_char("occurred_at" at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as views
    from "web_event" where ${range} group by 1 order by 1`);
  const visitors = Number(tot?.visitors ?? 0);
  const identified = Math.min(Number(who?.identified ?? 0), visitors);
  return {
    from: fromDay, to: toDay, pageViews: Number(tot?.views ?? 0), sessions: Number(tot?.sessions ?? 0), visitors, identified, anonymous: visitors - identified,
    topPages: top.map((r) => ({ path: r.path || '(unknown)', views: Number(r.views) })),
    sources: src.map((r) => ({ source: String(r.source), views: Number(r.views) })),
    byDay: days.map((r) => ({ day: String(r.day), views: Number(r.views) })),
  };
}

export interface LinkRow { Id: string; Name: string; Kind: string; Code: string; TargetUrl: string | null; AssetId: string | null; Clicks: number; shortUrl: string }

/** Tracked links with their short URL and click counts (marketing.view). */
export async function listLinksOp(ctx: Ctx): Promise<LinkRow[]> {
  need(ctx, 'marketing.view', 'see tracked links');
  const base = await marketing.tokens.linksBase(ctx).catch(() => '');
  const res = await records.query(ctx, 'TrackedLink', { orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 200 });
  return res.records.map((r: Row) => ({
    Id: String(r.Id), Name: String(r.Name), Kind: String(r.Kind), Code: String(r.Code), TargetUrl: (r.TargetUrl as string | null) ?? null,
    AssetId: (r.AssetId as string | null) ?? null, Clicks: Number(r.Clicks ?? 0), shortUrl: `${base}/p/l/${String(r.Code)}`,
  }));
}

/** Creates a tracked link (marketing.edit, checked by the service). */
export async function createLinkOp(ctx: Ctx, input: { name: string; kind: 'Link' | 'File'; targetUrl?: string; assetId?: string; campaignId?: string; utm?: Record<string, string> }): Promise<Row> {
  return marketing.links.createTrackedLink(ctx, input);
}

/** Assets a File link can serve. */
export async function listAssetsOp(ctx: Ctx): Promise<{ id: string; name: string }[]> {
  need(ctx, 'marketing.view', 'see assets');
  const res = await records.query(ctx, 'MarketingAsset', { fields: ['Name'], orderBy: [{ field: 'Name' }], limit: 200 });
  return res.records.map((r: Row) => ({ id: String(r.Id), name: String(r.Name) }));
}
