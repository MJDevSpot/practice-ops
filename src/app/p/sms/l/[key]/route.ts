import { publicRoute } from '../../../../../public/route';
import { linkGet } from '../handlers';

export const dynamic = 'force-dynamic';
// One bucket per client for the whole route (not per token); 1,200 a minute leaves room for shared mail and link-scanner proxies.

/** Text short link: 302 to the stored tracked-link target, never anywhere else. */
export const GET = publicRoute(linkGet, { limit: 1200, bucket: 'p/sms/l/*:GET' });
