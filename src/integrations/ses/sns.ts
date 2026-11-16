/** SNS message signature verification (package 2.W). */
import { createVerify, X509Certificate, type KeyObject } from 'node:crypto';
import { OpsError } from '../../platform/errors';
import type { SnsEnvelope } from '../../marketing/types';

const refuse = () => new OpsError('PERMISSION_DENIED', 'This notification could not be verified as coming from Amazon SNS.', 'Check AWS_SNS_TOPIC_ARN and the SNS subscription.');

/** sns.<region>.amazonaws.com and nothing else: no lookalike suffixes, prefixes or other services. */
const SNS_HOST = /^sns\.[a-z]{2}(?:-[a-z]+)+-\d{1,2}\.amazonaws\.com$/;

/** True for an https URL on sns.<region>.amazonaws.com with no port and no credentials (optionally requiring a .pem path). */
export function isSnsUrl(raw: unknown, opts: { pem?: boolean } = {}): boolean {
  if (typeof raw !== 'string' || raw.length > 2048) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.port !== '' || u.username !== '' || u.password !== '') return false;
  if (!SNS_HOST.test(u.hostname)) return false;
  // The raw string must name the same host (refuses tricks URL parsing would normalise away).
  if (!raw.toLowerCase().startsWith(`https://${u.hostname}/`)) return false;
  return !opts.pem || /^\/[A-Za-z0-9._-]+\.pem$/.test(u.pathname);
}

/** The canonical string SNS signs: name and value lines for this message type's fields, in alphabetical order. */
export function canonicalString(e: SnsEnvelope): string {
  const names = e.Type === 'Notification' ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type']
    : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
  const r = e as unknown as Record<string, unknown>;
  return names.filter((n) => r[n] !== undefined && r[n] !== null).map((n) => `${n}\n${String(r[n])}\n`).join('');
}

const CACHE_MAX = 32;
const keys = new Map<string, KeyObject>();

async function keyFor(url: string, fetchCert: (url: string) => Promise<string>): Promise<KeyObject> {
  const hit = keys.get(url);
  if (hit) return hit;
  let key: KeyObject;
  try {
    const pem = await fetchCert(url);
    if (typeof pem !== 'string' || pem.length > 16_384) throw new Error('bad certificate');
    key = new X509Certificate(pem).publicKey;
  } catch {
    throw refuse();
  }
  if (keys.size >= CACHE_MAX) keys.delete(keys.keys().next().value!);
  keys.set(url, key);
  return key;
}

const TYPES = new Set(['Notification', 'SubscriptionConfirmation', 'UnsubscribeConfirmation']);
const str = (v: unknown, max: number) => typeof v === 'string' && v.length > 0 && v.length <= max;

/**
 * Verifies SignatureVersion 1 (SHA1) and 2 (SHA256) over the canonical SNS string; the certificate URL must be https on
 * sns.<region>.amazonaws.com, and TopicArn must equal AWS_SNS_TOPIC_ARN. Throws PERMISSION_DENIED otherwise.
 * The certificate is fetched only after the URL and topic pass, and cached by URL.
 */
export async function verifySns(envelope: SnsEnvelope, opts: { fetchCert: (url: string) => Promise<string>; topicArn?: string }): Promise<void> {
  const e = envelope as unknown as Record<string, unknown>;
  if (!e || typeof e !== 'object' || !TYPES.has(e.Type as string)) throw refuse();
  if (!str(e.MessageId, 128) || !str(e.TopicArn, 256) || typeof e.Message !== 'string' || !str(e.Timestamp, 64) || !str(e.Signature, 4096)) throw refuse();
  const topic = opts.topicArn ?? process.env.AWS_SNS_TOPIC_ARN;
  if (!topic || e.TopicArn !== topic) throw refuse();
  const alg = e.SignatureVersion === '1' ? 'RSA-SHA1' : e.SignatureVersion === '2' ? 'RSA-SHA256' : null;
  if (!alg) throw refuse();
  if (!isSnsUrl(e.SigningCertURL, { pem: true })) throw refuse();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(e.Signature as string)) throw refuse();
  const key = await keyFor(e.SigningCertURL as string, opts.fetchCert);
  let ok = false;
  try {
    ok = createVerify(alg).update(canonicalString(envelope), 'utf8').verify(key, e.Signature as string, 'base64');
  } catch {
    ok = false;
  }
  if (!ok) throw refuse();
}
