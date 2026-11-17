import { publicRoute } from '../../../../../public/route';
import { manageGet, managePost } from '../../handlers';

export const dynamic = 'force-dynamic';

/** Manage a booking: GET shows it with a Cancel button, POST cancels it once. */
export const GET = publicRoute(manageGet, { limit: 60, bucket: 'p/b/m/*:GET' });
export const POST = publicRoute(managePost, { limit: 20, bucket: 'p/b/m/*:POST' });
