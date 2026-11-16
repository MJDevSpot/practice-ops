import { publicRoute } from '../../../../public/route';
import { intakePost } from '../handlers';

export const dynamic = 'force-dynamic';

/** Signed server-to-server form intake from the website worker (X-Ops-Signature). */
export const POST = publicRoute(intakePost, { limit: 300 });
