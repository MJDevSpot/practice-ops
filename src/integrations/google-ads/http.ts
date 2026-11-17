/** HTTP plumbing for the Google adapter: status mapping, and error text that is capped and never carries a credential. */
import { OpsError } from '../../platform/errors';

/** Longest piece of third-party error text kept anywhere (messages, details, per-row errors). */
export const BODY_CAP = 500;

const TOKEN_PATTERNS = [/ya29\.[\w.-]+/g, /1\/\/[\w.-]{20,}/g, /GOCSPX-[\w-]+/g, /Bearer\s+[\w.~+/=-]+/gi];

/** Third-party text with every known secret and anything token-shaped removed, cut to BODY_CAP characters. */
export function safeText(text: string, secrets: (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 8) out = out.split(s).join('[redacted]');
  for (const p of TOKEN_PATTERNS) out = out.replace(p, '[redacted]');
  return out.replace(/\s+/g, ' ').trim().slice(0, BODY_CAP);
}

/** The error for a refused Google call: 401 → TOKEN_REVOKED, 429 → RATE_LIMITED, 5xx → UNAVAILABLE (retryable), else UNAVAILABLE. */
export function httpError(status: number, body: string, secrets: (string | undefined)[], what: string): OpsError {
  const text = safeText(body, secrets);
  const details = { status, untrustedPlatformText: text };
  if (status === 401) return new OpsError('TOKEN_REVOKED', `Google refused the stored sign-in while ${what}.`, 'Reconnect the Google Ads account.', details);
  if (status === 429) return new OpsError('RATE_LIMITED', `Google is rate limiting requests while ${what}.`, 'It will be retried automatically.', details);
  if (status >= 500) return new OpsError('UNAVAILABLE', `Google had a server error (HTTP ${status}) while ${what}.`, 'It will be retried automatically.', details);
  return new OpsError('UNAVAILABLE', `Google refused the request (HTTP ${status}) while ${what}.`, 'Check the account access and settings, then try again.', details);
}

/** The status a google.rpc.Status code in a stream maps to, for errors reported inside a 200 response. */
export function rpcToHttp(code: unknown): number {
  const n = Number(code);
  if (n >= 400 && n < 600) return n;
  return ({ 16: 401, 8: 429, 14: 503, 13: 500, 4: 504, 7: 403, 3: 400, 5: 404 } as Record<number, number>)[n] ?? 500;
}

/** Reads a response body as text without throwing. */
export async function readText(res: Response): Promise<string> {
  try { return await res.text(); } catch { return ''; }
}

/** Parses JSON text, or undefined when it is not JSON. */
export function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}
