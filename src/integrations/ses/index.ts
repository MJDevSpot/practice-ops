/** Amazon SES v2 adapter (hand-written SigV4, injected fetch) and the fake provider (package 2.1). */
import { createHash } from 'node:crypto';
import { OpsError, invalid } from '../../platform/errors';
import type { EmailChannel } from '../outbound/channel';
import type { OutboundMessage, SnsEnvelope } from '../../marketing/types';
import { fakeProvider as makeFake } from './fake';
import { signRequest } from './sigv4';

export { snsStringToSign, testCertificatePem } from './fake';

export interface FakeControls {
  /** Messages accepted so far, with the provider id given to each. */
  accepted(): { providerMessageId: string; msg: OutboundMessage }[];
  /** SNS envelopes in SES's documented shapes for these provider ids, signed with the test certificate. */
  emitEvents(kind: 'Delivery' | 'Bounce' | 'Complaint' | 'Open' | 'Click', providerMessageIds: string[], opts?: { bounceType?: 'Permanent' | 'Transient' }): SnsEnvelope[];
  /** The events SES itself produces for the simulator address each message went to (success, bounce, complaint, suppressionlist). */
  simulatedEvents(providerMessageIds: string[]): SnsEnvelope[];
  reset(): void;
}

type Env = Record<string, string | undefined>;
const B64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const wrap76 = (b64: string) => b64.replace(/(.{76})/g, '$1\r\n').replace(/\r\n$/, '');
const noBreaks = (what: string, v: string) => { if (/[\r\n\0]/.test(v)) throw invalid(`The ${what} contains a line break.`, 'Remove the line break and try again.'); return v; };

/** Builds the raw MIME SES sends: multipart/alternative (text then HTML) with every header passed through. Package 2.6 owns the public toMime. */
function rawMime(msg: OutboundMessage, now = new Date()): string {
  const skip = new Set(['from', 'to', 'subject', 'reply-to', 'mime-version', 'content-type', 'content-transfer-encoding', 'date', 'bcc', 'cc']);
  const lines = [`From: ${noBreaks('From address', msg.from)}`, `To: ${noBreaks('To address', msg.to)}`];
  if (msg.replyTo) lines.push(`Reply-To: ${noBreaks('Reply-To address', msg.replyTo)}`);
  const subject = noBreaks('subject', msg.subject);
  lines.push(`Subject: ${/^[\x20-\x7e]*$/.test(subject) ? subject : `=?UTF-8?B?${B64(subject)}?=`}`, `Date: ${now.toUTCString().replace('GMT', '+0000')}`, 'MIME-Version: 1.0');
  for (const [k, v] of Object.entries(msg.headers)) {
    if (!/^[A-Za-z0-9-]+$/.test(k)) throw invalid(`"${k}" is not a valid email header name.`);
    if (!skip.has(k.toLowerCase())) lines.push(`${k}: ${noBreaks(`${k} header`, v)}`);
  }
  const part = (type: string, body: string) => [`Content-Type: ${type}; charset=UTF-8`, 'Content-Transfer-Encoding: base64', '', wrap76(B64(body))];
  if (msg.html === undefined) return [...lines, ...part('text/plain', msg.text), ''].join('\r\n');
  const boundary = `=_ops_${createHash('sha256').update(msg.text).update(msg.html).digest('hex').slice(0, 24)}`;
  return [...lines, `Content-Type: multipart/alternative; boundary="${boundary}"`, '',
    `--${boundary}`, ...part('text/plain', msg.text), `--${boundary}`, ...part('text/html', msg.html), `--${boundary}--`, ''].join('\r\n');
}

interface SesAccess { region: string; accessKeyId: string; secretAccessKey: string; configurationSet?: string; fetch: typeof fetch }

function access(opts: { fetch?: typeof fetch; env?: Env }): SesAccess {
  const env = opts.env ?? process.env;
  const accessKeyId = env.AWS_SES_ACCESS_KEY_ID, secretAccessKey = env.AWS_SES_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new OpsError('UNAVAILABLE', 'Amazon SES is not configured.', 'Set AWS_SES_ACCESS_KEY_ID and AWS_SES_SECRET_ACCESS_KEY, or use MKT_EMAIL_PROVIDER=fake.');
  }
  return { region: env.AWS_SES_REGION || 'us-east-1', accessKeyId, secretAccessKey, configurationSet: env.AWS_SES_CONFIGURATION_SET || undefined, fetch: opts.fetch ?? globalThis.fetch };
}

/**
 * Thrown when SES may have accepted a message but we cannot tell (network failure mid-request, or a 2xx with no
 * message id). Deliberately not an OpsError: dispatchers retry only OpsErrors, and an ambiguous send must never be
 * retried (at most once). The Send stays Sending, becomes Unknown, and is reconciled by its send_id event.
 */
export class DeliveryOutcomeUnknown extends Error {
  constructor(message: string) { super(message); this.name = 'DeliveryOutcomeUnknown'; }
}

/** One signed SES v2 call. Provider error text is never copied into our errors: only the status and the error type name. */
async function sesCall(a: SesAccess, method: string, path: string, payload?: unknown, opts: { ambiguousNetwork?: boolean } = {}): Promise<{ status: number; json: Record<string, unknown> }> {
  const url = `https://email.${a.region}.amazonaws.com${path}`;
  const body = payload === undefined ? '' : JSON.stringify(payload);
  const headers = signRequest({ method, url, headers: body ? { 'content-type': 'application/json' } : {}, body, region: a.region, service: 'ses', accessKeyId: a.accessKeyId, secretAccessKey: a.secretAccessKey, now: new Date() });
  let res: Response;
  try { res = await a.fetch(url, { method, headers, body: body || undefined }); } catch {
    if (opts.ambiguousNetwork) throw new DeliveryOutcomeUnknown('Amazon SES could not be reached mid-send; the message may or may not have been accepted.');
    throw new OpsError('UNAVAILABLE', 'Amazon SES could not be reached.', 'Try again shortly.');
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok && res.status !== 409) {
    // A 5xx on a send may follow acceptance: treat it as outcome-unknown, never a retryable refusal (advisor, 2026-11-15).
    if (opts.ambiguousNetwork && res.status >= 500) throw new DeliveryOutcomeUnknown(`Amazon SES returned status ${res.status} mid-send; the message may have been accepted.`);
    const type = /^[A-Za-z]{1,64}$/.test(res.headers.get('x-amzn-errortype') ?? '') ? res.headers.get('x-amzn-errortype')! : undefined;
    const code = res.status === 429 ? 'RATE_LIMITED' : res.status === 400 ? 'VALIDATION' : 'UNAVAILABLE';
    throw new OpsError(code, `Amazon SES refused the request (status ${res.status}).`, res.status === 400 ? 'Check the message and sending identity.' : 'Try again shortly, and check the SES credentials if it keeps failing.', { status: res.status, type });
  }
  return { status: res.status, json };
}

const TAG = /^[A-Za-z0-9_.@-]{1,256}$/;

/** SES v2 SendEmail with raw MIME, the configuration set, and a send_id tag. */
export function sesChannel(opts: { fetch?: typeof fetch; env?: Env } = {}): EmailChannel {
  return {
    name: 'Ses',
    async send(msg) {
      const a = access(opts);
      const tags = Object.entries(msg.tags).map(([Name, Value]) => {
        if (!TAG.test(Name) || !TAG.test(Value)) throw invalid(`The tag "${Name}" has characters Amazon SES does not allow.`);
        return { Name, Value };
      });
      const data = Buffer.from(rawMime(msg), 'utf8').toString('base64');
      const { json } = await sesCall(a, 'POST', '/v2/email/outbound-emails', {
        FromEmailAddress: msg.from, Destination: { ToAddresses: [msg.to] }, Content: { Raw: { Data: data } },
        ...(a.configurationSet ? { ConfigurationSetName: a.configurationSet } : {}), EmailTags: tags,
      }, { ambiguousNetwork: true });
      if (typeof json.MessageId !== 'string') throw new DeliveryOutcomeUnknown('Amazon SES accepted the request but returned no message id.');
      return { providerMessageId: json.MessageId };
    },
  };
}

/** What the domain wizard needs from SES: an identity with Easy DKIM and a MAIL FROM subdomain. */
export interface SesIdentityClient {
  createDomainIdentity(input: { domain: string; mailFromDomain: string }): Promise<{ dkimTokens: string[] }>;
}

/** SES v2 CreateEmailIdentity (Easy DKIM) then PutEmailIdentityMailFromAttributes; an existing identity is reused. */
export function sesIdentityClient(opts: { fetch?: typeof fetch; env?: Env } = {}): SesIdentityClient {
  return {
    async createDomainIdentity({ domain, mailFromDomain }) {
      const a = access(opts);
      const made = await sesCall(a, 'POST', '/v2/email/identities', { EmailIdentity: domain, DkimSigningAttributes: { NextSigningKeyLength: 'RSA_2048_BIT' }, ...(a.configurationSet ? { ConfigurationSetName: a.configurationSet } : {}) });
      const got = made.status === 409 ? (await sesCall(a, 'GET', `/v2/email/identities/${encodeURIComponent(domain)}`)).json : made.json;
      const tokens = (got.DkimAttributes as { Tokens?: unknown } | undefined)?.Tokens;
      if (!Array.isArray(tokens) || tokens.length !== 3 || !tokens.every((t) => typeof t === 'string' && /^[a-z0-9]+$/.test(t))) {
        throw new OpsError('UNAVAILABLE', 'Amazon SES did not return DKIM tokens for this domain.', 'Try again, or check the identity in the SES console.');
      }
      await sesCall(a, 'PUT', `/v2/email/identities/${encodeURIComponent(domain)}/mail-from`, { MailFromDomain: mailFromDomain, BehaviorOnMxFailure: 'USE_DEFAULT_VALUE' });
      return { dkimTokens: tokens as string[] };
    },
  };
}

/** Deterministic DKIM tokens (32 base36-ish characters each) for the fake provider. */
export function fakeIdentityClient(): SesIdentityClient {
  return {
    async createDomainIdentity({ domain }) {
      return { dkimTokens: [0, 1, 2].map((i) => createHash('sha256').update(`${domain}#dkim${i}`).digest('hex').slice(0, 32)) };
    },
  };
}

/** In-memory provider honouring SES simulator addresses (success, bounce, complaint, suppressionlist). */
export function fakeProvider(opts?: { failEvery?: number; crashAfterAccept?: (n: number) => boolean }): EmailChannel & FakeControls {
  return makeFake(opts);
}

let injected: EmailChannel | null = null;
let shared: (EmailChannel & FakeControls) | null = null;
let sesShared: EmailChannel | null = null;

/** The channel used for SES-class sends: the injected one, else SES when MKT_EMAIL_PROVIDER=ses, else a shared fake. */
export function emailChannel(): EmailChannel {
  if (injected) return injected;
  if (process.env.MKT_EMAIL_PROVIDER === 'ses') return (sesShared ??= sesChannel());
  return (shared ??= makeFake());
}

/** Test seam. */
export function setEmailChannel(c: EmailChannel | null): void {
  injected = c;
}
