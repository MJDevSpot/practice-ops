import { publicRoute } from '../../../public/route';

export const dynamic = 'force-dynamic';

/** Public liveness check. Reveals nothing beyond "ok". */
export const GET = publicRoute(async () => ({ status: 'ok' }), { limit: 30 });
