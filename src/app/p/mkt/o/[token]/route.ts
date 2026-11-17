import { publicRoute } from '../../../../../public/route';
import { openGet, openHead } from '../handlers';

export const dynamic = 'force-dynamic';
// One bucket per client for the whole route (not per token); 1,200 a minute leaves room for shared mail and link-scanner proxies.

/** Open-tracking pixel: always a 1x1 GIF with no-store. */
export const GET = publicRoute(openGet, { limit: 1200, bucket: 'p/mkt/o/*:GET' });
export const HEAD = publicRoute(openHead, { limit: 1200, bucket: 'p/mkt/o/*:HEAD' });
