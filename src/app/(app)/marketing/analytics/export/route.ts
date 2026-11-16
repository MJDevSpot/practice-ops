import { screenCtx } from '@/auth/session';
import type { ReportSpec } from '@/marketing/reports-types';
import { OpsError } from '@/services';
import { exportCsvFor } from '../ops';

export const dynamic = 'force-dynamic';

const STATUS: Record<string, number> = { PERMISSION_DENIED: 403, NOT_FOUND: 404, VALIDATION: 400, UNAUTHENTICATED: 401 };

/**
 * GET ?reportId=… | ?spec=<json> | ?fixed=<name>&from=&to=&by=&model= : a CSV download of a report the caller may export
 * (`crm.export`). The file is exactly what the caller sees on screen. Errors use the standard envelope with no stack.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    const ctx = await screenCtx();
    const q = new URL(req.url).searchParams;
    const fixedName = q.get('fixed');
    const spec = q.get('spec');
    const input = fixedName
      ? { fixed: { name: fixedName, args: Object.fromEntries(['from', 'to', 'by', 'model', 'moment', 'pipelineId'].flatMap((k) => (q.get(k) ? [[k, q.get(k)!]] : []))) } }
      : spec ? { spec: JSON.parse(spec.slice(0, 20_000)) as ReportSpec }
        : { reportId: q.get('reportId') ?? undefined };
    const r = await exportCsvFor(ctx, input);
    return new Response(r.csv, {
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${r.filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`,
        'cache-control': 'no-store',
      },
    });
  } catch (e) {
    if (e instanceof OpsError) return Response.json({ ok: false, error: { code: e.code, message: e.message, hint: e.hint } }, { status: STATUS[e.code] ?? 400 });
    if (e instanceof SyntaxError) return Response.json({ ok: false, error: { code: 'VALIDATION', message: 'That report spec is not valid.', hint: 'Export from the report builder.' } }, { status: 400 });
    console.error('[marketing-analytics-export]', e instanceof Error ? e.name : 'unknown error');
    return Response.json({ ok: false, error: { code: 'INTERNAL', message: 'Something went wrong. Nothing was exported.', hint: 'Try again.' } }, { status: 500 });
  }
}
