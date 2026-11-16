import { sql } from 'drizzle-orm';
import { rows, type Row } from '../../db/client';
import { need, type Ctx } from '../../platform/context';
import { invalid, notFound, OpsError } from '../../platform/errors';
import { OBJECTS } from '../../platform/objects';
import { create, loadRaw, update } from '../../platform/records';
import { signToken, verifyToken } from '../../public/tokens';
import {
  configured, missingMailboxSettings, openTokens, provider, PUBLIC_MAIL_DOMAINS, redirectUri, sealTokens, setProvider, STATE_PURPOSE, STATE_TTL_SECONDS,
} from './config';
import { hasCalendarWriteScope } from './calendar';
import { hasSendScope } from './send';
import { runSync } from './sync';
import './jobs';

/**
 * Mailbox and calendar sync behind a provider adapter (package 1.5). Gmail and Google Calendar first; Microsoft 365
 * later on the same interface. With no Google credentials nothing runs: `mailboxConfigured()` is false, the connect
 * route returns 503 and the scheduled job does nothing.
 */

export interface Tokens { accessToken: string; refreshToken?: string; expiresAt: string; scope?: string }
export interface MailMessage { id: string; threadId: string; messageId?: string; labels: string[]; from: string; to: string[]; cc: string[]; subject: string; snippet: string; date: string; isChat?: boolean }
export interface CalendarEvent { id: string; iCalUID?: string; summary: string; start: string; end: string; organizer?: string; attendees: string[]; visibility?: 'default' | 'public' | 'private' | 'confidential'; status?: string }
export interface Page<T> { items: T[]; cursor: string | null; done: boolean; reset?: true }
/** An event to create on the primary calendar (3.G). `id` is the caller's deterministic event id; `meetRequestId` asks for a Meet link. */
export interface NewCalendarEvent { id: string; summary: string; description?: string; startAt: string; endAt: string; attendees: string[]; meetRequestId?: string }

export interface MailboxProvider {
  name: 'Google' | 'Microsoft';
  authUrl(state: string, redirectUri: string): string;
  exchangeCode(code: string, redirectUri: string): Promise<Tokens & { email: string }>;
  refresh(t: Tokens): Promise<Tokens>;
  revoke(t: Tokens): Promise<void>;
  /** Metadata only (headers and snippet), one page per call; `reset` means the stored cursor expired. */
  listMessages(t: Tokens, cursor: string | null, since: Date): Promise<Page<MailMessage>>;
  /** Sends one raw RFC 5322 message (base64url) from the mailbox, on `threadId` when given. Needs gmail.send (2.G). */
  sendRaw?(t: Tokens, raw: string, threadId?: string): Promise<{ id: string; threadId: string }>;
  /** text/plain body of one message; called only for matched messages when StoreBodies is on. */
  getBody(t: Tokens, id: string): Promise<string | null>;
  listEvents(t: Tokens, cursor: string | null, since: Date): Promise<Page<CalendarEvent>>;
  /** Busy intervals of the primary calendar between two RFC 3339 times (3.G). */
  freeBusy?(t: Tokens, timeMin: string, timeMax: string): Promise<{ start: string; end: string }[]>;
  /** Creates the event and notifies attendees; when `id` already exists, returns that event instead (3.G). Needs calendar.events. */
  insertEvent?(t: Tokens, event: NewCalendarEvent): Promise<{ id: string; meetUrl?: string }>;
  /** Deletes the event and notifies attendees; an event already gone counts as deleted (3.G). Needs calendar.events. */
  deleteEvent?(t: Tokens, id: string): Promise<void>;
}

/**
 * True when the OAuth client id and secret, signing secret, encryption key and app base URL are all set. Outside
 * production the signing secret and encryption key have development defaults, so they count as set.
 */
export { missingMailboxSettings };

export function mailboxConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return configured(env);
}

/** Test seam: replaces the provider (null restores the Google adapter). */
export function setMailboxProvider(p: MailboxProvider | null): void {
  setProvider(p);
}

const notConfigured = () =>
  new OpsError('UNAVAILABLE', 'Mailbox sync is not configured.', `Ask the owner to set ${listOf(missingMailboxSettings())}.`);
const listOf = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** The caller's own connection (owner scope on UserId; nobody sees anyone else's), or NOT_FOUND. */
async function own(ctx: Ctx, id: string): Promise<Row> {
  const row = await loadRaw(ctx, OBJECTS.MailboxConnection!, id);
  if (!row) throw notFound('mailbox', id);
  return row;
}

/** The provider URL to send the signed-in user to. The redirect URI comes from configuration, never request headers. */
export async function startConnect(ctx: Ctx): Promise<string> {
  need(ctx, 'crm.connectMailbox', 'connect a mailbox');
  if (!configured()) throw notConfigured();
  const state = signToken(STATE_PURPOSE, { u: ctx.actor.userId }, STATE_TTL_SECONDS, ctx.now);
  return provider().authUrl(state, redirectUri());
}

/**
 * Completes OAuth for the signed-in user; stores tokens encrypted and the granted scopes in GrantedScopes; pre-fills
 * ExcludedDomains (amendment A). A reconnect (state from startReconnect) changes only that connection, and only when
 * Google granted the scope the reconnect was for (gmail.send, or calendar.events for reason 'calendar') for the same
 * mailbox; otherwise it throws and the old token, scopes and Status stay as they were.
 */
export async function finishConnect(ctx: Ctx, input: { code: string; state: string }): Promise<Row> {
  need(ctx, 'crm.connectMailbox', 'connect a mailbox');
  if (!configured()) throw notConfigured();
  const data = verifyToken<{ u?: unknown; c?: unknown; r?: unknown }>(STATE_PURPOSE, input.state, ctx.now);
  if (data.u !== ctx.actor.userId) {
    throw new OpsError('UNAUTHENTICATED', 'This sign-in was started by a different user.', 'Start connecting again from Settings.');
  }
  if (typeof input.code !== 'string' || !input.code) throw invalid('The provider did not return a sign-in code.', 'Start connecting again from Settings.');
  const p = provider();
  if (typeof data.c === 'string') return finishReconnect(ctx, p, data.c, input.code, data.r === 'calendar' ? 'calendar' : undefined);
  const { email: rawEmail, ...tokens } = await p.exchangeCode(input.code, redirectUri());
  const email = rawEmail.trim().toLowerCase();
  const [existing] = await rows<{ id: string; user_id: string; token_ciphertext: string | null }>(ctx.db, sql`
    select "id", "user_id", "token_ciphertext" from "mailbox_connection"
    where "provider" = ${p.name} and lower("email_address") = ${email} and not "is_deleted"`);
  if (existing && existing.user_id !== ctx.actor.userId) {
    try { await p.revoke(tokens); } catch { /* best effort */ }
    throw new OpsError('CONFLICT', 'This mailbox is already connected by another user.', 'Ask them to disconnect it first, or connect a different mailbox.');
  }
  if (existing) {
    let prevRefresh: string | undefined;
    if (!tokens.refreshToken && existing.token_ciphertext) {
      try { prevRefresh = openTokens(existing.token_ciphertext).refreshToken; } catch { /* unreadable: keep only the new tokens */ }
    }
    const t: Tokens = { ...tokens, refreshToken: tokens.refreshToken ?? prevRefresh };
    return update(ctx, 'MailboxConnection', existing.id, {
      TokenCiphertext: sealTokens(t), TokenExpiresAt: t.expiresAt, GrantedScopes: tokens.scope ?? null, Status: 'Connected', LastError: null,
    }, { system: true });
  }
  const domain = email.slice(email.lastIndexOf('@') + 1);
  return create(ctx, 'MailboxConnection', {
    Name: email, OwnerId: ctx.actor.userId, UserId: ctx.actor.userId, Provider: p.name, EmailAddress: email, Status: 'Connected',
    TokenCiphertext: sealTokens(tokens), TokenExpiresAt: tokens.expiresAt, GrantedScopes: tokens.scope ?? null, SyncMail: true, SyncCalendar: true, StoreBodies: false,
    ExcludedDomains: PUBLIC_MAIL_DOMAINS.has(domain) ? [] : [domain], ExcludedThreadIds: [],
  }, { system: true });
}

/**
 * The callback half of startReconnect. Nothing is written unless the new sign-in is for the same mailbox and includes
 * gmail.send (or calendar.events for reason 'calendar'). Nothing is revoked on failure either: revoking any token of the
 * grant would also end the old one.
 */
async function finishReconnect(ctx: Ctx, p: MailboxProvider, connection: string, code: string, reason?: 'calendar'): Promise<Row> {
  const row = await own(ctx, connection);
  const { email: rawEmail, ...tokens } = await p.exchangeCode(code, redirectUri());
  const mailbox = String(row.EmailAddress ?? '').toLowerCase();
  if (rawEmail.trim().toLowerCase() !== mailbox) {
    throw new OpsError('VALIDATION', 'That sign-in was for a different Google account, so nothing changed.', `Reconnect and choose ${mailbox}.`);
  }
  if (reason === 'calendar') {
    if (!hasCalendarWriteScope(tokens.scope)) {
      throw new OpsError('VALIDATION', 'Google did not grant permission to manage events on this calendar, so nothing changed.', 'Reconnect and allow calendar access.');
    }
  } else if (!hasSendScope(tokens.scope)) {
    throw new OpsError('VALIDATION', 'Google did not grant permission to send from this mailbox, so nothing changed.', 'Reconnect and allow sending email.');
  }
  let prevRefresh: string | undefined;
  if (!tokens.refreshToken && row.TokenCiphertext) {
    try { prevRefresh = openTokens(row.TokenCiphertext as string).refreshToken; } catch { /* unreadable: keep only the new tokens */ }
  }
  const t: Tokens = { ...tokens, refreshToken: tokens.refreshToken ?? prevRefresh };
  return update(ctx, 'MailboxConnection', connection, {
    TokenCiphertext: sealTokens(t), TokenExpiresAt: t.expiresAt, GrantedScopes: tokens.scope ?? null, Status: 'Connected', LastError: null,
  }, { system: true });
}

/** Revokes at the provider (best effort), wipes TokenCiphertext, sets Status Disconnected. Connection owner only. */
export async function disconnect(ctx: Ctx, connection: string): Promise<void> {
  const row = await own(ctx, connection);
  if (row.TokenCiphertext) {
    try { await provider().revoke(openTokens(row.TokenCiphertext as string)); } catch { /* best effort: the tokens are wiped regardless */ }
  }
  await update(ctx, 'MailboxConnection', connection, { TokenCiphertext: null, TokenExpiresAt: null, Status: 'Disconnected' }, { system: true });
}

const normDomain = (d: string) => d.trim().toLowerCase().replace(/^@/, '').replace(/^www\./, '');

/** Changes the caller's own connection settings; ExcludedDomains are lower-cased domains. Connection owner only. */
export async function updateMailboxSettings(ctx: Ctx, input: { connection: string; syncMail?: boolean; syncCalendar?: boolean; storeBodies?: boolean; excludedDomains?: string[] }): Promise<Row> {
  need(ctx, 'crm.connectMailbox', 'change mailbox settings');
  await own(ctx, input.connection);
  const values: Row = {};
  if (input.syncMail !== undefined) values.SyncMail = input.syncMail === true;
  if (input.syncCalendar !== undefined) values.SyncCalendar = input.syncCalendar === true;
  if (input.storeBodies !== undefined) values.StoreBodies = input.storeBodies === true;
  if (input.excludedDomains !== undefined) {
    if (!Array.isArray(input.excludedDomains)) throw invalid('Excluded domains must be a list.');
    const domains = [...new Set(input.excludedDomains.map((d) => normDomain(String(d))).filter(Boolean))];
    const bad = domains.find((d) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d));
    if (bad) throw invalid(`"${bad}" is not a domain.`, 'Use a domain such as example.com.');
    values.ExcludedDomains = domains;
  }
  return update(ctx, 'MailboxConnection', input.connection, values, { system: true });
}

/**
 * One budgeted run (about 200 items or 12 seconds, checked between pages of 25) that saves the cursor and continues
 * next run. `clock` (milliseconds) is a test seam for the time budget.
 */
export async function syncConnection(ctx: Ctx, connectionId: string, opts?: { now?: Date; maxItems?: number; budgetMs?: number; clock?: () => number }): Promise<{ stored: number; skipped: number; more: boolean }> {
  return runSync(ctx, connectionId, opts);
}

export { CALENDAR_EVENTS_SCOPE, createGoogleProvider, GMAIL_SEND_SCOPE, GOOGLE_SCOPES, type GoogleFetch } from './google';
export { callbackResponse, connectResponse } from './routes';
export { canSend, gmailChannel, startReconnect } from './send';
export { CALENDAR_WRITE_SCOPE, canWriteCalendar, freeBusy, createCalendarEvent, cancelCalendarEvent } from './calendar';
