import { exports } from '@/services';
import { csvRoute, param } from '../helper';

export const dynamic = 'force-dynamic';

/** GET /api/export/period?ym=2026-11 downloads the month report as CSV. Needs close.export. */
export async function GET(req: Request) {
  return csvRoute('export-period', (ctx) => exports.periodReportCsv(ctx, param(req, 'ym', '2026-11')));
}
