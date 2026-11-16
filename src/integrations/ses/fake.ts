/** In-memory SES stand-in with SNS envelopes signed by a test certificate generated at module load (package 2.1). */
import { createHash, createSign, generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { OpsError } from '../../platform/errors';
import type { OutboundMessage, SnsEnvelope } from '../../marketing/types';
import type { EmailChannel } from '../outbound/channel';
import type { FakeControls } from './index';

// ---- test certificate: a self-signed X.509 built by hand, since node:crypto can parse certificates but not create them ----
const len = (n: number) => (n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]));
const tlv = (tag: number, ...parts: Buffer[]) => { const c = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), len(c.length), c]); };
const SHA256_RSA = tlv(0x30, tlv(0x06, Buffer.from('2a864886f70d01010b', 'hex')), Buffer.from([0x05, 0x00]));
const NAME = tlv(0x30, tlv(0x31, tlv(0x30, tlv(0x06, Buffer.from('550403', 'hex')), tlv(0x0c, Buffer.from('practice-ops-test-sns')))));

function selfSignedPem(privateKey: KeyObject, publicKey: KeyObject): string {
  const tbs = tlv(0x30, Buffer.from('a003020102', 'hex'), tlv(0x02, Buffer.from([1])), SHA256_RSA, NAME,
    tlv(0x30, tlv(0x17, Buffer.from('240101000000Z')), tlv(0x17, Buffer.from('491231235959Z'))), NAME,
    publicKey.export({ type: 'spki', format: 'der' }) as Buffer);
  const sig = createSign('RSA-SHA256').update(tbs).sign(privateKey);
  const der = tlv(0x30, tbs, SHA256_RSA, tlv(0x03, Buffer.from([0]), sig));
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/(.{64})/g, '$1\n').trim()}\n-----END CERTIFICATE-----\n`;
}

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
/** The certificate whose key signs every envelope this module emits; hand it to the SNS verifier's cert fetcher in tests. */
export const testCertificatePem = selfSignedPem(keys.privateKey, keys.publicKey);
/** The URL the envelopes name as SigningCertURL (shaped like SNS's real ones). */
export const testCertificateUrl = `https://sns.us-east-1.amazonaws.com/SimpleNotificationService-${createHash('sha1').update(testCertificatePem).digest('hex').slice(0, 32)}.pem`;
export const TEST_TOPIC_ARN = 'arn:aws:sns:us-east-1:123456789012:ops-ses-events';

/** The canonical string SNS signs: name and value lines for the fields of this message type, in alphabetical order. */
export function snsStringToSign(e: SnsEnvelope): string {
  const names = e.Type === 'Notification' ? ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type']
    : ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'];
  return names.filter((n) => (e as unknown as Record<string, unknown>)[n] !== undefined).map((n) => `${n}\n${(e as unknown as Record<string, string>)[n]}\n`).join('');
}

/** Signs an envelope body (SignatureVersion 2, SHA256) with the test key. */
export function signEnvelope(body: Omit<SnsEnvelope, 'Signature' | 'SignatureVersion' | 'SigningCertURL'>): SnsEnvelope {
  const e = { ...body, SignatureVersion: '2', SigningCertURL: testCertificateUrl, Signature: '' } as SnsEnvelope;
  e.Signature = createSign('RSA-SHA256').update(snsStringToSign(e)).sign(keys.privateKey, 'base64');
  return e;
}

/** A realistic SES v2 message id: 16 hex, a UUID, then 000000 (60 characters). */
export const sesMessageId = () => `0100${randomBytes(6).toString('hex')}-${randomUUID()}-000000`;

const bare = (a: string) => (/<([^>]+)>/.exec(a)?.[1] ?? a).trim().toLowerCase();
const SIM = (to: string) => /^(success|bounce|complaint|suppressionlist)@simulator\.amazonses\.com$/.exec(bare(to))?.[1] as 'success' | 'bounce' | 'complaint' | 'suppressionlist' | undefined;

/** In-memory provider honouring SES simulator addresses (success, bounce, complaint, suppressionlist). */
export function fakeProvider(opts: { failEvery?: number; crashAfterAccept?: (n: number) => boolean } = {}): EmailChannel & FakeControls {
  let accepted: { providerMessageId: string; msg: OutboundMessage }[] = [];
  let attempts = 0;
  const find = (id: string) => {
    const a = accepted.find((x) => x.providerMessageId === id);
    if (!a) throw new Error(`fake provider: no accepted message ${id}`);
    return a;
  };
  const mailOf = (a: { providerMessageId: string; msg: OutboundMessage }) => {
    const to = bare(a.msg.to);
    return {
      timestamp: new Date().toISOString(), source: a.msg.from, sendingAccountId: '123456789012', messageId: a.providerMessageId, destination: [to],
      headersTruncated: false,
      headers: [{ name: 'From', value: a.msg.from }, { name: 'To', value: a.msg.to }, { name: 'Subject', value: a.msg.subject }],
      commonHeaders: { from: [a.msg.from], to: [a.msg.to], messageId: a.providerMessageId, subject: a.msg.subject },
      tags: {
        'ses:source-ip': ['198.51.100.7'], 'ses:operation': ['SendEmail'], 'ses:configuration-set': ['ops-marketing'],
        'ses:from-domain': [bare(a.msg.from).split('@')[1] ?? ''], 'ses:caller-identity': ['ops-ses-sender'],
        ...Object.fromEntries(Object.entries(a.msg.tags).map(([k, v]) => [k, [v]])),
      },
    };
  };
  const body = (kind: Parameters<FakeControls['emitEvents']>[0], a: { providerMessageId: string; msg: OutboundMessage }, o: { bounceType?: 'Permanent' | 'Transient' }) => {
    const to = bare(a.msg.to);
    const ts = new Date().toISOString();
    const sim = SIM(a.msg.to);
    const mail = mailOf(a);
    switch (kind) {
      case 'Delivery': return { eventType: kind, mail, delivery: { timestamp: ts, processingTimeMillis: 612, recipients: [to], smtpResponse: '250 2.6.0 Message received', reportingMTA: 'a8-77.smtp-out.amazonses.com' } };
      case 'Bounce': {
        const bounceType = o.bounceType ?? 'Permanent';
        const sub = sim === 'suppressionlist' ? 'Suppressed' : 'General';
        return { eventType: kind, mail, bounce: { bounceType, bounceSubType: sub, timestamp: ts, feedbackId: `${sesMessageId()}`.slice(0, 60), reportingMTA: 'dsn; a8-77.smtp-out.amazonses.com',
          bouncedRecipients: [{ emailAddress: to, action: 'failed', status: bounceType === 'Permanent' ? '5.1.1' : '4.4.7', diagnosticCode: bounceType === 'Permanent' ? 'smtp; 550 5.1.1 user unknown' : 'smtp; 421 4.4.7 delivery expired' }] } };
      }
      case 'Complaint': return { eventType: kind, mail, complaint: { complainedRecipients: [{ emailAddress: to }], timestamp: ts, feedbackId: sesMessageId().slice(0, 60), complaintSubType: null, userAgent: 'Mail Abuse Reporter 1.0', complaintFeedbackType: 'abuse', arrivalDate: ts } };
      case 'Open': return { eventType: kind, mail, open: { timestamp: ts, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', ipAddress: '203.0.113.20' } };
      case 'Click': return { eventType: kind, mail, click: { timestamp: ts, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', ipAddress: '203.0.113.20', link: 'https://go.example.com/p/mkt/c/abc', linkTags: null } };
    }
  };
  const envelope = (kind: Parameters<FakeControls['emitEvents']>[0], id: string, o: { bounceType?: 'Permanent' | 'Transient' }) =>
    signEnvelope({ Type: 'Notification', MessageId: randomUUID(), TopicArn: process.env.AWS_SNS_TOPIC_ARN || TEST_TOPIC_ARN, Subject: 'Amazon SES Email Event Notification',
      Message: JSON.stringify(body(kind, find(id), o)), Timestamp: new Date().toISOString() });

  return {
    name: 'Ses',
    async send(msg) {
      attempts += 1;
      if (opts.failEvery && attempts % opts.failEvery === 0) throw new OpsError('UNAVAILABLE', 'The email provider did not accept the message.', 'Try again shortly.');
      const providerMessageId = sesMessageId();
      accepted.push({ providerMessageId, msg });
      if (opts.crashAfterAccept?.(attempts)) throw new Error('fake provider: crashed after accepting the message');
      return { providerMessageId };
    },
    accepted: () => [...accepted],
    emitEvents: (kind, ids, o = {}) => ids.map((id) => envelope(kind, id, o)),
    simulatedEvents(ids) {
      return ids.flatMap((id) => {
        const sim = SIM(find(id).msg.to);
        const kinds: Parameters<FakeControls['emitEvents']>[0][] = sim === 'bounce' || sim === 'suppressionlist' ? ['Bounce'] : sim === 'complaint' ? ['Delivery', 'Complaint'] : ['Delivery'];
        return kinds.map((k) => envelope(k, id, {}));
      });
    },
    reset() { accepted = []; attempts = 0; },
  };
}
