import { publicRoute } from '../../../../public/route';
import { scriptGet } from '../handlers';

export const dynamic = 'force-dynamic';

/** The tracking script; does nothing until the site sends consent. */
export const GET = publicRoute(scriptGet, { limit: 600 });
