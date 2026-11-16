import { publicRoute } from '../../../../public/route';
import { sesPost } from './handlers';

export const dynamic = 'force-dynamic';

/** Amazon SNS posts SES events here; SNS retries anything that is not 2xx. */
export const POST = publicRoute(sesPost(), { limit: 1200 });
