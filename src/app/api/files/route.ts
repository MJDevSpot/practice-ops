import { assertSameOrigin } from '@/auth/origin';
import { screenCtx } from '@/auth/session';
import { errorResponse } from '@/platform/collab/http';
import { collab, OpsError } from '@/services';

export const dynamic = 'force-dynamic';

/** Uploads one file to a record: multipart fields targetType, targetId and file. Returns the attachment (never its storage key).
 *  Refuses a post from another site or a sibling subdomain before reading the session. */
export async function POST(req: Request) {
  try {
    assertSameOrigin(req);
    const ctx = await screenCtx();
    let form: FormData;
    try { form = await req.formData(); } catch {
      throw new OpsError('VALIDATION', 'The upload could not be read.', 'Send multipart/form-data with targetType, targetId and file.');
    }
    const targetType = form.get('targetType');
    const targetId = form.get('targetId');
    const file = form.get('file');
    if (typeof targetType !== 'string' || typeof targetId !== 'string' || !(file instanceof File)) {
      throw new OpsError('VALIDATION', 'The upload needs targetType, targetId and a file.', 'Send multipart/form-data with those three fields.');
    }
    if (file.size > collab.MAX_ATTACHMENT_BYTES) {
      throw new OpsError('VALIDATION', 'The file is larger than 25 MB.', 'Attach a smaller file.');
    }
    const attachment = await collab.addAttachment(ctx, {
      targetType, targetId, fileName: file.name, contentType: file.type, bytes: new Uint8Array(await file.arrayBuffer()),
    });
    return Response.json({ ok: true, data: attachment }, { status: 201 });
  } catch (e) {
    return errorResponse(e, 'files');
  }
}
