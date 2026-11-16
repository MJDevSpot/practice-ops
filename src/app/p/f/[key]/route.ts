import { publicRoute } from '../../../../public/route';
import { formPageGet, formPageOptions } from '../handlers';

export const dynamic = 'force-dynamic';

/** Hosted form page; `?format=json` is the render model for embed.js (CORS for the form's AllowedOrigins). */
export const GET = publicRoute(formPageGet, { limit: 120 });
export const OPTIONS = publicRoute(formPageOptions, { limit: 120 });
