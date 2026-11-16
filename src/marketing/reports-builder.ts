/** Saved reports, dashboards and CSV export (package 5.Q). Every run is as the viewer. */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { need, today, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { col, type ObjectDef } from '../platform/fields';
import { OBJECTS } from '../platform/objects';
import { audit, create, loadRaw, remove, update } from '../platform/records';
import { VISUALIZATIONS } from './ads-objects';
import { runSpec, validateSpec } from './reports-compiler';
import * as revenue from './reports-revenue';
import type { DatePreset, ReportResult, ReportSpec } from './reports-types';

const MAX_TILES = 12;
const PRESETS: readonly string[] = ['last_7_days', 'last_30_days', 'last_90_days', 'this_quarter', 'last_quarter', 'this_year'];
type Kind = 'ReportDefinition' | 'Dashboard';
const label = (k: Kind) => (k === 'Dashboard' ? 'dashboard' : 'report');
const def = (k: Kind): ObjectDef => OBJECTS[k]!;

/** Fixed reports an export may call, by name. Anything else is refused. */
const FIXED: Record<string, (ctx: Ctx, args: Record<string, unknown>) => Promise<ReportResult>> = {
  attributionReport: (c, a) => revenue.attributionReport(c, a as never),
  campaignRevenueReport: (c, a) => revenue.campaignRevenueReport(c, a as never),
  funnelReport: (c, a) => revenue.funnelReport(c, a as never),
  velocityReport: (c, a) => revenue.velocityReport(c, a as never),
};

async function isOwnerUser(ctx: Ctx): Promise<boolean> {
  const [u] = await rows<{ t: string }>(ctx.db, sql`select "user_type" as t from "app_user" where "id" = ${ctx.actor.userId}`);
  return u?.t === 'Owner';
}

/** A report or dashboard the caller may open: their own, a shared one, or any for the Owner. Anything else is NOT_FOUND. */
async function visible(ctx: Ctx, k: Kind, id: unknown): Promise<Row> {
  const ref = typeof id === 'string' ? id : '';
  const r = ref ? await loadRaw(ctx, def(k), ref, { unscoped: true }) : null;
  if (!r || (r.OwnerId !== ctx.actor.userId && r.Shared !== true && !(await isOwnerUser(ctx)))) throw notFound(label(k), ref);
  return r;
}

/** Only the person who made it, or the Owner, may change or delete a report or dashboard. */
async function mayEdit(ctx: Ctx, k: Kind, r: Row): Promise<void> {
  if (r.OwnerId === ctx.actor.userId || (await isOwnerUser(ctx))) return;
  throw new OpsError('PERMISSION_DENIED', `Only the person who made this ${label(k)} can change or delete it.`, 'Save a copy of your own instead.');
}

function nameOf(v: unknown, k: Kind): string {
  const name = typeof v === 'string' ? v.trim() : '';
  if (!name || name.length > 200) throw invalid(`A ${label(k)} needs a name of up to 200 characters.`);
  return name;
}

function sharedOf(v: unknown): boolean | undefined {
  if (v !== undefined && typeof v !== 'boolean') throw invalid('Shared is true or false.');
  return v;
}

async function save(ctx: Ctx, k: Kind, id: string | undefined, values: Row): Promise<Row> {
  if (!id) return create(ctx, k, values, { system: true });
  const existing = await visible(ctx, k, id);
  await mayEdit(ctx, k, existing);
  return update(ctx, k, existing.Id as string, values, { system: true });
}

async function drop(ctx: Ctx, k: Kind, id: string): Promise<void> {
  need(ctx, 'reports.edit', `delete ${label(k)}s`);
  const existing = await visible(ctx, k, id);
  await mayEdit(ctx, k, existing);
  await remove(ctx, k, existing.Id as string, { system: true });
}

// ── Reports ────────────────────────────────────────────────────────────────────────────────────────
/** Creates or updates the caller's report (Owner edits any). */
export async function saveReport(ctx: Ctx, input: { id?: string; name: string; spec: ReportSpec; visualization?: string; shared?: boolean }): Promise<Row> {
  need(ctx, 'reports.edit', 'save reports');
  const name = nameOf(input.name, 'ReportDefinition');
  const spec = validateSpec(input.spec);
  if (input.visualization !== undefined && !(VISUALIZATIONS as readonly unknown[]).includes(input.visualization)) {
    throw invalid('That is not a report visualization.', `Use one of: ${VISUALIZATIONS.join(', ')}.`);
  }
  const shared = sharedOf(input.shared);
  // Run once as the saver: a spec that filters, groups or sorts on a field they cannot see is refused now, not later.
  await runSpec(ctx, { ...spec, limit: 1 });
  return save(ctx, 'ReportDefinition', input.id, { Name: name, Spec: spec, Visualization: input.visualization, Shared: shared });
}

/** Runs a saved report (own or shared) as the viewer, optionally over another date range. */
export async function runReport(ctx: Ctx, id: string, opts?: { dateRange?: ReportSpec['dateRange']; now?: Date }): Promise<ReportResult> {
  need(ctx, 'reports.view', 'run reports');
  const r = await visible(ctx, 'ReportDefinition', id);
  const spec = { ...(r.Spec as ReportSpec), ...(opts?.dateRange ? { dateRange: opts.dateRange } : {}) };
  return runSpec(ctx, spec, { now: opts?.now });
}

/** Deletes the caller's report (Owner deletes any). Another person's private report is NOT_FOUND. */
export async function deleteReport(ctx: Ctx, id: string): Promise<void> {
  await drop(ctx, 'ReportDefinition', id);
}

/** The caller's reports and the shared ones (the Owner sees all), own first, without specs run. */
export async function listReports(ctx: Ctx): Promise<Row[]> {
  return listOf(ctx, 'ReportDefinition', ['Name', 'OwnerId', 'Visualization', 'Shared', 'Description', 'Spec', 'LastModifiedDate']);
}

// ── Dashboards ─────────────────────────────────────────────────────────────────────────────────────
/** Creates or updates the caller's dashboard (at most 12 tiles). */
export async function saveDashboard(ctx: Ctx, input: { id?: string; name: string; tiles: { reportId: string; width: 1 | 2 | 3 }[]; shared?: boolean }): Promise<Row> {
  need(ctx, 'reports.edit', 'save dashboards');
  const name = nameOf(input.name, 'Dashboard');
  if (!Array.isArray(input.tiles) || input.tiles.length > MAX_TILES) throw invalid(`A dashboard holds a list of at most ${MAX_TILES} tiles.`);
  const tiles: { reportId: string; width: 1 | 2 | 3 }[] = [];
  for (const t of input.tiles as unknown[]) {
    const tile = t as { reportId?: unknown; width?: unknown };
    if (!tile || typeof tile !== 'object' || ![1, 2, 3].includes(tile.width as number)) throw invalid('Each tile needs a report and a width of 1, 2 or 3.');
    const r = await visible(ctx, 'ReportDefinition', tile.reportId);
    tiles.push({ reportId: r.Id as string, width: tile.width as 1 | 2 | 3 });
  }
  return save(ctx, 'Dashboard', input.id, { Name: name, Tiles: tiles, Shared: sharedOf(input.shared) });
}

/** Runs every tile as the viewer. Tiles whose report the viewer cannot open or run are left out. */
export async function runDashboard(ctx: Ctx, id: string, opts?: { now?: Date }): Promise<{ tiles: (ReportResult & { reportId: string; name: string })[] }> {
  need(ctx, 'reports.view', 'view dashboards');
  const d = await visible(ctx, 'Dashboard', id);
  const preset = typeof d.DefaultRange === 'string' && PRESETS.includes(d.DefaultRange) ? (d.DefaultRange as DatePreset) : null;
  const tiles: (ReportResult & { reportId: string; name: string })[] = [];
  for (const t of Array.isArray(d.Tiles) ? (d.Tiles as { reportId?: unknown }[]) : []) {
    try {
      const r = await visible(ctx, 'ReportDefinition', t?.reportId);
      const spec = r.Spec as ReportSpec;
      const ranged = preset && spec?.dateRange ? { ...spec, dateRange: { field: spec.dateRange.field, preset } } : spec;
      tiles.push({ ...(await runSpec(ctx, ranged, { now: opts?.now })), reportId: r.Id as string, name: r.Name as string });
    } catch (e) {
      if (e instanceof OpsError && ['NOT_FOUND', 'PERMISSION_DENIED', 'VALIDATION'].includes(e.code)) continue;
      throw e;
    }
  }
  return { tiles };
}

/** Deletes the caller's dashboard (Owner deletes any). Another person's private dashboard is NOT_FOUND. */
export async function deleteDashboard(ctx: Ctx, id: string): Promise<void> {
  await drop(ctx, 'Dashboard', id);
}

/** The caller's dashboards and the shared ones (the Owner sees all), own first. */
export async function listDashboards(ctx: Ctx): Promise<Row[]> {
  return listOf(ctx, 'Dashboard', ['Name', 'OwnerId', 'Tiles', 'Shared', 'DefaultRange', 'LastModifiedDate']);
}

async function listOf(ctx: Ctx, k: Kind, fields: string[]): Promise<Row[]> {
  need(ctx, 'reports.view', `view ${label(k)}s`);
  const o = def(k);
  const all = await isOwnerUser(ctx);
  const cols = ['Id', ...fields].map((n) => `"${col(n)}" as "${n}"`).join(', ');
  return rows(ctx.db, sql`select ${sql.raw(cols)} from ${sql.raw(`"${o.table}"`)} where not "is_deleted"
    ${all ? sql`` : sql`and ("owner_id" = ${ctx.actor.userId} or "shared")`}
    order by ("owner_id" = ${ctx.actor.userId}) desc, "name", "id"`);
}

// ── CSV ────────────────────────────────────────────────────────────────────────────────────────────
/** One CSV cell: text a spreadsheet would run as a formula gets a leading '; numbers stay numbers. */
function cell(v: unknown): string {
  if (v == null) return '';
  let s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const slug = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'report';

/** CSV of a saved report, a spec or a fixed report (`crm.export`); formula-leading cells are quoted; one audit event, no data. */
export async function exportCsv(ctx: Ctx, input: { reportId?: string; spec?: ReportSpec; fixed?: { name: string; args: Record<string, unknown> } }): Promise<{ filename: string; csv: string }> {
  need(ctx, 'crm.export', 'export reports');
  const given = [input?.reportId, input?.spec, input?.fixed].filter((x) => x != null).length;
  if (given !== 1) throw invalid('Export one thing: a saved report, a report spec or a fixed report.');
  let result: ReportResult;
  let name: string;
  let recordId: string;
  if (input.reportId != null) {
    need(ctx, 'reports.view', 'run reports');
    const r = await visible(ctx, 'ReportDefinition', input.reportId);
    result = await runReport(ctx, r.Id as string);
    name = r.Name as string;
    recordId = r.Id as string;
  } else if (input.spec != null) {
    const spec = validateSpec(input.spec);
    result = await runSpec(ctx, spec);
    name = `${spec.object} report`;
    recordId = `spec:${spec.object}`;
  } else {
    const f = input.fixed!;
    const fixedName = typeof f?.name === 'string' && Object.hasOwn(FIXED, f.name) ? f.name : null;
    if (!fixedName) throw invalid('There is no fixed report with that name.', `Use one of: ${Object.keys(FIXED).join(', ')}.`);
    const args = f.args && typeof f.args === 'object' && !Array.isArray(f.args) ? f.args : {};
    result = await FIXED[fixedName]!(ctx, args);
    name = fixedName;
    recordId = `fixed:${fixedName}`;
  }
  const lines = [result.columns.map((c) => c.label), ...result.rows];
  const csv = lines.map((l) => l.map(cell).join(',') + '\r\n').join('');
  await audit(ctx, 'Export', def('ReportDefinition'), recordId, name, null, { Rows: result.rows.length });
  return { filename: `${slug(name)}-${today(ctx)}.csv`, csv };
}
