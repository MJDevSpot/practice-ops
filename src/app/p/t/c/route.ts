import { publicRoute } from '../../../../public/route';
import { collectOptions, collectPost } from '../handlers';

export const dynamic = 'force-dynamic';

/** Collect endpoint for the tracking script; CORS limited to TrackingSettings.AllowedHosts. */
export const POST = publicRoute(collectPost, { limit: 600 });
export const OPTIONS = publicRoute(collectOptions, { limit: 600 });
