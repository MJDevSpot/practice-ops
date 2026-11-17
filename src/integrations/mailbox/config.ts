/**
 * Mailbox configuration, the provider seam and token sealing (package 1.5). Nothing here touches the network.
 * Tokens only ever leave this module as `encryptSecret` ciphertext; they are never logged, returned or audited.
 */
import { decryptSecret, encryptSecret } from '../../public/crypto';
import { createGoogleProvider } from './google';
import type { MailboxProvider, Tokens } from './index';
import { createMicrosoftProvider } from './microsoft';

type Env = Record<string, string | undefined>;
/** The mailbox providers (MailboxConnection.Provider). */
export type ProviderKind = 'Google' | 'Microsoft';

/** Public mail domains: an owner on one of these gets no ExcludedDomains pre-fill (amendment A). */
export const PUBLIC_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com',
]);

/** The settings every provider needs: a valid http(s) OPS_BASE_URL, and in production the signing and encryption keys. */
function sharedMissing(env: Env): string[] {
  const set = (k: string) => !!env[k]?.trim();
  const dev = env.NODE_ENV !== 'production';
  const validUrl = () => {
    try { return /^https?:$/.test(new URL(env.OPS_BASE_URL!.trim()).protocol); } catch { return false; }
  };
  const missing: string[] = [];
  if (!set('OPS_BASE_URL') || !validUrl()) missing.push('OPS_BASE_URL');
  if (!dev && !set('OPS_SIGNING_SECRET')) missing.push('OPS_SIGNING_SECRET');
  if (!dev && !set('OPS_ENCRYPTION_KEY')) missing.push('OPS_ENCRYPTION_KEY');
  return missing;
}
const clientMissing = (env: Env, prefix: 'GOOGLE' | 'MICROSOFT') =>
  [`${prefix}_OAUTH_CLIENT_ID`, `${prefix}_OAUTH_CLIENT_SECRET`].filter((k) => !env[k]?.trim());

/**
 * Names (never values) of the settings Google mailbox sync still needs: the Google OAuth client id and secret, a valid http(s)
 * OPS_BASE_URL, and the signing and encryption keys. Outside production the last two have development defaults
 * (src/public/tokens.ts, crypto.ts), so they never count as missing there.
 */
export function missingMailboxSettings(env: Env = process.env): string[] {
  return [...clientMissing(env, 'GOOGLE'), ...sharedMissing(env)];
}

/**
 * Names (never values) of the settings Microsoft 365 still needs: the Azure app's client id and secret
 * (MICROSOFT_OAUTH_CLIENT_ID, MICROSOFT_OAUTH_CLIENT_SECRET; MICROSOFT_OAUTH_TENANT is optional and defaults to
 * "common"), plus the same shared settings as Google.
 */
export function missingMicrosoftSettings(env: Env = process.env): string[] {
  return [...clientMissing(env, 'MICROSOFT'), ...sharedMissing(env)];
}

/** The missing settings for one provider. */
export const missingSettings = (kind: ProviderKind, env: Env = process.env): string[] =>
  (kind === 'Microsoft' ? missingMicrosoftSettings(env) : missingMailboxSettings(env));

/** With a kind: that provider can run. Without: at least one provider can, so sync and its schedule run. */
export const configured = (env: Env = process.env, kind?: ProviderKind): boolean =>
  (kind ? missingSettings(kind, env).length === 0 : missingMailboxSettings(env).length === 0 || missingMicrosoftSettings(env).length === 0);

/** The app's public origin from OPS_BASE_URL, never from request headers (amendment D). */
export const baseUrl = (env: Env = process.env): string => (env.OPS_BASE_URL ?? '').trim().replace(/\/+$/, '');
export const redirectUri = (env: Env = process.env): string => `${baseUrl(env)}/api/mailbox/callback`;

/** Purpose and lifetime of the signed OAuth `state` (connect and reconnect). */
export const STATE_PURPOSE = 'mailbox-oauth';
export const STATE_TTL_SECONDS = 600;

const overrides: Partial<Record<ProviderKind, MailboxProvider>> = {};
const adapters: Partial<Record<ProviderKind, MailboxProvider>> = {};
/** Reads MailboxConnection.Provider; anything but Microsoft is Google (every connection before Phase 8). */
export const kindOf = (v: unknown): ProviderKind => (v === 'Microsoft' ? 'Microsoft' : 'Google');
/** The provider for a connection's kind: the test override, else the adapter (created lazily, no I/O). Google by default. */
export const provider = (kind: ProviderKind = 'Google'): MailboxProvider =>
  overrides[kind] ?? (adapters[kind] ??= kind === 'Microsoft' ? createMicrosoftProvider() : createGoogleProvider());
/** Test seam: replaces one kind's provider; null restores its adapter. */
export const setProvider = (kind: ProviderKind, p: MailboxProvider | null): void => {
  if (p) overrides[kind] = p;
  else delete overrides[kind];
};

/** Encrypts tokens for TokenCiphertext. */
export function sealTokens(t: Tokens): string {
  const { accessToken, refreshToken, expiresAt, scope } = t;
  return encryptSecret(JSON.stringify({ accessToken, refreshToken, expiresAt, scope }));
}

/** Decrypts TokenCiphertext. */
export function openTokens(ciphertext: string): Tokens {
  return JSON.parse(decryptSecret(ciphertext)) as Tokens;
}
