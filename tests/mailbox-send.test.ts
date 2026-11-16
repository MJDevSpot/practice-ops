import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rows, type Row } from '../src/db/client';
import {
  callbackResponse, canSend, connectResponse, createGoogleProvider, finishConnect, gmailChannel, GOOGLE_SCOPES, setMailboxProvider, startConnect,
  startReconnect, syncConnection, type GoogleFetch, type Tokens,
} from '../src/integrations/mailbox';
import { deliver } from '../src/integrations/outbound';
import type { GateTicket, OutboundMessage } from '../src/marketing/types';
import type { Ctx } from '../src/platform/context';
import { OpsError } from '../src/platform/errors';
import { decryptSecret, encryptSecret } from '../src/public/crypto';
import { addUser, world, type World } from './helpers';

// deliver() checks the gate ticket; the gate (2.3) may still be a stub here, so it is replaced by an equality-and-age check.
vi.mock('../src/marketing/gate', async () => {
  const { OpsError: E } = await import('../src/platform/errors');
  return {
    evaluate: vi.fn(), explain: vi.fn(),
    assertTicket: (t: { sendId: string; address: string; issuedAt: string }, sendId: string, address: string, now: Date) => {
      if (t.sendId !== sendId || t.address !== address || now.getTime() - Date.parse(t.issuedAt) > 5 * 60_000) {
        throw new E('PERMISSION_DENIED', 'This message has not passed the send gate.');
      }
    },
  };
});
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
const READ_SCOPE = 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly';
const SEND_SCOPE = `${READ_SCOPE} ${SEND}`;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(__dirname, 'fixtures', 'google', name), 'utf8'));

const ENV = {
  GOOGLE_OAUTH_CLIENT_ID: 'fixture-client.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-client-secret',
  OPS_BASE_URL: BASE_URL, VERCEL_ENV: 'preview', MKT_SANDBOX_INBOX: 'sandbox@example.test',
};
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; } });
afterEach(() => { for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
afterAll(() => setMailboxProvider(null));

// ── Tokens the size Google issues: access tokens over 200 characters, refresh tokens over 100 ───────────────
let issued = 0;
const accessToken = () => `ya29.a0AfB_byC${String(++issued).padStart(4, '0')}${'x7Kq2Lm9'.repeat(30)}`; // ~260 chars
const refreshToken = () => `1//0g${String(issued).padStart(4, '0')}${'Zr8Tn3Wq'.repeat(14)}`; // ~120 chars
const idToken = (email: string) =>
  `eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.${Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', email, email_verified: true })).toString('base64url')}.c2ln`;

// ── Google-shaped fake transport (the real adapter runs against it) ───────────────────────────────────
interface Call { method: string; url: URL; body: string; auth: string | undefined; contentType: string | undefined }
const s = { calls: [] as Call[], grant: { email: 'seller@acme-sales.test', scope: SEND_SCOPE, refresh: true }, sendStatus: 200, sent: 0 };
const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const fetchFn: GoogleFetch = async (input, init) => {
  const url = new URL(input);
  const call: Call = { method: init.method, url, body: init.body ?? '', auth: init.headers?.Authorization, contentType: init.headers?.['Content-Type'] };
  s.calls.push(call);
  const p = url.pathname;
  if (url.host === 'oauth2.googleapis.com' && p === '/token') {
    const form = new URLSearchParams(call.body);
    if (form.get('grant_type') === 'authorization_code') {
      const access = accessToken();
      return json(200, { access_token: access, expires_in: 3599, ...(s.grant.refresh ? { refresh_token: refreshToken() } : {}), scope: s.grant.scope, token_type: 'Bearer', id_token: idToken(s.grant.email) });
    }
    if (form.get('grant_type') === 'refresh_token') return json(200, { access_token: accessToken(), expires_in: 3599, scope: SEND_SCOPE, token_type: 'Bearer' });
  }
  if (url.host === 'oauth2.googleapis.com' && p === '/revoke') return json(200, {});
  if (url.host === 'gmail.googleapis.com' && p === '/gmail/v1/users/me/messages/send' && init.method === 'POST') {
    if (s.sendStatus !== 200) return json(s.sendStatus, fixture(s.sendStatus === 401 ? 'gmail-401-invalid-credentials.json' : 'gmail-403-insufficient-permissions.json'));
    const body = JSON.parse(call.body) as { raw: string; threadId?: string };
    s.sent++;
    return json(200, { id: `19a${String(s.sent).padStart(13, '0')}`, threadId: body.threadId ?? `19b${String(s.sent).padStart(13, '0')}`, labelIds: ['SENT'] });
  }
  if (init.method === 'GET' && url.host === 'gmail.googleapis.com') {
    if (p === '/gmail/v1/users/me/profile') return json(200, fixture('gmail-profile.json'));
    if (p === '/gmail/v1/users/me/messages') {
      return json(200, fixture(url.searchParams.get('pageToken') === 'page-token-2' ? 'gmail-messages-list-page2.json' : 'gmail-messages-list-page1.json'));
    }
    const m = /^\/gmail\/v1\/users\/me\/messages\/([0-9a-f]+)$/.exec(p);
    const metadata = fixture('gmail-messages-metadata.json') as Record<string, unknown>;
    if (m) return metadata[m[1]!] ? json(200, metadata[m[1]!]) : json(404, fixture('gmail-history-not-found.json'));
  }
  if (init.method === 'GET' && url.host === 'www.googleapis.com' && p === '/calendar/v3/calendars/primary/events') return json(200, fixture('calendar-events.json'));
  throw new Error(`unexpected request ${init.method} ${input}`);
};
const sends = () => s.calls.filter((c) => c.url.pathname.endsWith('/messages/send'));

let w: World;
beforeAll(async () => { w = await world(); });
beforeEach(() => {
  s.calls = []; s.sendStatus = 200; s.grant = { email: 'seller@acme-sales.test', scope: SEND_SCOPE, refresh: true };
  setMailboxProvider(createGoogleProvider({ fetch: fetchFn, now: () => NOW }));
});

let mailboxes = 0;
/** Connects through startConnect + finishConnect, the way the routes do, granting `scope`. */
async function connect(ctx: Ctx, scope: string, email = `seller${++mailboxes}@acme-sales.test`): Promise<Row> {
  s.grant = { email, scope, refresh: true };
  const state = new URL(await startConnect(ctx)).searchParams.get('state')!;
  return finishConnect(ctx, { code: 'fixture-code', state });
}
const raw = async (id: string) => (await rows<Record<string, unknown>>(w.handle.db, sql`select * from "mailbox_connection" where "id" = ${id}`))[0]!;
const conn = async (ctx: Ctx, id: string) => (await rows<Row>(w.handle.db, sql`select "status" as "Status", "granted_scopes" as "GrantedScopes" from "mailbox_connection" where "id" = ${id}`))[0]!;
/** The callback the provider redirects to, as the route receives it. */
const callback = (ctx: Ctx, query: string) => callbackResponse(new Request(`${BASE_URL}/api/mailbox/callback?${query}`), async () => ctx);

/** Splits a raw MIME message into lower-cased headers (unfolded) and the body. */
function mime(b64: string): { headers: Record<string, string>; body: string; text: string } {
  const text = Buffer.from(b64, 'base64url').toString('utf8');
  const at = text.indexOf('\r\n\r\n');
  const head = text.slice(0, at).replace(/\r\n[ \t]+/g, ' ');
  const headers: Record<string, string> = {};
  for (const line of head.split('\r\n')) { const i = line.indexOf(':'); headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim(); }
  return { headers, body: text.slice(at + 4), text };
}
const message = (over: Partial<OutboundMessage> = {}): OutboundMessage => ({
  from: 'Sam Seller <seller@acme-sales.test>', to: 'dana@prospect.example', subject: 'Quick question about Q1',
  text: 'Hi Dana,\n\nDo you have 15 minutes next week?\n\nSam', headers: {}, tags: {}, ...over,
});
const ticket = (sendId: string, address: string, issuedAt = NOW) => ({ sendId, address, issuedAt: issuedAt.toISOString() }) as unknown as GateTicket;

describe('scopes recorded at connect (amendment 2)', () => {
  it('new connects request the read scopes plus gmail.send, with offline access', async () => {
    for (const sc of ['openid', 'email', 'https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/calendar.readonly', SEND]) {
      expect(GOOGLE_SCOPES).toContain(sc);
    }
    const url = new URL(await startConnect(w.owner));
    const scopes = url.searchParams.get('scope')!.split(' ');
    expect(scopes).toContain(SEND);
    expect(scopes).toContain('https://www.googleapis.com/auth/gmail.readonly');
    expect(scopes.join(' ')).not.toMatch(/gmail\.(modify|compose)|mail\.google\.com|auth\/calendar(\s|$)/);
    expect(url.searchParams.get('access_type')).toBe('offline');
  });

  it('records the granted scopes from the token response; send granted and Connected means canSend', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    expect(c.GrantedScopes).toBe(SEND_SCOPE);
    expect(canSend(c)).toBe(true);
    const tokens = JSON.parse(decryptSecret((await raw(c.Id as string)).token_ciphertext as string)) as Tokens;
    expect(tokens.accessToken.length).toBeGreaterThan(200);
    expect(tokens.refreshToken!.length).toBeGreaterThan(100);
  });

  it('a connect where the user unticked sending is recorded read-only and cannot send', async () => {
    const c = await connect(w.owner, READ_SCOPE);
    expect(c.GrantedScopes).toBe(READ_SCOPE);
    expect(canSend(c)).toBe(false);
  });

  it('canSend needs both gmail.send and Status Connected; a connection without GrantedScopes is read-only', () => {
    expect(canSend({ Status: 'Connected', GrantedScopes: SEND_SCOPE })).toBe(true);
    expect(canSend({ Status: 'Needs attention', GrantedScopes: SEND_SCOPE })).toBe(false);
    expect(canSend({ Status: 'Disconnected', GrantedScopes: SEND_SCOPE })).toBe(false);
    expect(canSend({ Status: 'Connected', GrantedScopes: null })).toBe(false);
    expect(canSend({ Status: 'Connected' })).toBe(false);
    expect(canSend({ Status: 'Connected', GrantedScopes: READ_SCOPE })).toBe(false);
    expect(canSend({ Status: 'Connected', GrantedScopes: `${SEND}x https://www.googleapis.com/auth/gmail.sendas` })).toBe(false);
  });
});

describe('existing read-only connections keep syncing (amendment 2)', () => {
  it('a Phase 1 connection with no GrantedScopes still syncs with the Google fixtures, with no forced reconnect', async () => {
    const c = await connect(w.owner, READ_SCOPE);
    // As Phase 1 left it: no GrantedScopes column value at all.
    await w.handle.db.execute(sql`update "mailbox_connection" set "granted_scopes" = null where "id" = ${c.Id}`);
    const before = await raw(c.Id as string);
    expect(canSend({ ...c, GrantedScopes: null })).toBe(false);

    const r = await syncConnection(w.owner, c.Id as string, { now: NOW });
    expect(r.more).toBe(false);
    const after = await raw(c.Id as string);
    expect(after.status).toBe('Connected');
    expect(after.last_error).toBeNull();
    expect(after.last_sync_at).not.toBeNull();
    expect(after.mail_cursor).not.toBeNull();
    expect(after.token_ciphertext).toBe(before.token_ciphertext); // nothing asked the user to reconnect or replaced the sign-in
    expect(s.calls.some((x) => x.url.pathname === '/gmail/v1/users/me/messages' && x.method === 'GET')).toBe(true);
    expect(sends()).toHaveLength(0);
  });
});

describe('reconnect to grant sending', () => {
  it('returns a consent URL that forces consent and keeps granted scopes, for the caller\'s own connection only', async () => {
    const c = await connect(w.owner, READ_SCOPE);
    const before = await raw(c.Id as string);
    const url = new URL(await startReconnect(w.owner, c.Id as string));
    expect(url.origin).toBe('https://accounts.google.com');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('include_granted_scopes')).toBe('true');
    expect(url.searchParams.get('scope')!.split(' ')).toContain(SEND);
    expect(url.searchParams.get('login_hint')).toBe(c.EmailAddress);
    const after = await raw(c.Id as string);
    expect(after.token_ciphertext).toBe(before.token_ciphertext); // the old token stays until the callback stores a new one
    expect(after.status).toBe('Connected');

    const other = await addUser(w, 'Rhea', 'Sales');
    expect(await code(startReconnect(other.ctx, c.Id as string))).toBe('NOT_FOUND');
    expect(await code(startReconnect(w.owner, 'mbx_doesnotexist'))).toBe('NOT_FOUND');
  });

  it('the connect route starts a reconnect for ?reconnect=<id>', async () => {
    const c = await connect(w.owner, READ_SCOPE);
    const res = await connectResponse(new Request(`${BASE_URL}/api/mailbox/connect?reconnect=${c.Id}`), async () => w.owner);
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get('Location')!);
    expect(loc.searchParams.get('prompt')).toBe('consent');
    expect(loc.searchParams.get('include_granted_scopes')).toBe('true');
  });

  it('a successful reconnect replaces the token on the same connection and records gmail.send', async () => {
    const c = await connect(w.owner, READ_SCOPE);
    const before = await raw(c.Id as string);
    const state = new URL(await startReconnect(w.owner, c.Id as string)).searchParams.get('state')!;
    s.grant = { email: c.EmailAddress as string, scope: SEND_SCOPE, refresh: false }; // Google may omit the refresh token on re-consent
    const res = await callback(w.owner, `code=fixture-code-2&state=${encodeURIComponent(state)}`);
    expect(res.headers.get('Location')).toContain('mailbox=connected');
    const after = await raw(c.Id as string);
    expect(after.token_ciphertext).not.toBe(before.token_ciphertext);
    expect(after.granted_scopes).toBe(SEND_SCOPE);
    expect(canSend(await conn(w.owner, c.Id as string))).toBe(true);
    const oldT = JSON.parse(decryptSecret(before.token_ciphertext as string)) as Tokens;
    const newT = JSON.parse(decryptSecret(after.token_ciphertext as string)) as Tokens;
    expect(newT.refreshToken).toBe(oldT.refreshToken);
    expect(newT.accessToken).not.toBe(oldT.accessToken);
    expect((await rows(w.handle.db, sql`select 1 from "mailbox_connection" where lower("email_address") = ${c.EmailAddress}`))).toHaveLength(1);
  });

  it('a cancelled reconnect (error=access_denied) leaves the old token and Status untouched', async () => {
    const c = await connect(w.owner, READ_SCOPE);
    await w.handle.db.execute(sql`update "mailbox_connection" set "status" = 'Needs attention' where "id" = ${c.Id}`);
    const before = await raw(c.Id as string);
    const state = new URL(await startReconnect(w.owner, c.Id as string)).searchParams.get('state')!;
    const res = await callback(w.owner, `error=access_denied&state=${encodeURIComponent(state)}`);
    expect(res.headers.get('Location')).toContain('mailbox=cancelled');
    const after = await raw(c.Id as string);
    expect(after.token_ciphertext).toBe(before.token_ciphertext);
    expect(after.status).toBe('Needs attention');
    expect(after.granted_scopes).toBe(before.granted_scopes);
    expect(s.calls.filter((x) => x.url.pathname === '/token' || x.url.pathname === '/revoke')).toHaveLength(1); // only the first connect
  });

  it('a reconnect whose token response lacks gmail.send leaves the old token, scopes and Status untouched, and revokes nothing', async () => {
    const c = await connect(w.owner, READ_SCOPE);
    const before = await raw(c.Id as string);
    const state = new URL(await startReconnect(w.owner, c.Id as string)).searchParams.get('state')!;
    s.grant = { email: c.EmailAddress as string, scope: READ_SCOPE, refresh: true };
    s.calls = [];
    const res = await callback(w.owner, `code=fixture-code-3&state=${encodeURIComponent(state)}`);
    expect(res.headers.get('Location')).toMatch(/mailbox=error&code=VALIDATION/);
    const after = await raw(c.Id as string);
    expect(after.token_ciphertext).toBe(before.token_ciphertext);
    expect(after.status).toBe(before.status);
    expect(after.granted_scopes).toBe(READ_SCOPE);
    expect(s.calls.some((x) => x.url.pathname === '/revoke')).toBe(false); // revoking would also end the old grant
    // The old token still syncs.
    await syncConnection(w.owner, c.Id as string, { now: NOW });
    expect((await raw(c.Id as string)).status).toBe('Connected');
  });

  it('a reconnect that signs in to a different Google account changes nothing on the connection', async () => {
    const c = await connect(w.owner, READ_SCOPE);
    const before = await raw(c.Id as string);
    const state = new URL(await startReconnect(w.owner, c.Id as string)).searchParams.get('state')!;
    s.grant = { email: 'someone-else@other.test', scope: SEND_SCOPE, refresh: true };
    const res = await callback(w.owner, `code=fixture-code-4&state=${encodeURIComponent(state)}`);
    expect(res.headers.get('Location')).toMatch(/mailbox=error/);
    const after = await raw(c.Id as string);
    expect(after.token_ciphertext).toBe(before.token_ciphertext);
    expect(after.granted_scopes).toBe(before.granted_scopes);
    expect((await rows(w.handle.db, sql`select 1 from "mailbox_connection" where "email_address" = 'someone-else@other.test'`))).toHaveLength(0);
  });

  it('another user cannot finish a reconnect started for someone else\'s connection', async () => {
    const c = await connect(w.owner, READ_SCOPE);
    const state = new URL(await startReconnect(w.owner, c.Id as string)).searchParams.get('state')!;
    const other = await addUser(w, 'Otto', 'Sales');
    expect(await code(finishConnect(other.ctx, { code: 'x', state }))).toBe('UNAUTHENTICATED');
  });
});

describe('gmailChannel', () => {
  it('sends raw MIME through users/me/messages/send with the stored token and returns the Gmail ids', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    const token = (JSON.parse(decryptSecret((await raw(c.Id as string)).token_ciphertext as string)) as Tokens).accessToken;
    const ch = gmailChannel(w.owner, c.Id as string);
    expect(ch.name).toBe('Gmail');
    s.calls = [];
    const out = await ch.send(message({ html: '<p>Hi Dana,</p><p>Do you have 15 minutes?</p>', subject: 'Café at 10 — still on?', headers: { 'X-Ops-Send': 'snd_123' } }));
    const [call] = sends();
    expect(s.calls).toHaveLength(1);
    expect(call!.url.href).toBe('https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
    expect(call!.auth).toBe(`Bearer ${token}`);
    expect(call!.contentType).toBe('application/json');
    const body = JSON.parse(call!.body) as { raw: string; threadId?: string };
    expect(body.raw).toMatch(/^[A-Za-z0-9_-]+$/); // base64url, no padding
    expect(body.threadId).toBeUndefined();
    const m = mime(body.raw);
    expect(m.headers.from).toBe('Sam Seller <seller@acme-sales.test>');
    expect(m.headers.to).toBe('dana@prospect.example');
    expect(m.headers['mime-version']).toBe('1.0');
    expect(m.headers['x-ops-send']).toBe('snd_123');
    expect(m.headers.subject).toMatch(/^=\?UTF-8\?B\?/);
    expect(Buffer.from(m.headers.subject!.replace(/^=\?UTF-8\?B\?|\?=$/g, ''), 'base64').toString('utf8')).toBe('Café at 10 — still on?');
    expect(m.headers['content-type']).toMatch(/^multipart\/alternative; boundary="/);
    expect(m.headers['in-reply-to']).toBeUndefined();
    expect(m.body).toContain('text/plain; charset=UTF-8');
    expect(m.body).toContain('text/html; charset=UTF-8');
    expect(out).toEqual({ providerMessageId: '19a' + String(s.sent).padStart(13, '0'), threadId: '19b' + String(s.sent).padStart(13, '0') });
  });

  it('a follow-up stays on the thread: threadId in the request, In-Reply-To and References in the message', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    const out = await gmailChannel(w.owner, c.Id as string).send(message({
      subject: 'Re: Quick question about Q1', threadId: '18f00000000000aa', inReplyTo: '<CAF+first@mail.gmail.com>',
    }));
    const body = JSON.parse(sends().at(-1)!.body) as { raw: string; threadId?: string };
    expect(body.threadId).toBe('18f00000000000aa');
    const m = mime(body.raw);
    expect(m.headers['in-reply-to']).toBe('<CAF+first@mail.gmail.com>');
    expect(m.headers.references).toBe('<CAF+first@mail.gmail.com>');
    expect(m.headers['content-type']).toMatch(/^text\/plain; charset=UTF-8/);
    expect(out.threadId).toBe('18f00000000000aa');
  });

  it('refuses header injection through the subject or extra headers', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    await gmailChannel(w.owner, c.Id as string).send(message({ subject: 'Hello\r\nBcc: victim@evil.example', headers: { 'X-Note': 'a\r\nBcc: victim@evil.example', 'Bad Name:': 'x' } }));
    const m = mime((JSON.parse(sends().at(-1)!.body) as { raw: string }).raw);
    expect(m.headers.bcc).toBeUndefined();
    expect(m.text).not.toMatch(/^Bcc:/im);
  });

  it('never sends Cc or Bcc from the Gmail channel', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    await gmailChannel(w.owner, c.Id as string).send(message({ cc: ['boss@prospect.example'], bcc: ['crm@example.test'], headers: { Cc: 'boss@prospect.example', bcc: 'x@y.example' } }));
    const m = mime((JSON.parse(sends().at(-1)!.body) as { raw: string }).raw);
    expect(m.headers.cc).toBeUndefined();
    expect(m.headers.bcc).toBeUndefined();
    expect(m.text).not.toContain('boss@prospect.example');
  });

  it('refreshes an expired access token through the existing refresh path, saves it, then sends with it', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    const t = JSON.parse(decryptSecret((await raw(c.Id as string)).token_ciphertext as string)) as Tokens;
    const expired = { ...t, expiresAt: '2026-11-12T14:00:00.000Z' };
    await w.handle.db.execute(sql`update "mailbox_connection" set "token_ciphertext" = ${encryptSecret(JSON.stringify(expired))}, "token_expires_at" = ${expired.expiresAt} where "id" = ${c.Id}`);
    s.calls = [];
    await gmailChannel(w.owner, c.Id as string).send(message());
    expect(s.calls.map((x) => x.url.pathname)).toEqual(['/token', '/gmail/v1/users/me/messages/send']);
    const saved = JSON.parse(decryptSecret((await raw(c.Id as string)).token_ciphertext as string)) as Tokens;
    expect(saved.accessToken).not.toBe(t.accessToken);
    expect(saved.refreshToken).toBe(t.refreshToken);
    expect(s.calls[1]!.auth).toBe(`Bearer ${saved.accessToken}`);
  });

  it('a read-only, disconnected or someone else\'s connection cannot send, and Gmail is never called', async () => {
    const ro = await connect(w.owner, READ_SCOPE);
    s.calls = [];
    expect(await code(gmailChannel(w.owner, ro.Id as string).send(message()))).toBe('UNAVAILABLE');
    const sc = await connect(w.owner, SEND_SCOPE);
    const other = await addUser(w, 'Vera', 'Sales');
    s.calls = [];
    expect(await code(gmailChannel(other.ctx, sc.Id as string).send(message()))).toBe('NOT_FOUND');
    await w.handle.db.execute(sql`update "mailbox_connection" set "status" = 'Disconnected' where "id" = ${sc.Id}`);
    expect(await code(gmailChannel(w.owner, sc.Id as string).send(message()))).toBe('UNAVAILABLE');
    expect(s.calls).toHaveLength(0);
  });

  it('Gmail refusing the send for missing scope fails the send without stopping sync; a dead sign-in needs attention', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    s.sendStatus = 403;
    const e = await gmailChannel(w.owner, c.Id as string).send(message()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(OpsError);
    expect((e as OpsError).code).toBe('UNAVAILABLE');
    expect((e as OpsError).message).not.toMatch(/ya29|1\/\//);
    expect((await raw(c.Id as string)).status).toBe('Connected');
    s.sendStatus = 401;
    expect(await code(gmailChannel(w.owner, c.Id as string).send(message()))).toBe('UNAVAILABLE');
    expect((await raw(c.Id as string)).status).toBe('Needs attention');
  });
});

describe('deliver() through Gmail outside production', () => {
  it('redirects the Gmail request to the sandbox inbox', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    const msg = message({ to: 'dana@prospect.example', cc: ['boss@prospect.example'] });
    s.calls = [];
    const out = await deliver(w.owner, ticket('snd_gmail_1', 'dana@prospect.example'), 'snd_gmail_1', gmailChannel(w.owner, c.Id as string), msg);
    expect(out.redirected).toBe(true);
    expect(sends()).toHaveLength(1);
    const m = mime((JSON.parse(sends()[0]!.body) as { raw: string }).raw);
    expect(m.headers.to).toBe('sandbox@example.test');
    expect(m.headers.subject).toContain('dana@prospect.example'); // the subject names the original address
    expect(m.text).not.toMatch(/^(To|Cc|Bcc):.*prospect\.example/im);
  });

  it('refuses a ticket for another send, another address or older than five minutes, with no Gmail request', async () => {
    const c = await connect(w.owner, SEND_SCOPE);
    const ch = gmailChannel(w.owner, c.Id as string);
    s.calls = [];
    expect(await code(deliver(w.owner, ticket('snd_other', 'dana@prospect.example'), 'snd_gmail_2', ch, message()))).toBe('PERMISSION_DENIED');
    expect(await code(deliver(w.owner, ticket('snd_gmail_2', 'eve@prospect.example'), 'snd_gmail_2', ch, message()))).toBe('PERMISSION_DENIED');
    expect(await code(deliver(w.owner, ticket('snd_gmail_2', 'dana@prospect.example', new Date(NOW.getTime() - 6 * 60_000)), 'snd_gmail_2', ch, message()))).toBe('PERMISSION_DENIED');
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

  it('a connection that cannot send shows the reconnect banner and button; sync status is unchanged', async () => {
    const html = await render(row({}));
    expect(html).toContain('Reconnect to send from this mailbox');
    expect(html).toContain('href="/api/mailbox/connect?reconnect=mbx_1"');
    expect(html).toContain('Last synced');
    expect(html).toContain('>Connected<');
    const ro = await render(row({ GrantedScopes: READ_SCOPE }));
    expect(ro).toContain('Reconnect to send from this mailbox');
  });

  it('a connection that can send shows no banner', async () => {
    const html = await render(row({ GrantedScopes: SEND_SCOPE }));
    expect(html).not.toContain('Reconnect to send from this mailbox');
    expect(html).not.toContain('reconnect=');
  });
});
