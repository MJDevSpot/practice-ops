/** Identity stitching: visitors to contacts, click tokens, a contact's web activity (package 3.3). */
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { registerTimelineSource, type TimelineItem } from '../crm/timeline';
import { has, need, withTx, type Ctx } from '../platform/context';
import { notFound } from '../platform/errors';
import { systemCtx } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { OBJECTS } from '../platform/objects';
import * as rec from '../platform/records';
import { signToken, verifyToken } from '../public/tokens';
import { trackingSettingsRow } from './setup';

const CT_PURPOSE = 'p3.ct';
const CT_TTL = 30 * 86_400;
const ISO = (c: string) => `to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** Binds an anonymous visitor to a contact. First binding wins: a visitor bound to another contact is not moved
 *  (returns conflict). Sets Contact.FirstSeenAt and FirstTouch from the visitor when blank. Emits nothing itself. */
export async function identify(ctx: Ctx, input: { visitorId: string; contactId: string; by: 'Form' | 'EmailClick' | 'Booking' | 'Api'; at: Date }): Promise<{ bound: boolean; conflict?: string }> {
  const at = input.at.toISOString();
  return withTx(ctx, async (tx) => {
    const [c] = await rows(tx.db, sql`select 1 from "contact" where "id" = ${input.contactId} and not "is_deleted"`);
    if (!c) throw notFound('Contact', input.contactId);
    await ledger.upsert(tx, 'Visitor', [{ VisitorId: input.visitorId, FirstSeenAt: at }], ['VisitorId']);
    const [v] = await rows<{ id: string; contact_id: string | null; first_seen_at: string | Date; first_touch: unknown }>(tx.db,
      sql`select "id", "contact_id", "first_seen_at", "first_touch" from "visitor" where "visitor_id" = ${input.visitorId} for update`);
    if (v!.contact_id && v!.contact_id !== input.contactId) return { bound: false, conflict: v!.contact_id };
    if (!v!.contact_id) await ledger.update(tx, 'Visitor', [v!.id], { ContactId: input.contactId, IdentifiedAt: at, IdentifiedBy: input.by });
    await (await import('./clicks')).fillFirstTouchFromVisitor(tx, input.contactId, input.visitorId); // P5 5.K: first non-bot session fills a blank FirstTouch
    // Computed bookkeeping columns, set once; a direct UPDATE so visitor-supplied touch data is never audited.
    const seen = new Date(v!.first_seen_at).toISOString();
    await tx.db.execute(sql`update "contact" set "first_seen_at" = coalesce("first_seen_at", ${seen}::timestamptz),
      "first_touch" = coalesce("first_touch", ${v!.first_touch == null ? null : JSON.stringify(v!.first_touch)}::jsonb)
      where "id" = ${input.contactId}`);
    return { bound: true };
  });
}

/** The `fo_ct` value added by the email click route; valid 30 days. */
export function contactLinkToken(sendId: string): string {
  return signToken(CT_PURPOSE, { s: sendId }, CT_TTL);
}

/** Binds the visitor to the send's contact when the token verifies; a tampered or expired token binds nothing. */
export async function identifyFromLinkToken(db: Db, input: { visitorId: string; token: string; now?: Date }): Promise<{ bound: boolean }> {
  const now = input.now ?? new Date();
  let sendId: unknown;
  try {
    sendId = verifyToken(CT_PURPOSE, input.token, now).s;
  } catch {
    return { bound: false };
  }
  if (typeof sendId !== 'string' || !sendId) return { bound: false };
  const [s] = await rows<{ contact_id: string | null }>(db, sql`select "contact_id" from "send" where "id" = ${sendId}`);
  if (!s?.contact_id) return { bound: false };
  const ctx = await systemCtx(db, now);
  try {
    const r = await identify(ctx, { visitorId: input.visitorId, contactId: s.contact_id, by: 'EmailClick', at: now });
    return { bound: r.bound };
  } catch {
    return { bound: false };
  }
}

/**
 * The click route's addition: appends fo_ct for the send's contact to `url` when tracking is on and the target host is
 * in AllowedHosts (the token never leaves for other sites). Keeps the fragment last. Returns `url` unchanged otherwise.
 */
export async function withContactLinkToken(db: Db, url: string, sendId: string): Promise<string> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const s = await trackingSettingsRow(await systemCtx(db));
  const hosts = Array.isArray(s.AllowedHosts) ? s.AllowedHosts.map((h: unknown) => String(h).toLowerCase()) : [];
  if (!s.Enabled || !hosts.includes(u.hostname.toLowerCase())) return url;
  const [send] = await rows<{ contact_id: string | null }>(db, sql`select "contact_id" from "send" where "id" = ${sendId}`);
  if (!send?.contact_id) return url;
  u.searchParams.delete('fo_ct');
  u.searchParams.append('fo_ct', contactLinkToken(sendId));
  return u.toString();
}

const WEB_COLS = sql.raw(`e."id" as "Id", e."visitor_id" as "VisitorId", e."contact_id" as "ContactId", e."session_id" as "SessionId",
  e."type" as "Type", e."name" as "Name", e."url" as "Url", e."path" as "Path", e."referrer" as "Referrer", e."utm" as "Utm",
  e."properties" as "Properties", coalesce(e."is_bot", false) as "IsBot", e."source" as "Source", ${ISO('e."occurred_at"')} as "OccurredAt"`);
// `= any(array(...))`, not `in (select ...)`: the planner then ORs the contact and visitor index scans instead of scanning web_event.
const ofContact = (contactId: string) => sql`(e."contact_id" = ${contactId} or e."visitor_id" = any(array(select "visitor_id" from "visitor" where "contact_id" = ${contactId})))`;

/** The contact's visitors' events, newest first, bots excluded. `before` is the Id of the last event on the previous page. */
export async function webActivity(ctx: Ctx, contactId: string, opts?: { limit?: number; before?: string }): Promise<Row[]> {
  need(ctx, 'marketing.view', 'view website activity');
  await rec.get(ctx, 'Contact', contactId);
  const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? 50), 1), 200);
  let cursor = sql``;
  if (opts?.before) {
    const [b] = await rows<{ at: string }>(ctx.db, sql`select ${sql.raw(ISO('"occurred_at"'))} as "at" from "web_event" where "id" = ${opts.before}`);
    if (b) cursor = sql`and (e."occurred_at", e."id" collate "C") < (${b.at}::timestamptz, ${opts.before})`;
  }
  return rows<Row>(ctx.db, sql`select ${WEB_COLS} from "web_event" e where ${ofContact(contactId)} and not coalesce(e."is_bot", false) ${cursor}
    order by e."occurred_at" desc, e."id" collate "C" desc limit ${limit}`);
}

/** Timeline source `web`: a contact's page views grouped per session (bots excluded). */
registerTimelineSource('web', async (ctx, input): Promise<TimelineItem[]> => {
  if (!has(ctx, 'marketing.view')) return [];
  const co = OBJECTS.Contact!;
  if (!rec.canRead(ctx, co)) return [];
  const scope = [sql`not "is_deleted"`, ...rec.rowScope(ctx, co)];
  const who = input.type === 'Contact' ? sql`"id" = ${input.id}`
    : input.type === 'Account' ? sql`"account_id" = ${input.id}`
    : sql`"id" = (select "primary_contact_id" from "deal" where "id" = ${input.id} and not "is_deleted")`;
  const contacts = sql`select "id" from "contact" where ${sql.join([...scope, who], sql` and `)}`;
  const at = ISO('max(e."occurred_at")');
  const cur = input.before;
  const found = await rows<Row>(ctx.db, sql`select e."session_id" as "SessionId", min(e."visitor_id") as "VisitorId",
      ${sql.raw(ISO('min(e."occurred_at")'))} as "StartedAt", ${sql.raw(at)} as "at", count(*)::int as "PageViews",
      (array_agg(e."path" order by e."occurred_at", e."id"))[1:20] as "Paths"
    from "web_event" e
    where e."type" = 'PageView' and e."session_id" is not null and not coalesce(e."is_bot", false)
      and (e."contact_id" = any(array(${contacts})) or e."visitor_id" = any(array(select "visitor_id" from "visitor" where "contact_id" = any(array(${contacts})))))
    group by e."session_id"
    ${cur ? sql`having (${sql.raw(at)}, e."session_id" collate "C") < (${cur.at}, ${cur.id})` : sql``}
    order by "at" desc, e."session_id" collate "C" desc limit ${input.limit}`);
  return found.map((r) => {
    const { at: when, ...rest } = r;
    return { kind: 'web-session', id: String(r.SessionId), at: String(when), record: { ...rest, LastAt: when } };
  });
});
