import { publicRoute } from '../../../../../public/route';
import { confirmGet, confirmPost } from '../../handlers';

export const dynamic = 'force-dynamic';

/** Double opt-in confirmation: GET shows a button, POST confirms. */
export const GET = publicRoute(confirmGet, { limit: 30, bucket: 'p/f/confirm/*:GET' });
export const POST = publicRoute(confirmPost, { limit: 30, bucket: 'p/f/confirm/*:POST' });
