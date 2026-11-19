/** Campaigns, members, UTM, calendar (package 2.12). */
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { need, withTx, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { enqueue, register } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import * as rec from '../platform/records';
import { updateSequenceSettings } from './sequences';

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** Member statuses in the order a contact moves through a campaign. */
const RANK = ['Targeted', 'Sent', 'Engaged', 'Responded', 'Converted'] as const;
export type CampaignMemberStatus = (typeof RANK)[number];
/** How a member got in. A new member records it; an existing member keeps theirs. Null on rows from before Phase 7. */
export type CampaignMemberSource = 'Manual' | 'Send' | 'Form' | 'Journey' | 'Import';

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

/** The campaign a send went out under: its broadcast's, else its journey's. Null for mail tied to no campaign. */
export async function campaignOfSend(ctx: Ctx, sendId: string): Promise<string | null> {
  const [r] = await rows<{ c: string | null }>(ctx.db, sql`select coalesce(b."campaign_id", a."campaign_id") as "c" from "send" s
    left join "broadcast" b on b."id" = s."broadcast_id"
    left join "automation_run" r on r."id" = s."automation_run_id" left join "automation" a on a."id" = r."automation_id"
    where s."id" = ${sendId}`);
  return r?.c ?? null;
}

/**
 * Records that contacts reached `status` in a campaign: creates missing members and moves existing ones only forward
 * (Targeted < Sent < Engaged < Responded < Converted). Returns how many members were created or advanced.
 */
export async function noteCampaignActivity(ctx: Ctx, input: { campaignId: string; contactIds: string[]; status: CampaignMemberStatus | string; source?: CampaignMemberSource }): Promise<number> {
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
  await ledger.upsert(ctx, 'CampaignMember', todo.map((id) => ({ CampaignId: input.campaignId, ContactId: id, Status: input.status, FirstAt: now, UpdatedAt: now, ...(input.source ? { Source: input.source } : {}) })),
    ['CampaignId', 'ContactId'], ['Status', 'UpdatedAt']);
  return todo.length;
}

/** Job kind that retries a form fill's campaign membership when the write in the fill's transaction failed. */
export const FORM_MEMBER_JOB = 'mkt.campaign.formMember';
interface FormMemberPayload { campaignId: string; contactId: string }

/**
 * Makes the contact a Responded member (Source Form) of the form's campaign, idempotently: a member already at Responded
 * or beyond is left exactly as they are. Returns how many members were created or advanced (0 or 1). The retry job body.
 */
export async function retryFormMembership(ctx: Ctx, p: FormMemberPayload): Promise<number> {
  return noteCampaignActivity(ctx, { campaignId: p.campaignId, contactIds: [p.contactId], status: 'Responded', source: 'Form' });
}
register<FormMemberPayload>(FORM_MEMBER_JOB, async (ctx, p) => { await retryFormMembership(ctx, p); });

/**
 * A form fill's campaign membership, written inside the fill's transaction but in a savepoint, so it can never lose the
 * fill: if the write throws, only the membership rolls back, one error line with ids only is logged, and a retry job
 * (dedupe key `campaign-member:<campaignId>:<contactId>`) is queued in the fill's transaction to add it later.
 */
export async function noteFormResponse(ctx: Ctx, input: FormMemberPayload): Promise<void> {
  try {
    await ctx.db.transaction((sp) => retryFormMembership({ ...ctx, db: sp as unknown as Db, inTx: true }, input));
  } catch (e) {
    const code = (e as { code?: string; cause?: { code?: string } }).code ?? (e as { cause?: { code?: string } }).cause?.code ?? 'unknown';
    console.error(`[campaigns ${ctx.requestId}] form membership failed; retry queued`, `campaign=${input.campaignId}`, `contact=${input.contactId}`, `code=${code}`);
    await enqueue(ctx, FORM_MEMBER_JOB, input, { dedupeKey: `campaign-member:${input.campaignId}:${input.contactId}` });
  }
}

const dayStart = (s: string) => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00.000Z` : new Date(s).toISOString());
const dayEnd = (s: string) => (/^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T23:59:59.999Z` : new Date(s).toISOString());

/**
 * What is planned in a date range (needs marketing.view): broadcasts by ScheduledAt, Active sequences, journeys on the
 * date they were activated and forms on the date they first went live, each with its campaign. Rows: { Type
 * ('Broadcast', 'Sequence', 'Journey', 'Form'), Id, Name, At, Status, CampaignId, CampaignName }, earliest first.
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
    union all
    select 'Journey', a."id", a."name", ${sql.raw(ISO('a."activated_at"'))}, a."status", a."campaign_id", c."name"
      from "automation" a left join "campaign" c on c."id" = a."campaign_id"
     where not a."is_deleted" and a."kind" = 'Journey' and a."activated_at" >= ${from} and a."activated_at" <= ${to}
    union all
    select 'Form', f."id", f."name", ${sql.raw(ISO('l."at"'))}, f."status", f."campaign_id", c."name"
      from (select "record_id", min("event_date") as "at" from "audit_event"
             where "object_type" = 'Form' and "after"->>'Status' = 'Live' group by "record_id") l
      join "form" f on f."id" = l."record_id" left join "campaign" c on c."id" = f."campaign_id"
     where not f."is_deleted" and l."at" >= ${from} and l."at" <= ${to}
    order by "At", "Id"`);
  return found;
}

// Phase 7 (#40): updateCampaign and campaignMembers are package A.5; campaignAssets and attachAsset are package B.1.
const STATUSES = ['Planned', 'Active', 'Completed', 'Cancelled'] as const;
const GOAL_METRICS = ['Contacts', 'Replies', 'Meetings', 'Deals'] as const;
const dateOnly = (label: string, v: unknown): string | null => {
  if (v === null || v === '') return null;
  const t = String(v).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t) || Number.isNaN(Date.parse(`${t}T00:00:00Z`)) || new Date(`${t}T00:00:00Z`).toISOString().slice(0, 10) !== t) {
    throw invalid(`The ${label} is not a date.`, 'Use a date like 2026-11-30.');
  }
  return t;
};
const wholeNumber = (label: string, v: unknown): number | null => {
  if (v === null) return null;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw invalid(`The ${label} must be a whole number of zero or more.`, 'Type a number such as 12.');
  return v;
};

/**
 * Edits a campaign (needs marketing.edit): name, status, start and end date, budget (cents), goal metric and target.
 * Only the fields given change; null clears a date, budget or goal. The end may not fall before the start, judged
 * against the stored date when only one is sent. The UTM name never changes, so links already sent keep working.
 */
export async function updateCampaign(ctx: Ctx, input: { campaignId: string; name?: string; status?: 'Planned' | 'Active' | 'Completed' | 'Cancelled';
  startDate?: string | null; endDate?: string | null; budget?: number | null; goalMetric?: string | null; goalTarget?: number | null }): Promise<Row> {
  need(ctx, 'marketing.edit', 'edit campaigns');
  return withTx(ctx, async (tx) => {
    const cur = await rec.get(tx, 'Campaign', input.campaignId);
    const patch: Row = {};
    if (input.name !== undefined) {
      const name = String(input.name).trim();
      if (!name) throw invalid('A campaign needs a name.', 'Give the campaign a name and try again.');
      patch.Name = name;
    }
    if (input.status !== undefined) {
      if (!(STATUSES as readonly string[]).includes(input.status)) throw invalid(`"${String(input.status)}" is not a campaign status.`, `Use one of ${STATUSES.join(', ')}.`);
      patch.Status = input.status;
    }
    if (input.startDate !== undefined) patch.StartDate = dateOnly('start date', input.startDate);
    if (input.endDate !== undefined) patch.EndDate = dateOnly('end date', input.endDate);
    const start = 'StartDate' in patch ? patch.StartDate : cur.StartDate ? String(cur.StartDate).slice(0, 10) : null;
    const end = 'EndDate' in patch ? patch.EndDate : cur.EndDate ? String(cur.EndDate).slice(0, 10) : null;
    if (typeof start === 'string' && typeof end === 'string' && end < start) throw invalid('The end date is before the start date.', 'Pick an end date on or after the start.');
    if (input.budget !== undefined) patch.Budget = wholeNumber('budget', input.budget);
    if (input.goalTarget !== undefined) patch.GoalTarget = wholeNumber('goal target', input.goalTarget);
    if (input.goalMetric !== undefined) {
      if (input.goalMetric !== null && !(GOAL_METRICS as readonly string[]).includes(input.goalMetric)) throw invalid(`"${input.goalMetric}" is not a goal measure.`, `Use one of ${GOAL_METRICS.join(', ')}.`);
      patch.GoalMetric = input.goalMetric;
    }
    return Object.keys(patch).length ? rec.update(tx, 'Campaign', input.campaignId, patch) : cur;
  });
}
/** The six asset kinds a campaign groups: the list key on the campaign page and the columns shown. */
const ASSETS = {
  Email: { key: 'emails', fields: ['Name', 'Status', 'Subject'] },
  Broadcast: { key: 'broadcasts', fields: ['Name', 'Status', 'ScheduledAt', 'Medium'] },
  Automation: { key: 'journeys', fields: ['Name', 'Status', 'Kind', 'ActivatedAt'] },
  Form: { key: 'forms', fields: ['Name', 'Status', 'Submissions'] },
  TrackedLink: { key: 'links', fields: ['Name', 'Kind', 'Code', 'Clicks'] },
  Sequence: { key: 'sequences', fields: ['Name', 'Status', 'Kind'] },
} as const;
type AssetType = keyof typeof ASSETS;
/** A broadcast past the point where it could change campaign: its people were already counted against one. */
const BROADCAST_LOCKED = new Set(['Snapshotting', 'Sending', 'Sent']);

/**
 * Everything tied to a campaign (needs marketing.view and a campaign the caller can see), newest first, up to 200 of
 * each: emails (templates left out), broadcasts, journeys (automations of kind Journey), forms, tracked links and sales
 * sequences. Each list is read through the record service as the caller, so a kind they cannot see comes back empty.
 */
export async function campaignAssets(ctx: Ctx, campaignId: string): Promise<{ emails: Row[]; broadcasts: Row[]; journeys: Row[]; forms: Row[]; links: Row[]; sequences: Row[] }> {
  need(ctx, 'marketing.view', 'see campaigns');
  await rec.get(ctx, 'Campaign', campaignId);
  const extra: Partial<Record<AssetType, { field: string; value: unknown }[]>> = {
    Email: [{ field: 'IsTemplate', value: false }], Automation: [{ field: 'Kind', value: 'Journey' }], Sequence: [{ field: 'Kind', value: 'Sales' }],
  };
  const lists = await Promise.all((Object.keys(ASSETS) as AssetType[]).map(async (type) => {
    const found = await rec.query(ctx, type, {
      fields: [...ASSETS[type].fields, 'CampaignId'], where: [{ field: 'CampaignId', value: campaignId }, ...(extra[type] ?? [])],
      orderBy: [{ field: 'CreatedDate', dir: 'desc' }], limit: 200,
    }).catch((e: unknown) => {
      if (e instanceof OpsError && e.code === 'PERMISSION_DENIED') return { records: [] as Row[] };
      throw e;
    });
    return [ASSETS[type].key, found.records] as const;
  }));
  return Object.fromEntries(lists) as { emails: Row[]; broadcasts: Row[]; journeys: Row[]; forms: Row[]; links: Row[]; sequences: Row[] };
}

/**
 * Ties an asset to a campaign, moves it to another, or (campaignId null) unties it. Each type needs its own edit
 * permission: emails, broadcasts, forms and tracked links marketing.edit; journeys automation.edit; sequences go through
 * the sales sequence settings (marketing.salesSequences, Sales only). A broadcast that is sending or sent keeps its
 * campaign. Nothing is sent and nobody becomes a member. Returns the asset; one audit event on it when it changes.
 */
export async function attachAsset(ctx: Ctx, input: { campaignId: string | null; type: 'Email' | 'Broadcast' | 'Automation' | 'Form' | 'TrackedLink' | 'Sequence'; id: string }): Promise<Row> {
  const type = input.type;
  if (!Object.hasOwn(ASSETS, type)) throw invalid(`"${String(type)}" cannot be tied to a campaign.`, `Use one of ${Object.keys(ASSETS).join(', ')}.`);
  const campaignId = input.campaignId === null || input.campaignId === '' ? null : String(input.campaignId);
  if (type === 'Sequence') {
    if (campaignId) await rec.get(ctx, 'Campaign', campaignId);
    return updateSequenceSettings(ctx, { sequenceId: input.id, campaignId });
  }
  need(ctx, type === 'Automation' ? 'automation.edit' : 'marketing.edit', type === 'Automation' ? 'edit journeys' : 'edit marketing assets');
  return withTx(ctx, async (tx) => {
    if (campaignId) await rec.get(tx, 'Campaign', campaignId);
    const cur = await rec.get(tx, type, input.id);
    if (type === 'Broadcast' && BROADCAST_LOCKED.has(String(cur.Status))) {
      throw new OpsError('CONFLICT', `The broadcast is ${String(cur.Status).toLowerCase()}, so it stays with the campaign it went out under.`, 'Tie a new broadcast to the campaign instead.');
    }
    if ((cur.CampaignId ?? null) === campaignId) return cur;
    // Emails, forms and links take the ordinary record write as the caller; broadcasts and journeys are service-only objects.
    const asCaller = type === 'Email' || type === 'Form' || type === 'TrackedLink';
    return rec.update(tx, type, input.id, { CampaignId: campaignId }, asCaller ? { action: 'SetCampaign' } : { system: true, action: 'SetCampaign' });
  });
}

/**
 * One page of a campaign's members (needs marketing.view), newest activity first: { Id, ContactId, ContactName, Status,
 * Source, FirstAt, UpdatedAt }. `counts` is members per status for the whole campaign, whatever the status filter.
 * Contact names come through the record service as the caller; a contact they cannot see shows as "A contact".
 */
export async function campaignMembers(ctx: Ctx, input: { campaignId: string; status?: string; cursor?: string; limit?: number }): Promise<{ members: Row[]; next: string | null; counts: Record<string, number> }> {
  need(ctx, 'marketing.view', 'see campaign members');
  if (input.status !== undefined && !(RANK as readonly string[]).includes(input.status)) throw invalid(`"${input.status}" is not a campaign member status.`, `Use one of ${RANK.join(', ')}.`);
  await rec.get(ctx, 'Campaign', input.campaignId);
  const counts: Record<string, number> = {};
  for (const r of await rows<{ s: string; n: number }>(ctx.db, sql`select "status" as "s", count(*)::int as "n" from "campaign_member" where "campaign_id" = ${input.campaignId} group by "status"`)) counts[r.s] = r.n;
  const page = await rec.query(ctx, 'CampaignMember', {
    where: [{ field: 'CampaignId', value: input.campaignId }, ...(input.status ? [{ field: 'Status', value: input.status }] : [])],
    orderBy: [{ field: 'UpdatedAt', dir: 'desc' }], limit: Math.min(Math.max(input.limit ?? 50, 1), 200), ...(input.cursor ? { cursor: input.cursor } : {}),
  });
  const ids = [...new Set(page.records.map((m) => m.ContactId as string))];
  const names = new Map<string, string>();
  if (ids.length) {
    const found = await rec.query(ctx, 'Contact', { fields: ['Name'], where: [{ field: 'Id', op: 'in', value: ids }], limit: 500 }).catch(() => ({ records: [] as Row[] }));
    for (const c of found.records) names.set(c.Id as string, String(c.Name ?? ''));
  }
  const members = page.records.map((m) => ({ ...m, ContactName: names.get(m.ContactId as string) || 'A contact' }));
  return { members, next: page.nextCursor, counts };
}
