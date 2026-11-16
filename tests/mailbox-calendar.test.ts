import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rows, type Row } from '../src/db/client';
import {
  CALENDAR_WRITE_SCOPE, callbackResponse, cancelCalendarEvent, canSend, canWriteCalendar, connectResponse, createCalendarEvent, createGoogleProvider,
  finishConnect, freeBusy, gmailChannel, GOOGLE_SCOPES, setMailboxProvider, startConnect, startReconnect, syncConnection, type GoogleFetch, type Tokens,
} from '../src/integrations/mailbox';
import { DeliveryOutcomeUnknown } from '../src/integrations/ses';
import type { Ctx } from '../src/platform/context';
import { OpsError } from '../src/platform/errors';
import { decryptSecret, encryptSecret } from '../src/public/crypto';
import { addUser, world, type World } from './helpers';

// The settings screen's client-only imports, so the component renders on the server in a test.
vi.mock('@/components/shell', () => ({ useAct: () => async () => null }));
vi.mock('@/components/ui', () => ({
  Button: (p: { children?: ReactNode }) => createElement('button', null, p.children),
  Card: (p: { children?: ReactNode; className?: string }) => createElement('div', { className: p.className }, p.children),
  cx: (...a: unknown[]) => a.filter(Boolean).join(' '),
}));
vi.mock('../src/app/(app)/settings/api-keys', () => ({ ConfirmButton: () => null }));
vi.mock('../src/app/(app)/settings/crm-actions', () => ({ disconnectMailboxAction: vi.fn(), updateMailboxSettingsAction: vi.fn() }));

const BASE_URL = 'https://ops.example.test';
const NOW = new Date('2026-11-12T15:00:00Z');
const SEND = 'https://www.googleapis.com/auth/gmail.send';
const EVENTS = 'https://www.googleapis.com/auth/calendar.events';
const READ_SCOPE = 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly';
const SEND_SCOPE = `${READ_SCOPE} ${SEND}`;
const FULL_SCOPE = `${SEND_SCOPE} ${EVENTS}`;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'google', name), 'utf8'));

const ENV = { GOOGLE_OAUTH_CLIENT_ID: 'fixture-client.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-client-secret', OPS_BASE_URL: BASE_URL };
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; } });
afterEach(() => { for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
afterAll(() => setMailboxProvider(null));

// ── Tokens the size Google issues: access tokens over 200 characters, refresh tokens over 100 ───────────────
let issued = 0;
const accessToken = () => `ya29.a0AfB_byC${String(++issued).padStart(4, '0')}${'x7Kq2Lm9'.repeat(30)}`;
const refreshToken = () => `1//0g${String(issued).padStart(4, '0')}${'Zr8Tn3Wq'.repeat(14)}`;
const idToken = (email: string) =>
  `eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.${Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', email, email_verified: true })).toString('base64url')}.c2ln`;

// ── Realistic Google Calendar payloads ────────────────────────────────────────────────────────────────
const FREEBUSY = {
  kind: 'calendar#freeBusy', timeMin: '2026-11-16T00:00:00.000Z', timeMax: '2026-11-21T00:00:00.000Z',
  calendars: {
    primary: {
      busy: [
        { start: '2026-11-16T14:00:00Z', end: '2026-11-16T15:00:00Z' },
        { start: '2026-11-17T17:30:00Z', end: '2026-11-17T18:00:00Z' },
        { start: '2026-11-19T13:00:00Z', end: '2026-11-19T16:30:00Z' },
      ],
    },
  },
};
const FREEBUSY_ERROR = {
  kind: 'calendar#freeBusy', timeMin: '2026-11-16T00:00:00.000Z', timeMax: '2026-11-21T00:00:00.000Z',
  calendars: { primary: { errors: [{ domain: 'calendar', reason: 'internalError' }], busy: [] } },
};
const ERR = (status: number, reason: string, message: string) => ({ error: { errors: [{ domain: 'global', reason, message }], code: status, message } });

/** An events.insert / events.get response, the way Google returns it for a Meet booking. */
function googleEvent(id: string, body: Record<string, unknown>, organizer: string): Record<string, unknown> {
  const meetCode = `${id.slice(2, 5)}-${id.slice(5, 9)}-${id.slice(9, 12)}`.replace(/[0-9]/g, (d) => 'abcdefghij'[Number(d)]!);
  const cr = (body.conferenceData as { createRequest?: { requestId: string } } | undefined)?.createRequest;
  return {
    kind: 'calendar#event', etag: '"3417845201234000"', id, status: 'confirmed',
    htmlLink: `https://www.google.com/calendar/event?eid=${Buffer.from(`${id} ${organizer}`).toString('base64url')}`,
    created: '2026-11-12T15:00:01.000Z', updated: '2026-11-12T15:00:01.512Z', summary: body.summary, description: body.description,
    creator: { email: organizer, self: true }, organizer: { email: organizer, self: true },
    start: { ...(body.start as object), timeZone: 'UTC' }, end: { ...(body.end as object), timeZone: 'UTC' },
    iCalUID: `${id}@google.com`, sequence: 0,
    attendees: (body.attendees as { email: string }[]).map((a) => ({ email: a.email, responseStatus: 'needsAction' })),
    ...(cr ? {
      hangoutLink: `https://meet.google.com/${meetCode}`,
      conferenceData: {
        createRequest: { requestId: cr.requestId, conferenceSolutionKey: { type: 'hangoutsMeet' }, status: { statusCode: 'success' } },
        entryPoints: [
          { entryPointType: 'video', uri: `https://meet.google.com/${meetCode}`, label: `meet.google.com/${meetCode}` },
          { entryPointType: 'more', uri: `https://tel.meet/${meetCode}?pin=4417384029114`, pin: '4417384029114' },
          { regionCode: 'US', entryPointType: 'phone', uri: 'tel:+1-252-555-0187', label: '+1 252-555-0187', pin: '338017269' },
        ],
        conferenceSolution: { key: { type: 'hangoutsMeet' }, name: 'Google Meet', iconUri: 'https://fonts.gstatic.com/s/i/productlogos/meet_2020q4/v6/web-512dp/logo_meet_2020q4_color_2x_web_512dp.png' },
        conferenceId: meetCode,
      },
    } : {}),
    reminders: { useDefault: true }, eventType: 'default',
  };
}

// ── Google-shaped fake transport (the real adapter runs against it) ───────────────────────────────────
interface Call { method: string; url: URL; body: string; auth: string | undefined; contentType: string | undefined }
const s = {
  calls: [] as Call[], grant: { email: 'seller@acme-sales.test', scope: FULL_SCOPE, refresh: true },
  events: new Map<string, Record<string, unknown>>(), gmailSend: 'ok' as 'ok' | 'network' | 500 | 503 | 'noid', insertStatus: 200, deleteStatus: 204, freeBusy: FREEBUSY as unknown,
};
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const EVENTS_URL = '/calendar/v3/calendars/primary/events';
const fetchFn: GoogleFetch = async (input, init) => {
  const url = new URL(input);
  const call: Call = { method: init.method, url, body: init.body ?? '', auth: init.headers?.Authorization, contentType: init.headers?.['Content-Type'] };
  s.calls.push(call);
  const p = url.pathname;
  if (url.host === 'oauth2.googleapis.com' && p === '/token') {
    const form = new URLSearchParams(call.body);
    if (form.get('grant_type') === 'authorization_code') {
      return json(200, { access_token: accessToken(), expires_in: 3599, ...(s.grant.refresh ? { refresh_token: refreshToken() } : {}), scope: s.grant.scope, token_type: 'Bearer', id_token: idToken(s.grant.email) });
    }
    if (form.get('grant_type') === 'refresh_token') return json(200, { access_token: accessToken(), expires_in: 3599, scope: FULL_SCOPE, token_type: 'Bearer' });
  }
  if (url.host === 'oauth2.googleapis.com' && p === '/revoke') return json(200, {});
  if (url.host === 'gmail.googleapis.com' && p === '/gmail/v1/users/me/messages/send' && init.method === 'POST') {
    if (s.gmailSend === 'network') throw new TypeError('fetch failed: socket hang up');
    if (s.gmailSend === 'noid') return json(200, { labelIds: ['SENT'] });
    if (typeof s.gmailSend === 'number') return json(s.gmailSend, ERR(s.gmailSend, 'backendError', 'Backend Error'));
    return json(200, { id: '19a0000000000001', threadId: '19b0000000000001', labelIds: ['SENT'] });
  }
  if (url.host === 'www.googleapis.com' && p === '/calendar/v3/freeBusy' && init.method === 'POST') return json(200, s.freeBusy);
  if (url.host === 'www.googleapis.com' && p === EVENTS_URL && init.method === 'POST') {
    if (s.insertStatus !== 200) {
      return json(s.insertStatus, s.insertStatus === 401
        ? fixture('gmail-401-invalid-credentials.json')
        : ERR(403, 'insufficientPermissions', 'Request had insufficient authentication scopes.'));
    }
    const body = JSON.parse(call.body) as Record<string, unknown>;
    const id = body.id as string;
    if (s.events.has(id)) return json(409, ERR(409, 'duplicate', 'The requested identifier already exists.'));
    const ev = googleEvent(id, body, 'seller@acme-sales.test');
    s.events.set(id, ev);
    return json(200, ev);
  }
  const one = new RegExp(`^${EVENTS_URL}/([^/]+)$`).exec(p);
  if (url.host === 'www.googleapis.com' && one) {
    const id = decodeURIComponent(one[1]!);
    if (init.method === 'GET') return s.events.has(id) ? json(200, s.events.get(id)) : json(404, ERR(404, 'notFound', 'Not Found'));
    if (init.method === 'DELETE') {
      if (s.deleteStatus !== 204) return json(s.deleteStatus, ERR(s.deleteStatus, s.deleteStatus === 410 ? 'deleted' : 'notFound', 'Resource has been deleted'));
      if (!s.events.has(id)) return json(410, ERR(410, 'deleted', 'Resource has been deleted'));
      s.events.delete(id);
      return json(204, undefined);
    }
  }
  // Sync (Phase 1 read path) against the shared fixtures.
  if (init.method === 'GET' && url.host === 'gmail.googleapis.com') {
    if (p === '/gmail/v1/users/me/profile') return json(200, fixture('gmail-profile.json'));
    if (p === '/gmail/v1/users/me/messages') {
      return json(200, fixture(url.searchParams.get('pageToken') === 'page-token-2' ? 'gmail-messages-list-page2.json' : 'gmail-messages-list-page1.json'));
    }
    const m = /^\/gmail\/v1\/users\/me\/messages\/([0-9a-f]+)$/.exec(p);
    const metadata = fixture('gmail-messages-metadata.json') as Record<string, unknown>;
    if (m) return metadata[m[1]!] ? json(200, metadata[m[1]!]) : json(404, fixture('gmail-history-not-found.json'));
  }
  if (init.method === 'GET' && url.host === 'www.googleapis.com' && p === EVENTS_URL) return json(200, fixture('calendar-events.json'));
  throw new Error(`unexpected request ${init.method} ${input}`);
};
const calendarWrites = () => s.calls.filter((c) => c.url.host === 'www.googleapis.com' && c.method !== 'GET');

let w: World;
beforeAll(async () => { w = await world(); });
beforeEach(() => {
  s.calls = []; s.gmailSend = 'ok'; s.insertStatus = 200; s.deleteStatus = 204; s.freeBusy = FREEBUSY; s.events.clear();
  s.grant = { email: 'seller@acme-sales.test', scope: FULL_SCOPE, refresh: true };
  setMailboxProvider(createGoogleProvider({ fetch: fetchFn, now: () => NOW }));
});

let mailboxes = 0;
/** Connects through startConnect + finishConnect, the way the routes do, granting `scope`. */
async function connect(ctx: Ctx, scope: string, email = `booker${++mailboxes}@acme-sales.test`): Promise<Row> {
  s.grant = { email, scope, refresh: true };
  const state = new URL(await startConnect(ctx)).searchParams.get('state')!;
  return finishConnect(ctx, { code: 'fixture-code', state });
}
const raw = async (id: string) => (await rows<Record<string, unknown>>(w.handle.db, sql`select * from "mailbox_connection" where "id" = ${id}`))[0]!;
const conn = async (id: string) => (await rows<Row>(w.handle.db, sql`select "status" as "Status", "granted_scopes" as "GrantedScopes" from "mailbox_connection" where "id" = ${id}`))[0]!;
const callback = (ctx: Ctx, query: string) => callbackResponse(new Request(`${BASE_URL}/api/mailbox/callback?${query}`), async () => ctx);
const tokenOf = async (id: string) => JSON.parse(decryptSecret((await raw(id)).token_ciphertext as string)) as Tokens;
const booking = (over: Partial<Parameters<typeof createCalendarEvent>[2]> = {}): Parameters<typeof createCalendarEvent>[2] => ({
  summary: 'Intro call: Dana Reyes and Sam Seller', startAt: '2026-11-18T15:00:00.000Z', endAt: '2026-11-18T15:30:00.000Z',
  attendees: ['dana.reyes@prospect.example'], description: 'Booked from company.example/b/sam-intro.\n\nWhat would you like to cover?\nQ1 rollout timing.',
  meet: true, requestId: 'bkg_01JD3W5ZQ4M8T2X7N9R6K1VHPC', ...over,
});

describe('scopes for new connects', () => {
  it('new connects ask for calendar.events alongside the read scopes and gmail.send, never full calendar access', async () => {
    expect(CALENDAR_WRITE_SCOPE).toBe(EVENTS);
    expect(GOOGLE_SCOPES).toContain(EVENTS);
    for (const sc of ['openid', 'email', 'https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/calendar.readonly', SEND]) expect(GOOGLE_SCOPES).toContain(sc);
    const url = new URL(await startConnect(w.owner));
    const scopes = url.searchParams.get('scope')!.split(' ');
    expect(scopes).toContain(EVENTS);
    expect(scopes).toContain('https://www.googleapis.com/auth/calendar.readonly');
    expect(scopes.join(' ')).not.toMatch(/auth\/calendar(\s|$)/);
    expect(url.searchParams.get('access_type')).toBe('offline');
  });

  it('records the granted scopes; calendar.events granted and Connected means canWriteCalendar', async () => {
    const c = await connect(w.owner, FULL_SCOPE);
    expect(c.GrantedScopes).toBe(FULL_SCOPE);
    expect(canWriteCalendar(c)).toBe(true);
    expect(canSend(c)).toBe(true);
  });

  it('a connect where the user unticked calendar access is recorded without it and cannot write the calendar', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    expect(canWriteCalendar(c)).toBe(false);
    expect(canSend(c)).toBe(true);
  });

  it('canWriteCalendar is false without the exact scope, without GrantedScopes, or unless Connected', () => {
    expect(canWriteCalendar({ Status: 'Connected', GrantedScopes: FULL_SCOPE })).toBe(true);
    expect(canWriteCalendar({ Status: 'Connected', GrantedScopes: `${READ_SCOPE} ${EVENTS}` })).toBe(true);
    expect(canWriteCalendar({ Status: 'Connected', GrantedScopes: SEND_SCOPE })).toBe(false);
    expect(canWriteCalendar({ Status: 'Connected', GrantedScopes: null })).toBe(false);
    expect(canWriteCalendar({ Status: 'Connected' })).toBe(false);
    expect(canWriteCalendar({ Status: 'Connected', GrantedScopes: `${READ_SCOPE} ${EVENTS}.readonly https://www.googleapis.com/auth/calendar.events.owned.readonly` })).toBe(false);
    expect(canWriteCalendar({ Status: 'Needs attention', GrantedScopes: FULL_SCOPE })).toBe(false);
    expect(canWriteCalendar({ Status: 'Disconnected', GrantedScopes: FULL_SCOPE })).toBe(false);
  });
});

describe('existing read-only connections keep syncing', () => {
  it('a connection without calendar.events (or any GrantedScopes) syncs mail and calendar, with no forced reconnect', async () => {
    const c = await connect(w.owner, READ_SCOPE);
    await w.handle.db.execute(sql`update "mailbox_connection" set "granted_scopes" = null where "id" = ${c.Id}`);
    const before = await raw(c.Id as string);
    const r = await syncConnection(w.owner, c.Id as string, { now: NOW });
    expect(r.more).toBe(false);
    const after = await raw(c.Id as string);
    expect(after.status).toBe('Connected');
    expect(after.last_error).toBeNull();
    expect(after.token_ciphertext).toBe(before.token_ciphertext);
    expect(s.calls.some((x) => x.method === 'GET' && x.url.pathname === EVENTS_URL)).toBe(true);
    expect(calendarWrites()).toHaveLength(0);
  });
});

describe('reconnect to take bookings', () => {
  it('startReconnect with reason calendar returns a consent URL asking for calendar.events and writes nothing', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    const before = await raw(c.Id as string);
    const url = new URL(await startReconnect(w.owner, c.Id as string, 'calendar'));
    expect(url.origin).toBe('https://accounts.google.com');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('include_granted_scopes')).toBe('true');
    expect(url.searchParams.get('scope')!.split(' ')).toContain(EVENTS);
    expect(url.searchParams.get('login_hint')).toBe(c.EmailAddress);
    expect((await raw(c.Id as string)).token_ciphertext).toBe(before.token_ciphertext);
    const other = await addUser(w, 'Cal', 'Sales');
    expect(await code(startReconnect(other.ctx, c.Id as string, 'calendar'))).toBe('NOT_FOUND');
  });

  it('the connect route starts a calendar reconnect for ?calendar=<id>', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    const res = await connectResponse(new Request(`${BASE_URL}/api/mailbox/connect?calendar=${c.Id}`), async () => w.owner);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('Location')!);
    expect(loc.searchParams.get('prompt')).toBe('consent');
    expect(loc.searchParams.get('login_hint')).toBe(c.EmailAddress);
    // The state is a reconnect of this connection: the callback updates it in place.
    s.grant = { email: c.EmailAddress as string, scope: FULL_SCOPE, refresh: false };
    const back = await callback(w.owner, `code=fixture-code-r&state=${encodeURIComponent(loc.searchParams.get('state')!)}`);
    expect(back.headers.get('Location')).toContain('mailbox=connected');
    expect(canWriteCalendar(await conn(c.Id as string))).toBe(true);
  });

  it('a successful calendar reconnect replaces the token on the same connection, keeps the refresh token and records calendar.events', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    const before = await tokenOf(c.Id as string);
    const state = new URL(await startReconnect(w.owner, c.Id as string, 'calendar')).searchParams.get('state')!;
    s.grant = { email: c.EmailAddress as string, scope: FULL_SCOPE, refresh: false };
    const res = await callback(w.owner, `code=fixture-code-2&state=${encodeURIComponent(state)}`);
    expect(res.headers.get('Location')).toContain('mailbox=connected');
    const after = await tokenOf(c.Id as string);
    expect(after.accessToken).not.toBe(before.accessToken);
    expect(after.refreshToken).toBe(before.refreshToken);
    expect((await raw(c.Id as string)).granted_scopes).toBe(FULL_SCOPE);
    expect(canWriteCalendar(await conn(c.Id as string))).toBe(true);
  });

  it('a cancelled calendar reconnect leaves the old token working: it still syncs and can still send', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    const before = await raw(c.Id as string);
    const state = new URL(await startReconnect(w.owner, c.Id as string, 'calendar')).searchParams.get('state')!;
    const res = await callback(w.owner, `error=access_denied&state=${encodeURIComponent(state)}`);
    expect(res.headers.get('Location')).toContain('mailbox=cancelled');
    const after = await raw(c.Id as string);
    expect(after.token_ciphertext).toBe(before.token_ciphertext);
    expect(after.granted_scopes).toBe(SEND_SCOPE);
    expect(after.status).toBe('Connected');
    await syncConnection(w.owner, c.Id as string, { now: NOW });
    const synced = await raw(c.Id as string);
    expect(synced.status).toBe('Connected');
    expect(synced.last_error).toBeNull();
    expect(canSend(await conn(c.Id as string))).toBe(true);
  });

  it('a calendar reconnect whose grant lacks calendar.events changes nothing and revokes nothing', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    const before = await raw(c.Id as string);
    const state = new URL(await startReconnect(w.owner, c.Id as string, 'calendar')).searchParams.get('state')!;
    s.grant = { email: c.EmailAddress as string, scope: SEND_SCOPE, refresh: true };
    s.calls = [];
    const res = await callback(w.owner, `code=fixture-code-3&state=${encodeURIComponent(state)}`);
    expect(res.headers.get('Location')).toMatch(/mailbox=error&code=VALIDATION/);
    const after = await raw(c.Id as string);
    expect(after.token_ciphertext).toBe(before.token_ciphertext);
    expect(after.granted_scopes).toBe(SEND_SCOPE);
    expect(s.calls.some((x) => x.url.pathname === '/revoke')).toBe(false);
  });

  it('a calendar reconnect that grants calendar.events but not sending still succeeds; a send reconnect still needs gmail.send', async () => {
    const c = await connect(w.owner, READ_SCOPE);
    const st = new URL(await startReconnect(w.owner, c.Id as string, 'calendar')).searchParams.get('state')!;
    s.grant = { email: c.EmailAddress as string, scope: `${READ_SCOPE} ${EVENTS}`, refresh: true };
    expect((await callback(w.owner, `code=fixture-code-5&state=${encodeURIComponent(st)}`)).headers.get('Location')).toContain('mailbox=connected');
    expect(canWriteCalendar(await conn(c.Id as string))).toBe(true);
    expect(canSend(await conn(c.Id as string))).toBe(false);

    const st2 = new URL(await startReconnect(w.owner, c.Id as string)).searchParams.get('state')!;
    s.grant = { email: c.EmailAddress as string, scope: `${READ_SCOPE} ${EVENTS}`, refresh: true };
    expect((await callback(w.owner, `code=fixture-code-6&state=${encodeURIComponent(st2)}`)).headers.get('Location')).toMatch(/mailbox=error&code=VALIDATION/);
  });
});

describe('freeBusy', () => {
  it('queries the primary calendar through the freeBusy API and returns the busy intervals', async () => {
    const c = await connect(w.owner, FULL_SCOPE);
    const token = (await tokenOf(c.Id as string)).accessToken;
    s.calls = [];
    const from = new Date('2026-11-16T00:00:00.000Z');
    const to = new Date('2026-11-21T00:00:00.000Z');
    const busy = await freeBusy(w.owner, c.Id as string, from, to);
    expect(s.calls).toHaveLength(1);
    const [call] = s.calls;
    expect(call!.method).toBe('POST');
    expect(call!.url.href).toBe('https://www.googleapis.com/calendar/v3/freeBusy');
    expect(call!.auth).toBe(`Bearer ${token}`);
    expect(call!.contentType).toBe('application/json');
    expect(JSON.parse(call!.body)).toEqual({ timeMin: '2026-11-16T00:00:00.000Z', timeMax: '2026-11-21T00:00:00.000Z', items: [{ id: 'primary' }] });
    expect(busy).toEqual(FREEBUSY.calendars.primary.busy);
  });

  it('refreshes an expired token first and saves it', async () => {
    const c = await connect(w.owner, FULL_SCOPE);
    const t = await tokenOf(c.Id as string);
    const expired = { ...t, expiresAt: '2026-11-12T14:00:00.000Z' };
    await w.handle.db.execute(sql`update "mailbox_connection" set "token_ciphertext" = ${encryptSecret(JSON.stringify(expired))}, "token_expires_at" = ${expired.expiresAt} where "id" = ${c.Id}`);
    s.calls = [];
    await freeBusy(w.owner, c.Id as string, new Date('2026-11-16T00:00:00Z'), new Date('2026-11-17T00:00:00Z'));
    expect(s.calls.map((x) => x.url.pathname)).toEqual(['/token', '/calendar/v3/freeBusy']);
    const now = await tokenOf(c.Id as string);
    expect(now.accessToken).not.toBe(t.accessToken);
    expect(now.refreshToken).toBe(t.refreshToken);
    expect(s.calls[1]!.auth).toBe(`Bearer ${now.accessToken}`);
  });

  it('a calendar error in the response is UNAVAILABLE; a bad range is VALIDATION with no request; someone else\'s connection is NOT_FOUND', async () => {
    const c = await connect(w.owner, FULL_SCOPE);
    s.freeBusy = FREEBUSY_ERROR;
    expect(await code(freeBusy(w.owner, c.Id as string, new Date('2026-11-16T00:00:00Z'), new Date('2026-11-17T00:00:00Z')))).toBe('UNAVAILABLE');
    s.calls = [];
    expect(await code(freeBusy(w.owner, c.Id as string, new Date('2026-11-17T00:00:00Z'), new Date('2026-11-16T00:00:00Z')))).toBe('VALIDATION');
    const other = await addUser(w, 'Faye', 'Sales');
    expect(await code(freeBusy(other.ctx, c.Id as string, new Date('2026-11-16T00:00:00Z'), new Date('2026-11-17T00:00:00Z')))).toBe('NOT_FOUND');
    expect(s.calls).toHaveLength(0);
  });
});

describe('createCalendarEvent', () => {
  it('inserts on the primary calendar with a Meet create request, notifies attendees, and returns the event id and Meet link', async () => {
    const c = await connect(w.owner, FULL_SCOPE);
    const token = (await tokenOf(c.Id as string)).accessToken;
    s.calls = [];
    const out = await createCalendarEvent(w.owner, c.Id as string, booking());
    expect(s.calls).toHaveLength(1);
    const [call] = s.calls;
    expect(call!.method).toBe('POST');
    expect(call!.url.origin + call!.url.pathname).toBe('https://www.googleapis.com/calendar/v3/calendars/primary/events');
    expect(call!.url.searchParams.get('conferenceDataVersion')).toBe('1');
    expect(call!.url.searchParams.get('sendUpdates')).toBe('all');
    expect(call!.auth).toBe(`Bearer ${token}`);
    expect(call!.contentType).toBe('application/json');
    const body = JSON.parse(call!.body) as Record<string, unknown>;
    expect(body.id).toMatch(/^[a-v0-9]{5,1024}$/); // Google's base32hex event id alphabet
    expect(body.summary).toBe('Intro call: Dana Reyes and Sam Seller');
    expect(body.description).toContain('Q1 rollout timing.');
    expect(body.start).toEqual({ dateTime: '2026-11-18T15:00:00.000Z' });
    expect(body.end).toEqual({ dateTime: '2026-11-18T15:30:00.000Z' });
    expect(body.attendees).toEqual([{ email: 'dana.reyes@prospect.example' }]);
    expect(body.conferenceData).toEqual({ createRequest: { requestId: 'bkg_01JD3W5ZQ4M8T2X7N9R6K1VHPC', conferenceSolutionKey: { type: 'hangoutsMeet' } } });
    expect(out.eventId).toBe(body.id);
    expect(out.meetUrl).toMatch(/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
  });

  it('without meet there is no conference request and no Meet link', async () => {
    const c = await connect(w.owner, FULL_SCOPE);
    s.calls = [];
    const out = await createCalendarEvent(w.owner, c.Id as string, booking({ meet: false, requestId: 'bkg_01JD3W5ZQ4M8T2X7N9R6K1NOMEET', description: undefined }));
    const body = JSON.parse(s.calls[0]!.body) as Record<string, unknown>;
    expect(body.conferenceData).toBeUndefined();
    expect(body.description).toBeUndefined();
    expect(s.calls[0]!.url.searchParams.get('sendUpdates')).toBe('all');
    expect(out.meetUrl).toBeUndefined();
    expect(out.eventId).toBe(body.id);
  });

  it('is idempotent on requestId: a retry returns the same event and Google holds one event', async () => {
    const c = await connect(w.owner, FULL_SCOPE);
    const first = await createCalendarEvent(w.owner, c.Id as string, booking({ requestId: 'bkg_retry_01JD3W5ZQ4M8T2X7N9' }));
    const again = await createCalendarEvent(w.owner, c.Id as string, booking({ requestId: 'bkg_retry_01JD3W5ZQ4M8T2X7N9' }));
    expect(again).toEqual(first);
    expect(s.events.size).toBe(1);
    const inserts = s.calls.filter((x) => x.method === 'POST' && x.url.pathname === EVENTS_URL);
    expect(inserts).toHaveLength(2);
    expect(JSON.parse(inserts[1]!.body).id).toBe(JSON.parse(inserts[0]!.body).id);
    const other = await createCalendarEvent(w.owner, c.Id as string, booking({ requestId: 'bkg_retry_01JD3W5ZQ4M8T2X7N8' }));
    expect(other.eventId).not.toBe(first.eventId);
    expect(s.events.size).toBe(2);
  });

  it('refuses before any Google request when the connection cannot write the calendar, or is someone else\'s', async () => {
    const ro = await connect(w.owner, SEND_SCOPE);
    const full = await connect(w.owner, FULL_SCOPE);
    const other = await addUser(w, 'Gus', 'Sales');
    s.calls = [];
    expect(await code(createCalendarEvent(w.owner, ro.Id as string, booking()))).toBe('UNAVAILABLE');
    expect(await code(createCalendarEvent(other.ctx, full.Id as string, booking()))).toBe('NOT_FOUND');
    await w.handle.db.execute(sql`update "mailbox_connection" set "status" = 'Disconnected' where "id" = ${full.Id}`);
    expect(await code(createCalendarEvent(w.owner, full.Id as string, booking()))).toBe('UNAVAILABLE');
    expect(s.calls).toHaveLength(0);
  });

  it('validates the input with no Google request', async () => {
    const c = await connect(w.owner, FULL_SCOPE);
    s.calls = [];
    expect(await code(createCalendarEvent(w.owner, c.Id as string, booking({ endAt: '2026-11-18T14:00:00.000Z' })))).toBe('VALIDATION');
    expect(await code(createCalendarEvent(w.owner, c.Id as string, booking({ startAt: 'next tuesday' })))).toBe('VALIDATION');
    expect(await code(createCalendarEvent(w.owner, c.Id as string, booking({ requestId: '' })))).toBe('VALIDATION');
    expect(await code(createCalendarEvent(w.owner, c.Id as string, booking({ attendees: ['not an address'] })))).toBe('VALIDATION');
    expect(await code(createCalendarEvent(w.owner, c.Id as string, booking({ summary: ' ' })))).toBe('VALIDATION');
    expect(s.calls).toHaveLength(0);
  });

  it('Google refusing the write for scope fails without stopping sync; a dead sign-in needs attention; no token in errors', async () => {
    const c = await connect(w.owner, FULL_SCOPE);
    s.insertStatus = 403;
    const e = await createCalendarEvent(w.owner, c.Id as string, booking()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(OpsError);
    expect((e as OpsError).code).toBe('UNAVAILABLE');
    expect(JSON.stringify(e)).not.toMatch(/ya29|1\/\//);
    expect((await raw(c.Id as string)).status).toBe('Connected');
    s.insertStatus = 401;
    expect(await code(createCalendarEvent(w.owner, c.Id as string, booking()))).toBe('UNAVAILABLE');
    expect((await raw(c.Id as string)).status).toBe('Needs attention');
  });
});

describe('cancelCalendarEvent', () => {
  it('deletes the event on the primary calendar and notifies attendees; a second cancel is a no-op', async () => {
    const c = await connect(w.owner, FULL_SCOPE);
    const { eventId } = await createCalendarEvent(w.owner, c.Id as string, booking({ requestId: 'bkg_cancel_01JD3W5ZQ4M8T2X7' }));
    const token = (await tokenOf(c.Id as string)).accessToken;
    s.calls = [];
    await cancelCalendarEvent(w.owner, c.Id as string, eventId);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.method).toBe('DELETE');
    expect(s.calls[0]!.url.origin + s.calls[0]!.url.pathname).toBe(`https://www.googleapis.com/calendar/v3/calendars/primary/events/${eventId}`);
    expect(s.calls[0]!.url.searchParams.get('sendUpdates')).toBe('all');
    expect(s.calls[0]!.auth).toBe(`Bearer ${token}`);
    expect(s.events.has(eventId)).toBe(false);
    await cancelCalendarEvent(w.owner, c.Id as string, eventId); // Google answers 410 Gone
    s.deleteStatus = 404;
    await cancelCalendarEvent(w.owner, c.Id as string, eventId);
  });

  it('refuses without the write scope, for someone else\'s connection, and for an empty event id, with no Google request', async () => {
    const ro = await connect(w.owner, SEND_SCOPE);
    const full = await connect(w.owner, FULL_SCOPE);
    const other = await addUser(w, 'Hal', 'Sales');
    s.calls = [];
    expect(await code(cancelCalendarEvent(w.owner, ro.Id as string, 'fo0123456789abcdef'))).toBe('UNAVAILABLE');
    expect(await code(cancelCalendarEvent(other.ctx, full.Id as string, 'fo0123456789abcdef'))).toBe('NOT_FOUND');
    expect(await code(cancelCalendarEvent(w.owner, full.Id as string, ''))).toBe('VALIDATION');
    expect(s.calls).toHaveLength(0);
  });
});

describe('settings mailbox screen', () => {
  const row = (over: Record<string, unknown>) => ({
    Id: 'mbx_1', EmailAddress: 'seller@acme-sales.test', Provider: 'Google', Status: 'Connected', SyncMail: true, SyncCalendar: true, StoreBodies: false,
    ExcludedDomains: [], LastSyncAt: '2026-11-12T14:50:00Z', LastError: null, GrantedScopes: null, ...over,
  });
  const render = async (r: Record<string, unknown>) => {
    const { MailboxSection } = await import('../src/app/(app)/settings/mailbox');
    return renderToStaticMarkup(createElement(MailboxSection, { configured: true, envVars: [], connections: [r] as never }));
  };

  it('a connection without calendar.events shows "Reconnect to take bookings" with a calendar reconnect link; sync status unchanged', async () => {
    const html = await render(row({ GrantedScopes: SEND_SCOPE }));
    expect(html).toContain('Reconnect to take bookings');
    expect(html).toContain('href="/api/mailbox/connect?calendar=mbx_1"');
    expect(html).toContain('Last synced');
    expect(html).toContain('>Connected<');
    expect(await render(row({ GrantedScopes: null }))).toContain('Reconnect to take bookings');
  });

  it('a connection with calendar.events shows no bookings banner; a disconnected one shows none either', async () => {
    expect(await render(row({ GrantedScopes: FULL_SCOPE }))).not.toContain('Reconnect to take bookings');
    expect(await render(row({ GrantedScopes: SEND_SCOPE, Status: 'Disconnected' }))).not.toContain('Reconnect to take bookings');
  });
});

describe('gmailChannel: an ambiguous send is never retried', () => {
  const msg = { from: 'Sam Seller <seller@acme-sales.test>', to: 'dana@prospect.example', subject: 'Quick question', text: 'Hi Dana', headers: {}, tags: {} };
  it('a network failure, a 5xx or a 2xx without an id mid-send throws outcome-unknown (not an OpsError) and leaves Status alone', async () => {
    const c = await connect(w.owner, FULL_SCOPE);
    for (const mode of ['network', 500, 503, 'noid'] as const) {
      s.gmailSend = mode;
      const e = await gmailChannel(w.owner, c.Id as string).send(msg).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(DeliveryOutcomeUnknown);
      expect(e).not.toBeInstanceOf(OpsError);
      expect(String((e as Error).message)).not.toMatch(/ya29|1\/\//);
    }
    expect((await raw(c.Id as string)).status).toBe('Connected');
    s.gmailSend = 'ok';
    expect((await gmailChannel(w.owner, c.Id as string).send(msg)).providerMessageId).toBe('19a0000000000001');
  });
});
