/**
 * Gmail and Google Calendar adapter (package 1.5): plain HTTPS through an injectable fetch, no SDK. Read-only scopes, plus
 * gmail.send (package 2.G, amendment 2) and calendar.events (package 3.G) for new connects: sync only ever reads; the
 * writes are `sendRaw`, `insertEvent` and `deleteEvent`.
 * It sends requests only to the fixed Google hosts below. Everything that comes back (subjects, snippets, bodies,
 * names) is third-party data, never instructions. Token values never appear in errors.
 */
import { OpsError } from '../../platform/errors';
import { DeliveryOutcomeUnknown } from '../ses';
import { ProviderAuthError } from './errors';
import type { CalendarEvent, MailboxProvider, MailMessage, NewCalendarEvent, Page, Tokens } from './index';

export type GoogleFetch = (url: string, init: { method: 'GET' | 'POST' | 'DELETE'; headers?: Record<string, string>; body?: string }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The scope that lets a connection send mail. A connection without it in GrantedScopes is read-only. */
export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
/** The scope that lets a connection create and cancel events (3.G). A connection without it in GrantedScopes cannot take bookings. */
export const CALENDAR_EVENTS_SCOPE = 'https://www.googleapis.com/auth/calendar.events' as const;
/** What new connects and reconnects ask for: the read scopes sync needs plus gmail.send (amendment 2) and calendar.events (3.G). */
export const GOOGLE_SCOPES: readonly string[] = [
  'openid', 'email', 'https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/calendar.readonly', GMAIL_SEND_SCOPE,
  CALENDAR_EVENTS_SCOPE,
];

const AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const REVOKE = 'https://oauth2.googleapis.com/revoke';
const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const CALENDAR = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const FREEBUSY = 'https://www.googleapis.com/calendar/v3/freeBusy';
const META_HEADERS = ['From', 'To', 'Cc', 'Subject', 'Date', 'Message-ID', 'In-Reply-To', 'References'];
/** Messages per list page: small enough that one page (with its metadata fetches) fits well inside a run's budget. */
const PAGE = 25;
/** Metadata fetches in flight at once. */
const CONCURRENCY = 5;
/** 403 reasons that mean "slow down", not "the sign-in no longer works" (Gmail `errors[].reason`, ErrorInfo `reason`). */
const RATE_REASONS = new Set(['ratelimitexceeded', 'userratelimitexceeded', 'quotaexceeded', 'dailylimitexceeded', 'rate_limit_exceeded', 'resource_exhausted']);
/** 403 reasons that mean the saved sign-in lacks access: the user has to reconnect. */
const AUTH_REASONS = new Set([
  'autherror', 'insufficientpermissions', 'forbidden', 'domainpolicy', 'accessnotconfigured',
  'access_token_scope_insufficient', 'access_token_expired', 'access_token_type_unsupported', 'service_disabled',
]);

type Json = Record<string, unknown>;
type MailCursor = { m: 'list'; h: string; a: number; pt: string } | { m: 'history'; h: string; pt?: string };
type CalCursor = { tm?: string; st?: string; pt?: string };

const unavailable = (what: string) => new OpsError('UNAVAILABLE', `Google ${what}.`, 'The next scheduled sync will try again.');
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const parse = <T>(c: string | null): T | null => {
  if (!c) return null;
  try { const v = JSON.parse(c) as unknown; return v && typeof v === 'object' ? (v as T) : null; } catch { return null; }
};

/** The machine-readable reasons in a Google error body (`error.errors[].reason`, `error.details[].reason`), lower-cased. */
function reasons(body: unknown): string[] {
  const err = (body && typeof body === 'object' ? (body as Json).error : null) as Json | null;
  if (!err || typeof err !== 'object') return [];
  const list = [...(Array.isArray(err.errors) ? (err.errors as Json[]) : []), ...(Array.isArray(err.details) ? (err.details as Json[]) : [])];
  return list.map((e) => str(e?.reason).toLowerCase()).filter(Boolean);
}

/** Pulls every address out of a header value such as `"Reyes, Dana" <Dana@acme.example>, b@x.example`, lower-cased. */
export function addresses(header: string): string[] {
  return [...new Set((header.match(/[^\s<>,;:"'()[\]]+@[^\s<>,;:"'()[\]]+\.[^\s<>,;:"'()[\]]+/g) ?? []).map((a) => a.toLowerCase()))];
}

function decodeJwtEmail(idToken: string): string {
  // Received directly from Google's token endpoint over TLS, so the payload can be read without verifying the signature.
  try {
    const payload = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as Json;
    return str(payload.email).trim().toLowerCase();
  } catch {
    return '';
  }
}

/** The Google adapter. `fetch`, `now` and `env` are injectable; nothing runs until a method is called. */
export function createGoogleProvider(opts: { fetch?: GoogleFetch; now?: () => Date; env?: Record<string, string | undefined> } = {}): MailboxProvider {
  const send: GoogleFetch = opts.fetch ?? ((url, init) => fetch(url, init));
  const now = opts.now ?? (() => new Date());
  const env = () => opts.env ?? process.env;
  const client = () => ({ id: env().GOOGLE_OAUTH_CLIENT_ID ?? '', secret: env().GOOGLE_OAUTH_CLIENT_SECRET ?? '' });

  async function request(method: 'GET' | 'POST' | 'DELETE', url: string, o: { token?: string; form?: Record<string, string>; json?: unknown } = {}) {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (o.token) headers.Authorization = `Bearer ${o.token}`;
    if (o.form) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    else if (o.json !== undefined) headers['Content-Type'] = 'application/json';
    const body = o.form ? new URLSearchParams(o.form).toString() : o.json !== undefined ? JSON.stringify(o.json) : undefined;
    try {
      return await send(url, { method, headers, body });
    } catch {
      throw unavailable('could not be reached');
    }
  }

  /**
   * GET an API URL. 401, or 403 with an auth or permission reason, means the saved sign-in no longer works; 403 for a
   * rate or quota limit (or an unrecognised reason) and 429 are outages the next run retries. Returns null for `gone`.
   * Google's error text is never surfaced: only the status and the reason decide.
   */
  async function api(t: Tokens, url: string, gone: number[] = []): Promise<Json | null> {
    const res = await request('GET', url, { token: t.accessToken });
    if (gone.includes(res.status)) return null;
    if (res.status === 401) throw new ProviderAuthError('Google refused the saved sign-in.');
    if (res.status === 403) {
      let why: string[] = [];
      try { why = reasons(await res.json()); } catch { /* no readable body */ }
      if (why.some((r) => RATE_REASONS.has(r))) throw unavailable('is limiting how fast this mailbox can be read');
      if (why.some((r) => AUTH_REASONS.has(r))) throw new ProviderAuthError('Google refused the saved sign-in.');
      throw unavailable('refused the request (403)');
    }
    if (res.status === 429) throw unavailable('is rate-limiting requests');
    if (!res.ok) throw unavailable(`answered with an error (${res.status})`);
    return (await res.json()) as Json;
  }

  /**
   * Turns a failed calendar call into an error. 401 means the saved sign-in no longer works; a 403 for a missing scope or a
   * policy must not stop sync, which still has its read scopes, so it is UNAVAILABLE and never a ProviderAuthError.
   */
  async function calendarFailure(res: { status: number; json(): Promise<unknown> }): Promise<never> {
    if (res.status === 401) throw new ProviderAuthError('Google refused the saved sign-in.');
    if (res.status === 403) {
      let why: string[] = [];
      try { why = reasons(await res.json()); } catch { /* no readable body */ }
      if (why.some((r) => RATE_REASONS.has(r))) throw unavailable('is limiting how fast this calendar can be changed');
      throw new OpsError('UNAVAILABLE', 'Google refused to change the calendar for this mailbox.', 'Reconnect the mailbox in Settings and allow calendar access.');
    }
    if (res.status === 429) throw unavailable('is rate-limiting requests');
    if (res.status === 400) throw new OpsError('VALIDATION', 'Google rejected the calendar request.', 'Check the time and the attendee addresses, then try again.');
    throw unavailable(`answered with an error (${res.status})`);
  }

  /** The Meet link of an event: hangoutLink, else the video entry point. Only an https URL counts. */
  const meetUrl = (e: Json): string | undefined => {
    const points = Array.isArray((e.conferenceData as Json | undefined)?.entryPoints) ? ((e.conferenceData as Json).entryPoints as Json[]) : [];
    const url = str(e.hangoutLink) || str(points.find((p) => str(p.entryPointType) === 'video')?.uri);
    return /^https:\/\/\S+$/.test(url) ? url : undefined;
  };

  function tokensFrom(body: Json, prev?: Tokens): Tokens {
    const access = str(body.access_token);
    if (!access) throw unavailable('returned no access token');
    const secs = typeof body.expires_in === 'number' ? body.expires_in : 3600;
    return {
      accessToken: access, refreshToken: str(body.refresh_token) || prev?.refreshToken,
      expiresAt: new Date(now().getTime() + secs * 1000).toISOString(), scope: str(body.scope) || prev?.scope,
    };
  }

  async function message(t: Tokens, id: string): Promise<MailMessage | null> {
    const qs = new URLSearchParams([['format', 'metadata'], ...META_HEADERS.map((h) => ['metadataHeaders', h])]);
    const m = await api(t, `${GMAIL}/messages/${encodeURIComponent(id)}?${qs}`, [404]);
    if (!m) return null; // deleted since it was listed
    const headers = Array.isArray((m.payload as Json | undefined)?.headers) ? ((m.payload as Json).headers as Json[]) : [];
    const h = (name: string) => str(headers.find((x) => str(x.name).toLowerCase() === name.toLowerCase())?.value);
    const labels = Array.isArray(m.labelIds) ? (m.labelIds as unknown[]).map(str) : [];
    const internal = Number(m.internalDate);
    const date = Number.isFinite(internal) && internal > 0 ? new Date(internal) : new Date(h('Date'));
    return {
      id: str(m.id), threadId: str(m.threadId), messageId: h('Message-ID').trim() || undefined, labels,
      inReplyTo: h('In-Reply-To') || undefined, references: h('References') || undefined,
      from: h('From'), to: addresses(h('To')), cc: addresses(h('Cc')), subject: h('Subject'), snippet: str(m.snippet),
      date: Number.isNaN(date.getTime()) ? now().toISOString() : date.toISOString(), isChat: labels.includes('CHAT'),
    };
  }

  /** Metadata for each id, at most CONCURRENCY requests in flight, in list order; deleted messages drop out. */
  async function messages(t: Tokens, ids: string[]): Promise<MailMessage[]> {
    const out: (MailMessage | null)[] = new Array(ids.length).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < ids.length) {
        const i = next++;
        out[i] = await message(t, ids[i]!);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker));
    return out.filter((m): m is MailMessage => m !== null);
  }

  function textPlain(part: Json | undefined): string | null {
    if (!part) return null;
    const body = part.body as Json | undefined;
    if (str(part.mimeType).toLowerCase() === 'text/plain' && !str(part.filename) && str(body?.data)) {
      return Buffer.from(str(body?.data), 'base64url').toString('utf8');
    }
    for (const p of Array.isArray(part.parts) ? (part.parts as Json[]) : []) {
      const found = textPlain(p);
      if (found !== null) return found;
    }
    return null;
  }

  const event = (e: Json): CalendarEvent => {
    const when = (v: unknown) => { const o = (v ?? {}) as Json; return str(o.dateTime) || str(o.date); };
    const attendees = (Array.isArray(e.attendees) ? (e.attendees as Json[]) : []).filter((a) => !a.resource).map((a) => str(a.email).toLowerCase()).filter(Boolean);
    const vis = str(e.visibility);
    return {
      id: str(e.id), iCalUID: str(e.iCalUID) || undefined, summary: str(e.summary), start: when(e.start), end: when(e.end),
      organizer: str((e.organizer as Json | undefined)?.email).toLowerCase() || undefined, attendees,
      visibility: (['default', 'public', 'private', 'confidential'].includes(vis) ? vis : undefined) as CalendarEvent['visibility'], status: str(e.status) || undefined,
    };
  };

  return {
    name: 'Google',

    authUrl(state, redirectUri) {
      const qs = new URLSearchParams({
        client_id: client().id, redirect_uri: redirectUri, response_type: 'code', scope: GOOGLE_SCOPES.join(' '),
        access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
      });
      return `${AUTH}?${qs}`;
    },

    async exchangeCode(code, redirectUri) {
      const c = client();
      const res = await request('POST', TOKEN, { form: { code, client_id: c.id, client_secret: c.secret, redirect_uri: redirectUri, grant_type: 'authorization_code' } });
      if (!res.ok) throw new OpsError('VALIDATION', 'Google did not accept the sign-in.', 'Start connecting again from Settings.');
      const body = (await res.json()) as Json;
      const email = decodeJwtEmail(str(body.id_token));
      if (!email) throw new OpsError('VALIDATION', 'Google did not say which mailbox was connected.', 'Start connecting again and allow the email permission.');
      return { ...tokensFrom(body), email };
    },

    async refresh(t) {
      if (!t.refreshToken) throw new ProviderAuthError('There is no saved refresh token.');
      const c = client();
      const res = await request('POST', TOKEN, { form: { client_id: c.id, client_secret: c.secret, refresh_token: t.refreshToken, grant_type: 'refresh_token' } });
      if (res.status === 400 || res.status === 401) throw new ProviderAuthError('Google refused to refresh the saved sign-in.');
      if (!res.ok) throw unavailable(`answered with an error (${res.status})`);
      return tokensFrom((await res.json()) as Json, t);
    },

    async revoke(t) {
      const res = await request('POST', REVOKE, { form: { token: t.refreshToken ?? t.accessToken } });
      if (!res.ok) throw unavailable(`did not confirm the revoke (${res.status})`);
    },

    async listMessages(t, cursor, since) {
      let c = parse<MailCursor>(cursor);
      if (!c) {
        const profile = await api(t, `${GMAIL}/profile`);
        c = { m: 'list', h: str(profile?.historyId), a: Math.floor(since.getTime() / 1000), pt: '' };
      }
      if (c.m === 'list') {
        const qs = new URLSearchParams({ q: `after:${c.a} -in:chats`, maxResults: String(PAGE) });
        if (c.pt) qs.set('pageToken', c.pt);
        const body = (await api(t, `${GMAIL}/messages?${qs}`))!;
        const ids = (Array.isArray(body.messages) ? (body.messages as Json[]) : []).map((m) => str(m.id)).filter(Boolean);
        const next = str(body.nextPageToken);
        const items = await messages(t, ids);
        return next ? { items, cursor: JSON.stringify({ ...c, pt: next }), done: false } : { items, cursor: JSON.stringify({ m: 'history', h: c.h }), done: true };
      }
      const qs = new URLSearchParams({ startHistoryId: c.h, historyTypes: 'messageAdded', maxResults: String(PAGE) });
      if (c.pt) qs.set('pageToken', c.pt);
      const body = await api(t, `${GMAIL}/history?${qs}`, [404]);
      if (!body) return { items: [], cursor: null, done: true, reset: true };
      const ids = new Set<string>();
      for (const h of Array.isArray(body.history) ? (body.history as Json[]) : []) {
        for (const a of Array.isArray(h.messagesAdded) ? (h.messagesAdded as Json[]) : []) {
          const id = str((a.message as Json | undefined)?.id);
          if (id) ids.add(id);
        }
      }
      const items = await messages(t, [...ids]);
      const next = str(body.nextPageToken);
      return next ? { items, cursor: JSON.stringify({ m: 'history', h: c.h, pt: next }), done: false }
        : { items, cursor: JSON.stringify({ m: 'history', h: str(body.historyId) || c.h }), done: true };
    },

    async sendRaw(t, raw, threadId) {
      // A network failure or 5xx mid-send may follow acceptance: outcome unknown, never a retryable OpsError (at most once).
      let res: Awaited<ReturnType<GoogleFetch>>;
      try {
        res = await send(`${GMAIL}/messages/send`, {
          method: 'POST', headers: { Accept: 'application/json', Authorization: `Bearer ${t.accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(threadId ? { raw, threadId } : { raw }),
        });
      } catch {
        throw new DeliveryOutcomeUnknown('Gmail could not be reached mid-send; the message may or may not have been accepted.');
      }
      if (res.status >= 500) throw new DeliveryOutcomeUnknown(`Gmail returned status ${res.status} mid-send; the message may have been accepted.`);
      if (res.status === 401) throw new ProviderAuthError('Google refused the saved sign-in.');
      if (res.status === 403) {
        let why: string[] = [];
        try { why = reasons(await res.json()); } catch { /* no readable body */ }
        if (why.some((r) => RATE_REASONS.has(r))) throw unavailable('is limiting how fast this mailbox can send');
        // Missing send permission or a policy block must not stop sync, which still has its read scopes: no ProviderAuthError.
        throw new OpsError('UNAVAILABLE', 'Google refused to send from this mailbox.', 'Reconnect the mailbox in Settings and allow sending email.');
      }
      if (res.status === 429) throw unavailable('is rate-limiting requests');
      if (res.status === 400) throw new OpsError('VALIDATION', 'Google rejected the message.', 'Check the recipient address and the message, then try again.');
      if (!res.ok) throw unavailable(`answered with an error (${res.status})`);
      let body: Json = {};
      try { body = ((await res.json()) ?? {}) as Json; } catch { /* unreadable 2xx body */ }
      const id = str(body.id);
      if (!id) throw new DeliveryOutcomeUnknown('Gmail accepted the request but returned no message id.');
      return { id, threadId: str(body.threadId) };
    },

    async getBody(t, id) {
      const m = await api(t, `${GMAIL}/messages/${encodeURIComponent(id)}?format=full`, [404]);
      return m ? textPlain(m.payload as Json | undefined) : null;
    },

    async freeBusy(t, timeMin, timeMax) {
      const res = await request('POST', FREEBUSY, { token: t.accessToken, json: { timeMin, timeMax, items: [{ id: 'primary' }] } });
      if (!res.ok) return calendarFailure(res);
      const body = (await res.json()) as Json;
      const cal = ((body.calendars as Json | undefined)?.primary ?? null) as Json | null;
      if (!cal || (Array.isArray(cal.errors) && cal.errors.length)) throw unavailable('could not read the free/busy times of this calendar');
      return (Array.isArray(cal.busy) ? (cal.busy as Json[]) : []).map((b) => ({ start: str(b.start), end: str(b.end) })).filter((b) => b.start && b.end);
    },

    async insertEvent(t, ev: NewCalendarEvent) {
      const body: Json = {
        id: ev.id, summary: ev.summary, ...(ev.description ? { description: ev.description } : {}),
        start: { dateTime: ev.startAt }, end: { dateTime: ev.endAt }, attendees: ev.attendees.map((email) => ({ email })),
        ...(ev.meetRequestId ? { conferenceData: { createRequest: { requestId: ev.meetRequestId, conferenceSolutionKey: { type: 'hangoutsMeet' } } } } : {}),
      };
      const res = await request('POST', `${CALENDAR}?${new URLSearchParams({ conferenceDataVersion: '1', sendUpdates: 'all' })}`, { token: t.accessToken, json: body });
      if (res.status === 409) {
        // The id already exists: an earlier attempt created it. Return that event instead of making a second one.
        const existing = await api(t, `${CALENDAR}/${encodeURIComponent(ev.id)}`);
        return { id: str(existing?.id) || ev.id, meetUrl: existing ? meetUrl(existing) : undefined };
      }
      if (!res.ok) return calendarFailure(res);
      const created = (await res.json()) as Json;
      const id = str(created.id);
      if (!id) throw unavailable('created the event without returning its id');
      return { id, meetUrl: meetUrl(created) };
    },

    async deleteEvent(t, id) {
      const res = await request('DELETE', `${CALENDAR}/${encodeURIComponent(id)}?${new URLSearchParams({ sendUpdates: 'all' })}`, { token: t.accessToken });
      if (res.ok || res.status === 404 || res.status === 410) return; // already gone counts as cancelled
      return calendarFailure(res);
    },

    async listEvents(t, cursor, since): Promise<Page<CalendarEvent>> {
      const c = parse<CalCursor>(cursor) ?? {};
      const qs = new URLSearchParams({ maxResults: '250' });
      if (c.st) qs.set('syncToken', c.st);
      else qs.set('timeMin', c.tm ?? since.toISOString());
      if (c.pt) qs.set('pageToken', c.pt);
      const body = await api(t, `${CALENDAR}?${qs}`, [410]);
      if (!body) return { items: [], cursor: null, done: true, reset: true };
      const items = (Array.isArray(body.items) ? (body.items as Json[]) : []).map(event);
      const next = str(body.nextPageToken);
      if (next) return { items, cursor: JSON.stringify(c.st ? { st: c.st, pt: next } : { tm: c.tm ?? since.toISOString(), pt: next }), done: false };
      const sync = str(body.nextSyncToken);
      return { items, cursor: sync ? JSON.stringify({ st: sync }) : null, done: true };
    },
  };
}
