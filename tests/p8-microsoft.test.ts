/**
 * P8.1 (#39): Microsoft 365 as a second mailbox provider over Microsoft Graph v1.0. The real adapter runs against a fake
 * Graph that follows the documented shapes (confirmed on learn.microsoft.com / microsoft-graph-docs, 2026-11-16):
 * v2.0 authorize and token endpoints, `POST /me/sendMail` answering 202 with no body, `GET .../messages/delta` paging with
 * `@odata.nextLink` and `@odata.deltaLink`, 410 Gone or `syncStateNotFound` meaning a full resync, and message fields
 * id, conversationId, internetMessageId, from, toRecipients, ccRecipients, subject, bodyPreview, body, receivedDateTime.
 * Sizes are realistic: access tokens over 2,000 characters, long refresh tokens, long base64url ids.
 */
import { randomBytes } from 'node:crypto';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rows, type Row } from '../src/db/client';
import {
  connectResponse, createCalendarEvent, finishConnect, freeBusy, mailboxChannel, setMailboxProvider, startConnect, startReconnect, syncConnection,
  type MailboxProvider, type MailMessage, type Tokens,
} from '../src/integrations/mailbox';
import { missingMicrosoftSettings } from '../src/integrations/mailbox/config';
import { createMicrosoftProvider, MICROSOFT_SCOPES, type GraphFetch } from '../src/integrations/mailbox/microsoft';
import { deliver } from '../src/integrations/outbound';
import { DeliveryOutcomeUnknown } from '../src/integrations/ses';
import { activateSequence, createSequence, enroll, saveStep, tickSequences } from '../src/marketing/sequences';
import type { GateTicket, OutboundMessage } from '../src/marketing/types';
import type { Ctx } from '../src/platform/context';
import { OpsError } from '../src/platform/errors';
import { create } from '../src/platform/records';
import { decryptSecret, encryptSecret } from '../src/public/crypto';
import { world, type World } from './helpers';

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
const NOW = new Date('2026-11-12T15:00:00Z'); // Thursday 09:00 in Chicago
const GRAPH = 'https://graph.microsoft.com/v1.0';
const LOGIN = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const SYS = { system: true } as const;

const MS_ENV = { MICROSOFT_OAUTH_CLIENT_ID: '4a1aa1d5-c567-49d0-ad0b-cd957a47f842', MICROSOFT_OAUTH_CLIENT_SECRET: 'Qx8Q~fixture.secret.value_with-40-chars0' };
const ENV: Record<string, string> = {
  GOOGLE_OAUTH_CLIENT_ID: 'fixture-client.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-client-secret',
  OPS_BASE_URL: BASE_URL, VERCEL_ENV: 'preview', MKT_SANDBOX_INBOX: 'sandbox@example.test', ...MS_ENV,
};
const saved: Record<string, string | undefined> = {};
const applyEnv = () => { for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; } };
const restoreEnv = () => { for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };
beforeEach(applyEnv);
afterEach(restoreEnv);
afterAll(() => setMailboxProvider(null));

// ── Realistic sizes: Entra ID access tokens are JWTs of 1,500 to 2,500+ characters; refresh tokens about 1,000+ ───
const b64u = (n: number) => randomBytes(n).toString('base64url');
let issued = 0;
const accessToken = () => {
  issued++;
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', nonce: b64u(32), alg: 'RS256', x5t: b64u(20), kid: b64u(20) })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    aud: '00000003-0000-0000-c000-000000000000', iss: 'https://sts.windows.net/72f988bf-86f1-41af-91ab-2d7cd011db47/', n: issued,
    scp: 'Mail.Read Mail.Send User.Read profile openid email', upn: 'seller@contoso-sales.test', xms_tcdt: 1289241547, pad: b64u(900),
  })).toString('base64url');
  return `${header}.${payload}.${b64u(256)}`;
};
const refreshToken = () => `1.AXEAv4j5cvGGr0GRqy180BHbR${b64u(980)}`;
const graphId = () => `AAMkAGI2TG93AAA${b64u(105)}AAA=`; // message ids: about 150 characters of base64url
const conversationId = () => `AAQkAGI2TG93AAA${b64u(48)}=`;
const internetMessageId = () => `<SN6PR11MB${randomBytes(6).toString('hex').toUpperCase()}${b64u(12)}@SN6PR11MB3456.namprd11.prod.outlook.com>`;
const GRANTED = 'Mail.Read Mail.Send User.Read profile openid email';

// ── Graph-shaped fake transport ─────────────────────────────────────────────────────────────────────────
interface Call { method: string; url: URL; body: string; headers: Record<string, string> }
interface GraphMessage { id: string; conversationId: string; internetMessageId: string; from: string; to: string[]; cc: string[]; subject: string; preview: string; body: string; at: string }
const g = {
  calls: [] as Call[], email: 'Seller@Contoso-Sales.test', scope: GRANTED, refreshStatus: 200, sendStatus: 202, sentCopyVisible: true,
  inbox: [] as GraphMessage[], resetNext: null as null | 410 | 'syncStateNotFound', foreignNextLink: false, linkForm: 'paren-id' as LinkForm,
  badLink: null as null | string, badFrom: 0, emitted: [] as string[], lastSent: null as null | { conversationId: string; internetMessageId: string; sendId: string },
};
const PAGE = 2;
/**
 * The link forms Microsoft documents for message delta (delta-query-messages.md): the resolved folder id as a path segment
 * (`/me/mailFolders/AAMkAGUwNc4LTMzAAA=/messages/delta?$skiptoken=`) or as a key (`/me/mailfolders('AQMkADNk...')/messages/delta?$deltatoken=`),
 * plus the well-known name, the /users/{id} root and an upper-case host, which the adapter must also accept.
 */
type LinkForm = 'path-id' | 'paren-id' | 'paren-inbox' | 'users-path-id' | 'upper-host';
const FOLDER = `AQMkADNkNAAAgEMAAAA${b64u(60)}AAA=`; // the inbox's resolved folder id
const USER_ID = '87d349ed-44d7-43e1-9a83-5f2406dee5bd';
const DELTA_PATH = /^\/v1\.0\/(?:me|users\/[^/]+)\/mailfolders(?:\('([^']+)'\)|\/([^/()']+))\/messages\/delta$/i;
const deltaFolder = (u: URL) => { const m = DELTA_PATH.exec(decodeURIComponent(u.pathname)); return m ? (m[1] ?? m[2])! : null; };
const isDeltaCall = (c: { url: URL }) => c.url.host === 'graph.microsoft.com' && deltaFolder(c.url) !== null;
const res = (status: number, body?: unknown, headers: Record<string, string> = {}) => ({
  status, headers: { get: (n: string) => headers[n] ?? headers[n.toLowerCase()] ?? null },
  json: async () => { if (body === undefined) throw new SyntaxError('Unexpected end of JSON input'); return body; },
});
const recipients = (list: string[]) => list.map((address) => ({ emailAddress: { name: address.split('@')[0], address } }));
const wire = (m: GraphMessage) => ({
  '@odata.etag': `W/"${b64u(18)}"`, id: m.id, conversationId: m.conversationId, internetMessageId: m.internetMessageId, subject: m.subject, bodyPreview: m.preview,
  receivedDateTime: m.at, isDraft: false, from: { emailAddress: { name: 'Dana Prospect', address: m.from } }, toRecipients: recipients(m.to), ccRecipients: recipients(m.cc),
});
/** A delta round: tokens encode the inbox index they continue from, so a deltaLink sees only messages that arrived later. */
const deltaPage = (from: number, round: number) => {
  const items = g.inbox.slice(from, from + PAGE);
  const next = from + items.length;
  const more = next < g.inbox.length && items.length === PAGE;
  const body: Record<string, unknown> = { '@odata.context': `${GRAPH}/$metadata#Collection(message)`, value: items.map(wire) };
  const link = (k: string) => {
    const q = `$${k}=${encodeURIComponent(`${round}.${next}.${b64u(120)}`)}`;
    switch (g.linkForm) {
      case 'path-id': return `${GRAPH}/me/mailFolders/${FOLDER}/messages/delta?${q}`;
      case 'paren-inbox': return `${GRAPH}/me/mailFolders('inbox')/messages/delta?${q}`;
      case 'users-path-id': return `${GRAPH}/users/${USER_ID}/mailFolders/${FOLDER}/messages/delta?${q}`;
      case 'upper-host': return `https://GRAPH.Microsoft.com/v1.0/me/mailfolders('${FOLDER}')/messages/delta?${q}`;
      default: return `${GRAPH}/me/mailfolders('${FOLDER}')/messages/delta?${q}`;
    }
  };
  let out: string;
  if (more) out = g.foreignNextLink ? `https://attacker.example/steal?$skiptoken=${next}` : g.badLink && from >= g.badFrom ? g.badLink : link('skiptoken');
  else out = link('deltatoken');
  g.emitted.push(out);
  body[more ? '@odata.nextLink' : '@odata.deltaLink'] = out;
  return body;
};
const fetchFn: GraphFetch = async (input, init) => {
  const url = new URL(input);
  const call: Call = { method: init.method, url, body: init.body ?? '', headers: init.headers ?? {} };
  g.calls.push(call);
  const p = decodeURIComponent(url.pathname);
  if (url.host === 'login.microsoftonline.com' && p === '/common/oauth2/v2.0/token' && init.method === 'POST') {
    const form = new URLSearchParams(call.body);
    if (form.get('grant_type') === 'authorization_code') {
      return res(200, { token_type: 'Bearer', scope: g.scope, expires_in: 3599, ext_expires_in: 3599, access_token: accessToken(), refresh_token: refreshToken() });
    }
    if (form.get('grant_type') === 'refresh_token') {
      if (g.refreshStatus >= 500) return res(g.refreshStatus, { error: 'temporarily_unavailable', error_description: 'AADSTS50196: The server terminated an operation.' });
      if (g.refreshStatus !== 200) {
        return res(g.refreshStatus, { error: 'invalid_grant', error_description: 'AADSTS70000: The provided grant has expired due to it being revoked.', error_codes: [70000], timestamp: '2026-11-12 15:00:00Z', trace_id: b64u(16), correlation_id: b64u(16) });
      }
      return res(200, { token_type: 'Bearer', scope: g.scope, expires_in: 3599, ext_expires_in: 3599, access_token: accessToken(), refresh_token: refreshToken() });
    }
  }
  if (url.host === 'graph.microsoft.com') {
    if (!/^Bearer ey\S{2000,}$/.test(call.headers.Authorization ?? '')) return res(401, { error: { code: 'InvalidAuthenticationToken', message: 'Access token is empty.' } });
    if (init.method === 'GET' && p === '/v1.0/me') {
      return res(200, { '@odata.context': `${GRAPH}/$metadata#users/$entity`, id: '87d349ed-44d7-43e1-9a83-5f2406dee5bd', mail: g.email, userPrincipalName: g.email, displayName: 'Sam Seller' });
    }
    if (init.method === 'POST' && p === '/v1.0/me/sendMail') {
      if (g.sendStatus !== 202) return res(g.sendStatus, { error: { code: g.sendStatus === 401 ? 'InvalidAuthenticationToken' : 'ErrorAccessDenied', message: 'Access is denied.' } });
      const body = JSON.parse(call.body) as { message: { internetMessageHeaders?: { name: string; value: string }[] } };
      const sendId = body.message.internetMessageHeaders?.find((h) => h.name.toLowerCase() === 'x-ops-send-id')?.value ?? '';
      g.lastSent = { conversationId: conversationId(), internetMessageId: internetMessageId(), sendId };
      return res(202); // Accepted, no body
    }
    if (init.method === 'GET' && p === '/v1.0/me/mailFolders/sentitems/messages') {
      const s = g.lastSent;
      const value = s && g.sentCopyVisible ? [{
        id: graphId(), conversationId: s.conversationId, internetMessageId: s.internetMessageId,
        internetMessageHeaders: [{ name: 'Message-ID', value: s.internetMessageId }, { name: 'x-ops-send-id', value: s.sendId }],
      }] : [];
      return res(200, { value });
    }
    const folder = init.method === 'GET' ? deltaFolder(url) : null;
    if (folder !== null) {
      if (folder.toLowerCase() !== 'inbox' && folder !== FOLDER) return res(404, { error: { code: 'ErrorItemNotFound', message: 'The specified object was not found in the store.' } });
      if (g.resetNext && (url.searchParams.has('$deltatoken') || url.searchParams.has('$skiptoken'))) {
        const kind = g.resetNext;
        g.resetNext = null;
        if (kind === 410) return res(410, { error: { code: 'resyncRequired', message: 'Resync required.' } }, { Location: `${GRAPH}/me/mailFolders/inbox/messages/delta?$deltatoken=` });
        return res(400, { error: { code: 'syncStateNotFound', message: 'The sync state generation is not found.' } });
      }
      const token = url.searchParams.get('$skiptoken') ?? url.searchParams.get('$deltatoken');
      if (!token) return res(200, deltaPage(0, 1));
      const [round, from] = token.split('.').map(Number) as [number, number];
      return res(200, deltaPage(from, url.searchParams.has('$deltatoken') ? round + 1 : round));
    }
    const m = /^\/v1\.0\/me\/messages\/([^/]+)$/.exec(p);
    if (init.method === 'GET' && m) {
      const found = g.inbox.find((x) => x.id === m[1]);
      return found ? res(200, { id: found.id, body: { contentType: 'text', content: found.body } }) : res(404, { error: { code: 'ErrorItemNotFound', message: 'Not found.' } });
    }
  }
  throw new Error(`unexpected request ${init.method} ${input}`);
};
let current: Tokens = { accessToken: '', expiresAt: '' };
const graphCalls = (path: string) => g.calls.filter((c) => decodeURIComponent(c.url.pathname) === `/v1.0${path}`);
const tokenCalls = () => g.calls.filter((c) => c.url.host === 'login.microsoftonline.com');

// ── A Google fake (the existing adapter is untouched; this proves the provider is chosen per connection) ───
const google = { lists: 0, sent: 0 };
const gmail: MailboxProvider = {
  name: 'Google',
  authUrl: (state) => `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}`,
  async exchangeCode() {
    return { accessToken: `ya29.${'a'.repeat(250)}`, refreshToken: `1//0${'r'.repeat(100)}`, expiresAt: '2030-01-01T00:00:00.000Z', scope: 'openid https://www.googleapis.com/auth/gmail.send', email: 'seller@acme-google.test' };
  },
  async refresh(t) { return t; },
  async revoke() { /* nothing */ },
  async listMessages(): Promise<{ items: MailMessage[]; cursor: string; done: true }> { google.lists++; return { items: [], cursor: 'g', done: true }; },
  async sendRaw() { google.sent++; return { id: '19a0000000000001', threadId: '19b0000000000001' }; },
  async getBody() { return null; },
  async listEvents() { return { items: [], cursor: null, done: true }; },
};

let w: World;
const ids: Record<string, string> = {};
beforeAll(async () => {
  applyEnv();
  w = await world(NOW.toISOString());
  restoreEnv();
});
beforeEach(() => {
  g.calls = []; g.refreshStatus = 200; g.sendStatus = 202; g.sentCopyVisible = true; g.resetNext = null; g.foreignNextLink = false; g.scope = GRANTED;
  g.linkForm = 'paren-id'; g.badLink = null; g.badFrom = 0; g.emitted = [];
  setMailboxProvider(null);
  setMailboxProvider(gmail);
  setMailboxProvider(createMicrosoftProvider({ fetch: fetchFn, now: () => NOW }));
});

const raw = async (id: string) => (await rows<Record<string, unknown>>(w.handle.db, sql`select * from "mailbox_connection" where "id" = ${id}`))[0]!;
const sealed = async (id: string) => JSON.parse(decryptSecret(String((await raw(id)).token_ciphertext))) as Tokens;
let mailboxes = 0;
async function connectMicrosoft(ctx: Ctx = w.owner, email = `Seller${++mailboxes}@Contoso-Sales.test`): Promise<Row> {
  g.email = email;
  const state = new URL(await startConnect(ctx, 'Microsoft')).searchParams.get('state')!;
  const row = await finishConnect(ctx, { code: `M.C5${b64u(600)}`, state });
  current = await sealed(row.Id as string);
  return row;
}
/** Makes the saved access token expire, so the next use refreshes it. */
async function expire(id: string) {
  const t = { ...(await sealed(id)), expiresAt: '2000-01-01T00:00:00.000Z' };
  await w.handle.db.execute(sql`update "mailbox_connection" set "token_ciphertext" = ${encryptSecret(JSON.stringify(t))}, "token_expires_at" = '2000-01-01T00:00:00Z' where "id" = ${id}`);
}
const message = (over: Partial<OutboundMessage> = {}): OutboundMessage => ({
  from: 'Sam Seller <seller@contoso-sales.test>', to: 'dana@prospect.example', subject: 'Quick question about Q1',
  text: 'Hi Dana,\n\nDo you have 15 minutes next week? 🙂\n\nSam', headers: {}, tags: {}, ...over,
});
const ticket = (sendId: string, address: string) => ({ sendId, address, issuedAt: NOW.toISOString() }) as unknown as GateTicket;
let contacts = 0;
async function contact(email = `dana${++contacts}@prospect.example`): Promise<{ id: string; email: string }> {
  const c = await create(w.owner, 'Contact', { FirstName: `Dana${contacts}`, LastName: 'Prospect', Email: email }, SYS);
  return { id: c.Id as string, email };
}
const inbound = (from: string, to: string, over: Partial<GraphMessage> = {}): GraphMessage => ({
  id: graphId(), conversationId: conversationId(), internetMessageId: internetMessageId(), from, to: [to], cc: [], subject: 'Re: Quick question about Q1',
  preview: 'Thanks Sam, next Tuesday at 10 works for me. '.repeat(6).slice(0, 255), body: 'Thanks Sam,\r\nnext Tuesday at 10 works for me.\r\nDana', at: '2026-11-11T18:30:00Z', ...over,
});
const activities = (connId: string) => rows<Row>(w.handle.db, sql`select * from "activity" where "mailbox_connection_id" = ${connId} and not "is_deleted" order by "start_at", "id"`);

describe('Graph facts the adapter is built on', () => {
  it('asks for the delegated scopes for reading and sending mail, a refresh token and the profile, and nothing for calendars', () => {
    expect([...MICROSOFT_SCOPES].sort()).toEqual(['Mail.Read', 'Mail.Send', 'User.Read', 'offline_access'].sort());
  });
});

describe('connect, callback and token sealing', () => {
  it('startConnect(Microsoft) goes to the v2.0 authorize endpoint with the confirmed parameters; Google stays the default', async () => {
    const url = new URL(await startConnect(w.owner, 'Microsoft'));
    expect(`${url.origin}${url.pathname}`).toBe(`${LOGIN}/authorize`);
    expect(url.searchParams.get('client_id')).toBe(MS_ENV.MICROSOFT_OAUTH_CLIENT_ID);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('response_mode')).toBe('query');
    expect(url.searchParams.get('redirect_uri')).toBe(`${BASE_URL}/api/mailbox/callback`);
    expect(url.searchParams.get('scope')!.split(' ').sort()).toEqual([...MICROSOFT_SCOPES].sort());
    expect(url.searchParams.get('state')).toBeTruthy();
    expect(new URL(await startConnect(w.owner)).host).toBe('accounts.google.com');
  });

  it('the callback exchanges the code, reads the mailbox from /me, and seals 2,000+ character tokens that reopen whole', async () => {
    const row = await connectMicrosoft(w.owner, 'Sam.Seller@Contoso-Sales.test');
    expect(row).toMatchObject({ Provider: 'Microsoft', EmailAddress: 'sam.seller@contoso-sales.test', Status: 'Connected', SyncCalendar: false, StoreBodies: false });
    const [exchange] = tokenCalls();
    const form = new URLSearchParams(exchange!.body);
    expect(form.get('grant_type')).toBe('authorization_code');
    expect(form.get('client_id')).toBe(MS_ENV.MICROSOFT_OAUTH_CLIENT_ID);
    expect(form.get('client_secret')).toBe(MS_ENV.MICROSOFT_OAUTH_CLIENT_SECRET);
    expect(form.get('redirect_uri')).toBe(`${BASE_URL}/api/mailbox/callback`);
    expect(form.get('code')!.length).toBeGreaterThan(600);
    expect(graphCalls('/me')).toHaveLength(1);
    const r = await raw(row.Id as string);
    expect(r.granted_scopes).toBe(GRANTED);
    const t = await sealed(row.Id as string);
    expect(t.accessToken.length).toBeGreaterThan(2000);
    expect(t.refreshToken!.length).toBeGreaterThan(1000);
    expect(String(r.token_ciphertext)).not.toContain(t.accessToken.slice(0, 40));
    expect(t.expiresAt).toBe(new Date(NOW.getTime() + 3599 * 1000).toISOString());
    // Tokens never land anywhere else in the row.
    for (const [k, v] of Object.entries(r)) if (k !== 'token_ciphertext') expect(JSON.stringify(v ?? '')).not.toContain(t.refreshToken!.slice(0, 40));
  });

  it('the connect route takes ?provider=microsoft; missing Azure settings answer 503 naming them while Google still connects', async () => {
    const go = (q: string) => connectResponse(new Request(`${BASE_URL}/api/mailbox/connect${q}`), async () => w.owner);
    const ms = await go('?provider=microsoft');
    expect(ms.status).toBe(302);
    expect(new URL(ms.headers.get('Location')!).host).toBe('login.microsoftonline.com');
    delete process.env.MICROSOFT_OAUTH_CLIENT_SECRET;
    expect(missingMicrosoftSettings()).toEqual(['MICROSOFT_OAUTH_CLIENT_SECRET']);
    const off = await go('?provider=microsoft');
    expect(off.status).toBe(503);
    expect(JSON.stringify(await off.json())).toContain('MICROSOFT_OAUTH_CLIENT_SECRET');
    expect(await code(startConnect(w.owner, 'Microsoft'))).toBe('UNAVAILABLE');
    expect(new URL((await go('')).headers.get('Location')!).host).toBe('accounts.google.com');
    expect(missingMicrosoftSettings({ OPS_BASE_URL: BASE_URL, NODE_ENV: 'test' })).toEqual(['MICROSOFT_OAUTH_CLIENT_ID', 'MICROSOFT_OAUTH_CLIENT_SECRET']);
  });

  it('a reconnect goes back to Microsoft for a Microsoft connection and keeps it on the same row', async () => {
    const row = await connectMicrosoft();
    const url = new URL(await startReconnect(w.owner, row.Id as string));
    expect(url.host).toBe('login.microsoftonline.com');
    expect(url.searchParams.get('prompt')).toBe('consent');
    expect(url.searchParams.get('login_hint')).toBe(String(row.EmailAddress));
    expect(url.searchParams.has('include_granted_scopes')).toBe(false);
    const again = await finishConnect(w.owner, { code: `M.C5${b64u(600)}`, state: url.searchParams.get('state')! });
    expect(again.Id).toBe(row.Id);
    expect(await code(startReconnect(w.owner, row.Id as string, 'calendar'))).toBe('UNAVAILABLE');
  });
});

describe('refresh', () => {
  it('a refresh rotates both tokens and seals them; a refused refresh marks the connection Needs attention', async () => {
    const row = await connectMicrosoft();
    const id = row.Id as string;
    await expire(id);
    const before = await sealed(id);
    await syncConnection(w.owner, id, { now: NOW });
    const refresh = tokenCalls().filter((c) => new URLSearchParams(c.body).get('grant_type') === 'refresh_token');
    expect(refresh).toHaveLength(1);
    expect(new URLSearchParams(refresh[0]!.body).get('refresh_token')).toBe(before.refreshToken);
    expect(new URLSearchParams(refresh[0]!.body).get('scope')!.split(' ')).toContain('Mail.Send');
    const after = await sealed(id);
    expect(after.refreshToken).not.toBe(before.refreshToken);
    expect(after.accessToken.length).toBeGreaterThan(2000);
    expect((await raw(id)).status).toBe('Connected');

    await expire(id);
    g.refreshStatus = 400;
    await syncConnection(w.owner, id, { now: NOW });
    const r = await raw(id);
    expect(r.status).toBe('Needs attention');
    expect(String(r.last_error)).toMatch(/Microsoft/);
    expect(String(r.last_error)).not.toMatch(/AADSTS|Google/);
  });

  it('a refused refresh at send time also marks Needs attention and refuses with UNAVAILABLE before any sendMail', async () => {
    const row = await connectMicrosoft();
    await expire(row.Id as string);
    g.refreshStatus = 400;
    expect(await code(mailboxChannel(w.owner, row.Id as string).send(message()))).toBe('UNAVAILABLE');
    expect((await raw(row.Id as string)).status).toBe('Needs attention');
    expect(graphCalls('/me/sendMail')).toHaveLength(0);
  });
});

describe('sendMail', () => {
  it('posts the documented JSON shape and treats 202 with no body as sent; the thread id is the conversationId', async () => {
    const row = await connectMicrosoft();
    g.calls = [];
    const out = await mailboxChannel(w.owner, row.Id as string).send(message({
      html: '<p>Hi Dana,</p><p>Do you have 15 minutes next week? 🙂</p>', replyTo: 'sam@contoso-sales.test', cc: ['boss@prospect.example'], bcc: ['crm@example.test'],
      headers: { 'List-Unsubscribe': '<https://ops.example.test/u/abc>', 'X-Campaign': 'q1', 'Bad Name:': 'x', Cc: 'boss@prospect.example' }, tags: { send_id: 'snd_ms_1' },
    }));
    const [post] = graphCalls('/me/sendMail');
    expect(post!.method).toBe('POST');
    expect(post!.headers['Content-Type']).toBe('application/json');
    expect(post!.headers.Authorization).toBe(`Bearer ${current.accessToken}`);
    const body = JSON.parse(post!.body) as { message: Record<string, unknown>; saveToSentItems?: unknown };
    expect(body.saveToSentItems).toBeUndefined(); // default true: the copy in Sent Items gives the conversationId
    expect(body.message).toMatchObject({
      subject: 'Quick question about Q1', body: { contentType: 'HTML', content: '<p>Hi Dana,</p><p>Do you have 15 minutes next week? 🙂</p>' },
      toRecipients: [{ emailAddress: { address: 'dana@prospect.example' } }], replyTo: [{ emailAddress: { address: 'sam@contoso-sales.test' } }],
    });
    // The gate checked only `to`: Cc and Bcc are never sent, as with Gmail.
    expect(body.message.ccRecipients).toBeUndefined();
    expect(body.message.bccRecipients).toBeUndefined();
    // Graph accepts only custom x- headers in internetMessageHeaders; List-Unsubscribe and invalid names are dropped.
    const headers = body.message.internetMessageHeaders as { name: string; value: string }[];
    expect(headers.map((h) => h.name.toLowerCase()).sort()).toEqual(['x-campaign', 'x-ops-send-id']);
    expect(headers.find((h) => h.name === 'x-ops-send-id')!.value).toBe('snd_ms_1');
    expect(out.threadId).toBe(g.lastSent!.conversationId);
    expect(out.providerMessageId).toBe(g.lastSent!.internetMessageId);
  });

  it('a text-only message is sent as Text; a reply keeps the thread when the sent copy is not visible yet', async () => {
    const row = await connectMicrosoft();
    g.sentCopyVisible = false;
    g.calls = [];
    const thread = conversationId();
    const out = await mailboxChannel(w.owner, row.Id as string).send(message({ threadId: thread, subject: 'Re: Quick question about Q1' }));
    const body = JSON.parse(graphCalls('/me/sendMail')[0]!.body) as { message: { body: unknown } };
    expect(body.message.body).toEqual({ contentType: 'Text', content: 'Hi Dana,\n\nDo you have 15 minutes next week? 🙂\n\nSam' });
    expect(out.threadId).toBe(thread);
    expect(out.providerMessageId).toBeTruthy();
  });

  it('a 5xx after sending is an unknown outcome (never retried), 401 marks Needs attention, 403 refuses and keeps sync running', async () => {
    const row = await connectMicrosoft();
    const ch = mailboxChannel(w.owner, row.Id as string);
    g.sendStatus = 503;
    expect(await ch.send(message()).catch((e: unknown) => e)).toBeInstanceOf(DeliveryOutcomeUnknown);
    g.sendStatus = 403;
    const e = await ch.send(message()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(OpsError);
    expect((e as OpsError).code).toBe('UNAVAILABLE');
    expect((await raw(row.Id as string)).status).toBe('Connected');
    g.sendStatus = 401;
    expect(await code(ch.send(message()))).toBe('UNAVAILABLE');
    expect((await raw(row.Id as string)).status).toBe('Needs attention');
  });

  it('goes through deliver() like Gmail: the ticket is checked and the sandbox redirect applies outside production', async () => {
    const row = await connectMicrosoft();
    g.calls = [];
    const ch = mailboxChannel(w.owner, row.Id as string);
    expect(await code(deliver(w.owner, ticket('snd_other', 'dana@prospect.example'), 'snd_ms_2', ch, message()))).toBe('PERMISSION_DENIED');
    expect(graphCalls('/me/sendMail')).toHaveLength(0);
    const out = await deliver(w.owner, ticket('snd_ms_2', 'dana@prospect.example'), 'snd_ms_2', ch, message());
    expect(out.redirected).toBe(true);
    const body = JSON.parse(graphCalls('/me/sendMail')[0]!.body) as { message: { toRecipients: unknown; subject: string } };
    expect(body.message.toRecipients).toEqual([{ emailAddress: { address: 'sandbox@example.test' } }]);
    expect(body.message.subject).toContain('dana@prospect.example');
  });

  // The gate's mailbox check accepts the provider's send scope (hasSendScope): gmail.send, or Graph Mail.Send.
  it('a sales sequence step on a Microsoft mailbox goes through the gate and is recorded as Sent with the conversationId', async () => {
    const row = await connectMicrosoft(w.owner, 'seller.seq@contoso-sales.test');
    const c = await contact();
    const s = await createSequence(w.owner, { name: 'Microsoft outbound', kind: 'Sales' });
    await saveStep(w.owner, s.Id as string, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, subject: 'Quick question', body: 'Hi {{ contact.FirstName }}, quick question.' });
    await activateSequence(w.owner, s.Id as string);
    await enroll(w.owner, { sequenceId: s.Id as string, contactIds: [c.id], mailboxConnectionId: row.Id as string, now: NOW });
    g.calls = [];
    await tickSequences({ ...w.owner, now: NOW }, { now: NOW });
    const [send] = await rows<Row>(w.handle.db, sql`select * from "send" where "mailbox_connection_id" = ${row.Id} order by "created_date"`);
    expect(send).toMatchObject({ status: 'Sent', thread_id: g.lastSent!.conversationId });
    expect(graphCalls('/me/sendMail')).toHaveLength(1);
  });

  it('the gate still blocks a Microsoft mailbox whose granted scopes lack Mail.Send, with no sendMail', async () => {
    const row = await connectMicrosoft(w.owner, 'seller.readonly@contoso-sales.test');
    const c = await contact();
    const s = await createSequence(w.owner, { name: 'Microsoft read-only', kind: 'Sales' });
    await saveStep(w.owner, s.Id as string, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, subject: 'Quick question', body: 'Hi {{ contact.FirstName }}, quick question.' });
    await activateSequence(w.owner, s.Id as string);
    await enroll(w.owner, { sequenceId: s.Id as string, contactIds: [c.id], mailboxConnectionId: row.Id as string, now: NOW });
    // Consent withdrawn for sending after enrolment: only the read scopes remain.
    await w.handle.db.execute(sql`update "mailbox_connection" set "granted_scopes" = 'Mail.Read User.Read profile openid email' where "id" = ${row.Id}`);
    g.calls = [];
    await tickSequences({ ...w.owner, now: NOW }, { now: NOW });
    const [send] = await rows<Row>(w.handle.db, sql`select * from "send" where "mailbox_connection_id" = ${row.Id} order by "created_date"`);
    expect(send).toMatchObject({ status: 'Blocked', block_reason: 'mailbox_unavailable' });
    expect(graphCalls('/me/sendMail')).toHaveLength(0);
  });
});

describe('delta sync', () => {
  it('pages with nextLink, stops on deltaLink, resumes from the saved link, and stores snippets only', async () => {
    const row = await connectMicrosoft();
    const id = row.Id as string;
    const owner = String(row.EmailAddress);
    const people = [await contact(), await contact(), await contact()];
    g.inbox = [
      inbound(people[0]!.email, owner), inbound(people[1]!.email, owner, { cc: [people[2]!.email] }),
      inbound('stranger@nowhere.example', owner), inbound(people[2]!.email, owner, { at: '2026-11-12T08:00:00Z' }),
    ];
    g.calls = [];
    // A budget of one page: the run stops after the first page and saves the nextLink.
    const first = await syncConnection(w.owner, id, { now: NOW, maxItems: 1 });
    expect(first.more).toBe(true);
    const deltas = () => g.calls.filter(isDeltaCall);
    expect(deltas()).toHaveLength(1);
    const initial = deltas()[0]!;
    expect(initial.url.searchParams.get('$filter')).toBe('receivedDateTime ge 2026-08-14T15:00:00.000Z');
    expect(initial.url.searchParams.get('$select')!.split(',')).toEqual(expect.arrayContaining(['internetMessageId', 'conversationId', 'from', 'toRecipients', 'ccRecipients', 'subject', 'bodyPreview', 'receivedDateTime']));
    expect(initial.headers.Prefer).toMatch(/odata\.maxpagesize=\d+/);
    expect(String((await raw(id)).mail_cursor)).toContain('$skiptoken');

    const second = await syncConnection(w.owner, id, { now: NOW });
    expect(second.more).toBe(false);
    expect(deltas()[1]!.url.searchParams.has('$skiptoken')).toBe(true);
    expect(String((await raw(id)).mail_cursor)).toContain('$deltatoken');
    const acts = await activities(id);
    expect(acts).toHaveLength(3); // the stranger is dropped
    const a = acts.find((x) => x.external_id === g.inbox[1]!.id)!;
    expect(a).toMatchObject({
      type: 'Email', direction: 'Inbound', external_thread_id: g.inbox[1]!.conversationId, external_message_id: g.inbox[1]!.internetMessageId,
      from_address: people[1]!.email, body: null, source: 'Mailbox',
    });
    expect(String(a.snippet).length).toBeLessThanOrEqual(300);
    expect(a.participants).toEqual(expect.arrayContaining([people[1]!.email, people[2]!.email]));

    // The next run starts from the saved deltaLink and sees only what arrived since.
    g.inbox.push(inbound(people[0]!.email, owner, { at: '2026-11-12T14:00:00Z' }));
    g.calls = [];
    await syncConnection(w.owner, id, { now: NOW });
    expect(deltas()).toHaveLength(1);
    expect(deltas()[0]!.url.searchParams.has('$deltatoken')).toBe(true);
    expect(await activities(id)).toHaveLength(4);
    // Every Graph read carried the bearer token; none went anywhere but graph.microsoft.com.
    expect(g.calls.every((c) => c.url.host === 'graph.microsoft.com')).toBe(true);
  });

  it('a reset (410 Gone, or syncStateNotFound) restarts from the initial delta request without duplicating activities', async () => {
    const row = await connectMicrosoft();
    const id = row.Id as string;
    const p = await contact();
    g.inbox = [inbound(p.email, String(row.EmailAddress))];
    await syncConnection(w.owner, id, { now: NOW });
    for (const kind of [410, 'syncStateNotFound'] as const) {
      g.resetNext = kind;
      g.calls = [];
      const r = await syncConnection(w.owner, id, { now: NOW });
      const deltas = g.calls.filter(isDeltaCall);
      expect(deltas).toHaveLength(2);
      expect(deltas[0]!.url.searchParams.has('$deltatoken')).toBe(true);
      expect(deltas[1]!.url.searchParams.has('$deltatoken')).toBe(false);
      expect(deltas[1]!.url.searchParams.get('$filter')).toMatch(/^receivedDateTime ge /);
      expect(r.stored).toBe(0);
      expect((await raw(id)).status).toBe('Connected');
    }
    expect(await activities(id)).toHaveLength(1);
  });

  it('with store bodies on, the text body is read with the Prefer text header; a foreign nextLink is never followed', async () => {
    const row = await connectMicrosoft();
    const id = row.Id as string;
    await w.handle.db.execute(sql`update "mailbox_connection" set "store_bodies" = true where "id" = ${id}`);
    const p = await contact();
    g.inbox = [inbound(p.email, String(row.EmailAddress))];
    g.calls = [];
    await syncConnection(w.owner, id, { now: NOW });
    const [get] = g.calls.filter((c) => decodeURIComponent(c.url.pathname).startsWith('/v1.0/me/messages/'));
    expect(decodeURIComponent(get!.url.pathname)).toBe(`/v1.0/me/messages/${g.inbox[0]!.id}`);
    expect(get!.url.searchParams.get('$select')).toBe('body');
    expect(get!.headers.Prefer).toBe('outlook.body-content-type="text"');
    expect((await activities(id))[0]!.body).toBe(g.inbox[0]!.body);

    const other = await connectMicrosoft();
    g.inbox = [inbound(p.email, String(other.EmailAddress)), inbound(p.email, String(other.EmailAddress)), inbound(p.email, String(other.EmailAddress))];
    g.foreignNextLink = true;
    g.calls = [];
    await syncConnection(w.owner, other.Id as string, { now: NOW });
    expect(g.calls.some((c) => c.url.host !== 'graph.microsoft.com' && c.url.host !== 'login.microsoftonline.com')).toBe(false);
    expect((await raw(other.Id as string)).status).toBe('Connected');
  });
});

describe('providers per connection; calendar not built for Microsoft', () => {
  it('a Google connection keeps using the Google adapter while Microsoft connections use Graph', async () => {
    const state = new URL(await startConnect(w.owner)).searchParams.get('state')!;
    const gRow = await finishConnect(w.owner, { code: 'fixture-code', state });
    expect(gRow.Provider).toBe('Google');
    expect(gRow.SyncCalendar).toBe(true);
    const ms = await connectMicrosoft();
    g.inbox = [];
    google.lists = 0;
    g.calls = [];
    await syncConnection(w.owner, gRow.Id as string, { now: NOW });
    expect(google.lists).toBe(1);
    expect(g.calls).toHaveLength(0);
    await syncConnection(w.owner, ms.Id as string, { now: NOW });
    expect(google.lists).toBe(1);
    expect(g.calls.filter(isDeltaCall).length).toBeGreaterThan(0);
    google.sent = 0;
    await mailboxChannel(w.owner, gRow.Id as string).send(message());
    expect(google.sent).toBe(1);
  });

  it('free/busy and booking events refuse a Microsoft connection with a plain message and make no request', async () => {
    const ms = await connectMicrosoft();
    g.calls = [];
    const fb = await freeBusy(w.owner, ms.Id as string, NOW, new Date(NOW.getTime() + 3600_000)).catch((e: unknown) => e) as OpsError;
    expect(fb.code).toBe('UNAVAILABLE');
    expect(fb.message).toMatch(/Microsoft 365/);
    const ev = await createCalendarEvent(w.owner, ms.Id as string, { summary: 'Intro', startAt: '2026-11-13T15:00:00Z', endAt: '2026-11-13T15:30:00Z', attendees: [], requestId: 'bk_1' })
      .catch((e: unknown) => e) as OpsError;
    expect(ev.code).toBe('UNAVAILABLE');
    expect(ev.message).toMatch(/Microsoft 365/);
    expect(g.calls).toHaveLength(0);
  });
});

describe('settings screen', () => {
  const render = async (props: Record<string, unknown>) => {
    const { MailboxSection } = await import('../src/app/(app)/settings/mailbox');
    return renderToStaticMarkup(createElement(MailboxSection, { configured: true, envVars: [], connections: [], ...props } as never));
  };
  it('offers Google or Microsoft; Microsoft shows "needs setup" when its Azure settings are missing', async () => {
    const both = await render({ microsoft: { configured: true, envVars: [] } });
    expect(both).toContain('href="/api/mailbox/connect"');
    expect(both).toContain('href="/api/mailbox/connect?provider=microsoft"');
    expect(both).toContain('Microsoft 365');
    const missing = await render({ microsoft: { configured: false, envVars: ['MICROSOFT_OAUTH_CLIENT_ID', 'MICROSOFT_OAUTH_CLIENT_SECRET'] } });
    expect(missing).not.toContain('href="/api/mailbox/connect?provider=microsoft"');
    expect(missing).toMatch(/needs setup/i);
    expect(missing).toContain('MICROSOFT_OAUTH_CLIENT_ID');
  });

  it('a Microsoft connection shows no bookings banner but says calendar is not available, and reconnects through Microsoft', async () => {
    const row = {
      Id: 'mbx_ms', EmailAddress: 'seller@contoso-sales.test', Provider: 'Microsoft', Status: 'Needs attention', SyncMail: true, SyncCalendar: false, StoreBodies: false,
      ExcludedDomains: [], LastSyncAt: null, LastError: 'Microsoft no longer accepts the saved sign-in. Reconnect the mailbox in Settings.', GrantedScopes: GRANTED,
    };
    const html = await render({ microsoft: { configured: true, envVars: [] }, connections: [row] });
    expect(html).not.toContain('Reconnect to take bookings');
    expect(html).not.toContain('Reconnect to send from this mailbox');
    expect(html).toContain('href="/api/mailbox/connect?provider=microsoft"');
    expect(html).toMatch(/calendar/i);
    const ok = await render({ microsoft: { configured: true, envVars: [] }, connections: [{ ...row, Status: 'Connected', GrantedScopes: 'Mail.Read User.Read' }] });
    expect(ok).toContain('Reconnect to send from this mailbox');
  });
});

describe('delta paging links (P8.1 checker)', () => {
  const people: { email: string }[] = [];
  beforeAll(async () => { applyEnv(); for (let i = 0; i < 3; i++) people.push(await contact()); restoreEnv(); });
  const seed = (owner: string, n: number) => { g.inbox = Array.from({ length: n }, (_, i) => inbound(people[i % 3]!.email, owner, { at: `2026-11-1${i % 2}T0${i}:00:00Z` })); };

  it.each(['path-id', 'paren-id', 'paren-inbox', 'users-path-id', 'upper-host'] as const)('follows a %s nextLink and deltaLink exactly as Graph returned them', async (form) => {
    const row = await connectMicrosoft();
    const id = row.Id as string;
    seed(String(row.EmailAddress), 3);
    g.linkForm = form;
    g.calls = []; g.emitted = [];
    const r = await syncConnection(w.owner, id, { now: NOW });
    expect(r.more).toBe(false);
    const calls = g.calls.filter((c) => c.url.host.toLowerCase() === 'graph.microsoft.com' && /\/messages\/delta$/i.test(decodeURIComponent(c.url.pathname)));
    expect(calls).toHaveLength(2);
    expect(calls[1]!.url.href).toBe(new URL(g.emitted[0]!).href); // the nextLink, unchanged
    expect(calls[1]!.headers.Authorization).toMatch(/^Bearer ey/);
    expect(await activities(id)).toHaveLength(3);
    const r1 = await raw(id);
    expect(r1.status).toBe('Connected');
    expect(r1.last_error).toBeNull();
    expect(new URL(String(JSON.parse(String(r1.mail_cursor)).p)).href).toBe(new URL(g.emitted[1]!).href); // the deltaLink is saved
    // The next round starts from that deltaLink.
    g.calls = [];
    await syncConnection(w.owner, id, { now: NOW });
    expect(g.calls.filter((c) => /\/messages\/delta$/i.test(decodeURIComponent(c.url.pathname)))[0]!.url.href).toBe(new URL(g.emitted[1]!).href);
  });

  const bad: [string, string, number][] = [
    ['another host', `https://attacker.example/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=${b64u(40)}`, 0],
    ['a look-alike host', `https://graph.microsoft.com.attacker.example/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=${b64u(40)}`, 0],
    ['credentials in the URL', `https://user:pw@graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=${b64u(40)}`, 0],
    ['plain http', `http://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=${b64u(40)}`, 0],
    ['another port', `https://graph.microsoft.com:8443/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=${b64u(40)}`, 0],
    ['the beta API', `https://graph.microsoft.com/beta/me/mailFolders/inbox/messages/delta?$skiptoken=${b64u(40)}`, 0],
    ['all messages, not the inbox', `https://graph.microsoft.com/v1.0/me/messages/delta?$skiptoken=${b64u(40)}`, 0],
    ['another well-known folder', `https://graph.microsoft.com/v1.0/me/mailFolders('sentitems')/messages/delta?$skiptoken=${b64u(40)}`, 0],
    ['another path under the folder', `https://graph.microsoft.com/v1.0/me/mailFolders('${FOLDER}')/messages?$skiptoken=${b64u(40)}`, 0],
    ['a different folder after the inbox resolved', `https://graph.microsoft.com/v1.0/me/mailFolders/AQMkADNkNAAAgEMAAAA${b64u(40)}OTHER=/messages/delta?$skiptoken=${b64u(40)}`, 2],
  ];
  it.each(bad)('refuses a link to %s, keeps the connection Connected and saves no cursor from it', async (_what, link, badFrom) => {
    const row = await connectMicrosoft();
    const id = row.Id as string;
    seed(String(row.EmailAddress), 5);
    g.badLink = link; g.badFrom = badFrom;
    g.calls = [];
    await syncConnection(w.owner, id, { now: NOW });
    expect(g.calls.some((c) => c.url.href === new URL(link).href)).toBe(false);
    expect(g.calls.every((c) => ['graph.microsoft.com', 'login.microsoftonline.com'].includes(c.url.host) && c.url.protocol === 'https:' && !c.url.username)).toBe(true);
    const r = await raw(id);
    expect(r.status).toBe('Connected');
    expect(String(r.last_error)).toMatch(/Microsoft/);
    expect(String(r.mail_cursor ?? '')).not.toContain(new URL(link).host === 'graph.microsoft.com' ? new URL(link).pathname : new URL(link).host);
  });

  it('a saved cursor that is not a valid inbox delta link restarts from the initial request', async () => {
    const row = await connectMicrosoft();
    const id = row.Id as string;
    seed(String(row.EmailAddress), 1);
    await w.handle.db.execute(sql`update "mailbox_connection" set "mail_cursor" = ${JSON.stringify({ p: 'https://attacker.example/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=x' })} where "id" = ${id}`);
    g.calls = [];
    await syncConnection(w.owner, id, { now: NOW });
    const first = g.calls.filter(isDeltaCall)[0]!;
    expect(first.url.searchParams.get('$filter')).toMatch(/^receivedDateTime ge /);
    expect(g.calls.some((c) => c.url.host === 'attacker.example')).toBe(false);
  });
});

describe('send and refresh failures mirror Gmail (P8.1 checker)', () => {
  it('sendMail 429 refuses with UNAVAILABLE after one request; the connection stays Connected and nothing is retried', async () => {
    const row = await connectMicrosoft();
    g.sendStatus = 429;
    g.calls = [];
    const e = await mailboxChannel(w.owner, row.Id as string).send(message()).catch((x: unknown) => x) as OpsError;
    expect(e).toBeInstanceOf(OpsError);
    expect(e.code).toBe('UNAVAILABLE');
    expect(graphCalls('/me/sendMail')).toHaveLength(1);
    expect(graphCalls('/me/mailFolders/sentitems/messages')).toHaveLength(0);
    expect((await raw(row.Id as string)).status).toBe('Connected');
  });

  it('sendMail 400 refuses with VALIDATION after one request; the connection stays Connected', async () => {
    const row = await connectMicrosoft();
    g.sendStatus = 400;
    g.calls = [];
    const e = await mailboxChannel(w.owner, row.Id as string).send(message()).catch((x: unknown) => x) as OpsError;
    expect(e).toBeInstanceOf(OpsError);
    expect(e.code).toBe('VALIDATION');
    expect(graphCalls('/me/sendMail')).toHaveLength(1);
    const r = await raw(row.Id as string);
    expect(r.status).toBe('Connected');
    expect(r.last_error).toBeNull();
  });

  it('a refresh 5xx is an outage: sync records it and the send refuses, but the connection is not marked Needs attention', async () => {
    const row = await connectMicrosoft();
    const id = row.Id as string;
    await expire(id);
    g.refreshStatus = 503;
    g.calls = [];
    await syncConnection(w.owner, id, { now: NOW });
    let r = await raw(id);
    expect(r.status).toBe('Connected');
    expect(String(r.last_error)).toMatch(/Microsoft/);
    expect(g.calls.filter(isDeltaCall)).toHaveLength(0);
    expect(await code(mailboxChannel(w.owner, id).send(message()))).toBe('UNAVAILABLE');
    expect(graphCalls('/me/sendMail')).toHaveLength(0);
    r = await raw(id);
    expect(r.status).toBe('Connected');
    // Once Microsoft is back, the same saved refresh token works.
    g.refreshStatus = 200;
    await syncConnection(w.owner, id, { now: NOW });
    expect((await raw(id)).last_error).toBeNull();
  });
});

describe('P8.X follow-ups (P8.1 checker)', () => {
  it('only x- headers reach Graph: List-Unsubscribe and List-Unsubscribe-Post are never sent from a Microsoft mailbox', async () => {
    const row = await connectMicrosoft();
    g.calls = [];
    await mailboxChannel(w.owner, row.Id as string).send(message({
      headers: {
        'List-Unsubscribe': '<https://ops.example.test/u/tok_9f8e7d6c5b4a>, <mailto:unsubscribe@example.test?subject=snd_ms_lu>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click', 'X-Mailer': 'Practice Ops', 'x-entity-ref': 'snd_ms_lu', Precedence: 'bulk',
      },
      tags: { send_id: 'snd_ms_lu' },
    }));
    const [post] = graphCalls('/me/sendMail');
    const headers = (JSON.parse(post!.body) as { message: { internetMessageHeaders: { name: string; value: string }[] } }).message.internetMessageHeaders;
    expect(headers.map((h) => h.name.toLowerCase()).sort()).toEqual(['x-entity-ref', 'x-mailer', 'x-ops-send-id']);
    expect(headers.every((h) => /^x-/i.test(h.name))).toBe(true);
    expect(post!.body).not.toContain('List-Unsubscribe');
    expect(post!.body).not.toContain('tok_9f8e7d6c5b4a');
    expect(post!.body).not.toContain('Precedence');
  });

  it('a message deleted between the delta listing and the body read (getBody 404) is stored with its snippet and no body; sync carries on', async () => {
    const row = await connectMicrosoft();
    const id = row.Id as string;
    await w.handle.db.execute(sql`update "mailbox_connection" set "store_bodies" = true where "id" = ${id}`);
    const p = await contact();
    const gone = inbound(p.email, String(row.EmailAddress), { subject: 'Re: deleted before the body read' });
    const kept = inbound(p.email, String(row.EmailAddress), { subject: 'Re: still here', at: '2026-11-11T19:00:00Z' });
    g.inbox = [gone, kept];
    // Graph lists the message, then answers 404 for its body because it was deleted in between.
    const vanished: GraphFetch = async (input, init) => {
      const path = decodeURIComponent(new URL(input).pathname);
      if (init.method === 'GET' && path === `/v1.0/me/messages/${gone.id}`) {
        g.calls.push({ method: init.method, url: new URL(input), body: '', headers: init.headers ?? {} });
        return res(404, { error: { code: 'ErrorItemNotFound', message: 'The specified object was not found in the store.' } });
      }
      return fetchFn(input, init);
    };
    setMailboxProvider(createMicrosoftProvider({ fetch: vanished, now: () => NOW }));
    g.calls = [];
    await syncConnection(w.owner, id, { now: NOW });
    const acts = await activities(id);
    expect(acts.map((a) => a.name)).toEqual(['Re: deleted before the body read', 'Re: still here']);
    expect(acts[0]!.body).toBeNull();
    expect(acts[0]!.snippet).toBe(gone.preview);
    expect(acts[1]!.body).toBe(kept.body);
    const r = await raw(id);
    expect(r.status).toBe('Connected');
    expect(r.last_error).toBeNull();
    expect(g.calls.filter((c) => decodeURIComponent(c.url.pathname) === `/v1.0/me/messages/${gone.id}`)).toHaveLength(1);
  });
});
