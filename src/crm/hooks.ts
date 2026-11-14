import { registerHooks } from '../platform/records';

/** Lower-cases a domain and strips scheme, www. and any path. Null for blanks. */
export function normalizeDomain(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null;
  return v.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '') || null;
}

/** Hosts that belong to a platform, not to the company that links to them: never taken as an account's Domain. */
export const SHARED_HOSTS: readonly string[] = Object.freeze([
  'linkedin.com', 'facebook.com', 'instagram.com', 'x.com', 'twitter.com', 'youtube.com', 'google.com', 'sites.google.com',
  'wixsite.com', 'squarespace.com', 'godaddysites.com', 'linktr.ee',
]);

/** The Domain a Website gives an account: its normalized host, or null when blank or a shared host (or a subdomain of one). */
export function domainFromWebsite(website: unknown): string | null {
  const x = normalizeDomain(website);
  if (!x) return null;
  return SHARED_HOSTS.some((h) => x === h || x.endsWith('.' + h)) ? null : x;
}

// Account hook (PM; Domain from Website 1.16). Contact's email is lower-cased by its hook in src/domain/access.ts (one hook per object).
registerHooks('Account', {
  async beforeSave(_ctx, next, prev) {
    if ('Domain' in next) next.Domain = normalizeDomain(next.Domain);
    if (!next.Domain && next.Website && (!prev || prev.Website !== next.Website)) next.Domain = domainFromWebsite(next.Website);
  },
});
