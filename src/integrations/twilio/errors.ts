/** Twilio REST error mapping shared by the adapter and the fake (package 4.1). */
import { OpsError, type ErrorCode } from '../../platform/errors';

/** Recipient-side refusals: the number, its consent or its type. Retrying will not help. */
const RECIPIENT = new Set([21211, 21408, 21610, 21612, 21614, 21606, 21659, 21660, 21661]);

/**
 * Twilio's error JSON ({ code, message, more_info, status }) as an OpsError. details.twilioCode is the code as a string
 * (the same form as a status callback's ErrorCode); Twilio's own message text is never copied.
 */
export function twilioError(twilioCode: number | string | undefined, status: number): OpsError {
  const n = Number(twilioCode);
  const known = Number.isInteger(n) && n > 0;
  const c: ErrorCode = status === 429 || n === 20429 ? 'RATE_LIMITED' : n === 20003 || status === 401 ? 'UNAVAILABLE'
    : RECIPIENT.has(n) || status === 400 ? 'VALIDATION' : 'UNAVAILABLE';
  const what = known ? `Twilio refused the text (error ${n}, status ${status}).` : `Twilio refused the text (status ${status}).`;
  const hint = c === 'RATE_LIMITED' ? 'Try again shortly.'
    : c === 'VALIDATION' ? 'Check the number and its consent; this recipient cannot receive this text.'
      : n === 20003 ? 'Check TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN.' : 'Try again shortly, and check the Twilio account if it keeps failing.';
  return new OpsError(c, what, hint, { ...(known ? { twilioCode: String(n) } : {}), status });
}
