import { assertSameOrigin } from '@/auth/origin';
import { screenCtx } from '@/auth/session';
import { errorResponse } from '@/platform/collab/http';
import { twentyImportResponse } from '@/crm/twenty-upload';
import '@/services';

export const dynamic = 'force-dynamic';
/** The import runs in one transaction; give it room. A timeout rolls the whole import back. */
export const maxDuration = 300;

/** Checks (dry run) or applies a Twenty export uploaded as multipart form data, for the signed-in user. A post from another site
 *  or a sibling subdomain is refused before the session is read. */
export async function POST(req: Request) {
  try { assertSameOrigin(req); } catch (e) { return errorResponse(e, 'crm-import-twenty'); }
  return twentyImportResponse(req, screenCtx);
}
