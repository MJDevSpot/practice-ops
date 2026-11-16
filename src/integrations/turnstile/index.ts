/** Cloudflare Turnstile adapter with a honeypot fallback (package 3.1). Uses injected fetch; no SDK. */
import { signToken, verifyToken } from '../../public/tokens';

/** Verifies a bot-check token for one request. */
export interface BotVerifier { verify(token: string, ip: string): Promise<{ ok: boolean; reason?: string }> }

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const MAX_TOKEN = 4096;
/** Hidden honeypot field name; real visitors never see or fill it. */
export const HONEYPOT_FIELD = 'fo_hp';
const MIN_RENDER_MS = 2000;
const RENDER_TTL_SECONDS = 7 * 86400;

/**
 * The Turnstile verifier, or null when TURNSTILE_SECRET_KEY is blank (forms then use the honeypot).
 * The visitor's IP is passed on to Cloudflare for this one check and is never stored or logged.
 */
export function turnstileVerifier(opts?: { fetch?: typeof fetch; env?: Record<string, string | undefined> }): BotVerifier | null {
  const secret = (opts?.env ?? process.env).TURNSTILE_SECRET_KEY?.trim();
  if (!secret) return null;
  const doFetch = opts?.fetch ?? globalThis.fetch;
  return {
    async verify(token, ip) {
      if (typeof token !== 'string' || !token || token.length > MAX_TOKEN) return { ok: false, reason: 'MissingToken' };
      const body = new URLSearchParams({ secret, response: token });
      if (ip) body.set('remoteip', ip);
      let res: Response;
      try {
        res = await doFetch(SITEVERIFY, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      } catch {
        return { ok: false, reason: 'Unavailable' };
      }
      if (!res.ok) return { ok: false, reason: 'Unavailable' };
      let j: unknown;
      try { j = await res.json(); } catch { return { ok: false, reason: 'BadResponse' }; }
      if (typeof j !== 'object' || j === null || typeof (j as { success?: unknown }).success !== 'boolean') return { ok: false, reason: 'BadResponse' };
      const r = j as { success: boolean; 'error-codes'?: unknown };
      if (r.success) return { ok: true };
      const first = Array.isArray(r['error-codes']) ? r['error-codes'].find((c): c is string => typeof c === 'string' && /^[a-z0-9-]{1,64}$/.test(c)) : undefined;
      return { ok: false, reason: first ?? 'Failed' };
    },
  };
}

let override: BotVerifier | null = null;

/** Test seam: replaces the verifier (null restores the default). */
export function setBotVerifier(v: BotVerifier | null): void {
  override = v;
}

/** The verifier in force: the test override, else Turnstile from the environment, else null (honeypot only). */
export function botVerifier(): BotVerifier | null {
  return override ?? turnstileVerifier();
}

/** A signed token holding the render time, to embed in the form (`purpose p3.render`). */
export function renderToken(now: Date): string {
  return signToken('p3.render', { at: now.getTime() }, RENDER_TTL_SECONDS, now);
}

/** Honeypot field filled, or submitted under 2 s after render (signed render time), is spam. A missing or forged token counts as too fast. */
export function honeypotCheck(values: Record<string, unknown>, renderedAtToken: string, now: Date): { ok: boolean; reason?: 'Honeypot' | 'TooFast' } {
  const hp = values[HONEYPOT_FIELD];
  if (hp !== undefined && hp !== null && String(hp).trim() !== '') return { ok: false, reason: 'Honeypot' };
  let at: unknown;
  try {
    // Signature and purpose are checked; expiry is ignored because only the render time inside matters.
    at = verifyToken<{ at?: unknown }>('p3.render', renderedAtToken, new Date(0)).at;
  } catch {
    return { ok: false, reason: 'TooFast' };
  }
  if (typeof at !== 'number' || !Number.isFinite(at) || now.getTime() - at < MIN_RENDER_MS) return { ok: false, reason: 'TooFast' };
  return { ok: true };
}
