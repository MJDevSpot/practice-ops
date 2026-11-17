import { publicRoute } from '../../../../../public/route';
import { clickGet, clickHead } from '../handlers';

export const dynamic = 'force-dynamic';
// One bucket per client for the whole route (not per token); 1,200 a minute leaves room for shared mail and link-scanner proxies.

/** Click redirect: only to the email version's stored link for the signed index. */
export const GET = publicRoute(clickGet, { limit: 1200, bucket: 'p/mkt/c/*:GET' });
export const HEAD = publicRoute(clickHead, { limit: 1200, bucket: 'p/mkt/c/*:HEAD' });
