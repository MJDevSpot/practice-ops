import { smsStatusPost } from '../../../../marketing/sms-inbound';
import { publicRoute } from '../../../../public/route';

export const dynamic = 'force-dynamic';

/** Twilio's message status callback (X-Twilio-Signature over the configured public URL). */
export const POST = publicRoute(smsStatusPost, { limit: 1200 });
