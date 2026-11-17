import { publicRoute } from '../../../../../public/route';
import { bookPost } from '../../handlers';

export const dynamic = 'force-dynamic';

/** Books a slot (form post or JSON). */
export const POST = publicRoute(bookPost, { limit: 10, bucket: 'p/b/*/book:POST' });
