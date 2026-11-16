/** Ad click ids from URLs and sessions, and a contact's first and latest touch (package 5.K). */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import type { Ctx } from '../platform/context';
import type { ClickIds, Touch } from './ads-types';

/** The query keys kept as ad click ids, in a fixed order. */
export const CLICK_ID_KEYS = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'li_fat_id'] as const;
export type ClickIdKey = (typeof CLICK_ID_KEYS)[number];
/** Every click id and touch value is capped at this many characters. */
export const CLICK_ID_MAX = 512;
const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];

const cap = (v: unknown): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, CLICK_ID_MAX) : '');
const isoOf = (v: unknown): string | null => {
  if (v === null || v === undefined || v === '') return null;
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
};
const pick = (r: Row, pascal: string, snake: string): unknown => (r[pascal] !== undefined ? r[pascal] : r[snake]);

/** The known click ids in an object (unknown keys dropped, each capped), stamped capturedAt, or null when none. */
export function clickIdsFrom(v: unknown, capturedAt: Date): ClickIds | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Partial<Record<ClickIdKey, string>> = {};
  for (const k of CLICK_ID_KEYS) { const x = cap((v as Record<string, unknown>)[k]); if (x) out[k] = x; }
  return Object.keys(out).length ? { ...out, capturedAt: capturedAt.toISOString() } : null;
}

/** The gclid, gbraid, wbraid, fbclid and li_fat_id in a URL (each capped at 512), or null when there are none. */
export function clickIdsFromUrl(url: string, capturedAt: Date): ClickIds | null {
  let p: URLSearchParams;
  try {
    p = new URL(String(url ?? '')).searchParams;
  } catch {
    return null;
  }
  const found: Record<string, string> = {};
  for (const k of CLICK_ID_KEYS) { const x = p.get(k); if (x) found[k] = x; }
  return clickIdsFrom(found, capturedAt);
}

function utmFrom(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, string> = {};
  for (const k of UTM_KEYS) { const x = cap((v as Record<string, unknown>)[k]); if (x) out[k] = x; }
  return Object.keys(out).length ? out : undefined;
}

/** A Touch with every value capped and empty parts left out; `at` defaults to `fallbackAt`. */
export function normalizeTouch(t: Partial<Touch> | null | undefined, fallbackAt: Date): Touch {
  const out: Touch = { at: isoOf(t?.at) ?? fallbackAt.toISOString() };
  const utm = utmFrom(t?.utm);
  if (utm) out.utm = utm;
  const referrer = cap(t?.referrer);
  if (referrer) out.referrer = referrer;
  const landingPath = cap(t?.landingPath);
  if (landingPath) out.landingPath = landingPath;
  const ids = t?.clickIds ? clickIdsFrom(t.clickIds, new Date(isoOf(t.clickIds.capturedAt) ?? out.at)) : null;
  if (ids) out.clickIds = ids;
  return out;
}

/** True when a touch carries UTM or click ids (only such a touch moves LatestTouch). */
export function isMeaningful(t: Touch): boolean {
  return !!(t.utm && Object.keys(t.utm).length) || !!(t.clickIds && CLICK_ID_KEYS.some((k) => t.clickIds![k]));
}

/** The Touch a WebSession carries (UTM, referrer, landing path, click ids), or null for a bot session. */
export function touchFromSession(session: Row): Touch | null {
  if (!session || pick(session, 'IsBot', 'is_bot') === true) return null;
  const at = isoOf(pick(session, 'StartedAt', 'started_at'));
  if (!at) return null;
  const ids = pick(session, 'ClickIds', 'click_ids') as ClickIds | null | undefined;
  return normalizeTouch({
    utm: pick(session, 'Utm', 'utm') as Record<string, string> | undefined, referrer: pick(session, 'Referrer', 'referrer') as string | undefined,
    landingPath: pick(session, 'LandingPath', 'landing_path') as string | undefined, clickIds: ids ?? undefined, at,
  }, new Date(at));
}

/** Sets Contact.FirstTouch if blank; replaces LatestTouch when the touch carries UTM or click ids. */
export async function applyTouch(ctx: Ctx, contactId: string, touch: Touch): Promise<void> {
  const t = normalizeTouch(touch, ctx.now);
  if (!t.utm && !t.referrer && !t.landingPath && !t.clickIds) return;
  const json = JSON.stringify(t);
  // Computed bookkeeping columns; a direct UPDATE so visitor-supplied touch data is never audited. LatestTouch never
  // moves back to an older touch.
  await ctx.db.execute(sql`update "contact" set "first_touch" = coalesce("first_touch", ${json}::jsonb)
    ${isMeaningful(t) ? sql`, "latest_touch" = case when "latest_touch" is null or coalesce("latest_touch"->>'at', '') collate "C" <= ${t.at}
      then ${json}::jsonb else "latest_touch" end` : sql``}
    where "id" = ${contactId}`);
}

/** On identify: fills a blank Contact.FirstTouch from the visitor's first non-bot session. Never touches LatestTouch. */
export async function fillFirstTouchFromVisitor(ctx: Ctx, contactId: string, visitorId: string): Promise<void> {
  const [s] = await rows<Row>(ctx.db, sql`select "is_bot", "utm", "referrer", "landing_path", "click_ids", "started_at" from "web_session"
    where "visitor_id" = ${visitorId} and not coalesce("is_bot", false) order by "started_at", "id" limit 1`);
  const t = s ? touchFromSession({ ...s, is_bot: false }) : null;
  if (!t) return;
  await ctx.db.execute(sql`update "contact" set "first_touch" = coalesce("first_touch", ${JSON.stringify(t)}::jsonb) where "id" = ${contactId}`);
}
