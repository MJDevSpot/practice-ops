import { publicRoute } from '../../../../../public/route';
import { submitOptions, submitPost } from '../../handlers';

export const dynamic = 'force-dynamic';

/** Form submit from the hosted page or embed.js; CORS only for the form's AllowedOrigins. */
export const POST = publicRoute(submitPost, { limit: 30, bucket: 'p/f/s/*:POST' });
export const OPTIONS = publicRoute(submitOptions, { limit: 120, bucket: 'p/f/s/*:OPTIONS' });
