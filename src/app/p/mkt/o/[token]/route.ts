import { publicRoute } from '../../../../../public/route';
import { openGet, openHead } from '../handlers';

export const dynamic = 'force-dynamic';

/** Open-tracking pixel: always a 1x1 GIF with no-store. */
export const GET = publicRoute(openGet, { limit: 120 });
export const HEAD = publicRoute(openHead, { limit: 120 });
