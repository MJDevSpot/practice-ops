import { csvRoute } from '../../../../api/export/helper';
import { assertSameOrigin } from '@/auth/origin';
import { errorResponse } from '@/platform/collab/http';
import type { ReportSpec } from '@/marketing/reports-types';
import { OpsError } from '@/services';
import { exportCsvFor } from '../ops';

export const dynamic = 'force-dynamic';

const ROUTE = 'marketing-analytics-export';

function specOf(text: string): ReportSpec {
  try {
    return JSON.parse(text.slice(0, 20_000)) as ReportSpec;
  } catch {
    throw new OpsError('VALIDATION', 'That report spec is not valid.', 'Export from the report builder.');
  }
}

/**
 * GET ?reportId=… | ?spec=<json> | ?fixed=<name>&from=&to=&by=&model= : a CSV download of a report the caller may export
 * (`crm.export`). The file is exactly what the caller sees on screen. A cross-site request is refused before anything runs;
 * exports share the caller's 30-a-minute export limit. Errors use the standard envelope with no stack.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    assertSameOrigin(req);
  } catch (e) {
    return errorResponse(e, ROUTE);
  }
  return csvRoute(ROUTE, async (ctx) => {
    const q = new URL(req.url).searchParams;
    const fixedName = q.get('fixed');
    const spec = q.get('spec');
    const input = fixedName
      ? { fixed: { name: fixedName, args: Object.fromEntries(['from', 'to', 'by', 'model', 'moment', 'pipelineId'].flatMap((k) => (q.get(k) ? [[k, q.get(k)!]] : []))) } }
      : spec ? { spec: specOf(spec) }
        : { reportId: q.get('reportId') ?? undefined };
    const r = await exportCsvFor(ctx, input);
    return { filename: r.filename.replace(/[^A-Za-z0-9._-]/g, '_'), csv: r.csv };
  });
}
