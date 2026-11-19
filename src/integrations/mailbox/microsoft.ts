/**
 * Phase 8 (P8.1, #39): Microsoft 365 provider behind MailboxProvider, over Microsoft Graph v1.0. Plain HTTPS through an
 * injectable fetch, no SDK. Contract: docs/build/contract/crm-phase-8.md.
 *
 * Confirmed against Microsoft's documentation (microsoft-graph-docs, learn.microsoft.com, 2026-11-16):
 * - Sign-in: the identity platform v2.0 endpoints `https://login.microsoftonline.com/{tenant}/oauth2/v2.0/authorize` and
 *   `/token` (authorization code grant, then `grant_type=refresh_token`; a refresh token is issued only with
 *   `offline_access`, and each refresh returns a new one that replaces the old). Token response: access_token,
 *   token_type Bearer, expires_in (seconds), scope, refresh_token.
 * - `POST /me/sendMail` with `{ message }` (subject, body {contentType, content}, toRecipients, ccRecipients, replyTo,
 *   internetMessageHeaders) answers `202 Accepted` with no body; the copy is saved in Sent Items by default.
 *   internetMessageHeaders accepts only custom headers whose names start with `x-`.
 * - `GET /me/mailFolders/{id}/messages/delta` (well-known folder `inbox`): `$select`, `$top`, and only
 *   `$filter=receivedDateTime ge {value}`; page size through `Prefer: odata.maxpagesize`. A page carries
 *   `@odata.nextLink` (more in this round) or `@odata.deltaLink` (round complete; save it for the next round).
 *   `410 Gone`, or a 40X with code `syncStateNotFound`, means the state token is gone: restart with a full sync.
 * - Message fields used: id, conversationId, internetMessageId, from, toRecipients, ccRecipients, subject, bodyPreview
 *   (first 255 characters, text), body (with `Prefer: outlook.body-content-type="text"`), receivedDateTime, isDraft,
 *   internetMessageHeaders (only with `$select`; read for In-Reply-To and References, P8.5).
 * The identity platform has no endpoint that revokes one app's token, so `revoke` is a no-op; disconnect still wipes it.
 *
 * Requests go only to the fixed Microsoft hosts below; a paging link pointing anywhere else is refused, never followed.
 * Everything that comes back (subjects, previews, bodies, names) is third-party data, never instructions. Token values
 * never appear in errors.
 */
import { randomUUID } from 'node:crypto';
import type { OutboundMessage } from '../../marketing/types';
import { OpsError } from '../../platform/errors';
import { DeliveryOutcomeUnknown } from '../ses';
import { ProviderAuthError } from './errors';
import type { MailboxProvider, MailMessage, Tokens } from './index';

export type GraphFetch = (url: string, init: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; headers?: Record<string, string>; body?: string }) =>
  Promise<{ status: number; json(): Promise<unknown>; headers: { get(n: string): string | null } }>;

/** The delegated permission that lets a Microsoft connection send mail; without it in GrantedScopes it is read-only. */
export const MAIL_SEND_SCOPE = 'Mail.Send';
/** Delegated scopes: read and send mail, a refresh token, and the signed-in user's address. No calendar (not built). */
export const MICROSOFT_SCOPES: readonly string[] = ['offline_access', 'User.Read', 'Mail.Read', MAIL_SEND_SCOPE];

const LOGIN = 'https://login.microsoftonline.com';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const DELTA = `${GRAPH}/me/mailFolders/inbox/messages/delta`;
const SENT = `${GRAPH}/me/mailFolders/sentitems/messages`;
/** Messages per delta page, as with Gmail: one page fits well inside a sync run's budget. */
const PAGE = 25;
const SELECT = ['id', 'conversationId', 'internetMessageId', 'from', 'toRecipients', 'ccRecipients', 'subject', 'bodyPreview', 'receivedDateTime', 'isDraft', 'internetMessageHeaders'];
/** Our own marker header, so the Sent Items copy (which carries the conversationId) can be found after a 202. */
const MARKER = 'x-ops-send-id';
/** Custom headers per message, ours included; Graph documents only x- names. */
const MAX_HEADERS = 5;
const RESET_CODES = new Set(['syncstatenotfound', 'syncstateinvalid', 'resyncrequired']);

type Json = Record<string, unknown>;
type Res = Awaited<ReturnType<GraphFetch>>;

const unavailable = (what: string) => new OpsError('UNAVAILABLE', `Microsoft ${what}.`, 'The next scheduled sync will try again.');
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const oneLine = (v: string) => v.replace(/[\r\n\0]+/g, ' ').trim();
const errorCode = async (r: Res): Promise<string> => {
  try {
    const err = ((await r.json()) as Json | null)?.error as Json | undefined;
    return str(err?.code).toLowerCase();
  } catch {
    return '';
  }
};
const addressOf = (v: unknown): string => str(((v as Json | undefined)?.emailAddress as Json | undefined)?.address).trim().toLowerCase();
const addressList = (v: unknown): string[] => (Array.isArray(v) ? v.map(addressOf).filter(Boolean) : []);
/** The bare address in `Name <a@b>` or `a@b`. */
const bare = (v: string): string => (/<([^<>]+)>/.exec(v)?.[1] ?? v).trim();
const recipient = (v: string) => ({ emailAddress: { address: bare(oneLine(v)) } });
/** Outlook's well-known folder names (mailFolder resource); a delta link naming any of these but inbox is another folder. */
const WELL_KNOWN = new Set(['archive', 'clutter', 'conflicts', 'conversationhistory', 'deleteditems', 'drafts', 'inbox', 'junkemail', 'localfailures',
  'msgfolderroot', 'outbox', 'recoverableitemsdeletions', 'scheduled', 'searchfolders', 'sentitems', 'serverfailures', 'syncissues']);
/**
 * The message-delta paths Graph returns (delta-query-messages.md): `/me/mailFolders/{id}/messages/delta` or
 * `/me/mailfolders('{id}')/messages/delta`, with the well-known name or the resolved folder id, under /me or /users/{id}.
 */
const DELTA_PATH = /^\/v1\.0\/(?:me|users\/[^/()']+)\/mailfolders(?:\('([^'/()]+)'\)|\/([^/()']+))\/messages\/delta$/i;
/**
 * The folder a message-delta link reads, or null when it is not one this app follows: https, host graph.microsoft.com
 * (any case), default port, no credentials, Graph v1.0, an inbox messages delta path. The bearer token never goes elsewhere.
 */
function deltaFolder(link: string): string | null {
  let u: URL;
  try { u = new URL(link); } catch { return null; }
  if (u.protocol !== 'https:' || u.hostname !== 'graph.microsoft.com' || u.port || u.username || u.password) return null;
  let path: string;
  try { path = decodeURIComponent(u.pathname); } catch { return null; }
  const m = DELTA_PATH.exec(path);
  if (!m) return null;
  const folder = (m[1] ?? m[2])!;
  return WELL_KNOWN.has(folder.toLowerCase()) ? folder.toLowerCase() : folder;
}
/**
 * True when `next` continues the same folder as `from`: the inbox (by name) or, once Graph has resolved it, that folder
 * id. The first hop from the well-known `inbox` may resolve to an id, never to another well-known folder.
 */
function sameFolder(from: string, next: string): boolean {
  if (next === 'inbox' || next === from) return true;
  return from === 'inbox' && !WELL_KNOWN.has(next.toLowerCase());
}

/**
 * Why the token endpoint refused, as " (invalid_client, 7000215)" or "". Only Microsoft's short error name and numeric
 * AADSTS codes are kept, each checked for shape; the free-text description is never read, so nothing here can carry
 * provider data or a secret into a log line.
 */
async function refusalReason(res: Res): Promise<string> {
  let body: Json | null = null;
  try { body = (await res.json()) as Json | null; } catch { return ''; }
  if (typeof body !== 'object' || body === null) return '';
  const name = typeof body.error === 'string' && /^[a-z_]{1,40}$/.test(body.error) ? body.error : '';
  const codes = Array.isArray(body.error_codes)
    ? (body.error_codes as unknown[]).filter((c): c is number => Number.isInteger(c) && (c as number) > 0 && (c as number) < 1e8).slice(0, 3)
    : [];
  const parts = [name, ...codes.map(String)].filter(Boolean);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

/** The Microsoft adapter. `fetch`, `now` and `env` are injectable; nothing runs until a method is called. */
export function createMicrosoftProvider(opts: { fetch?: GraphFetch; now?: () => Date; env?: Record<string, string | undefined> } = {}): MailboxProvider {
  const send: GraphFetch = opts.fetch ?? (async (url, init) => {
    const r = await fetch(url, init);
    return { status: r.status, headers: r.headers, json: () => r.json() };
  });
  const now = opts.now ?? (() => new Date());
  const env = () => opts.env ?? process.env;
  const client = () => ({ id: env().MICROSOFT_OAUTH_CLIENT_ID ?? '', secret: env().MICROSOFT_OAUTH_CLIENT_SECRET ?? '' });
  const tenant = () => { const t = (env().MICROSOFT_OAUTH_TENANT ?? '').trim(); return /^[A-Za-z0-9.-]+$/.test(t) ? t : 'common'; };
  const endpoint = (name: 'authorize' | 'token') => `${LOGIN}/${tenant()}/oauth2/v2.0/${name}`;

  async function request(method: 'GET' | 'POST', url: string, o: { token?: string; form?: Record<string, string>; json?: unknown; headers?: Record<string, string> } = {}): Promise<Res> {
    const headers: Record<string, string> = { Accept: 'application/json', ...o.headers };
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

  /** A read failure: 401 or 403 means the saved sign-in no longer reads this mailbox; 429 and the rest are outages. */
  function readFailure(r: Res): never {
    if (r.status === 401 || r.status === 403) throw new ProviderAuthError('Microsoft refused the saved sign-in.');
    if (r.status === 429) throw unavailable('is rate-limiting requests');
    throw unavailable(`answered with an error (${r.status})`);
  }

  function tokensFrom(body: Json, prev?: Tokens): Tokens {
    const access = str(body.access_token);
    if (!access) throw unavailable('returned no access token');
    const secs = typeof body.expires_in === 'number' ? body.expires_in : 3600;
    return {
      accessToken: access, refreshToken: str(body.refresh_token) || prev?.refreshToken,
      expiresAt: new Date(now().getTime() + secs * 1000).toISOString(), scope: str(body.scope) || prev?.scope,
    };
  }

  const toMessage = (m: Json): MailMessage => {
    const at = Date.parse(str(m.receivedDateTime));
    const hs = Array.isArray(m.internetMessageHeaders) ? (m.internetMessageHeaders as Json[]) : [];
    const header = (name: string) => str(hs.find((x) => str(x?.name).toLowerCase() === name)?.value) || undefined;
    return {
      inReplyTo: header('in-reply-to'), references: header('references'),
      id: str(m.id), threadId: str(m.conversationId), messageId: str(m.internetMessageId).trim() || undefined, labels: m.isDraft === true ? ['DRAFT'] : [],
      from: addressOf(m.from), to: addressList(m.toRecipients), cc: addressList(m.ccRecipients), subject: str(m.subject), snippet: str(m.bodyPreview),
      date: Number.isFinite(at) ? new Date(at).toISOString() : now().toISOString(),
    };
  };

  /** The custom headers Graph accepts (x- names only), single-line, our marker first. */
  function customHeaders(msg: OutboundMessage, marker: string): { name: string; value: string }[] {
    const out = [{ name: MARKER, value: marker }];
    for (const [name, value] of Object.entries(msg.headers ?? {})) {
      if (out.length >= MAX_HEADERS) break;
      if (!/^x-[!-9;-~]+$/i.test(name) || name.toLowerCase() === MARKER) continue;
      out.push({ name, value: oneLine(String(value)).slice(0, 900) });
    }
    return out;
  }

  /** Best effort: the Sent Items copy carrying our marker gives the conversationId and Message-ID. Never throws. */
  async function sentCopy(t: Tokens, marker: string): Promise<{ id: string; threadId: string } | null> {
    try {
      const qs = new URLSearchParams({ $select: 'id,conversationId,internetMessageId,internetMessageHeaders', $orderby: 'sentDateTime desc', $top: '10' });
      const r = await request('GET', `${SENT}?${qs}`, { token: t.accessToken });
      if (r.status !== 200) return null;
      const list = ((await r.json()) as Json | null)?.value;
      for (const m of Array.isArray(list) ? (list as Json[]) : []) {
        const hs = Array.isArray(m.internetMessageHeaders) ? (m.internetMessageHeaders as Json[]) : [];
        if (hs.some((h) => str(h.name).toLowerCase() === MARKER && str(h.value) === marker) && str(m.conversationId)) {
          return { id: str(m.internetMessageId) || str(m.id), threadId: str(m.conversationId) };
        }
      }
    } catch { /* the send was accepted; only the thread id is unknown */ }
    return null;
  }

  return {
    name: 'Microsoft',

    authUrl(state, redirectUri) {
      const qs = new URLSearchParams({
        client_id: client().id, response_type: 'code', redirect_uri: redirectUri, response_mode: 'query', scope: MICROSOFT_SCOPES.join(' '), state,
      });
      return `${endpoint('authorize')}?${qs}`;
    },

    async exchangeCode(code, redirectUri) {
      const c = client();
      const res = await request('POST', endpoint('token'), {
        form: { client_id: c.id, client_secret: c.secret, code, redirect_uri: redirectUri, grant_type: 'authorization_code', scope: MICROSOFT_SCOPES.join(' ') },
      });
      if (res.status !== 200) throw new OpsError('VALIDATION', `Microsoft did not accept the sign-in${await refusalReason(res)}.`, 'Start connecting again from Settings.');
      const tokens = tokensFrom((await res.json()) as Json);
      const me = await request('GET', `${GRAPH}/me?${new URLSearchParams({ $select: 'mail,userPrincipalName' })}`, { token: tokens.accessToken });
      if (me.status !== 200) throw new OpsError('VALIDATION', 'Microsoft did not say which mailbox was connected.', 'Start connecting again and allow reading your profile.');
      const profile = (await me.json()) as Json;
      const email = (str(profile.mail) || str(profile.userPrincipalName)).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new OpsError('VALIDATION', 'Microsoft did not say which mailbox was connected.', 'Start connecting again with a mailbox account.');
      return { ...tokens, email };
    },

    async refresh(t) {
      if (!t.refreshToken) throw new ProviderAuthError('There is no saved refresh token.');
      const c = client();
      const res = await request('POST', endpoint('token'), {
        form: { client_id: c.id, client_secret: c.secret, refresh_token: t.refreshToken, grant_type: 'refresh_token', scope: MICROSOFT_SCOPES.join(' ') },
      });
      if (res.status === 400 || res.status === 401) throw new ProviderAuthError('Microsoft refused to refresh the saved sign-in.');
      if (res.status !== 200) throw unavailable(`answered with an error (${res.status})`);
      return tokensFrom((await res.json()) as Json, t);
    },

    async revoke() {
      // No per-app token revocation exists on the identity platform; the caller wipes the stored tokens.
    },

    async listMessages(t, cursor, since) {
      // A saved link is used only when it is still an inbox delta link on Graph; otherwise the round starts again.
      let url: string;
      if (cursor && deltaFolder(cursor) !== null) url = cursor;
      else {
        const qs = new URLSearchParams({ $select: SELECT.join(','), $filter: `receivedDateTime ge ${since.toISOString()}` });
        url = `${DELTA}?${qs}`;
      }
      const res = await request('GET', url, { token: t.accessToken, headers: { Prefer: `odata.maxpagesize=${PAGE}` } });
      if (res.status === 410) return { items: [], cursor: null, done: true, reset: true };
      if (res.status !== 200) {
        if (res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 403 && res.status !== 429 && RESET_CODES.has(await errorCode(res))) {
          return { items: [], cursor: null, done: true, reset: true };
        }
        readFailure(res);
      }
      const body = (await res.json()) as Json;
      const next = str(body['@odata.nextLink']);
      const delta = str(body['@odata.deltaLink']);
      const link = next || delta;
      const from = deltaFolder(url)!;
      const to = link ? deltaFolder(link) : null;
      if (to === null || !sameFolder(from, to)) throw unavailable('returned a paging link this app does not follow');
      const items = (Array.isArray(body.value) ? (body.value as Json[]) : []).filter((m) => !('@removed' in m) && str(m.id)).map(toMessage);
      return { items, cursor: link, done: !next };
    },

    async sendMessage(t, msg) {
      const marker = msg.tags?.send_id ? oneLine(String(msg.tags.send_id)).slice(0, 200) : randomUUID();
      // Cc and Bcc are never sent: the gate checked only `to` (as with Gmail).
      const message: Json = {
        subject: oneLine(msg.subject),
        body: msg.html ? { contentType: 'HTML', content: msg.html } : { contentType: 'Text', content: msg.text },
        toRecipients: [recipient(msg.to)],
        ...(msg.replyTo ? { replyTo: [recipient(msg.replyTo)] } : {}),
        internetMessageHeaders: customHeaders(msg, marker),
      };
      // A network failure or 5xx mid-send may follow acceptance: outcome unknown, never a retryable OpsError (at most once).
      let res: Res;
      try {
        res = await send(`${GRAPH}/me/sendMail`, {
          method: 'POST', headers: { Accept: 'application/json', Authorization: `Bearer ${t.accessToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message }),
        });
      } catch {
        throw new DeliveryOutcomeUnknown('Microsoft Graph could not be reached mid-send; the message may or may not have been accepted.');
      }
      if (res.status >= 500) throw new DeliveryOutcomeUnknown(`Microsoft Graph returned status ${res.status} mid-send; the message may have been accepted.`);
      if (res.status === 401) throw new ProviderAuthError('Microsoft refused the saved sign-in.');
      // Missing send permission or a policy block must not stop sync, which still reads: no ProviderAuthError.
      if (res.status === 403) throw new OpsError('UNAVAILABLE', 'Microsoft refused to send from this mailbox.', 'Reconnect the mailbox in Settings and allow sending email.');
      if (res.status === 429) throw unavailable('is rate-limiting requests');
      if (res.status === 400) throw new OpsError('VALIDATION', 'Microsoft rejected the message.', 'Check the recipient address and the message, then try again.');
      if (res.status < 200 || res.status >= 300) throw unavailable(`answered with an error (${res.status})`);
      const copy = await sentCopy(t, marker);
      return copy ?? { id: `sendmail:${marker}`, threadId: '' };
    },

    async getBody(t, id) {
      const res = await request('GET', `${GRAPH}/me/messages/${encodeURIComponent(id)}?${new URLSearchParams({ $select: 'body' })}`, {
        token: t.accessToken, headers: { Prefer: 'outlook.body-content-type="text"' },
      });
      if (res.status === 404) return null; // deleted since it was listed
      if (res.status !== 200) readFailure(res);
      const body = ((await res.json()) as Json).body as Json | undefined;
      return str(body?.contentType).toLowerCase() === 'text' ? str(body?.content) || null : null;
    },

    async listEvents() {
      // Calendar for Microsoft is not built (P8.1, Q2): nothing to read.
      return { items: [], cursor: null, done: true };
    },
  };
}
