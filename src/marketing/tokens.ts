/** Signed public tokens and the links base (package 2.6). */
import { sql } from 'drizzle-orm';
import { rows } from '../db/client';
import type { Ctx } from '../platform/context';
import { OpsError } from '../platform/errors';
import { signToken, verifyToken } from '../public/tokens';

/** Every marketing token lives 400 days: long enough for an unsubscribe link in an old email to keep working. */
export const TOKEN_TTL_SECONDS = 400 * 86_400;
const BAD = 'This link is not valid or has expired.';
const refuse = () => new OpsError('PERMISSION_DENIED', BAD, 'Ask for a new link.');

/** signToken('mkt.unsub', { sendId, address }, 400 days). The consent package reads exactly this shape. */
export function unsubscribeToken(sendId: string, address: string, now?: Date): string {
  return signToken('mkt.unsub', { sendId, address }, TOKEN_TTL_SECONDS, now);
}

/** The URL comes from EmailVersion.Links at redirect time, never from the token. */
export function clickToken(sendId: string, linkIndex: number, now?: Date): string {
  if (!Number.isInteger(linkIndex) || linkIndex < 0) throw new OpsError('VALIDATION', 'A link index is a whole number from 0.');
  return signToken('mkt.click', { sendId, linkIndex }, TOKEN_TTL_SECONDS, now);
}

/** signToken('mkt.open', { sendId }, 400 days). */
export function openToken(sendId: string, now?: Date): string {
  return signToken('mkt.open', { sendId }, TOKEN_TTL_SECONDS, now);
}

/** Throws PERMISSION_DENIED for a tampered, expired or wrong-purpose token, or one whose data has the wrong shape. */
export function readToken(purpose: 'mkt.unsub' | 'mkt.click' | 'mkt.open', token: string, now?: Date): { sendId: string; address?: string; linkIndex?: number } {
  let d: Record<string, unknown>;
  try {
    d = verifyToken(purpose, token, now);
  } catch {
    throw refuse();
  }
  if (typeof d.sendId !== 'string' || !d.sendId) throw refuse();
  if (purpose === 'mkt.unsub') {
    if (typeof d.address !== 'string' || !d.address) throw refuse();
    return { sendId: d.sendId, address: d.address };
  }
  if (purpose === 'mkt.click') {
    if (typeof d.linkIndex !== 'number' || !Number.isInteger(d.linkIndex) || d.linkIndex < 0) throw refuse();
    return { sendId: d.sendId, linkIndex: d.linkIndex };
  }
  return { sendId: d.sendId };
}

const trimBase = (s: string) => s.trim().replace(/\/+$/, '');
function hostOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Amendment 3: LinksBaseUrl once a SendingDomain with Purpose Links, Status Verified and Name equal to that URL's host
 * exists, else OPS_BASE_URL. No trailing slash. Throws UNAVAILABLE when neither is usable.
 */
export async function linksBase(ctx: Ctx): Promise<string> {
  const [s] = await rows<{ url: string | null }>(ctx.db, sql`select "links_base_url" as "url" from "marketing_settings"
    where "name" = 'default' and not "is_deleted" limit 1`);
  const url = s?.url ? trimBase(s.url) : '';
  const host = url ? hostOf(url) : null;
  if (host) {
    const [d] = await rows(ctx.db, sql`select 1 from "sending_domain" where lower("name") = ${host} and "purpose" = 'Links'
      and "status" = 'Verified' and not "is_deleted" limit 1`);
    if (d) return url;
  }
  const fallback = trimBase(process.env.OPS_BASE_URL ?? '');
  if (!fallback || !hostOf(fallback)) {
    throw new OpsError('UNAVAILABLE', 'There is no address to build email links from yet.',
      'Set OPS_BASE_URL to the app\'s public https address, or verify the Links domain in marketing settings.');
  }
  return fallback;
}
