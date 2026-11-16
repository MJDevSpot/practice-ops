import { has, crm, records, type Ctx } from '../../../../services';

/** Data and writes behind the pipeline board. Kept apart from the 'use server' file so tests can call it with a world() context. */

export interface BoardDeal { Id: string; Name: string; AccountName: string | null; Amount: number | null; CloseDate: string | null; Probability: number | null; StageId: string }
export interface BoardColumn {
  stage: { Id: string; Name: string; Probability: number; StageGroup: string };
  deals: BoardDeal[];
  count: number;
  /** Cents; null without money.viewRevenue. */
  amount: number | null;
  weighted: number | null;
}
export interface BoardData {
  pipelines: { Id: string; Name: string }[];
  pipeline: { Id: string; Name: string } | null;
  columns: BoardColumn[];
  /** Picklist choices for Deal fields that may be asked for in the missing-fields form. */
  picklists: Record<string, string[]>;
  canMove: boolean;
}

/** Won and Lost columns show only deals closed within this many days. */
const CLOSED_WITHIN_DAYS = 90;

/** The deals the caller can see for one pipeline: every open deal, plus won and lost deals closed in the last 90 days. */
const dealsForBoard = (ctx: Ctx, pipelineId: string) => crm.deals.boardDeals(ctx, { pipeline: pipelineId, closedWithinDays: CLOSED_WITHIN_DAYS });

const str = (v: unknown) => (v == null ? null : String(v));
const num = (v: unknown) => (v == null ? null : Number(v));

/** Moves a deal to a stage, passing `values` through for fields the stage requires. Fails VALIDATION with details.missing. */
export const moveDealFor = (ctx: Ctx, input: { deal: string; stage: string; values?: Record<string, unknown> }) => crm.deals.moveDeal(ctx, input);

/** Everything the board needs for one pipeline (the named one, else the default, else the first). */
export async function boardFor(ctx: Ctx, pipelineRef?: string): Promise<BoardData> {
  const all = await records.query(ctx, 'Pipeline', { where: [{ field: 'IsActive', value: true }], orderBy: [{ field: 'SortOrder' }, { field: 'Name' }], limit: 100 });
  const pipelines = all.records.map((p) => ({ Id: String(p.Id), Name: String(p.Name), IsDefault: !!p.IsDefault }));
  const chosen = pipelines.find((p) => p.Id === pipelineRef || p.Name === pipelineRef) ?? pipelines.find((p) => p.IsDefault) ?? pipelines[0] ?? null;
  const canMove = has(ctx, 'crm.manageDeals');
  const list = pipelines.map(({ Id, Name }) => ({ Id, Name }));
  if (!chosen) return { pipelines: list, pipeline: null, columns: [], picklists: {}, canMove };

  const [stages, dealRows, summary, pick] = await Promise.all([
    records.query(ctx, 'PipelineStage', { where: [{ field: 'PipelineId', value: chosen.Id }, { field: 'IsActive', value: true }], orderBy: [{ field: 'SortOrder' }], limit: 200 }),
    dealsForBoard(ctx, chosen.Id),
    crm.deals.pipelineSummary(ctx, { pipeline: chosen.Id, closedWithinDays: CLOSED_WITHIN_DAYS }),
    records.query(ctx, 'PicklistValue', { fields: ['Name', 'FieldName'], where: [{ field: 'ObjectName', value: 'Deal' }], orderBy: [{ field: 'SortOrder' }], limit: 500 }),
  ]);
  const accountIds = [...new Set(dealRows.map((d) => str(d.AccountId)).filter((x): x is string => !!x))];
  const names = new Map<string, string>();
  if (accountIds.length) {
    for (const a of (await records.query(ctx, 'Account', { fields: ['Name'], where: [{ field: 'Id', op: 'in', value: accountIds }], limit: 500 })).records) names.set(String(a.Id), String(a.Name));
  }
  const byStage = new Map<string, BoardDeal[]>();
  for (const d of dealRows) {
    const card: BoardDeal = {
      Id: String(d.Id), Name: String(d.Name), AccountName: names.get(str(d.AccountId) ?? '') ?? null,
      Amount: num(d.Amount), CloseDate: str(d.CloseDate), Probability: num(d.Probability), StageId: String(d.StageId),
    };
    byStage.set(card.StageId, [...(byStage.get(card.StageId) ?? []), card]);
  }
  const totals = new Map(summary.stages.map((s) => [s.stageId, s]));
  const picklists: Record<string, string[]> = {};
  for (const p of pick.records) (picklists[String(p.FieldName)] ??= []).push(String(p.Name));

  return {
    pipelines: list, pipeline: { Id: chosen.Id, Name: chosen.Name }, picklists, canMove,
    columns: stages.records.map((s) => {
      const t = totals.get(String(s.Id));
      return {
        stage: { Id: String(s.Id), Name: String(s.Name), Probability: Number(s.Probability), StageGroup: String(s.StageGroup) },
        deals: byStage.get(String(s.Id)) ?? [], count: t?.count ?? 0, amount: t?.amount ?? null, weighted: t?.weighted ?? null,
      };
    }),
  };
}

/** Everything the deal side panel shows for one deal (see crm.deals.dealPanel). */
export const panelFor = (ctx: Ctx, deal: string) => crm.deals.dealPanel(ctx, deal);

/** Contacts to offer when a move needs a primary contact. */
export async function contactChoices(ctx: Ctx): Promise<{ Id: string; Name: string }[]> {
  const r = await records.query(ctx, 'Contact', { fields: ['FirstName', 'LastName'], orderBy: [{ field: 'LastName' }], limit: 500 });
  return r.records.map((c) => ({ Id: String(c.Id), Name: [c.FirstName, c.LastName].filter(Boolean).join(' ') }));
}
