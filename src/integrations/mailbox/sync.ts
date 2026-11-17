/**
 * One budgeted mailbox sync run (package 1.5). Privacy (amendment A): an item is stored only when a participant other
 * than the owner equals a live Contact's Email outside ExcludedDomains, and never from an excluded thread. Stored:
 * subject, from, participants, date, snippet; the text/plain body only with StoreBodies. Idempotent on
 * (MailboxConnectionId, ExternalId); a live Activity with the same ExternalMessageId from any mailbox wins (amendment C).
 * Third-party content is data: it is stored as text and never interpreted. It never reaches the audit log: the
 * Activity's auditOmit drops it, and links are named by target Id only.
 */
import { sql } from 'drizzle-orm';
import { linkActivity } from '../../crm/activity';
import type { ActivityTarget } from '../../crm/objects';
import { rows, type Row } from '../../db/client';
import { need, withTx, type Ctx } from '../../platform/context';
import { notFound, OpsError } from '../../platform/errors';
import { OBJECTS } from '../../platform/objects';
import { create, loadRaw, update } from '../../platform/records';
import { configured, kindOf, openTokens, provider, sealTokens } from './config';
import { ProviderAuthError } from './errors';
import { addresses } from './google';
import type { CalendarEvent, MailboxProvider, MailMessage, Page, Tokens } from './index';

const WINDOW_MS = 90 * 24 * 60 * 60_000;
const SKEW_MS = 60_000;
const SNIPPET_MAX = 300;
const BODY_MAX_BYTES = 100 * 1024;
/** The registry's LongText limit (records.ts); a body is cut to whichever is smaller. */
const BODY_MAX_CHARS = 20_000;
const TEXT_MAX = 500;
/** Wall-clock budget of one run; the cron tick allows 60 s. Checked only between pages. */
export const RUN_BUDGET_MS = 12_000;
/** Items handled per run (checked between pages, so a run may finish its last page past it). */
export const RUN_MAX_ITEMS = 200;
const SKIP_LABELS = new Set(['SPAM', 'TRASH', 'DRAFT', 'CHAT']);

export interface SyncResult { stored: number; skipped: number; more: boolean }
export interface SyncOpts { now?: Date; maxItems?: number; budgetMs?: number; /** Milliseconds clock for the budget (tests). */ clock?: () => number }
/** The provider's page cursor. There is no in-page offset: a fetched page is always handled in full. */
interface Cursor { p: string | null }
interface Match { id: string; accountId: string | null }

/** Reads a saved cursor; an in-page offset left by an older version is ignored (the page is handled again, idempotently). */
const readCursor = (v: unknown): Cursor | null => {
  if (typeof v !== 'string' || !v) return null;
  try {
    const c = JSON.parse(v) as Cursor;
    return c && typeof c === 'object' && 'p' in c ? { p: typeof c.p === 'string' ? c.p : null } : null;
  } catch {
    return null;
  }
};
const clip = (s: string | undefined | null, n = TEXT_MAX): string | null => (s ? s.trim().slice(0, n) || null : null);
const domainOf = (a: string) => a.slice(a.lastIndexOf('@') + 1);
const isEmail = (a: string | undefined): a is string => !!a && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a);
const entities = (s: string) => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const instant = (v: unknown): string | null => {
  if (v == null || v === '') return null;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : String(v);
};
const sameList = (a: unknown, b: string[]) => Array.isArray(a) && JSON.stringify([...a].map(String).sort()) === JSON.stringify([...b].sort());

function capBody(s: string): string {
  let out = s.slice(0, BODY_MAX_CHARS);
  if (Buffer.byteLength(out, 'utf8') > BODY_MAX_BYTES) out = Buffer.from(out, 'utf8').subarray(0, BODY_MAX_BYTES).toString('utf8').replace(/�+$/, '');
  return out;
}

/** P8.5: at most this many characters of reply message ids are kept on an activity. */
export const REPLY_REFS_MAX = 1000;
/**
 * The message ids an inbound email answers, for journey reply matching: In-Reply-To first, then References newest first,
 * each `<id>` once, space-separated. An id that no longer fits under REPLY_REFS_MAX is skipped (so the oldest go first; a
 * first id over the cap is cut); never refused.
 * Header text is third-party data: only `<...>` tokens without spaces survive.
 */
export function replyRefs(inReplyTo?: string, references?: string): string | null {
  const ids = (v?: string) => (typeof v === 'string' ? v.slice(0, 64_000).match(/<[^<>\s]+>/g) ?? [] : []);
  const all = [...new Set([...ids(inReplyTo), ...ids(references).reverse()])];
  let out = '';
  for (const id of all) {
    const next = out ? `${out} ${id}` : id;
    if (next.length > REPLY_REFS_MAX) { if (!out) out = id.slice(0, REPLY_REFS_MAX); continue; }
    out = next;
  }
  return out || null;
}

/** Live contacts whose Email equals one of these lower-cased addresses. */
async function matchContacts(ctx: Ctx, addrs: string[]): Promise<Match[]> {
  if (!addrs.length) return [];
  const found = await rows<{ id: string; account_id: string | null }>(ctx.db, sql`
    select "id", "account_id" from "contact" where not "is_deleted" and lower("email") in (${sql.join(addrs.map((a) => sql`${a}`), sql`, `)})`);
  return found.map((r) => ({ id: r.id, accountId: r.account_id }));
}

/**
 * Links an activity to the matched contacts, their accounts and open deals where a contact is primary or a DealContact.
 * Only records found by the match query are linked, through linkActivity's system path (no target read check and no
 * activity write check: sync runs for users with crm.connectMailbox, who may lack crm.manage).
 */
async function linkMatched(ctx: Ctx, activityId: string, matches: Match[]): Promise<void> {
  const contactIds = matches.map((m) => m.id);
  const accountIds = [...new Set(matches.map((m) => m.accountId).filter((a): a is string => !!a))];
  const list = sql.join(contactIds.map((c) => sql`${c}`), sql`, `);
  const deals = await rows<{ id: string }>(ctx.db, sql`
    select "id" from "deal" where not "is_deleted" and coalesce("status", 'Open') = 'Open'
      and ("primary_contact_id" in (${list}) or "id" in (select "deal_id" from "deal_contact" where not "is_deleted" and "contact_id" in (${list})))
    order by "id"`);
  const links: { type: ActivityTarget; id: string }[] = [
    ...contactIds.map((id) => ({ type: 'Contact' as const, id })),
    ...accountIds.map((id) => ({ type: 'Account' as const, id })),
    ...deals.map((d) => ({ type: 'Deal' as const, id: d.id })),
  ];
  await linkActivity(ctx, { activity: activityId, links }, { system: true });
}

const exists = async (ctx: Ctx, connId: string, externalId: string, messageId: string | null): Promise<boolean> => {
  const [hit] = await rows(ctx.db, sql`
    select 1 from "activity" where not "is_deleted" and (("mailbox_connection_id" = ${connId} and "external_id" = ${externalId})
      ${messageId ? sql`or "external_message_id" = ${messageId}` : sql``}) limit 1`);
  return !!hit;
};

/** Inserts the activity and its links unless an equal one exists. Serialised per ExternalMessageId by an advisory lock. */
async function store(ctx: Ctx, connId: string, values: Row, matches: Match[]): Promise<boolean> {
  return withTx(ctx, async (tx) => {
    const messageId = (values.ExternalMessageId as string | null) ?? null;
    // The ExternalMessageId index is not unique: two mailboxes syncing the same message at once must not both insert.
    if (messageId) await tx.db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${messageId}, 0))`);
    if (await exists(tx, connId, values.ExternalId as string, messageId)) return false;
    const act = await create(tx, 'Activity', values, { system: true });
    await linkMatched(tx, act.Id as string, matches);
    return true;
  });
}

/** Runs one sync for a connection the caller owns. See syncConnection in index.ts. */
export async function runSync(ctx: Ctx, connectionId: string, opts: SyncOpts = {}): Promise<SyncResult> {
  need(ctx, 'crm.connectMailbox', 'sync a mailbox');
  const conn = await loadRaw(ctx, OBJECTS.MailboxConnection!, connectionId);
  if (!conn) throw notFound('mailbox', connectionId);
  const result: SyncResult = { stored: 0, skipped: 0, more: false };
  const kind = kindOf(conn.Provider);
  const label = kind === 'Microsoft' ? 'Microsoft' : 'Google';
  if (!configured(process.env, kind)) throw new OpsError('UNAVAILABLE', 'Mailbox sync is not configured.', `Ask the owner to set the ${label} OAuth settings.`);
  if (conn.Status !== 'Connected' || !conn.TokenCiphertext) return result;

  const now = opts.now ?? ctx.now;
  const maxItems = opts.maxItems ?? RUN_MAX_ITEMS;
  const clock = opts.clock ?? Date.now;
  const deadline = clock() + (opts.budgetMs ?? RUN_BUDGET_MS);
  // Each connection syncs through its own provider (P8.1): Gmail, or Microsoft Graph delta on the inbox.
  const p: MailboxProvider = provider(kind);
  const NEEDS_ATTENTION = `${label} no longer accepts the saved sign-in. Reconnect the mailbox in Settings.`;
  const save = (values: Row) => update(ctx, 'MailboxConnection', connectionId, values, { system: true });
  const attention = () => save({ Status: 'Needs attention', LastError: NEEDS_ATTENTION });

  let tokens: Tokens = openTokens(conn.TokenCiphertext as string);
  if (Date.parse(tokens.expiresAt) - SKEW_MS <= now.getTime()) {
    try {
      tokens = await p.refresh(tokens);
    } catch (e) {
      if (e instanceof ProviderAuthError) { await attention(); return result; }
      await save({ LastError: e instanceof OpsError ? e.message : `Refreshing the ${label} sign-in failed.` });
      return result;
    }
    await save({ TokenCiphertext: sealTokens(tokens), TokenExpiresAt: tokens.expiresAt });
  }

  const owner = String(conn.EmailAddress ?? '').toLowerCase();
  const excludedDomains = new Set((Array.isArray(conn.ExcludedDomains) ? conn.ExcludedDomains : []).map((d) => String(d).toLowerCase()));
  const excludedThreads = new Set((Array.isArray(conn.ExcludedThreadIds) ? conn.ExcludedThreadIds : []).map(String));
  const allowed = (a: string) => {
    const d = domainOf(a);
    return ![...excludedDomains].some((x) => d === x || d.endsWith(`.${x}`));
  };
  const since = new Date(now.getTime() - WINDOW_MS);
  let used = 0;
  const spent = () => used >= maxItems || clock() >= deadline;

  /** The contacts that make an item storable, or none. */
  const matchFor = async (participants: string[]) => matchContacts(ctx, [...new Set(participants)].filter((a) => a !== owner && allowed(a)));

  const onMessage = async (m: MailMessage): Promise<boolean> => {
    if (m.isChat || m.labels.some((l) => SKIP_LABELS.has(l.toUpperCase())) || excludedThreads.has(m.threadId)) return false;
    const from = addresses(m.from)[0];
    const participants = [...new Set([...(from ? [from] : []), ...m.to.map((a) => a.toLowerCase()), ...m.cc.map((a) => a.toLowerCase())])];
    const matches = await matchFor(participants);
    if (!matches.length) return false;
    const messageId = clip(m.messageId);
    if (await exists(ctx, connectionId, m.id, messageId)) return false;
    let body: string | null = null;
    if (conn.StoreBodies === true) {
      const raw = await p.getBody(tokens, m.id);
      body = raw ? capBody(raw) : null;
    }
    return store(ctx, connectionId, {
      Type: 'Email', Name: clip(m.subject) ?? '(no subject)', Status: 'Completed', StartAt: m.date, CompletedAt: m.date,
      Direction: from === owner ? 'Outbound' : 'Inbound', Snippet: clip(entities(m.snippet), SNIPPET_MAX), Body: body,
      FromAddress: isEmail(from) ? from : null, Participants: participants, MailboxConnectionId: connectionId, ExternalId: m.id,
      ExternalThreadId: clip(m.threadId), ExternalMessageId: messageId, InReplyTo: replyRefs(m.inReplyTo, m.references), Source: 'Mailbox', OwnerId: conn.UserId,
    }, matches);
  };

  const eventParticipants = (e: CalendarEvent) => [...new Set([...(e.organizer ? [e.organizer.toLowerCase()] : []), ...e.attendees.map((a) => a.toLowerCase())])];
  const ended = (end: string) => { const t = Date.parse(end); return Number.isFinite(t) && t <= now.getTime(); };

  /**
   * An event this connection already stored: cancelled → Status Cancelled; otherwise title, start, end and participants
   * follow the calendar. Content is left alone when the event has turned private or its owner made the activity private.
   */
  const refreshEvent = async (id: string, e: CalendarEvent): Promise<boolean> => {
    const prev = await loadRaw(ctx, OBJECTS.Activity!, id, { unscoped: true });
    if (!prev) return false;
    if (e.status === 'cancelled') {
      if (prev.Status === 'Cancelled') return false;
      await update(ctx, 'Activity', id, { Status: 'Cancelled' }, { system: true });
      return true;
    }
    const values: Row = {};
    if (instant(prev.StartAt) !== instant(e.start)) values.StartAt = e.start || null;
    if (instant(prev.EndAt) !== instant(e.end)) values.EndAt = e.end || null;
    const hidden = e.visibility === 'private' || e.visibility === 'confidential';
    const madePrivate = prev.Name === 'Private' && prev.Participants == null; // markPrivate
    const participants = eventParticipants(e);
    if (!hidden && !madePrivate) {
      const name = clip(e.summary) ?? '(no title)';
      if (prev.Name !== name) values.Name = name;
      if (!sameList(prev.Participants, participants)) values.Participants = participants;
    }
    if (prev.Status === 'Cancelled') values.Status = ended(e.end) ? 'Completed' : 'Open'; // reinstated
    if (!Object.keys(values).length) return false;
    await update(ctx, 'Activity', id, values, { system: true });
    if (values.Participants) {
      const matches = await matchFor(participants);
      if (matches.length) await linkMatched(ctx, id, matches);
    }
    return true;
  };

  const onEvent = async (e: CalendarEvent): Promise<boolean> => {
    const externalId = `cal:${e.id}`;
    const [mine] = await rows<{ id: string }>(ctx.db, sql`
      select "id" from "activity" where not "is_deleted" and "mailbox_connection_id" = ${connectionId} and "external_id" = ${externalId} limit 1`);
    if (mine) return refreshEvent(mine.id, e);
    if (e.status === 'cancelled' || e.visibility === 'private' || e.visibility === 'confidential') return false;
    const participants = eventParticipants(e);
    const matches = await matchFor(participants);
    if (!matches.length) return false;
    const messageId = clip(e.iCalUID);
    if (await exists(ctx, connectionId, externalId, messageId)) return false;
    return store(ctx, connectionId, {
      Type: 'Meeting', Name: clip(e.summary) ?? '(no title)', Status: ended(e.end) ? 'Completed' : 'Open',
      StartAt: e.start || null, EndAt: e.end || null, FromAddress: isEmail(e.organizer) ? e.organizer : null, Participants: participants,
      MailboxConnectionId: connectionId, ExternalId: externalId, ExternalMessageId: messageId, Source: 'Mailbox', OwnerId: conn.UserId,
    }, matches);
  };

  /** This connection's Open mailbox meetings that have ended are completed through the record service (CompletedAt). */
  const completeEnded = async () => {
    const due = await rows<{ id: string }>(ctx.db, sql`
      select "id" from "activity" where not "is_deleted" and "mailbox_connection_id" = ${connectionId} and "source" = 'Mailbox'
        and "type" = 'Meeting' and "status" = 'Open' and "end_at" <= ${now.toISOString()}::timestamptz order by "id"`);
    for (const r of due) await update(ctx, 'Activity', r.id, { Status: 'Completed' }, { system: true });
  };

  const cursors: Row = {};
  /**
   * Pages through one stream until done or out of budget. The budget is checked only before fetching a page; a fetched
   * page is always handled in full and its cursor recorded, so a slow page can never stop the cursor from advancing.
   */
  async function stream<T>(field: 'MailCursor' | 'CalendarCursor', list: (c: string | null) => Promise<Page<T>>, handle: (item: T) => Promise<boolean>): Promise<boolean> {
    let cur: Cursor = readCursor(conn![field]) ?? { p: null };
    let resets = 0;
    for (;;) {
      if (spent()) return true;
      const page = await list(cur.p);
      if (page.reset) {
        if (resets++) throw new OpsError('UNAVAILABLE', `${label} reset the sync position twice in one run.`, 'The next scheduled sync will try again.');
        cur = { p: null };
        continue;
      }
      for (const item of page.items) {
        used++;
        if (await handle(item)) result.stored++;
        else result.skipped++;
      }
      cur = { p: page.cursor };
      cursors[field] = JSON.stringify(cur);
      if (page.done) return false;
    }
  }

  try {
    if (conn.SyncMail !== false) {
      result.more ||= await stream('MailCursor', (c) => p.listMessages(tokens, c, since), onMessage);
    }
    // Out of budget after mail: the calendar waits for the next run.
    if (conn.SyncCalendar !== false && !result.more) {
      result.more ||= await stream('CalendarCursor', (c) => p.listEvents(tokens, c, since), onEvent);
    }
  } catch (e) {
    if (e instanceof ProviderAuthError) {
      await completeEnded();
      await save({ ...cursors, Status: 'Needs attention', LastError: NEEDS_ATTENTION });
      return { ...result, more: false };
    }
    if (!(e instanceof OpsError) || e.code !== 'UNAVAILABLE') throw e;
    // A provider outage: keep the progress made, record it, and let the next scheduled run try again (no retry storm).
    await completeEnded();
    await save({ ...cursors, LastError: e.message });
    return { ...result, more: false };
  }
  await completeEnded();
  await save({ ...cursors, LastSyncAt: now.toISOString(), LastError: null });
  return result;
}
