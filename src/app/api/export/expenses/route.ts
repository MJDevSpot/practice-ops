import { exports } from '@/services';
import { csvRoute, param } from '../helper';

export const dynamic = 'force-dynamic';

/** GET /api/export/expenses?month=2026-11 downloads one month of expenses as CSV. Needs close.export. */
export async function GET(req: Request) {
  return csvRoute('export-expenses', (ctx) => exports.expensesCsv(ctx, param(req, 'month', '2026-11')));
}
