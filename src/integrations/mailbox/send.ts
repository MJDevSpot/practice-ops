/**
 * Mailbox sending (package 2.G; Microsoft 365 since P8.1). Read-only connections keep syncing (amendment 2): sending needs
 * the provider's send permission (gmail.send, or Graph Mail.Send) recorded in GrantedScopes at connect or reconnect, and
 * nothing here changes how sync reads. Only deliver() (src/integrations/outbound) calls a channel's send, after the gate
 * and the sandbox redirect. Message content is never logged or audited.
 */
import { randomBytes } from 'node:crypto';
import type { Row } from '../../db/client';
import { need, type Ctx } from '../../platform/context';
import { notFound, OpsError } from '../../platform/errors';
import { OBJECTS } from '../../platform/objects';
import { loadRaw, update } from '../../platform/records';
import { signToken } from '../../public/tokens';
import type { OutboundMessage } from '../../marketing/types';
import type { EmailChannel } from '../outbound/channel';
import { configured, kindOf, openTokens, provider, redirectUri, sealTokens, STATE_PURPOSE, STATE_TTL_SECONDS, type ProviderKind } from './config';
import { ProviderAuthError } from './errors';
import { GMAIL_SEND_SCOPE } from './google';
import type { Tokens } from './index';
import { MAIL_SEND_SCOPE } from './microsoft';

const SKEW_MS = 60_000;
const label = (kind: ProviderKind) => (kind === 'Microsoft' ? 'Microsoft' : 'Google');
const needsAttention = (kind: ProviderKind) => `${label(kind)} no longer accepts the saved sign-in. Reconnect the mailbox in Settings.`;
const cannotSend = () => new OpsError('UNAVAILABLE', 'This mailbox cannot send email.', 'Reconnect it in Settings and allow sending email.');
/** Graph reports delegated scopes either bare (Mail.Send) or as the resource URI (https://graph.microsoft.com/Mail.Send). */
const GRAPH_SEND = [MAIL_SEND_SCOPE.toLowerCase(), `https://graph.microsoft.com/${MAIL_SEND_SCOPE.toLowerCase()}`];

/** True when a space-separated scope list contains gmail.send exactly, or Microsoft Graph's Mail.Send. */
export function hasSendScope(scopes: unknown): boolean {
  if (typeof scopes !== 'string') return false;
  const list = scopes.split(/\s+/);
  return list.includes(GMAIL_SEND_SCOPE) || list.some((x) => GRAPH_SEND.includes(x.toLowerCase()));
}

/** True when the connection's GrantedScopes include the send scope and its Status is Connected. No GrantedScopes means read-only. */
export function canSend(connection: Row): boolean {
  return connection.Status === 'Connected' && hasSendScope(connection.GrantedScopes);
}

// ── Raw MIME (private; package 2.6's shared toMime may replace it) ─────────────────────────────────────
/** Headers the channel writes itself; the same names in msg.headers are ignored. Cc and Bcc are never sent from Gmail. */
const RESERVED = new Set(['from', 'to', 'cc', 'bcc', 'subject', 'reply-to', 'date', 'message-id', 'mime-version', 'content-type',
  'content-transfer-encoding', 'in-reply-to', 'references']);
const oneLine = (v: string) => v.replace(/[\r\n\0]+/g, ' ').trim();
const ascii = (v: string) => /^[\x20-\x7e]*$/.test(v);
const word = (v: string) => (ascii(v) ? v : `=?UTF-8?B?${Buffer.from(v, 'utf8').toString('base64')}?=`);
/** An address header: a non-ASCII display name is encoded, the address itself is left alone. */
function address(v: string): string {
  const s = oneLine(v);
  if (ascii(s)) return s;
  const m = /^\s*"?(.*?)"?\s*<([^<>]+)>\s*$/.exec(s);
  return m ? `${word(m[1]!)} <${m[2]}>` : s;
}
const base64Body = (s: string) => Buffer.from(s, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
const part = (type: string, body: string) => `Content-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64Body(body)}`;

/** The RFC 5322 message for Gmail: To only (no Cc or Bcc), threading headers when replying, base64 UTF-8 parts. */
function toRawMime(msg: OutboundMessage, fallbackFrom: string): string {
  const lines = [`From: ${address(msg.from || fallbackFrom)}`, `To: ${address(msg.to)}`];
  if (msg.replyTo) lines.push(`Reply-To: ${address(msg.replyTo)}`);
  lines.push(`Subject: ${word(oneLine(msg.subject))}`);
  if (msg.inReplyTo) {
    const ref = oneLine(msg.inReplyTo);
    lines.push(`In-Reply-To: ${ref}`, `References: ${ref}`);
  }
  for (const [name, value] of Object.entries(msg.headers ?? {})) {
    if (!/^[!-9;-~]+$/.test(name) || RESERVED.has(name.toLowerCase())) continue;
    lines.push(`${name}: ${word(oneLine(String(value)))}`);
  }
  lines.push('MIME-Version: 1.0');
  if (!msg.html) return `${lines.join('\r\n')}\r\n${part('text/plain', msg.text)}`;
  const b = `ops-${randomBytes(12).toString('hex')}`;
  lines.push(`Content-Type: multipart/alternative; boundary="${b}"`);
  return `${lines.join('\r\n')}\r\n\r\n--${b}\r\n${part('text/plain', msg.text)}--${b}\r\n${part('text/html', msg.html)}--${b}--\r\n`;
}

/**
 * The mailbox EmailChannel (channel name 'Gmail', the registry's mailbox channel) that sends from the caller's own
 * connection through that connection's provider (ctx must be the connection's user, as the sync job's is): raw MIME for
 * Gmail, Graph sendMail for Microsoft. Refreshes an expiring access token first and saves it. Refuses with UNAVAILABLE,
 * before any provider request, when the connection cannot send. A refused sign-in sets Status "Needs attention"; a
 * refused send leaves Status alone so sync keeps running. Returns the provider's message id and thread id (Gmail
 * thread, or Graph conversationId).
 */
export function mailboxChannel(ctx: Ctx, connectionId: string): EmailChannel {
  return {
    name: 'Gmail',
    async send(msg) {
      const row = await loadRaw(ctx, OBJECTS.MailboxConnection!, connectionId);
      if (!row) throw notFound('mailbox', connectionId);
      if (!canSend(row) || !row.TokenCiphertext) throw cannotSend();
      const kind = kindOf(row.Provider);
      const p = provider(kind);
      if (!p.sendMessage && !p.sendRaw) throw cannotSend();
      const save = (values: Row) => update(ctx, 'MailboxConnection', connectionId, values, { system: true });
      let tokens: Tokens = openTokens(row.TokenCiphertext as string);
      try {
        if (Date.parse(tokens.expiresAt) - SKEW_MS <= ctx.now.getTime()) {
          tokens = await p.refresh(tokens);
          await save({ TokenCiphertext: sealTokens(tokens), TokenExpiresAt: tokens.expiresAt });
        }
        let sent: { id: string; threadId: string };
        if (p.sendMessage) sent = await p.sendMessage(tokens, msg);
        else {
          const raw = Buffer.from(toRawMime(msg, String(row.EmailAddress ?? '')), 'utf8').toString('base64url');
          sent = await p.sendRaw!(tokens, raw, msg.threadId);
        }
        return { providerMessageId: sent.id, threadId: sent.threadId || msg.threadId };
      } catch (e) {
        if (!(e instanceof ProviderAuthError)) throw e;
        await save({ Status: 'Needs attention', LastError: needsAttention(kind) });
        throw new OpsError('UNAVAILABLE', `${label(kind)} no longer accepts the saved sign-in for this mailbox.`, 'Reconnect the mailbox in Settings.');
      }
    },
  };
}

/** The Phase 2 name of mailboxChannel; it now serves Google and Microsoft connections alike. */
export const gmailChannel = mailboxChannel;

/**
 * The consent URL (prompt=consent, every scope of the connection's provider; Google also include_granted_scopes=true) to
 * re-consent one of the caller's own connections; NOT_FOUND for anyone else's. `reason` 'calendar' (the "Reconnect to
 * take bookings" banner, 3.G) makes the callback require calendar.events instead of the send scope; Microsoft calendar is
 * not built, so it is refused for a Microsoft connection. Writes nothing: the old token stays until the callback stores a
 * new one, and a cancelled re-consent or one without the needed scope leaves it in place (finishConnect).
 */
export async function startReconnect(ctx: Ctx, connection: string, reason?: 'calendar'): Promise<string> {
  need(ctx, 'crm.connectMailbox', 'reconnect a mailbox');
  const row = await loadRaw(ctx, OBJECTS.MailboxConnection!, connection);
  if (!row) throw notFound('mailbox', connection);
  const kind = kindOf(row.Provider);
  if (!configured(process.env, kind)) {
    throw new OpsError('UNAVAILABLE', 'Mailbox sync is not configured.', `Ask the owner to set the ${label(kind)} OAuth settings.`);
  }
  if (kind === 'Microsoft' && reason === 'calendar') {
    throw new OpsError('UNAVAILABLE', 'Calendar and bookings are not available for Microsoft 365 mailboxes yet.', 'Use a Google mailbox for booking pages.');
  }
  const state = signToken(STATE_PURPOSE, {
    u: ctx.actor.userId, c: connection, ...(reason === 'calendar' ? { r: 'calendar' } : {}), ...(kind === 'Microsoft' ? { p: 'Microsoft' } : {}),
  }, STATE_TTL_SECONDS, ctx.now);
  const url = new URL(provider(kind).authUrl(state, redirectUri()));
  url.searchParams.set('prompt', 'consent');
  if (kind === 'Google') url.searchParams.set('include_granted_scopes', 'true');
  if (row.EmailAddress) url.searchParams.set('login_hint', String(row.EmailAddress));
  return url.toString();
}
