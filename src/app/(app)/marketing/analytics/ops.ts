import { has, OpsError, records, reports, type Ctx } from '../../../../services';
import type { ReportResult, ReportSpec } from '../../../../marketing/reports-types';

/**
 * What the Analytics screen does, with the caller's context passed in. Kept apart from the 'use server' file so tests can call
 * it with a world() context. Each function calls one service (or the record verbs), which check permissions again. Every run
 * is as the viewer: a field they cannot see is dropped by the compiler and named in `hidden`, never sent as zero.
 */

type Row = Record<string, unknown>;

function need(ctx: Ctx, permission: string, what: string): void {
  if (!has(ctx, permission as never)) throw new OpsError('PERMISSION_DENIED', `You do not have permission to ${what}.`, `Ask an owner for the ${permission} permission.`);
}

export interface BuilderField { name: string; label: string; type: string; ref?: string }
export interface BuilderObject { object: string; label: string; fields: BuilderField[]; dateFields: string[]; picks: Record<string, string[]> }

const NUMERIC = new Set(['Integer', 'Currency', 'Duration', 'Quantity']);
export const isNumericType = (t: string) => NUMERIC.has(t);

/**
 * The objects and fields a report may use, limited to what the viewer can see (the field list comes from the record
 * layer's own description, then narrowed to the report allow-list). One-hop refs are offered as `AccountId.Name`.
 */
export async function builderOptionsFor(ctx: Ctx): Promise<{ objects: BuilderObject[] }> {
  need(ctx, 'reports.view', 'build reports');
  const readable = new Set(records.describeObjects(ctx).filter((o) => o.readable).map((o) => o.name));
  const described = new Map<string, Awaited<ReturnType<typeof records.describeObject>>>();
  for (const name of reports.REPORT_OBJECTS) if (readable.has(name)) described.set(name, await records.describeObject(ctx, name));
  const objects: BuilderObject[] = [];
  for (const name of reports.REPORT_OBJECTS) {
    const d = described.get(name);
    if (!d) continue;
    const allow = reports.REPORT_ALLOW[name];
    const seen = new Map(d.fields.map((f) => [f.name, f]));
    const fields: BuilderField[] = [];
    for (const f of allow.fields) {
      const fd = seen.get(f);
      if (fd) fields.push({ name: f, label: fd.label ?? f, type: String(fd.type) });
    }
    for (const [refField, target] of Object.entries(allow.refs)) {
      if (!seen.has(refField)) continue;
      const t = described.get(target);
      if (t && reports.REPORT_ALLOW[target].fields.includes('Name') && t.fields.some((f) => f.name === 'Name')) {
        fields.push({ name: `${refField}.Name`, label: `${seen.get(refField)!.label ?? refField}: name`, type: 'Text', ref: target });
      }
    }
    const picks: Record<string, string[]> = {};
    for (const f of d.fields) if (f.type === 'Picklist' && allow.fields.includes(f.name) && f.picklistValues) picks[f.name] = f.picklistValues.map(String).slice(0, 100);
    objects.push({ object: name, label: d.label, fields, dateFields: allow.dateFields.filter((x) => seen.has(x)), picks });
  }
  return { objects };
}

/** Runs a report spec as the viewer. */
export async function runSpecFor(ctx: Ctx, spec: ReportSpec): Promise<ReportResult> {
  need(ctx, 'reports.view', 'run reports');
  return reports.compiler.runSpec(ctx, reports.compiler.validateSpec(spec));
}

/** Saved reports the viewer may open: their own and the shared ones. */
export async function listReportsFor(ctx: Ctx): Promise<Row[]> {
  need(ctx, 'reports.view', 'view reports');
  return reports.builder.listReports(ctx);
}

/** Saves a report (a new one, or a change to one the viewer owns). */
export async function saveReportFor(ctx: Ctx, input: { id?: string; name: string; spec: ReportSpec; visualization?: string; shared?: boolean }): Promise<Row> {
  need(ctx, 'reports.edit', 'save reports');
  return reports.builder.saveReport(ctx, input);
}

/** Runs a saved report as the viewer, optionally over another date range. */
export async function runReportFor(ctx: Ctx, id: string, opts: { dateRange?: ReportSpec['dateRange'] }): Promise<ReportResult> {
  need(ctx, 'reports.view', 'run reports');
  return reports.builder.runReport(ctx, id, { dateRange: opts?.dateRange });
}

/** Deletes a report the viewer owns. */
export async function deleteReportFor(ctx: Ctx, id: string): Promise<{ deleted: true }> {
  need(ctx, 'reports.edit', 'delete reports');
  await reports.builder.deleteReport(ctx, id);
  return { deleted: true };
}

/** Dashboards the viewer may open: their own and the shared ones. */
export async function listDashboardsFor(ctx: Ctx): Promise<Row[]> {
  need(ctx, 'reports.view', 'view dashboards');
  return reports.builder.listDashboards(ctx);
}

/** Saves a dashboard of up to 12 report tiles. */
export async function saveDashboardFor(ctx: Ctx, input: { id?: string; name: string; tiles: { reportId: string; width: 1 | 2 | 3 }[]; shared?: boolean }): Promise<Row> {
  need(ctx, 'reports.edit', 'save dashboards');
  return reports.builder.saveDashboard(ctx, input);
}

/** Runs every tile of a dashboard as the viewer. */
export async function runDashboardFor(ctx: Ctx, id: string): Promise<{ tiles: (ReportResult & { reportId: string; name: string })[] }> {
  need(ctx, 'reports.view', 'view dashboards');
  return reports.builder.runDashboard(ctx, id);
}

/** Deletes a dashboard the viewer owns. */
export async function deleteDashboardFor(ctx: Ctx, id: string): Promise<{ deleted: true }> {
  need(ctx, 'reports.edit', 'delete dashboards');
  await reports.builder.deleteDashboard(ctx, id);
  return { deleted: true };
}

/** A CSV of a saved report, a spec or a fixed report. Needs `crm.export` as well as the report's own checks. */
export async function exportCsvFor(ctx: Ctx, input: { reportId?: string; spec?: ReportSpec; fixed?: { name: string; args: Record<string, unknown> } }): Promise<{ filename: string; csv: string }> {
  need(ctx, 'crm.export', 'export reports');
  return reports.builder.exportCsv(ctx, input);
}
