/**
 * Calendar write: scope, free/busy, event create and cancel (package 3.G). Google calls use injected fetch; no SDK.
 * Read-only connections keep syncing: writing needs calendar.events recorded in GrantedScopes at connect or reconnect,
 * and nothing here changes how sync reads. Event text and attendee addresses are never logged or audited.
 */
import { createHash } from 'node:crypto';
import type { Row } from '../../db/client';
import type { Ctx } from '../../platform/context';
import { invalid, notFound, OpsError } from '../../platform/errors';
import { OBJECTS } from '../../platform/objects';
import { loadRaw, update } from '../../platform/records';
import { kindOf, openTokens, provider, sealTokens } from './config';
import { ProviderAuthError } from './errors';
import { CALENDAR_EVENTS_SCOPE } from './google';
import type { MailboxProvider, Tokens } from './index';

/** The Google scope that lets Practice Ops create and cancel events. 3.G adds it to GOOGLE_SCOPES for new connects. */
export const CALENDAR_WRITE_SCOPE = CALENDAR_EVENTS_SCOPE;

const SKEW_MS = 60_000;
const NEEDS_ATTENTION = 'Google no longer accepts the saved sign-in. Reconnect the mailbox in Settings.';
const SUMMARY_MAX = 1024;
const DESCRIPTION_MAX = 8000;
const ATTENDEES_MAX = 50;
const REQUEST_ID_MAX = 200;
const EMAIL = /^[^\s@<>(),;:"[\]]+@[^\s@<>(),;:"[\]]+\.[^\s@<>(),;:"[\]]+$/;
const cannotWrite = () => new OpsError('UNAVAILABLE', 'This mailbox cannot add events to its calendar.', 'Reconnect it in Settings and allow calendar access.');
const notConnected = () => new OpsError('UNAVAILABLE', 'This mailbox is not connected.', 'Reconnect it in Settings.');
/** Microsoft calendar is not built (P8.1, Q2): booking needs calendar write, which needs the owner's Azure app consent first. */
const noMicrosoftCalendar = () =>
  new OpsError('UNAVAILABLE', 'Calendar and bookings are not available for Microsoft 365 mailboxes yet.', 'Use a Google mailbox for booking pages.');

/** True when a space-separated scope list contains calendar.events exactly (full calendar access also counts). */
export function hasCalendarWriteScope(scopes: unknown): boolean {
  if (typeof scopes !== 'string') return false;
  const list = scopes.split(/\s+/);
  return list.includes(CALENDAR_WRITE_SCOPE) || list.includes('https://www.googleapis.com/auth/calendar');
}

/** True when the connection's granted scopes include CALENDAR_WRITE_SCOPE and its Status is Connected. No GrantedScopes means read-only. */
export function canWriteCalendar(connection: Row): boolean {
  return connection.Status === 'Connected' && hasCalendarWriteScope(connection.GrantedScopes);
}

/**
 * Runs `fn` with fresh tokens for the caller's own connection (NOT_FOUND for anyone else's). `write` requires
 * canWriteCalendar, otherwise Status Connected. Refreshes an expiring access token first and saves it. A refused
 * sign-in sets Status "Needs attention"; any other refusal leaves Status alone so sync keeps running.
 */
async function withConnection<T>(ctx: Ctx, connectionId: string, write: boolean, fn: (p: MailboxProvider, t: Tokens) => Promise<T>): Promise<T> {
  const row = await loadRaw(ctx, OBJECTS.MailboxConnection!, connectionId);
  if (!row) throw notFound('mailbox', connectionId);
  if (kindOf(row.Provider) === 'Microsoft') throw noMicrosoftCalendar();
  if (write ? !canWriteCalendar(row) : row.Status !== 'Connected') throw write ? cannotWrite() : notConnected();
  if (!row.TokenCiphertext) throw notConnected();
  const p = provider('Google');
  const save = (values: Row) => update(ctx, 'MailboxConnection', connectionId, values, { system: true });
  try {
    let tokens = openTokens(row.TokenCiphertext as string);
    if (Date.parse(tokens.expiresAt) - SKEW_MS <= ctx.now.getTime()) {
      tokens = await p.refresh(tokens);
      await save({ TokenCiphertext: sealTokens(tokens), TokenExpiresAt: tokens.expiresAt });
    }
    return await fn(p, tokens);
  } catch (e) {
    if (!(e instanceof ProviderAuthError)) throw e;
    await save({ Status: 'Needs attention', LastError: NEEDS_ATTENTION });
    throw new OpsError('UNAVAILABLE', 'Google no longer accepts the saved sign-in for this mailbox.', 'Reconnect the mailbox in Settings.');
  }
}

const iso = (v: unknown, what: string): string => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(t)) throw invalid(`The ${what} time is not a valid date and time.`, 'Use an ISO 8601 time such as 2026-11-18T15:00:00Z.');
  return new Date(t).toISOString();
};

/** The Google event id for a request: base32hex (0-9a-v), deterministic, so a retry targets the same event. */
const eventIdFor = (connectionId: string, requestId: string) =>
  `fo${createHash('sha256').update(`${connectionId}\u0000${requestId}`).digest('hex').slice(0, 40)}`;

/** Busy intervals of the connection's primary calendar between the two times. */
export async function freeBusy(ctx: Ctx, connectionId: string, from: Date, to: Date): Promise<{ start: string; end: string }[]> {
  if (!(from instanceof Date) || !(to instanceof Date) || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) {
    throw invalid('The free/busy range must end after it starts.');
  }
  return withConnection(ctx, connectionId, false, async (p, t) => {
    if (!p.freeBusy) throw new OpsError('UNAVAILABLE', 'This mailbox provider cannot report free/busy times.');
    return p.freeBusy(t, from.toISOString(), to.toISOString());
  });
}

/**
 * Creates an event on the connection's primary calendar and notifies attendees; idempotent on requestId. The event id is
 * derived from the connection and requestId, and requestId is the Meet create-request id, so a retry returns the event
 * the first attempt made instead of creating a second one. Summary and description are capped.
 */
export async function createCalendarEvent(ctx: Ctx, connectionId: string, input: { summary: string; startAt: string; endAt: string; attendees: string[]; description?: string; meet?: boolean; requestId: string }): Promise<{ eventId: string; meetUrl?: string }> {
  const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : '';
  if (!requestId || requestId.length > REQUEST_ID_MAX) throw invalid('A calendar event needs a request id.', 'Pass the booking id as requestId.');
  const summary = typeof input.summary === 'string' ? input.summary.replace(/[\r\n]+/g, ' ').trim().slice(0, SUMMARY_MAX) : '';
  if (!summary) throw invalid('A calendar event needs a title.');
  const startAt = iso(input.startAt, 'start');
  const endAt = iso(input.endAt, 'end');
  if (Date.parse(endAt) <= Date.parse(startAt)) throw invalid('The event must end after it starts.');
  if (!Array.isArray(input.attendees) || input.attendees.length > ATTENDEES_MAX) throw invalid(`A calendar event takes up to ${ATTENDEES_MAX} attendees.`);
  const attendees = [...new Set(input.attendees.map((a) => (typeof a === 'string' ? a.trim().toLowerCase() : '')))];
  const bad = attendees.find((a) => !EMAIL.test(a) || a.length > 254);
  if (bad !== undefined) throw invalid('An attendee address is not an email address.', 'Check the attendee list.');
  const description = typeof input.description === 'string' && input.description.trim() ? input.description.slice(0, DESCRIPTION_MAX) : undefined;
  return withConnection(ctx, connectionId, true, async (p, t) => {
    if (!p.insertEvent) throw cannotWrite();
    const made = await p.insertEvent(t, {
      id: eventIdFor(connectionId, requestId), summary, description, startAt, endAt, attendees, meetRequestId: input.meet ? requestId : undefined,
    });
    return made.meetUrl ? { eventId: made.id, meetUrl: made.meetUrl } : { eventId: made.id };
  });
}

/** Cancels the event and notifies attendees. An event that is already gone counts as cancelled. */
export async function cancelCalendarEvent(ctx: Ctx, connectionId: string, eventId: string): Promise<void> {
  const id = typeof eventId === 'string' ? eventId.trim() : '';
  if (!id || id.length > 1024) throw invalid('Which calendar event? The event id is missing.');
  await withConnection(ctx, connectionId, true, async (p, t) => {
    if (!p.deleteEvent) throw cannotWrite();
    await p.deleteEvent(t, id);
  });
}
