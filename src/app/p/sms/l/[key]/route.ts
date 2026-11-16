import { publicRoute } from '../../../../../public/route';
import { linkGet } from '../handlers';

export const dynamic = 'force-dynamic';

/** Text short link: 302 to the stored tracked-link target, never anywhere else. */
export const GET = publicRoute(linkGet, { limit: 120 });
