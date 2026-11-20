import { sql, type SQL } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { has, need, today, withTx, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { col } from '../platform/fields';
import { looksLikeId } from '../platform/ids';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import { assertReadable, canSee, create, get, loadRaw, query, registerHooks, resolve, rowScope, update } from '../platform/records';
import { FORECAST_CATEGORIES, type ForecastCategory } from './objects';
import { dealRelated } from './quotes';
import { redact } from './scope';
import { timeline, type TimelineItem } from './timeline';

/**
 * Deals, pipelines and stage history (package 1.1). Registers the Deal and PipelineStage hooks at module load:
 * stage requirements, computed Probability/Status/ForecastCategory/StageEnteredAt/ClosedDate, the DealStageHistory
 * ledger row on create or stage change, and the refusal to move a converted deal out of its Won stage.
 */

export interface StageInput { name: string; probability: number; group: 'Open' | 'Won' | 'Lost'; forecastCategory: ForecastCategory; requiredFields?: string[] }

const STAGE_GROUPS = ['Open', 'Won', 'Lost'] as const;

/** True when a value counts as filled for a stage requirement. */
const filled = (v: unknown) => !(v == null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0));

/** A Deal value by API name; `Custom.X` reads the custom field X. */
function dealValue(next: Row, name: string): unknown {
  if (name.startsWith('Custom.')) {
    const c = next.Custom;
    return c && typeof c === 'object' && !Array.isArray(c) ? (c as Row)[name.slice('Custom.'.length)] : undefined;
  }
  return next[name];
}

/** Fields a deal must have to enter `stage`: the stage's RequiredFields plus the built-in Won and Lost rules. */
function requirementsOf(stage: Row): string[] {
  const listed = Array.isArray(stage.RequiredFields) ? (stage.RequiredFields as unknown[]).filter((x): x is string => typeof x === 'string') : [];
  const builtIn = stage.StageGroup === 'Won' ? ['Amount', 'CloseDate'] : stage.StageGroup === 'Lost' ? ['LostReason'] : [];
  return [...new Set([...listed, ...builtIn])];
}

registerHooks('Deal', {
  async beforeSave(ctx, next, prev) {
    const stageChanged = !prev || prev.StageId !== next.StageId;
    if (prev?.ConvertedContractId && stageChanged) {
      throw new OpsError('CONFLICT', 'This deal has been converted to a contract, so it stays in its Won stage.',
        'Change the contract instead, or ask an owner to undo the conversion first.');
    }
    if (!filled(next.AccountId) && !filled(next.PrimaryContactId)) {
      throw invalid('A deal needs an account or a primary contact.', 'Set AccountId or PrimaryContactId.', { missing: ['AccountId or PrimaryContactId'] });
    }
    if (next.StageId == null) return; // the required-field check names it
    const stage = await loadRaw(ctx, OBJECTS.PipelineStage!, next.StageId as string, { unscoped: true });
    if (!stage) throw invalid(`Deal.StageId points at a stage that does not exist: ${String(next.StageId)}.`);
    if (stage.PipelineId !== next.PipelineId) {
      throw invalid(`The stage "${String(stage.Name)}" belongs to another pipeline.`, 'Pick a stage of the deal\'s pipeline, or change PipelineId too.');
    }
    const group = stage.StageGroup as (typeof STAGE_GROUPS)[number];
    // Entering a stage needs all its requirements. On a save within the stage, only clearing a required field that was
    // filled is refused, so a stage whose requirements grew later does not freeze its older deals (merges, imports).
    const missing = requirementsOf(stage).filter((n) => !filled(dealValue(next, n)) && (stageChanged || filled(dealValue(prev!, n))));
    if (missing.length) {
      throw invalid(stageChanged ? `To move this deal to ${String(stage.Name)}, fill in ${missing.join(', ')}.` : `A deal in ${String(stage.Name)} needs ${missing.join(', ')}.`,
        stageChanged ? 'Supply the missing fields in the same change.' : 'Keep these fields filled in, or move the deal to another stage first.', { missing });
    }
    if (stageChanged) {
      next.Probability = stage.Probability;
      next.Status = group;
      next.StageEnteredAt = ctx.now.toISOString();
      next.ClosedDate = group === 'Open' ? null : today(ctx);
    }
    next.ExpectedRevenue = typeof next.Amount === 'number' && typeof next.Probability === 'number' ? Math.round((next.Amount * next.Probability) / 100) : null;
    if (group === 'Won') next.ForecastCategory = 'Closed';
    else if (group === 'Lost') next.ForecastCategory = 'Omitted';
    else {
      // Open stages: a category the caller set in this write wins; otherwise a stage change brings the stage default.
      const callerSet = prev ? next.ForecastCategory !== prev.ForecastCategory : next.ForecastCategory != null;
      if (callerSet && next.ForecastCategory === 'Closed') {
        throw invalid(`A deal in ${String(stage.Name)} is still open, so its forecast category cannot be Closed.`, 'Pick Pipeline, Best case, Commit or Omitted, or move the deal to a Won stage.', { field: 'ForecastCategory', received: 'Closed' });
      }
      if (next.ForecastCategory == null || (stageChanged && !callerSet)) next.ForecastCategory = stage.ForecastCategory;
    }
  },
  async afterSave(ctx, row, prev) {
    if (prev && prev.StageId === row.StageId) return;
    const entered = prev?.StageEnteredAt ? Date.parse(prev.StageEnteredAt as string) : NaN;
    await ledger.append(ctx, 'DealStageHistory', [{
      DealId: row.Id, PipelineId: row.PipelineId, FromStageId: prev?.StageId ?? null, ToStageId: row.StageId,
      ChangedById: ctx.actor.userId, ChangedAt: row.StageEnteredAt ?? ctx.now.toISOString(),
      MinutesInFromStage: Number.isNaN(entered) ? null : Math.max(0, Math.floor((ctx.now.getTime() - entered) / 60000)),
      Amount: row.Amount ?? null, ForecastCategory: row.ForecastCategory ?? null,
    }]);
  },
});

registerHooks('PipelineStage', {
  async beforeSave(_ctx, next) {
    const p = next.Probability;
    if (typeof p === 'number' && (p < 0 || p > 100)) throw invalid('A stage probability is a percent from 0 to 100.', undefined, { field: 'Probability', received: p });
    const r = next.RequiredFields;
    if (r != null && (!Array.isArray(r) || r.some((x) => typeof x !== 'string'))) {
      throw invalid('RequiredFields must be a list of Deal field API names.', 'For example ["Amount", "PrimaryContactId", "Custom.Budget"].');
    }
    if (Array.isArray(r)) {
      const deal = OBJECTS.Deal!;
      const unknown = (r as string[]).filter((n) => !n.startsWith('Custom.') && !deal.fields[n]);
      if (unknown.length) throw invalid(`Deals have no field ${unknown.join(', ')}.`, 'Call describe_object for Deal.', { unknown });
    }
  },
  async beforeDelete(ctx, row) {
    const [hit] = await rows<{ n: number }>(ctx.db, sql`select count(*)::int as n from "deal" where "stage_id" = ${row.Id} and not "is_deleted"`);
    if (hit && hit.n > 0) {
      throw new OpsError('CONFLICT', `The stage "${String(row.Name)}" still has ${hit.n} deal${hit.n === 1 ? '' : 's'}.`,
        'Move those deals to another stage first.', { blockedBy: 'Deal', count: hit.n });
    }
  },
});

/** Creates a pipeline with its ordered stages in one transaction. Needs crm.configure. */
export async function createPipeline(ctx: Ctx, input: { name: string; stages: StageInput[]; isDefault?: boolean }): Promise<{ pipeline: Row; stages: Row[] }> {
  need(ctx, 'crm.configure');
  if (!input.stages?.length) throw invalid('A pipeline needs at least one stage.', undefined, { missing: ['stages'] });
  for (const s of input.stages) {
    if (!STAGE_GROUPS.includes(s.group)) throw invalid(`Stage "${s.name}" has group "${String(s.group)}".`, 'Use Open, Won or Lost.');
    if (!FORECAST_CATEGORIES.includes(s.forecastCategory)) throw invalid(`Stage "${s.name}" has forecast category "${String(s.forecastCategory)}".`, `Use one of: ${FORECAST_CATEGORIES.join(', ')}.`);
  }
  return withTx(ctx, async (tx) => {
    if (input.isDefault) {
      const others = await rows<{ id: string }>(tx.db, sql`select "id" from "pipeline" where "is_default" and not "is_deleted"`);
      for (const o of others) await update(tx, 'Pipeline', o.id, { IsDefault: false });
    }
    const [max] = await rows<{ n: number }>(tx.db, sql`select coalesce(max("sort_order"), -1)::int + 1 as n from "pipeline" where not "is_deleted"`);
    const pipeline = await create(tx, 'Pipeline', { Name: input.name, IsDefault: !!input.isDefault, SortOrder: max?.n ?? 0 });
    const stages: Row[] = [];
    for (const [i, s] of input.stages.entries()) {
      stages.push(await create(tx, 'PipelineStage', {
        Name: s.name, PipelineId: pipeline.Id, SortOrder: i, Probability: s.probability, StageGroup: s.group,
        ForecastCategory: s.forecastCategory, RequiredFields: s.requiredFields ?? [],
      }));
    }
    return { pipeline, stages };
  });
}

/**
 * Moves a deal to a stage, writing `values` in the same update so a board drop can supply fields the stage requires.
 * Missing requirements fail VALIDATION with `details.missing: string[]`.
 */
export async function moveDeal(ctx: Ctx, input: { deal: string; stage: string; values?: Row }): Promise<Row> {
  return withTx(ctx, async (tx) => {
    const deal = await resolve(tx, 'Deal', input.deal);
    const pipelineId = (input.values?.PipelineId as string | undefined) ?? (deal.PipelineId as string);
    const stage = await resolve(tx, 'PipelineStage', input.stage, [{ field: 'PipelineId', value: pipelineId }]);
    return update(tx, 'Deal', deal.Id as string, { ...input.values, StageId: stage.Id });
  });
}

/** The pipeline a summary is about: the named one, else the default, else the first active one. */
async function pipelineFor(ctx: Ctx, ref?: string): Promise<Row> {
  if (ref) return resolve(ctx, 'Pipeline', ref);
  const [p] = await rows<{ id: string }>(ctx.db, sql`select "id" from "pipeline" where not "is_deleted" order by "is_default" desc, "is_active" desc, "sort_order", "created_date" limit 1`);
  if (!p) throw new OpsError('NOT_FOUND', 'There is no pipeline yet.', 'Create one with createPipeline.');
  return { Id: p.id };
}

/** A user reference (Id or name) as an Id. */
async function userIdOf(ctx: Ctx, ref: string): Promise<string> {
  return looksLikeId(ref) ? ref : ((await resolve(ctx, 'User', ref)).Id as string);
}

/** Live deals the caller can see, as a subquery aliased `d`, with optional extra conditions. */
function visibleDeals(ctx: Ctx, extra: SQL[] = []): SQL {
  const conds = [sql`not "is_deleted"`, ...rowScope(ctx, OBJECTS.Deal!), ...extra];
  return sql`(select * from "deal" where ${sql.join(conds, sql` and `)}) d`;
}

const DEFAULT_CLOSED_WITHIN_DAYS = 90;

/** The first ClosedDate (YYYY-MM-DD) still inside a window of `days` days ending today. */
function closedCutoff(ctx: Ctx, days: number | undefined): string {
  const n = days ?? DEFAULT_CLOSED_WITHIN_DAYS;
  if (!Number.isInteger(n) || n < 0) throw invalid('closedWithinDays is a whole number of days, 0 or more.', undefined, { field: 'closedWithinDays', received: days });
  return new Date(Date.parse(`${today(ctx)}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Count, amount and weighted amount per stage over the deals the caller can see. Deals in Won and Lost stages count
 * only when closed within `closedWithinDays` (default 90) of today; Open deals always count. Amounts null without money.viewRevenue.
 */
export async function pipelineSummary(ctx: Ctx, input: { pipeline?: string; owner?: string; closedWithinDays?: number }): Promise<{ stages: { stageId: string; name: string; count: number; amount: number | null; weighted: number | null }[] }> {
  assertReadable(ctx, OBJECTS.Deal!);
  const pipeline = await pipelineFor(ctx, input.pipeline);
  const cutoff = closedCutoff(ctx, input.closedWithinDays);
  const extra = [sql`("status" = 'Open' or "closed_date" >= ${cutoff}::date)`];
  if (input.owner) extra.push(sql`"owner_id" = ${await userIdOf(ctx, input.owner)}`);
  const found = await rows<{ id: string; name: string; n: number; amount: string | null; weighted: string | null }>(ctx.db, sql`
    select s."id", s."name", count(d."id")::int as n, coalesce(sum(d."amount"), 0) as amount,
      coalesce(sum(round(coalesce(d."amount", 0) * coalesce(d."probability", 0) / 100.0)), 0) as weighted
    from "pipeline_stage" s left join ${visibleDeals(ctx, extra)} on d."stage_id" = s."id"
    where s."pipeline_id" = ${pipeline.Id} and not s."is_deleted"
    group by s."id", s."name", s."sort_order" order by s."sort_order", s."name"`);
  const rev = has(ctx, 'money.viewRevenue');
  return {
    stages: found.map((r) => ({
      stageId: r.id, name: r.name, count: Number(r.n),
      amount: rev ? Number(r.amount) : null, weighted: rev ? Number(r.weighted) : null,
    })),
  };
}

const BOARD_FIELDS = ['Name', 'StageId', 'Amount', 'CloseDate', 'OwnerId', 'AccountId', 'PrimaryContactId', 'ForecastCategory', 'Probability'];

/**
 * The deals of a pipeline the caller can see, as board cards: Open deals, plus Won and Lost ones closed within
 * `closedWithinDays` (default 90) of today. Fields the caller may not read (Amount without money.viewRevenue) are left out.
 */
export async function boardDeals(ctx: Ctx, input: { pipeline: string; closedWithinDays?: number }): Promise<Row[]> {
  assertReadable(ctx, OBJECTS.Deal!);
  const pipeline = await resolve(ctx, 'Pipeline', input.pipeline);
  const cutoff = closedCutoff(ctx, input.closedWithinDays);
  const fields = BOARD_FIELDS.filter((n) => canSee(ctx, OBJECTS.Deal!.fields[n]!));
  const orderBy = [{ field: 'CloseDate' }, { field: 'Name' }];
  const out: Row[] = [];
  for (const where of [
    [{ field: 'Status', value: 'Open' }],
    [{ field: 'Status', op: 'in' as const, value: ['Won', 'Lost'] }, { field: 'ClosedDate', op: 'gte' as const, value: cutoff }],
  ]) {
    let cursor: string | undefined;
    do {
      const page = await query(ctx, 'Deal', { fields, orderBy, cursor, limit: 500, where: [{ field: 'PipelineId', value: pipeline.Id }, ...where] });
      out.push(...page.records);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
  }
  return out;
}

/** Stage history of one deal the caller can read, oldest first. Amount redacted without money.viewRevenue. */
export async function dealHistory(ctx: Ctx, deal: string): Promise<Row[]> {
  const d = await resolve(ctx, 'Deal', deal); // readable and inside the caller's row scope, or NOT_FOUND
  const o = OBJECTS.DealStageHistory!;
  const cols = Object.entries(o.fields).map(([n, fd]) => {
    const c = `"${col(n)}"`;
    if (fd.kind === 'DateTime') return `to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "${n}"`;
    return `${c} as "${n}"`;
  }).join(', ');
  // System read: DealStageHistory's own read permission is crm.viewAll, but the deal check above is the gate.
  const found = await rows<Row>(ctx.db, sql`select ${sql.raw(cols)} from "deal_stage_history" where "deal_id" = ${d.Id} order by "changed_at" asc, "created_date" asc, "id" asc`);
  return found.map((r) => {
    for (const n of ['MinutesInFromStage', 'Amount']) if (r[n] != null) r[n] = Number(r[n]);
    return redact(ctx, 'DealStageHistory', r);
  });
}

export interface PanelTask { id: string; subject: string; dueDate: string | null; ownerId: string | null; ownerName: string | null }
export type PanelItem =
  | { kind: 'activity'; id: string; at: string; type: string; subject: string; status: string | null; snippet: string | null; ownerId: string | null; ownerName: string | null; source: string | null; from: string | null; participants: string[]; direction: string | null }
  | { kind: 'stage'; id: string; at: string; from: string | null; to: string | null };
export interface DealPanel {
  deal: Row & { StageName: string | null; OwnerName: string | null };
  lines: Row[];
  /** Cents, the sum of line totals; null without money.viewRevenue. */
  total: number | null;
  quotes: Row[];
  account: { Id: string; Name: string } | null;
  contacts: { Id: string; ContactId: string; Name: string; Role: string | null; Email: string | null; Phone: string | null }[];
  /** The deal's open tasks, soonest due first. */
  tasks: PanelTask[];
  /** The latest timeline items other than open tasks, newest first, at most PANEL_ACTIVITY_LIMIT. */
  activity: PanelItem[];
  hasMore: boolean;
  canManage: boolean;
  canMove: boolean;
}

export const PANEL_ACTIVITY_LIMIT = 10;
/** Timeline pages scanned for open tasks (100 items each), so an old open task still shows. */
const PANEL_TASK_PAGES = 5;

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/**
 * Everything the deal side panel shows, in one call over the permission-aware services (records, scope helper,
 * quotes, timeline). Needs crm.view (else PERMISSION_DENIED); a deal outside the caller's row scope is NOT_FOUND.
 * Priced fields are absent without money.viewRevenue; activity text is whatever markPrivate left readable.
 */
export async function dealPanel(ctx: Ctx, dealId: string): Promise<DealPanel> {
  need(ctx, 'crm.view', 'view deals');
  const d = redact(ctx, 'Deal', await get(ctx, 'Deal', dealId)); // NOT_FOUND outside the caller's scope
  const id = d.Id as string;
  const related = await dealRelated(ctx, id);
  const people = new Map<string, string>(); // user Id to name
  const lookups = async (ids: unknown[]) => {
    const want = [...new Set(ids.filter((x): x is string => typeof x === 'string' && x !== '' && !people.has(x)))];
    if (!want.length) return;
    try {
      for (const u of (await query(ctx, 'User', { where: [{ field: 'Id', op: 'in', value: want }], fields: ['Name'], limit: 200 })).records) people.set(u.Id as string, String(u.Name ?? ''));
    } catch { /* names are a nicety */ }
  };
  const readOrNull = async (obj: string, ref: unknown): Promise<Row | null> => (typeof ref === 'string' && ref ? get(ctx, obj, ref).catch(() => null) : null);

  const [stage, account, primary] = await Promise.all([readOrNull('PipelineStage', d.StageId), readOrNull('Account', d.AccountId), readOrNull('Contact', d.PrimaryContactId)]);
  const stageNames = new Map<string, string>();
  if (stage) stageNames.set(stage.Id as string, String(stage.Name));

  // Contacts on the deal with role, email and phone; the primary contact leads when it has no DealContact row.
  const contactRows = await Promise.all(related.contacts.map(async (c) => ({ c, row: await readOrNull('Contact', c.ContactId) })));
  const contacts: DealPanel['contacts'] = contactRows.map(({ c, row }) => ({
    Id: c.Id as string, ContactId: c.ContactId as string, Name: String(row?.Name ?? c.Name ?? 'Contact'), Role: text(c.Role), Email: text(row?.Email), Phone: text(row?.Phone) ?? text(row?.MobilePhone),
  }));
  if (primary && !contacts.some((c) => c.ContactId === primary.Id)) {
    contacts.unshift({ Id: primary.Id as string, ContactId: primary.Id as string, Name: String(primary.Name ?? 'Contact'), Role: 'Primary contact', Email: text(primary.Email), Phone: text(primary.Phone) ?? text(primary.MobilePhone) });
  }

  // Open tasks first, then the latest timeline items. Items come from the timeline, so row scope and privacy are its.
  const openTasks: Row[] = [];
  const recent: TimelineItem[] = [];
  let before: string | undefined;
  let more = false;
  for (let page = 0; page < PANEL_TASK_PAGES; page++) {
    const t = await timeline(ctx, { type: 'Deal', id, before, limit: 100 });
    for (const i of t.items) {
      if (i.kind === 'activity' && i.record.Type === 'Task' && i.record.Status === 'Open') openTasks.push({ ...i.record, Id: i.id });
      else if (recent.length < PANEL_ACTIVITY_LIMIT) recent.push(i);
      else more = true;
    }
    if (!t.next) break;
    before = t.next;
    more = true;
  }
  openTasks.sort((a, b) => {
    const x = text(a.DueDate), y = text(b.DueDate);
    return x && y ? (x < y ? -1 : x > y ? 1 : 0) : x ? -1 : y ? 1 : 0;
  });
  await lookups([d.OwnerId, ...openTasks.map((t) => t.OwnerId), ...recent.map((i) => i.record.OwnerId)]);
  const person = (v: unknown) => (typeof v === 'string' ? people.get(v) ?? null : null);

  const tasks: PanelTask[] = openTasks.map((t) => ({ id: t.Id as string, subject: String(t.Name ?? ''), dueDate: text(t.DueDate), ownerId: text(t.OwnerId), ownerName: person(t.OwnerId) }));
  for (const i of recent) {
    if (i.kind !== 'stage') continue;
    for (const s of [i.record.FromStageId, i.record.ToStageId]) {
      if (typeof s !== 'string' || stageNames.has(s)) continue;
      const row = await readOrNull('PipelineStage', s);
      if (row) stageNames.set(s, String(row.Name));
    }
  }
  const activity: PanelItem[] = recent.map((i) => i.kind === 'stage'
    ? { kind: 'stage' as const, id: i.id, at: i.at, from: stageNames.get(i.record.FromStageId as string) ?? null, to: stageNames.get(i.record.ToStageId as string) ?? null }
    : { kind: 'activity' as const, id: i.id, at: i.at, type: String(i.record.Type ?? ''), subject: String(i.record.Name ?? ''), status: text(i.record.Status), snippet: text(i.record.Body) ?? text(i.record.Snippet), ownerId: text(i.record.OwnerId), ownerName: person(i.record.OwnerId), source: text(i.record.Source),
      from: text(i.record.FromAddress), participants: Array.isArray(i.record.Participants) ? (i.record.Participants as unknown[]).map(String) : [], direction: text(i.record.Direction) });

  return {
    deal: { ...d, StageName: stage ? String(stage.Name) : null, OwnerName: person(d.OwnerId) },
    lines: related.lines,
    total: has(ctx, 'money.viewRevenue') ? related.lines.reduce((n, l) => n + Number(l.TotalPrice ?? 0), 0) : null,
    quotes: related.quotes.map(({ lines: _lines, ...q }) => q),
    account: account ? { Id: account.Id as string, Name: String(account.Name) } : null,
    contacts, tasks, activity, hasMore: more,
    canManage: has(ctx, 'crm.manage'), canMove: has(ctx, 'crm.manageDeals'),
  };
}
