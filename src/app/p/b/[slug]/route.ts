import { publicRoute } from '../../../../public/route';
import { pageGet } from '../handlers';

export const dynamic = 'force-dynamic';

/** Hosted booking page: a week of free slots in the visitor's time zone. */
export const GET = publicRoute(pageGet, { limit: 120, bucket: 'p/b/*:GET' });
