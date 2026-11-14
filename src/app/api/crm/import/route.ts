import { screenCtx } from '@/auth/session';
import { errorResponse } from '@/platform/collab/http';
import { crm, OpsError } from '@/services';

export const dynamic = 'force-dynamic';
/** A 2,000-row import runs in one transaction; give it room. A timeout rolls the whole import back. */
export const maxDuration = 300;

/** Runs a CSV import (or its dry run) for the signed-in user. Body: JSON { object, csv, mapping, onDuplicate, dryRun }. */
export async function POST(req: Request) {
  try {
    const ctx = await screenCtx();
    let body: Parameters<typeof crm.data.importCsv>[1];
    try { body = await req.json(); } catch {
      throw new OpsError('VALIDATION', 'The import request could not be read.', 'Send JSON with object, csv, mapping, onDuplicate and dryRun.');
    }
    const report = await crm.data.importCsv(ctx, body);
    return Response.json({ ok: true, data: report });
  } catch (e) {
    return errorResponse(e, 'crm-import');
  }
}
