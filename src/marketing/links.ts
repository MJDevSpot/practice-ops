/** Tracked links and file downloads on the links host (package 3.5). */
import { randomInt, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { need, type Ctx } from '../platform/context';
import { invalid, notFound } from '../platform/errors';
import { systemCtx } from '../platform/jobs';
import { OBJECTS } from '../platform/objects';
import { create, get } from '../platform/records';
import { utmFor } from './campaigns';
import { cleanUrl, isBotAgent } from './tracking';
import { linksBase } from './tokens';
import { recordWebEvent } from './web-events';

/** No 0, O, 1, l, I: a code read aloud or typed from print cannot be mistaken. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789]{8}$/;
const VISITOR_RE = /^[A-Za-z0-9_-]{22}$/;
const DEDUPE_MS = 2000;
const UTM_KEY = /^utm_[a-z0-9_]{1,40}$/;
const table = () => OBJECTS.TrackedLink!.table;

const newCode = () => Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

function httpsTarget(raw: string | undefined): string {
  let u: URL;
  try {
    u = new URL((raw ?? '').trim());
  } catch {
    throw invalid('A link needs a target address.', 'Give a full address that starts with https://.');
  }
  if (u.protocol !== 'https:') throw invalid('A tracked link can only point to an https address.', 'Give a full address that starts with https://.');
  return u.toString();
}

function cleanUtm(utm: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(utm ?? {})) {
    if (UTM_KEY.test(k) && typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, 200);
  }
  return out;
}

/** Creates a tracked link (marketing.edit) with a fresh 8-character code. */
export async function createTrackedLink(ctx: Ctx, input: { name: string; kind: 'Link' | 'File'; targetUrl?: string; assetId?: string; campaignId?: string; utm?: Record<string, string> }): Promise<Row> {
  need(ctx, 'marketing.edit', 'create tracked links');
  const name = (input.name ?? '').trim();
  if (!name) throw invalid('A tracked link needs a name.', 'Name it for the page or file it leads to.');
  if (input.kind !== 'Link' && input.kind !== 'File') throw invalid('A tracked link is a Link or a File.');
  let targetUrl: string | null = null;
  let assetId: string | null = null;
  if (input.kind === 'Link') {
    targetUrl = httpsTarget(input.targetUrl);
  } else {
    if (!input.assetId) throw invalid('A File link needs a file from the asset library.', 'Pick the asset to serve.');
    assetId = (await get(ctx, 'MarketingAsset', input.assetId)).Id as string;
  }
  let utm = cleanUtm(input.utm);
  if (input.campaignId) {
    const campaign = await get(ctx, 'Campaign', input.campaignId);
    utm = { ...(input.kind === 'Link' ? utmFor(campaign, { kind: 'link', name }) : {}), ...utm };
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const Code = newCode();
    const [dup] = await rows(ctx.db, sql`select 1 from ${sql.raw(`"${table()}"`)} where "code" = ${Code} limit 1`);
    if (dup) continue;
    return create(ctx, 'TrackedLink', {
      Name: name, Code, Kind: input.kind, TargetUrl: targetUrl, AssetId: assetId, CampaignId: input.campaignId ?? null,
      Utm: Object.keys(utm).length ? utm : null,
    }, { system: true });
  }
  throw new Error('Could not find a free link code.');
}

/** /p/l/<code>: target from the stored row only (no open redirect); appends UTM; records LinkClick or Download with
 *  the fo_vid cookie when present; bots recorded and flagged; unknown code 404. */
export async function followLink(db: Db, code: string, req: { cookieVisitorId?: string; userAgent: string; ip: string; now?: Date }): Promise<{ location: string }> {
  if (!CODE_RE.test(code ?? '')) throw notFound('tracked link', String(code ?? '').slice(0, 20));
  const now = req.now ?? new Date();
  const [link] = await rows<{ id: string; kind: string; target_url: string | null; asset_id: string | null; utm: Record<string, unknown> | null }>(db,
    sql`select "id", "kind", "target_url", "asset_id", "utm" from ${sql.raw(`"${table()}"`)} where "code" = ${code} and not "is_deleted" limit 1`);
  if (!link) throw notFound('tracked link', String(code ?? '').slice(0, 20));
  const ctx = await systemCtx(db, now);

  // The destination is built from the stored row alone; nothing on the incoming request reaches it.
  let location: string;
  if (link.kind === 'File') {
    const [a] = link.asset_id ? await rows(db, sql`select 1 from "marketing_asset" where "id" = ${link.asset_id} and not "is_deleted"`) : [];
    if (!a) throw notFound('file', String(link.asset_id));
    location = `${await linksBase(ctx)}/p/mkt/a/${link.asset_id}`;
  } else {
    let u: URL;
    try {
      u = new URL(link.target_url ?? '');
    } catch {
      throw notFound('tracked link', code);
    }
    if (u.protocol !== 'https:') throw notFound('tracked link', code);
    for (const [k, v] of Object.entries(link.utm ?? {})) {
      if (UTM_KEY.test(k) && typeof v === 'string' && v && !u.searchParams.has(k)) u.searchParams.set(k, v);
    }
    location = u.toString();
  }

  const isBot = isBotAgent(req.userAgent);
  const visitorId = req.cookieVisitorId && VISITOR_RE.test(req.cookieVisitorId) ? req.cookieVisitorId : null;
  if (visitorId && !isBot) {
    const [recent] = await rows(db, sql`select 1 from "web_event" where "visitor_id" = ${visitorId} and "properties"->>'linkId' = ${link.id}
      and "occurred_at" > ${new Date(now.getTime() - DEDUPE_MS).toISOString()}::timestamptz
      and "occurred_at" < ${new Date(now.getTime() + DEDUPE_MS).toISOString()}::timestamptz limit 1`);
    if (recent) return { location };
  }
  const { inserted } = await recordWebEvent(ctx, {
    VisitorId: visitorId, Type: link.kind === 'File' ? 'Download' : 'LinkClick', Name: code, Url: cleanUrl(location) || null,
    Properties: { linkId: link.id }, IsBot: isBot, Source: 'Link', EventKey: `lnk:${randomUUID()}`,
    OccurredAt: now.toISOString(), ReceivedAt: now.toISOString(),
  });
  if (inserted && !isBot) {
    // Bookkeeping counter: a computed column, so a plain UPDATE without an audit event.
    await db.execute(sql`update ${sql.raw(`"${table()}"`)} set "clicks" = coalesce("clicks", 0) + 1 where "id" = ${link.id}`);
  }
  return { location };
}
