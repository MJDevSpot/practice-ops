/** Twilio webhook signature (X-Twilio-Signature), package 4.1. */
import { createHmac, timingSafeEqual } from 'node:crypto';

/** base64(HMAC-SHA1(authToken, url + each parameter's name and value, sorted by name)), as Twilio computes it. */
export function signTwilio(url: string, params: Record<string, string>, authToken: string): string {
  const data = Object.keys(params).sort().reduce((s, k) => s + k + (params[k] ?? ''), url);
  return createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

/** True only when the signature is Twilio's for exactly this URL, these parameters and this token. Constant-time compare. */
export function verifyTwilioSignature(input: { url: string; params: Record<string, string>; signature: string; authToken: string }): boolean {
  if (typeof input.signature !== 'string' || !input.authToken) return false;
  const want = Buffer.from(signTwilio(input.url, input.params, input.authToken), 'utf8');
  const got = Buffer.from(input.signature, 'utf8');
  return got.length === want.length && timingSafeEqual(got, want);
}
