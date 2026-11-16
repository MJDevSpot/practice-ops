/** Touchpoints from every source, channel rules and visitor backfill (package 5.T). */
import { sql, type SQL } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { need, type Ctx } from '../platform/context';
import { register, schedule } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { get, query } from '../platform/records';
import type { AdPlatform, Channel, ClickIds } from './ads-types';
import { attributionSettingsRow } from './setup';

type Kind = 'AdClick' | 'UtmVisit' | 'EmailClick' | 'FormSubmit' | 'Booking' | 'TextReply' | 'KeyPageView';
type SourceType = 'WebSession' | 'WebEvent' | 'MessageEvent' | 'FormSubmission' | 'Booking' | 'Text';
type Utm = Record<string, string>;

/** Rows a source returns per run unless the caller says otherwise. */
const DEFAULT_LIMIT = 1000;
const MAX_LIMIT = 5000;
const CHUNK = 500;
const DAY = 86_400_000;
/**
 * A run re-reads each source from the newest touch it already holds, less this overlap, so rows that change late (a
 * double opt-in confirmed days later, a back-dated event) are still found. Rows already written are skipped by TouchKey.
 */
const OVERLAP_MS = 35 * DAY;
const VALUE_MAX = 512;
const DEFAULT_PREFIXES = ['/pricing', '/contact'];
const CLICK_ID_ORDER = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'li_fat_id'] as const;
const GOOGLE_IDS = ['gclid', 'gbraid', 'wbraid'] as const;

const SEARCH_SITES = ['google', 'bing', 'yahoo', 'duckduckgo', 'baidu', 'yandex', 'ecosia', 'brave', 'startpage', 'qwant', 'naver', 'seznam', 'msn', 'aol'];
const SOCIAL_SITES = ['facebook', 'instagram', 'linkedin', 'lnkd', 'twitter', 'youtube', 'tiktok', 'pinterest', 'reddit', 'snapchat', 'threads',
  'whatsapp', 'quora', 'tumblr', 'bluesky'];
/** Short utm_source spellings and hosts that are not a site label of their own. */
const SOCIAL_SOURCES = [...SOCIAL_SITES, 'fb', 'ig', 'x', 'li', 'tw', 'yt'];
const SOCIAL_HOSTS = ['t.co', 'x.com', 'fb.com', 'fb.me'];

const lower = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
const cap = (v: unknown) => (typeof v === 'string' ? v.slice(0, VALUE_MAX) : '');
/** The host of a referrer and its site label: `www.google.co.uk` and `google.com` both give `google`. */
function hostOf(raw: string | undefined): { host: string; site: string } | null {
  if (!raw) return null;
  let host = '';
  try {
    host = new URL(raw.includes('://') ? raw : `https://${raw}`).hostname.toLowerCase();
  } catch {
    return null;
  }
  const parts = host.split('.').filter(Boolean);
  if (!parts.length) return null;
  const second = parts.length >= 3 && parts[parts.length - 1]!.length === 2 && ['co', 'com', 'org', 'net', 'ac', 'gov'].includes(parts[parts.length - 2]!);
  return { host, site: parts.length === 1 ? parts[0]! : parts[parts.length - (second ? 3 : 2)]! };
}
const bare = (s: string) => s.replace(/\.(com|net|org)$/, '');
const isSearchSource = (s: string) => SEARCH_SITES.includes(bare(s));
const isSocialSource = (s: string) => SOCIAL_SOURCES.includes(bare(s)) || SOCIAL_HOSTS.includes(s);
const isPaidMedium = (m: string) => m === 'cpc' || m === 'ppc' || m.startsWith('paid');
const has = (ids: ClickIds | undefined, keys: readonly string[]) => !!ids && keys.some((k) => typeof (ids as unknown as Row)[k] === 'string' && (ids as unknown as Row)[k] !== '');

/**
 * The marketing channel of a touch (contract "Touchpoints and attribution"). Pure. Google click ids, or a paid medium
 * (`cpc`, `ppc`, `paid*`) with a search source, are PaidSearch; `fbclid`, `li_fat_id`, or a paid medium with a social
 * source, are PaidSocial; medium `email` or an email click is Email; a social source or referrer is OrganicSocial; a
 * search-engine referrer is OrganicSearch; any other referrer is Referral; a text reply is Text; everything else is Direct.
 */
export function channelOf(t: { utm?: Record<string, string>; referrer?: string; clickIds?: ClickIds; kind: string }): Channel {
  if (t.kind === 'TextReply' || t.kind === 'Text') return 'Text';
  const source = lower(t.utm?.utm_source);
  const medium = lower(t.utm?.utm_medium);
  const paid = isPaidMedium(medium);
  if (has(t.clickIds, GOOGLE_IDS) || (paid && isSearchSource(source))) return 'PaidSearch';
  if (has(t.clickIds, ['fbclid', 'li_fat_id']) || (paid && isSocialSource(source))) return 'PaidSocial';
  if (medium === 'email' || t.kind === 'EmailClick') return 'Email';
  const ref = hostOf(t.referrer);
  if ((source && isSocialSource(source)) || (ref && (SOCIAL_SITES.includes(ref.site) || SOCIAL_HOSTS.includes(ref.host)))) return 'OrganicSocial';
  if ((source && isSearchSource(source)) || (ref && SEARCH_SITES.includes(ref.site))) return 'OrganicSearch';
  if (ref) return 'Referral';
  return 'Direct';
}

interface Cand {
  contactId: string;
  kind: Kind;
  sourceType: SourceType;
  sourceId: string;
  at: string;
  utm: Utm | null;
  referrer: string | null;
  clickIds: ClickIds | null;
  channel?: Channel;
  /** Used when the touch has no matching utm_campaign and no mapped ad entity: the send's or form's campaign. */
  fallbackCampaignId?: string | null;
}
interface SessionInfo { at: number; utm: Utm | null; referrer: string | null; clickIds: ClickIds | null }

const iso = (v: unknown): string => new Date(v as string | Date).toISOString();
const key = (c: Cand) => `${c.sourceType}:${c.sourceId}`;
const ids = (list: string[]) => sql.join(list.map((i) => sql`${i}`), sql`, `);
const chunks = <T>(list: T[]): T[][] => Array.from({ length: Math.ceil(list.length / CHUNK) }, (_, i) => list.slice(i * CHUNK, (i + 1) * CHUNK));

function cleanUtm(v: unknown): Utm | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out: Utm = {};
  for (const [k, val] of Object.entries(v as Row)) if (typeof val === 'string' && val && k.startsWith('utm_')) out[k.slice(0, 64)] = cap(val);
  return Object.keys(out).length ? out : null;
}
function cleanClickIds(v: unknown): ClickIds | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const src = v as Row;
  const out: Row = {};
  for (const k of CLICK_ID_ORDER) if (typeof src[k] === 'string' && src[k]) out[k] = cap(src[k]);
  if (!Object.keys(out).length) return null;
  out.capturedAt = typeof src.capturedAt === 'string' ? src.capturedAt : '';
  return out as unknown as ClickIds;
}
const clickIdType = (c: ClickIds | null) => CLICK_ID_ORDER.find((k) => c && (c as unknown as Row)[k]) ?? null;
const platformOf = (type: string | null): AdPlatform | null =>
  type === 'gclid' || type === 'gbraid' || type === 'wbraid' ? 'Google' : type === 'fbclid' ? 'Meta' : type === 'li_fat_id' ? 'LinkedIn' : null;

async function keyPrefixes(ctx: Ctx): Promise<string[]> {
  let list: unknown;
  try {
    list = (await attributionSettingsRow(ctx)).KeyPagePrefixes;
  } catch {
    list = DEFAULT_PREFIXES;
  }
  return (Array.isArray(list) ? list : DEFAULT_PREFIXES).filter((p): p is string => typeof p === 'string' && p.startsWith('/')).map((p) => p.slice(0, 200));
}

/** Where a source resumes: its newest touch less the overlap (derived from the ledger, so there is no cursor to lose). */
async function resumeFrom(ctx: Ctx, sourceType: SourceType): Promise<string | null> {
  const [r] = await rows<{ m: string | Date | null }>(ctx.db, sql`select max("occurred_at") as "m" from "touchpoint" where "source_type" = ${sourceType}`);
  return r?.m ? new Date(new Date(r.m).getTime() - OVERLAP_MS).toISOString() : null;
}

interface Scope { from: string | null; limit: number; visitorId?: string; contactId?: string }
const noTouch = (prefix: string, id: SQL) => sql`not exists (select 1 from "touchpoint" "tp" where "tp"."touch_key" = ${prefix} || ${id})`;
const hasSignal = sql`(("s"."click_ids" is not null and "s"."click_ids" <> '{}'::jsonb) or ("s"."utm" is not null and "s"."utm" <> '{}'::jsonb))`;

async function sessionCands(ctx: Ctx, sc: Scope): Promise<Cand[]> {
  const found = await rows<Row>(ctx.db, sql`
    select "s"."session_id", "v"."contact_id", "s"."referrer", "s"."utm", "s"."click_ids",
      coalesce((select min("e"."occurred_at") from "web_event" "e" where "e"."session_id" = "s"."session_id" and not "e"."is_bot"), "s"."started_at") as "first_at"
    from "web_session" "s"
      join "visitor" "v" on "v"."visitor_id" = "s"."visitor_id"
      join "contact" "c" on "c"."id" = "v"."contact_id" and not "c"."is_deleted"
    where not "s"."is_bot" and ${hasSignal}
      ${sc.from ? sql`and "s"."last_at" > ${sc.from}` : sql``}
      ${sc.visitorId ? sql`and "s"."visitor_id" = ${sc.visitorId}` : sql``}
      and ${noTouch('WebSession:', sql`"s"."session_id"`)}
    order by "first_at", "s"."session_id" limit ${sc.limit}`);
  const out: Cand[] = [];
  for (const r of found) {
    const clickIds = cleanClickIds(r.click_ids);
    const utm = cleanUtm(r.utm);
    if (!clickIds && !utm) continue;
    out.push({
      contactId: sc.contactId ?? (r.contact_id as string), kind: clickIds ? 'AdClick' : 'UtmVisit', sourceType: 'WebSession', sourceId: r.session_id as string,
      at: iso(r.first_at), utm, referrer: r.referrer ? cap(r.referrer) : null, clickIds,
    });
  }
  return out;
}

async function keyPageCands(ctx: Ctx, sc: Scope, prefixes: string[]): Promise<Cand[]> {
  if (!prefixes.length) return [];
  const values = sql.join(prefixes.map((p) => sql`(${p})`), sql`, `);
  const found = await rows<Row>(ctx.db, sql`
    select * from (
      select distinct on ("e"."session_id", "kp"."prefix") "e"."id", "e"."occurred_at", "v"."contact_id", "s"."referrer", "s"."utm", "s"."click_ids"
      from "web_event" "e"
        join "web_session" "s" on "s"."session_id" = "e"."session_id"
        join "visitor" "v" on "v"."visitor_id" = "s"."visitor_id"
        join "contact" "c" on "c"."id" = "v"."contact_id" and not "c"."is_deleted"
        join (values ${values}) as "kp"("prefix") on left("e"."path", length("kp"."prefix")) = "kp"."prefix"
      where "e"."type" = 'PageView' and not "e"."is_bot" and not "s"."is_bot"
        ${sc.from ? sql`and "s"."last_at" > ${sc.from}` : sql``}
        ${sc.visitorId ? sql`and "s"."visitor_id" = ${sc.visitorId}` : sql``}
      order by "e"."session_id", "kp"."prefix", "e"."occurred_at", "e"."id"
    ) "x"
    where ${noTouch('WebEvent:', sql`"x"."id"`)}
    order by "x"."occurred_at", "x"."id" limit ${sc.limit}`);
  return found.map((r) => ({
    contactId: sc.contactId ?? (r.contact_id as string), kind: 'KeyPageView' as const, sourceType: 'WebEvent' as const, sourceId: r.id as string, at: iso(r.occurred_at),
    utm: cleanUtm(r.utm), referrer: r.referrer ? cap(r.referrer) : null, clickIds: cleanClickIds(r.click_ids),
  }));
}

async function emailClickCands(ctx: Ctx, sc: Scope): Promise<Cand[]> {
  const found = await rows<Row>(ctx.db, sql`
    select "m"."id", "m"."occurred_at", coalesce("m"."contact_id", "sd"."contact_id") as "contact_id",
      coalesce("b"."campaign_id", "sq"."campaign_id", "em"."campaign_id") as "campaign_id"
    from "message_event" "m"
      join "send" "sd" on "sd"."id" = "m"."send_id"
      left join "broadcast" "b" on "b"."id" = "sd"."broadcast_id"
      left join "enrollment" "en" on "en"."id" = "sd"."enrollment_id"
      left join "sequence" "sq" on "sq"."id" = "en"."sequence_id"
      left join "email" "em" on "em"."id" = "sd"."email_id"
      join "contact" "c" on "c"."id" = coalesce("m"."contact_id", "sd"."contact_id") and not "c"."is_deleted"
    where "m"."type" = 'Clicked' and not coalesce("m"."is_bot", false)
      ${sc.from ? sql`and "m"."occurred_at" > ${sc.from}` : sql``}
      and ${noTouch('MessageEvent:', sql`"m"."id"`)}
    order by "m"."occurred_at", "m"."id" limit ${sc.limit}`);
  return found.map((r) => ({
    contactId: r.contact_id as string, kind: 'EmailClick' as const, sourceType: 'MessageEvent' as const, sourceId: r.id as string, at: iso(r.occurred_at),
    utm: null, referrer: null, clickIds: null, fallbackCampaignId: (r.campaign_id as string | null) ?? null,
  }));
}

async function formCands(ctx: Ctx, sc: Scope): Promise<Cand[]> {
  const found = await rows<Row>(ctx.db, sql`
    select "f"."id", "f"."contact_id", "f"."visitor_id", "f"."utm", "f"."referrer", "f"."submitted_at", "fm"."campaign_id"
    from "form_submission" "f"
      left join "form" "fm" on "fm"."id" = "f"."form_id"
      join "contact" "c" on "c"."id" = "f"."contact_id" and not "c"."is_deleted"
    where "f"."status" in ('Accepted', 'Confirmed')
      ${sc.from ? sql`and "f"."submitted_at" > ${sc.from}` : sql``}
      and ${noTouch('FormSubmission:', sql`"f"."id"`)}
    order by "f"."submitted_at", "f"."id" limit ${sc.limit}`);
  const sessions = await sessionsBy(ctx, { visitorIds: [...new Set(found.map((r) => r.visitor_id as string | null).filter((v): v is string => !!v))] });
  return found.map((r) => {
    const at = iso(r.submitted_at);
    const s = r.visitor_id ? latestBefore(sessions.get(`v:${r.visitor_id}`), at) : null;
    const base = s ?? { utm: cleanUtm(r.utm), referrer: r.referrer ? cap(r.referrer) : null, clickIds: null };
    return {
      contactId: r.contact_id as string, kind: 'FormSubmit' as const, sourceType: 'FormSubmission' as const, sourceId: r.id as string, at,
      // The touch's own UTM is kept for campaign resolution even when the channel comes from the visitor's session.
      utm: cleanUtm(r.utm) ?? s?.utm ?? null, referrer: base.referrer, clickIds: base.clickIds,
      channel: channelOf({ utm: base.utm ?? undefined, referrer: base.referrer ?? undefined, clickIds: base.clickIds ?? undefined, kind: 'FormSubmit' }),
      fallbackCampaignId: (r.campaign_id as string | null) ?? null,
    };
  });
}

async function bookingCands(ctx: Ctx, sc: Scope): Promise<Cand[]> {
  const found = await rows<Row>(ctx.db, sql`
    select "b"."id", "b"."contact_id", "b"."created_date"
    from "booking" "b" join "contact" "c" on "c"."id" = "b"."contact_id" and not "c"."is_deleted"
    where "b"."status" = 'Confirmed'
      ${sc.from ? sql`and "b"."created_date" > ${sc.from}` : sql``}
      and ${noTouch('Booking:', sql`"b"."id"`)}
    order by "b"."created_date", "b"."id" limit ${sc.limit}`);
  const sessions = await sessionsBy(ctx, { contactIds: [...new Set(found.map((r) => r.contact_id as string))] });
  return found.map((r) => {
    const at = iso(r.created_date);
    const s = latestBefore(sessions.get(`c:${r.contact_id}`), at);
    return {
      contactId: r.contact_id as string, kind: 'Booking' as const, sourceType: 'Booking' as const, sourceId: r.id as string, at,
      utm: s?.utm ?? null, referrer: s?.referrer ?? null, clickIds: s?.clickIds ?? null,
      channel: channelOf({ utm: s?.utm ?? undefined, referrer: s?.referrer ?? undefined, clickIds: s?.clickIds ?? undefined, kind: 'Booking' }),
    };
  });
}

/**
 * Inbound texts (5.W) from a known contact that are not STOP/START/HELP keywords. The campaign is that of the Send the
 * text replied to, matched as Phase 4 marks a reply (the latest Sent text to the number at or before receipt): its
 * broadcast's, sequence's or template's. An Ambiguous match waits until a person links it (that clears Ambiguous).
 * The body is never read.
 */
async function textReplyCands(ctx: Ctx, sc: Scope): Promise<Cand[]> {
  const found = await rows<Row>(ctx.db, sql`
    select "i"."id", "i"."contact_id", "i"."received_at", "rs"."campaign_id"
    from "inbound_text" "i"
      join "contact" "c" on "c"."id" = "i"."contact_id" and not "c"."is_deleted"
      left join lateral (
        select coalesce("b"."campaign_id", "sq"."campaign_id", "tt"."campaign_id") as "campaign_id"
        from "send" "sd"
          left join "broadcast" "b" on "b"."id" = "sd"."broadcast_id"
          left join "enrollment" "en" on "en"."id" = "sd"."enrollment_id"
          left join "sequence" "sq" on "sq"."id" = "en"."sequence_id"
          left join "text_template" "tt" on "tt"."id" = "sd"."text_template_id"
        where "sd"."medium" = 'Text' and "sd"."to_phone" = "i"."from_phone" and "sd"."status" = 'Sent' and "sd"."sent_at" <= "i"."received_at"
        order by "sd"."sent_at" desc, "sd"."id" desc limit 1
      ) "rs" on true
    where "i"."keyword" = 'None' and not coalesce("i"."ambiguous", false)
      ${sc.from ? sql`and "i"."received_at" > ${sc.from}` : sql``}
      and ${noTouch('Text:', sql`"i"."id"`)}
    order by "i"."received_at", "i"."id" limit ${sc.limit}`);
  return found.map((r) => ({
    contactId: r.contact_id as string, kind: 'TextReply' as const, sourceType: 'Text' as const, sourceId: r.id as string, at: iso(r.received_at),
    utm: null, referrer: null, clickIds: null, fallbackCampaignId: (r.campaign_id as string | null) ?? null,
  }));
}

/** Human sessions of the given visitors (keyed `v:<visitorId>`) or of the visitors bound to the given contacts (`c:<contactId>`), oldest first. */
async function sessionsBy(ctx: Ctx, by: { visitorIds?: string[]; contactIds?: string[] }): Promise<Map<string, SessionInfo[]>> {
  const out = new Map<string, SessionInfo[]>();
  const push = (k: string, r: Row) => {
    const list = out.get(k) ?? [];
    list.push({ at: new Date(r.started_at as string).getTime(), utm: cleanUtm(r.utm), referrer: r.referrer ? cap(r.referrer) : null, clickIds: cleanClickIds(r.click_ids) });
    out.set(k, list);
  };
  for (const part of chunks(by.visitorIds ?? [])) {
    const found = await rows<Row>(ctx.db, sql`select "visitor_id", "started_at", "referrer", "utm", "click_ids" from "web_session"
      where "visitor_id" in (${ids(part)}) and not "is_bot" order by "started_at", "session_id"`);
    for (const r of found) push(`v:${r.visitor_id}`, r);
  }
  for (const part of chunks(by.contactIds ?? [])) {
    const found = await rows<Row>(ctx.db, sql`select "v"."contact_id", "s"."started_at", "s"."referrer", "s"."utm", "s"."click_ids"
      from "web_session" "s" join "visitor" "v" on "v"."visitor_id" = "s"."visitor_id"
      where "v"."contact_id" in (${ids(part)}) and not "s"."is_bot" order by "s"."started_at", "s"."session_id"`);
    for (const r of found) push(`c:${r.contact_id}`, r);
  }
  return out;
}
const latestBefore = (list: SessionInfo[] | undefined, at: string): SessionInfo | null => {
  const t = new Date(at).getTime();
  let best: SessionInfo | null = null;
  for (const s of list ?? []) if (s.at <= t) best = s;
  return best;
};

/** Campaign and ad entity per candidate: utm_campaign, then the AdClick's mapped ad entity, then the send's or form's campaign. */
async function resolveCampaigns(ctx: Ctx, cands: Cand[]): Promise<Map<Cand, { campaignId: string | null; adEntityId: string | null }>> {
  const byUtm = new Map<string, string>();
  const names = [...new Set(cands.map((c) => c.utm?.utm_campaign).filter((v): v is string => !!v))];
  for (const part of chunks(names)) {
    for (const r of await rows<{ id: string; utm_campaign: string }>(ctx.db,
      sql`select "id", "utm_campaign" from "campaign" where "utm_campaign" in (${ids(part)}) and not "is_deleted"`)) byUtm.set(r.utm_campaign, r.id);
  }
  const external = [...new Set(cands.filter((c) => c.kind === 'AdClick').flatMap((c) => [c.utm?.utm_id, c.utm?.utm_campaign]).filter((v): v is string => !!v))];
  const entities = new Map<string, { id: string; campaignId: string | null; platform: string; level: string }[]>();
  for (const part of chunks(external)) {
    for (const r of await rows<Row>(ctx.db, sql`select "e"."id", "e"."external_id", "e"."campaign_id", "e"."level", "a"."platform"
      from "ad_entity" "e" join "ad_account" "a" on "a"."id" = "e"."ad_account_id"
      where "e"."external_id" in (${ids(part)}) and not "e"."is_deleted" and not "a"."is_deleted"
      order by case "e"."level" when 'Campaign' then 0 else 1 end, "e"."id"`)) {
      const list = entities.get(r.external_id as string) ?? [];
      list.push({ id: r.id as string, campaignId: (r.campaign_id as string | null) ?? null, platform: r.platform as string, level: r.level as string });
      entities.set(r.external_id as string, list);
    }
  }
  const out = new Map<Cand, { campaignId: string | null; adEntityId: string | null }>();
  for (const c of cands) {
    let adEntityId: string | null = null;
    let mapped: string | null = null;
    if (c.kind === 'AdClick') {
      const platform = platformOf(clickIdType(c.clickIds));
      for (const ext of [c.utm?.utm_id, c.utm?.utm_campaign]) {
        const hit = ext ? entities.get(ext)?.find((e) => e.platform === platform) : undefined;
        if (hit) { adEntityId = hit.id; mapped = hit.campaignId; break; }
      }
    }
    const utmCampaign = c.utm?.utm_campaign ? byUtm.get(c.utm.utm_campaign) ?? null : null;
    out.set(c, { campaignId: utmCampaign ?? mapped ?? c.fallbackCampaignId ?? null, adEntityId });
  }
  return out;
}

/** Writes the candidates not yet held (idempotent on TouchKey, safe against a concurrent run). Returns the number inserted. */
async function insert(ctx: Ctx, cands: Cand[]): Promise<number> {
  const seen = new Set<string>();
  const unique = cands.filter((c) => !seen.has(key(c)) && !!seen.add(key(c)));
  if (!unique.length) return 0;
  let inserted = 0;
  for (const part of chunks(unique)) {
    const resolved = await resolveCampaigns(ctx, part);
    const data = part.map((c) => {
      const type = c.kind === 'AdClick' ? clickIdType(c.clickIds) : null;
      const r = resolved.get(c)!;
      return {
        ContactId: c.contactId, Kind: c.kind,
        Channel: c.channel ?? channelOf({ utm: c.utm ?? undefined, referrer: c.referrer ?? undefined, clickIds: c.clickIds ?? undefined, kind: c.kind }),
        CampaignId: r.campaignId, AdEntityId: r.adEntityId, Platform: platformOf(type), Utm: c.utm, ClickIdType: type,
        SourceType: c.sourceType, SourceId: c.sourceId, OccurredAt: c.at, TouchKey: key(c),
      };
    });
    inserted += (await ledger.upsert(ctx, 'Touchpoint', data, ['TouchKey'])).length;
  }
  return inserted;
}

/**
 * Inserts touchpoints from each source past its resume point; idempotent on TouchKey. The resume point of a source is
 * derived from the newest OccurredAt already stored for its SourceType (less a 35-day overlap), so there is no cursor
 * row to lose or repair. `limit` caps rows per source per run (default 1,000, at most 5,000).
 */
export async function collectTouchpoints(ctx: Ctx, opts?: { now?: Date; limit?: number }): Promise<{ inserted: number }> {
  need(ctx, 'marketing.edit', 'collect touchpoints');
  const run: Ctx = opts?.now ? { ...ctx, now: opts.now } : ctx;
  const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const prefixes = await keyPrefixes(run);
  const scope = async (t: SourceType): Promise<Scope> => ({ from: await resumeFrom(run, t), limit });
  let inserted = 0;
  inserted += await insert(run, await sessionCands(run, await scope('WebSession')));
  inserted += await insert(run, await keyPageCands(run, await scope('WebEvent'), prefixes));
  inserted += await insert(run, await emailClickCands(run, await scope('MessageEvent')));
  inserted += await insert(run, await formCands(run, await scope('FormSubmission')));
  inserted += await insert(run, await bookingCands(run, await scope('Booking')));
  inserted += await insert(run, await textReplyCands(run, await scope('Text')));
  return { inserted };
}

/** On identify: the visitor's earlier sessions and key-page views become the contact's touchpoints. Returns the number inserted. */
export async function touchpointsForVisitor(ctx: Ctx, visitorId: string, contactId: string): Promise<number> {
  const prefixes = await keyPrefixes(ctx);
  const sc: Scope = { from: null, limit: MAX_LIMIT, visitorId, contactId };
  // Both sources read the visitor's own rows; the contact is the caller's, so a just-bound visitor and a merged one behave alike.
  const found = [...(await sessionCands(ctx, sc)), ...(await keyPageCands(ctx, sc, prefixes))];
  return insert(ctx, found);
}

/** A contact's touchpoints, oldest first (ties by TouchKey). Refuses a contact the caller cannot see. */
export async function contactTouchpoints(ctx: Ctx, contactId: string): Promise<Row[]> {
  await get(ctx, 'Contact', contactId);
  const out: Row[] = [];
  let cursor: string | undefined;
  do {
    const page = await query(ctx, 'Touchpoint', {
      where: [{ field: 'ContactId', op: 'eq', value: contactId }],
      orderBy: [{ field: 'OccurredAt', dir: 'asc' }, { field: 'TouchKey', dir: 'asc' }], limit: 500, cursor,
    });
    out.push(...page.records);
    cursor = page.nextCursor ?? undefined;
  } while (cursor && out.length < 5000);
  return out;
}

register('attr.touch', async (ctx) => { await collectTouchpoints(ctx); });
schedule('attr.touch', 5, 'attr.touch');
