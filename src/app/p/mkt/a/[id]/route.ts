import { assetResponse } from '../../../../../marketing/assets';
import { publicRoute } from '../../../../../public/route';

export const dynamic = 'force-dynamic';

/** Marketing image: redirects to a public blob address, or streams the stored bytes; 404 when unknown. */
export const GET = publicRoute(async (req, h) => {
  const seg = new URL(req.url).pathname.split('/').filter(Boolean).pop() ?? '';
  let id = '';
  try { id = decodeURIComponent(seg); } catch { /* empty id is a 404 */ }
  return assetResponse(h.db, id);
}, { limit: 300 });
