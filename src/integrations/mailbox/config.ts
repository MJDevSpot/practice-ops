/**
 * Mailbox configuration, the provider seam and token sealing (package 1.5). Nothing here touches the network.
 * Tokens only ever leave this module as `encryptSecret` ciphertext; they are never logged, returned or audited.
 */
import { decryptSecret, encryptSecret } from '../../public/crypto';
import { createGoogleProvider } from './google';
import type { MailboxProvider, Tokens } from './index';

type Env = Record<string, string | undefined>;

/** Public mail domains: an owner on one of these gets no ExcludedDomains pre-fill (amendment A). */
export const PUBLIC_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com',
]);

/**
 * Names (never values) of the settings mailbox sync still needs: the Google OAuth client id and secret, a valid http(s)
 * OPS_BASE_URL, and the signing and encryption keys. Outside production the last two have development defaults
 * (src/public/tokens.ts, crypto.ts), so they never count as missing there.
 */
export function missingMailboxSettings(env: Env = process.env): string[] {
  const set = (k: string) => !!env[k]?.trim();
  const dev = env.NODE_ENV !== 'production';
  const validUrl = () => {
    try { return /^https?:$/.test(new URL(env.OPS_BASE_URL!.trim()).protocol); } catch { return false; }
  };
  const missing: string[] = [];
  if (!set('GOOGLE_OAUTH_CLIENT_ID')) missing.push('GOOGLE_OAUTH_CLIENT_ID');
  if (!set('GOOGLE_OAUTH_CLIENT_SECRET')) missing.push('GOOGLE_OAUTH_CLIENT_SECRET');
  if (!set('OPS_BASE_URL') || !validUrl()) missing.push('OPS_BASE_URL');
  if (!dev && !set('OPS_SIGNING_SECRET')) missing.push('OPS_SIGNING_SECRET');
  if (!dev && !set('OPS_ENCRYPTION_KEY')) missing.push('OPS_ENCRYPTION_KEY');
  return missing;
}

/** True when Google OAuth can run: nothing is missing. */
export const configured = (env: Env = process.env): boolean => missingMailboxSettings(env).length === 0;

/** The app's public origin from OPS_BASE_URL, never from request headers (amendment D). */
export const baseUrl = (env: Env = process.env): string => (env.OPS_BASE_URL ?? '').trim().replace(/\/+$/, '');
export const redirectUri = (env: Env = process.env): string => `${baseUrl(env)}/api/mailbox/callback`;

/** Purpose and lifetime of the signed OAuth `state` (connect and reconnect). */
export const STATE_PURPOSE = 'mailbox-oauth';
export const STATE_TTL_SECONDS = 600;

let override: MailboxProvider | null = null;
let google: MailboxProvider | null = null;
/** The active provider: the test override, else the Google adapter (created lazily, no I/O). */
export const provider = (): MailboxProvider => override ?? (google ??= createGoogleProvider());
export const setProvider = (p: MailboxProvider | null): void => { override = p; };

/** Encrypts tokens for TokenCiphertext. */
export function sealTokens(t: Tokens): string {
  const { accessToken, refreshToken, expiresAt, scope } = t;
  return encryptSecret(JSON.stringify({ accessToken, refreshToken, expiresAt, scope }));
}

/** Decrypts TokenCiphertext. */
export function openTokens(ciphertext: string): Tokens {
  return JSON.parse(decryptSecret(ciphertext)) as Tokens;
}
