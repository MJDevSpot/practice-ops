import { publicRoute } from '../../../../../public/route';
import { clickGet, clickHead } from '../handlers';

export const dynamic = 'force-dynamic';

/** Click redirect: only to the email version's stored link for the signed index. */
export const GET = publicRoute(clickGet, { limit: 60 });
export const HEAD = publicRoute(clickHead, { limit: 60 });
