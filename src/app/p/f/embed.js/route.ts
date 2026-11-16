import { publicRoute } from '../../../../public/route';
import { embedScriptGet } from '../handlers';

export const dynamic = 'force-dynamic';

/** The embed script: renders the form inline on an allowed site. */
export const GET = publicRoute(embedScriptGet, { limit: 600 });
