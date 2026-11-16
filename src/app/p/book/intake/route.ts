import { publicRoute } from '../../../../public/route';
import { intakePost } from '../handlers';

export const dynamic = 'force-dynamic';

/** Signed booking intake from the website worker (X-Ops-Signature). */
export const POST = publicRoute(intakePost, { limit: 30 });
