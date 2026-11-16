/** In-memory Twilio stand-in speaking Twilio's send, error and webhook shapes (package 4.1). */
import { createHash, randomBytes } from 'node:crypto';
import type { OutboundText, TwilioInbound, TwilioStatus } from '../../marketing/p4-types';
import type { TextChannel } from '../outbound/text';
import { DeliveryOutcomeUnknown } from '../ses';
import { twilioError } from './errors';
import { signTwilio } from './signature';

/** The fake account's auth token: verify the fake's webhooks with it in tests. Not a secret. */
export const FAKE_TWILIO_AUTH_TOKEN = 'fake0000000000000000000000000000';
/** The fake account sid (AC + 32 hex). */
export const FAKE_TWILIO_ACCOUNT_SID = `AC${createHash('md5').update('ops-fake-twilio-account').digest('hex')}`;
/** The fake Messaging Service sid (MG + 32 hex). */
export const FAKE_MESSAGING_SERVICE_SID = `MG${createHash('md5').update('ops-fake-twilio-service').digest('hex')}`;
/** The fake business number inbound texts arrive at. */
export const FAKE_TEXT_NUMBER = '+18885550100';

export interface FakeTextControls {
  accepted(): OutboundText[];
  inbound(from: string, body: string, opts?: { optOutType?: string }): { url: string; params: TwilioInbound; signature: string };
  status(sid: string, s: TwilioStatus['MessageStatus'], errorCode?: string): { url: string; params: TwilioStatus; signature: string };
}

/** A Twilio message sid: SM + 32 hex (34 characters). */
export const twilioSid = (prefix = 'SM') => `${prefix}${randomBytes(16).toString('hex')}`;

const GSM = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXT = '^{}\[~]|€\f';
/** Twilio's NumSegments for a body: GSM-7 160/153 (extension characters count two), else UCS-2 70/67 code units. */
function segments(body: string): number {
  const chars = [...body];
  const gsm = chars.every((ch) => GSM.includes(ch) || GSM_EXT.includes(ch));
  const units = gsm ? chars.reduce((n, ch) => n + (GSM_EXT.includes(ch) ? 2 : 1), 0) : body.length;
  const [single, multi] = gsm ? [160, 153] : [70, 67];
  return units <= single ? 1 : Math.ceil(units / multi);
}

const base = () => (process.env.OPS_BASE_URL || 'http://localhost:3000').replace(/\/+$/, '');

/** In-memory provider. failWith(n) returns a Twilio error code (or 'unknown' for an ambiguous failure) for the nth send. */
export function fakeTextProvider(opts: { failWith?: (n: number) => string | null } = {}): TextChannel & FakeTextControls {
  const sent: { sid: string; msg: OutboundText }[] = [];
  let attempts = 0;
  const signed = <P extends Record<string, string | undefined>>(path: string, params: P) => {
    const url = `${base()}${path}`;
    return { url, params, signature: signTwilio(url, params as Record<string, string>, FAKE_TWILIO_AUTH_TOKEN) };
  };
  return {
    name: 'Twilio',
    async send(msg) {
      attempts += 1;
      const fail = opts.failWith?.(attempts);
      if (fail === 'unknown') throw new DeliveryOutcomeUnknown('The fake text provider failed mid-send.');
      if (fail) throw twilioError(fail, Number(fail) === 20003 ? 401 : Number(fail) === 20429 ? 429 : 400);
      const sid = twilioSid();
      sent.push({ sid, msg });
      return { providerMessageId: sid };
    },
    accepted: () => sent.map((s) => s.msg),
    inbound(from, body, o = {}) {
      const sid = twilioSid();
      const params: TwilioInbound = {
        ToCountry: 'US', ToState: 'CA', SmsMessageSid: sid, NumMedia: '0', ToCity: 'SAN FRANCISCO', FromZip: '94105', SmsSid: sid, FromState: 'CA',
        SmsStatus: 'received', FromCity: 'SAN FRANCISCO', Body: body, FromCountry: 'US', To: FAKE_TEXT_NUMBER, MessagingServiceSid: FAKE_MESSAGING_SERVICE_SID,
        ToZip: '94105', NumSegments: String(segments(body)), MessageSid: sid, AccountSid: FAKE_TWILIO_ACCOUNT_SID, From: from, ApiVersion: '2010-04-01',
        ...(o.optOutType ? { OptOutType: o.optOutType as TwilioInbound['OptOutType'] } : {}),
      };
      return signed('/p/sms/in', params);
    },
    status(sid, s, errorCode) {
      const m = sent.find((x) => x.sid === sid)?.msg;
      const params: TwilioStatus = {
        SmsSid: sid, SmsStatus: s, MessageStatus: s, To: m?.to ?? '+14155550123', MessageSid: sid, AccountSid: FAKE_TWILIO_ACCOUNT_SID,
        From: m && !m.from.startsWith('MG') ? m.from : FAKE_TEXT_NUMBER, ApiVersion: '2010-04-01', ...(errorCode ? { ErrorCode: errorCode } : {}),
      };
      return signed('/p/sms/status', params);
    },
  };
}
