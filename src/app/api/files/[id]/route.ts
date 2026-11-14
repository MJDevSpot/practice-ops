import { screenCtx } from '@/auth/session';
import { errorResponse } from '@/platform/collab/http';
import { collab } from '@/services';

export const dynamic = 'force-dynamic';

/** RFC 5987 value: percent-encodes everything outside the attribute-char set. */
const encodeName = (s: string) => encodeURIComponent(s).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Downloads an attachment the caller can read, always as a download and never sniffed or cached. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await screenCtx();
    const { id } = await params;
    const { meta, bytes } = await collab.readAttachment(ctx, id);
    return new Response(bytes as BodyInit, {
      headers: {
        'Content-Type': String(meta.ContentType),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeName(String(meta.FileName))}`,
        'Content-Length': String(bytes.byteLength),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (e) {
    return errorResponse(e, 'files');
  }
}
