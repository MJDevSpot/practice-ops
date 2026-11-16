import { exports } from '@/services';
import { csvRoute, param } from '../helper';

export const dynamic = 'force-dynamic';

/** GET /api/export/time?from=2026-11-01&to=2026-11-30[&user=<name>][&project=<name>] downloads time entries as CSV. Needs close.export. */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  return csvRoute('export-time', (ctx) =>
    exports.timeEntriesCsv(ctx, { from: param(req, 'from', '2026-11-01'), to: param(req, 'to', '2026-11-30'), user: q.get('user') ?? undefined, project: q.get('project') ?? undefined }));
}
