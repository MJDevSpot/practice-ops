import { publicRoute } from '../../../../../public/route';
import { submitOptions, submitPost } from '../../handlers';

export const dynamic = 'force-dynamic';

/** Form submit from the hosted page or embed.js; CORS only for the form's AllowedOrigins. */
export const POST = publicRoute(submitPost, { limit: 30 });
export const OPTIONS = publicRoute(submitOptions, { limit: 120 });
