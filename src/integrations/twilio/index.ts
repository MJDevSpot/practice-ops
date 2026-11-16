/**
 * Twilio Programmable Messaging adapter (package 4.1): REST send with injected fetch (no SDK), webhook signature
 * check, and a fake provider that speaks Twilio's documented request, error and webhook shapes.
 */
import { OpsError } from '../../platform/errors';
import type { TextChannel } from '../outbound/text';
import type { OutboundText } from '../../marketing/p4-types';
import { DeliveryOutcomeUnknown } from '../ses';
import { twilioError } from './errors';
import { fakeTextProvider as makeFake, type FakeTextControls } from './fake';

export { signTwilio, verifyTwilioSignature } from './signature';
export { FAKE_MESSAGING_SERVICE_SID, FAKE_TEXT_NUMBER, FAKE_TWILIO_ACCOUNT_SID, FAKE_TWILIO_AUTH_TOKEN, twilioSid } from './fake';
export { twilioError } from './errors';
export type { FakeTextControls } from './fake';

type Env = Record<string, string | undefined>;
const MESSAGING_SERVICE = /^MG[0-9a-f]{32}$/i;

/**
 * POST /2010-04-01/Accounts/{Sid}/Messages.json, form body, basic auth. Twilio error JSON becomes OpsError with
 * details.twilioCode; a network failure, a 5xx or a 2xx without a sid is DeliveryOutcomeUnknown (never retried).
 * Never logs the token or the body.
 */
export function twilioChannel(opts: { fetch?: typeof fetch; env?: Env } = {}): TextChannel {
  return {
    name: 'Twilio',
    async send(msg: OutboundText) {
      const env = opts.env ?? process.env;
      const sid = env.TWILIO_ACCOUNT_SID?.trim(), token = env.TWILIO_AUTH_TOKEN?.trim();
      if (!sid || !token) throw new OpsError('UNAVAILABLE', 'Twilio is not configured.', 'Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN, or leave MKT_SMS_PROVIDER blank to use the fake.');
      const form = new URLSearchParams({ To: msg.to });
      form.set(MESSAGING_SERVICE.test(msg.from) ? 'MessagingServiceSid' : 'From', msg.from);
      form.set('Body', msg.body);
      if (msg.statusCallback) form.set('StatusCallback', msg.statusCallback);
      const f = opts.fetch ?? globalThis.fetch;
      let res: Response;
      try {
        res = await f(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
          method: 'POST',
          headers: { Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: form.toString(),
        });
      } catch {
        throw new DeliveryOutcomeUnknown('Twilio could not be reached mid-send; the text may or may not have been accepted.');
      }
      // A 5xx on a send may follow acceptance: outcome unknown, never a retryable refusal (at most once), as SES and Gmail.
      if (res.status >= 500) throw new DeliveryOutcomeUnknown(`Twilio returned status ${res.status} mid-send; the text may have been accepted.`);
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) throw twilioError(typeof json.code === 'number' || typeof json.code === 'string' ? json.code : undefined, res.status);
      if (typeof json.sid !== 'string' || !json.sid) throw new DeliveryOutcomeUnknown('Twilio accepted the request but returned no message sid.');
      return { providerMessageId: json.sid };
    },
  };
}

let injected: TextChannel | null = null;
let shared: (TextChannel & FakeTextControls) | null = null;
let real: TextChannel | null = null;

/** Test seam; the fake provider unless MKT_SMS_PROVIDER=twilio. null restores the default. */
export function setTextChannel(c: TextChannel | null): void {
  injected = c;
}
/** The channel used for texts: the injected one, else Twilio when MKT_SMS_PROVIDER=twilio, else a shared fake. */
export function getTextChannel(): TextChannel {
  if (injected) return injected;
  if (process.env.MKT_SMS_PROVIDER === 'twilio') return (real ??= twilioChannel());
  return (shared ??= makeFake());
}
/** In-memory provider with Twilio's shapes; failWith(n) returns a Twilio error code to throw for the nth send. */
export function fakeTextProvider(opts?: { failWith?: (n: number) => string | null }): TextChannel & FakeTextControls {
  return makeFake(opts);
}
