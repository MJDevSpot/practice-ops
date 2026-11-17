import { publicRoute } from '../../../../../public/route';
import { unsubscribeGet, unsubscribePost } from '../handlers';

export const dynamic = 'force-dynamic';

/** Unsubscribe page; POST also accepts the RFC 8058 one-click body. */
export const GET = publicRoute(unsubscribeGet, { limit: 30, bucket: 'p/mkt/u/*:GET' });
export const POST = publicRoute(unsubscribePost, { limit: 30, bucket: 'p/mkt/u/*:POST' });
