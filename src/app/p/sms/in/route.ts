import { smsInboundPost } from '../../../../marketing/sms-inbound';
import { publicRoute } from '../../../../public/route';

export const dynamic = 'force-dynamic';

/** Twilio's inbound message webhook (X-Twilio-Signature over the configured public URL). Twilio posts from many addresses. */
export const POST = publicRoute(smsInboundPost, { limit: 600 });
