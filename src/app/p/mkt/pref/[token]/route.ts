import { publicRoute } from '../../../../../public/route';
import { preferencesGet, preferencesPost } from '../handlers';

export const dynamic = 'force-dynamic';

/** Preference centre for the address in the signed token. */
export const GET = publicRoute(preferencesGet, { limit: 30, bucket: 'p/mkt/pref/*:GET' });
export const POST = publicRoute(preferencesPost, { limit: 30, bucket: 'p/mkt/pref/*:POST' });
