import { publicRoute } from '../../../../../public/route';
import { confirmGet, confirmPost } from '../../handlers';

export const dynamic = 'force-dynamic';

/** Double opt-in confirmation: GET shows a button, POST confirms. */
export const GET = publicRoute(confirmGet, { limit: 30 });
export const POST = publicRoute(confirmPost, { limit: 30 });
