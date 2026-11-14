import { screenCtx } from '@/auth/session';
import { errorResponse } from '@/platform/collab/http';
import { crm, OpsError } from '@/services';
import { isListObject } from '../../logic';

export const dynamic = 'force-dynamic';

/** Downloads a saved view as CSV (`?view=<id>`). Needs crm.export; the service refuses anyone without it. */
export async function GET(req: Request, { params }: { params: Promise<{ object: string }> }) {
  try {
    const { object } = await params;
    const view = new URL(req.url).searchParams.get('view');
    if (!isListObject(object) || !view) throw new OpsError('VALIDATION', 'Export needs a list and a saved view.', 'Save the list as a view, then export it.');
    const csv = await crm.views.exportView(await screenCtx(), view);
    return new Response(csv, {
      headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${object.toLowerCase()}-view.csv"`, 'cache-control': 'no-store' },
    });
  } catch (e) {
    return errorResponse(e, 'crm-export');
  }
}
