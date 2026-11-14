import { screenCtx } from '@/auth/session';
import { twentyImportResponse } from '@/crm/twenty-upload';
import '@/services';

export const dynamic = 'force-dynamic';
/** The import runs in one transaction; give it room. A timeout rolls the whole import back. */
export const maxDuration = 300;

/** Checks (dry run) or applies a Twenty export uploaded as multipart form data, for the signed-in user. */
export function POST(req: Request) {
  return twentyImportResponse(req, screenCtx);
}
