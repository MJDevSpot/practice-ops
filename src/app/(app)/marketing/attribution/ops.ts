import { ads, has, OpsError, records, reports, type Ctx } from '../../../../services';
import type { AttributionModel } from '../../../../marketing/ads-types';
import type { ReportResult } from '../../../../marketing/reports-types';

/**
 * What the Attribution screen and the deal attribution panel do, with the caller's context passed in. Kept apart from the
 * 'use server' file so tests can call it with a world() context. Each function calls one service (or the record verbs),
 * which check permissions again. Report results come back exactly as the service shaped them: a column the viewer may not
 * see is absent, and nothing here adds one back.
 */

type Row = Record<string, unknown>;
export const MODELS: AttributionModel[] = ['FirstTouch', 'LastTouch', 'Linear', 'PositionBased'];
type Range = { from: string; to: string };

const bad = (message: string, hint?: string) => new OpsError('VALIDATION', message, hint);

function need(ctx: Ctx, permission: string, what: string): void {
  if (!has(ctx, permission as never)) throw new OpsError('PERMISSION_DENIED', `You do not have permission to ${what}.`, `Ask an owner for the ${permission} permission.`);
}

/** The campaign revenue report (the done-when view): spend, leads, deals, won amount, contract revenue and margin by campaign. */
export async function campaignRevenueFor(ctx: Ctx, input: Range & { model?: AttributionModel }): Promise<ReportResult & { footnotes: string[] }> {
  need(ctx, 'reports.view', 'view attribution reports');
  const r = await reports.revenue.campaignRevenueReport(ctx, input);
  // The revenue footnote explains columns the viewer may not have; with neither column present it would name what is absent.
  const shows = r.columns.some((c) => c.key === 'contractRevenue' || c.key === 'margin');
  return shows ? r : { ...r, footnotes: r.footnotes.filter((f) => !/contract revenue|margin/i.test(f)) };
}

/** Touchpoints, attributed deals and attributed won amount by campaign or channel. */
export async function attributionFor(ctx: Ctx, input: Range & { by: 'campaign' | 'channel'; model?: AttributionModel; moment?: 'Created' | 'Won' }): Promise<ReportResult> {
  need(ctx, 'reports.view', 'view attribution reports');
  return reports.revenue.attributionReport(ctx, input);
}

/** Leads to deals to won by first-touch campaign or channel, with conversion rates. */
export async function funnelFor(ctx: Ctx, input: Range & { by: 'campaign' | 'channel' }): Promise<ReportResult> {
  need(ctx, 'reports.view', 'view the funnel');
  return reports.revenue.funnelReport(ctx, input);
}

/** Median days lead to deal, deal to won, and per stage. */
export async function velocityFor(ctx: Ctx, input: Range & { pipelineId?: string }): Promise<ReportResult> {
  need(ctx, 'reports.view', 'view sales velocity');
  return reports.revenue.velocityReport(ctx, input);
}

export interface SettingsView { DefaultModel: AttributionModel; PositionWeights: { first: number; middle: number; last: number }; LookbackDays: number; KeyPagePrefixes: string[] }

const view = (r: Row): SettingsView => ({
  DefaultModel: (MODELS as unknown[]).includes(r.DefaultModel) ? (r.DefaultModel as AttributionModel) : 'PositionBased',
  PositionWeights: (r.PositionWeights as SettingsView['PositionWeights']) ?? { first: 40, middle: 20, last: 40 },
  LookbackDays: Number(r.LookbackDays ?? 90),
  KeyPagePrefixes: Array.isArray(r.KeyPagePrefixes) ? (r.KeyPagePrefixes as unknown[]).map(String) : [],
});

/** Default model, position weights, lookback and key pages. Readable by anyone who can view reports. */
export async function attributionSettingsFor(ctx: Ctx): Promise<SettingsView> {
  need(ctx, 'reports.view', 'view attribution settings');
  return view(await ads.attributionSettingsRow(ctx));
}

/** Changes the attribution settings (`marketing.configure`). Every value is checked before anything is written. */
export async function saveAttributionSettingsFor(ctx: Ctx, patch: Partial<SettingsView>): Promise<SettingsView> {
  need(ctx, 'marketing.configure', 'change attribution settings');
  const out: Row = {};
  if (patch.DefaultModel !== undefined) {
    if (!(MODELS as unknown[]).includes(patch.DefaultModel)) throw bad(`Attribution models are ${MODELS.join(', ')}.`);
    out.DefaultModel = patch.DefaultModel;
  }
  if (patch.PositionWeights !== undefined) {
    const p = patch.PositionWeights;
    const parts = [p?.first, p?.middle, p?.last];
    if (!parts.every((x) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 100) || parts.reduce((a, b) => a + (b as number), 0) !== 100) {
      throw bad('Position weights are whole percentages for first, middle and last touches, and they add up to 100.');
    }
    out.PositionWeights = { first: p.first, middle: p.middle, last: p.last };
  }
  if (patch.LookbackDays !== undefined) {
    if (!Number.isInteger(patch.LookbackDays) || patch.LookbackDays < 1 || patch.LookbackDays > 365) throw bad('The lookback is a whole number of days from 1 to 365.');
    out.LookbackDays = patch.LookbackDays;
  }
  if (patch.KeyPagePrefixes !== undefined) {
    const k = patch.KeyPagePrefixes;
    if (!Array.isArray(k) || k.length > 20 || !k.every((x) => typeof x === 'string' && /^\/[^\s]{0,199}$/.test(x))) {
      throw bad('Key pages are up to 20 paths, each starting with a slash and without spaces, such as /pricing.');
    }
    out.KeyPagePrefixes = [...new Set(k)];
  }
  const row = await ads.attributionSettingsRow(ctx);
  return view(await records.update(ctx, 'AttributionSettings', row.Id as string, out));
}

export interface DealAttributionView { Created: Record<string, { label: string; weight: number }[]>; Won: Record<string, { label: string; weight: number }[]> }

/**
 * The four models' weights (basis points) for one deal at Created and Won, labelled by campaign name or channel. Needs
 * `reports.view` and a deal the viewer can open. Amounts are never part of it.
 */
export async function dealAttributionFor(ctx: Ctx, dealId: string): Promise<DealAttributionView> {
  need(ctx, 'reports.view', 'view attribution');
  const results = await ads.attribution.dealAttribution(ctx, dealId);
  const ids = [...new Set(results.map((r) => r.CampaignId).filter((x): x is string => typeof x === 'string'))];
  const names = new Map<string, string>();
  if (ids.length) {
    const c = await records.query(ctx, 'Campaign', { fields: ['Name'], where: [{ field: 'Id', op: 'in', value: ids }], limit: 500 }).catch(() => null);
    for (const r of (c?.records ?? []) as Row[]) names.set(String(r.Id), String(r.Name));
  }
  const out: DealAttributionView = { Created: {}, Won: {} };
  for (const r of results) {
    const moment = r.Moment === 'Won' ? 'Won' : 'Created';
    const model = String(r.Model);
    const label = (typeof r.CampaignId === 'string' && names.get(r.CampaignId)) || String(r.Channel ?? 'Unattributed');
    const list = (out[moment][model] ??= []);
    const hit = list.find((x) => x.label === label);
    if (hit) hit.weight += Number(r.Weight ?? 0);
    else list.push({ label, weight: Number(r.Weight ?? 0) });
  }
  for (const m of ['Created', 'Won'] as const) for (const list of Object.values(out[m])) list.sort((a, b) => b.weight - a.weight || a.label.localeCompare(b.label));
  return out;
}
