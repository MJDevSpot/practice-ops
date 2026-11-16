/** Campaigns, members, UTM, calendar (package 2.12). */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { need, withTx, type Ctx } from '../platform/context';
import { invalid } from '../platform/errors';
import * as ledger from '../platform/ledger';
import * as rec from '../platform/records';

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** Member statuses in the order a contact moves through a campaign. */
const RANK = ['Targeted', 'Sent', 'Engaged', 'Responded', 'Converted'] as const;
export type CampaignMemberStatus = (typeof RANK)[number];

/**
 * Creates a campaign (needs marketing.edit). UtmCampaign is the lower-case slug of Name, made unique with -2, -3 on a
 * collision with any existing campaign (deleted ones included, since their value stays reserved).
 */
export async function createCampaign(ctx: Ctx, input: { name: string; goal?: string; budget?: number; startDate?: string; endDate?: string }): Promise<Row> {
  need(ctx, 'marketing.edit');
  const name = (input.name ?? '').trim();
  if (!name) throw invalid('A campaign needs a name.', 'Give the campaign a name and try again.');
  return withTx(ctx, async (tx) => {
    const base = slug(name) || 'campaign';
    const taken = new Set((await rows<{ u: string }>(tx.db, sql`select "utm_campaign" as "u" from "campaign" where "utm_campaign" = ${base} or "utm_campaign" like ${`${base}-%`}`)).map((r) => r.u));
    let utm = base;
    for (let i = 2; taken.has(utm); i++) utm = `${base}-${i}`;
    const data: Row = { Name: name, UtmCampaign: utm };
    if (input.goal !== undefined) data.Goal = input.goal;
    if (input.budget !== undefined) data.Budget = input.budget;
    if (input.startDate !== undefined) data.StartDate = input.startDate;
    if (input.endDate !== undefined) data.EndDate = input.endDate;
    return rec.create(tx, 'Campaign', data, { system: true });
  });
}

/**
 * utm_* values for a link to an asset: source practice-ops, medium email, the campaign's UtmCampaign (or "none") and a slug
 * of the asset name as content. This is the canonical helper; merge.ts keeps its own send-based `utmFor` (see report).
 */
export function utmFor(campaign: Row | null, asset: { kind: string; name: string }): Record<string, string> {
  const u = campaign?.UtmCampaign;
  return { utm_source: 'practice-ops', utm_medium: 'email', utm_campaign: typeof u === 'string' && u ? u : 'none', utm_content: slug(asset.name) || 'none' };
}

/**
 * Records that contacts reached `status` in a campaign: creates missing members and moves existing ones only forward
 * (Targeted < Sent < Engaged < Responded < Converted). Returns how many members were created or advanced.
 */
export async function noteCampaignActivity(ctx: Ctx, input: { campaignId: string; contactIds: string[]; status: CampaignMemberStatus | string }): Promise<number> {
  const rank = RANK.indexOf(input.status as CampaignMemberStatus);
  if (rank < 0) throw invalid(`"${input.status}" is not a campaign member status.`, `Use one of ${RANK.join(', ')}.`);
  const ids = [...new Set(input.contactIds)];
  if (ids.length === 0) return 0;
  const now = ctx.now.toISOString();
  const current = new Map<string, number>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    for (const r of await rows<{ c: string; s: string }>(ctx.db, sql`select "contact_id" as "c", "status" as "s" from "campaign_member"
      where "campaign_id" = ${input.campaignId} and "contact_id" in (${sql.join(chunk.map((id) => sql`${id}`), sql`, `)})`)) current.set(r.c, RANK.indexOf(r.s as CampaignMemberStatus));
  }
  const todo = ids.filter((id) => (current.get(id) ?? -1) < rank);
  if (todo.length === 0) return 0;
  await ledger.upsert(ctx, 'CampaignMember', todo.map((id) => ({ CampaignId: input.campaignId, ContactId: id, Status: input.status, FirstAt: now, UpdatedAt: now })),
    ['CampaignId', 'ContactId'], ['Status', 'UpdatedAt']);
  return todo.length;
}

const dayStart = (s: string) => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00.000Z` : new Date(s).toISOString());
const dayEnd = (s: string) => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T23:59:59.999Z` : new Date(s).toISOString());

/**
 * What is planned in a date range (needs marketing.view): broadcasts by ScheduledAt and Active sequences, each with its
 * campaign. Rows: { Type, Id, Name, At, Status, CampaignId, CampaignName }, earliest first.
 */
export async function campaignCalendar(ctx: Ctx, input: { from: string; to: string }): Promise<Row[]> {
  need(ctx, 'marketing.view');
  const from = dayStart(input.from);
  const to = dayEnd(input.to);
  if (Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) throw invalid('That date range is not valid.', 'Use dates like 2026-11-01.');
  const ISO = (c: string) => `to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
  const found = await rows<Row>(ctx.db, sql`
    select 'Broadcast' as "Type", b."id" as "Id", b."name" as "Name", ${sql.raw(ISO('b."scheduled_at"'))} as "At", b."status" as "Status",
           b."campaign_id" as "CampaignId", c."name" as "CampaignName"
      from "broadcast" b left join "campaign" c on c."id" = b."campaign_id"
     where not b."is_deleted" and b."scheduled_at" >= ${from} and b."scheduled_at" <= ${to}
    union all
    select 'Sequence', s."id", s."name", ${sql.raw(ISO('s."created_date"'))}, s."status", s."campaign_id", c."name"
      from "sequence" s left join "campaign" c on c."id" = s."campaign_id"
     where not s."is_deleted" and s."status" = 'Active' and s."created_date" <= ${to}
    order by "At", "Id"`);
  return found;
}
