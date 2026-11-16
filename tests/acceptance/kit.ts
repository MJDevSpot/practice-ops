/**
 * Shared fixtures for the Version 1 acceptance suite (package 2.16): a migrated world with a verified sending domain,
 * a subscription type, a brand kit with a postal address, quiet hours off, a connected Gmail mailbox behind the
 * mailbox seam, and helpers to read what the fake providers accepted. No network: SES, SNS and Gmail are fixtures.
 */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../../src/db/client';
import { finishConnect, setMailboxProvider, startConnect, type MailboxProvider, type MailMessage, type Tokens } from '../../src/integrations/mailbox';
import { MKT_OBJECTS } from '../../src/marketing/objects';
import { brandKitRow, settingsRow } from '../../src/marketing/setup';
import type { OutboundMessage } from '../../src/marketing/types';
import type { Ctx } from '../../src/platform/context';
import { create, update } from '../../src/platform/records';
import { world, type World } from '../helpers';

export const NOW = new Date('2026-11-12T15:00:00Z'); // Thursday 09:00 in Chicago
export const MIN = 60_000;
export const H = 60 * MIN;
export const D = 24 * H;
export const SYS = { system: true } as const;
export const at = (ms: number) => new Date(NOW.getTime() + ms);
export const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
export const SANDBOX = 'sandbox-inbox@example.test';
export const POSTAL = '1 Example Co Way, Austin, TX 78701';
export const HUMAN_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15';
const SEND_SCOPE = 'openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly '
  + 'https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/gmail.send';

/** Environment every acceptance check runs under: preview (sandbox redirect on), Google OAuth configured, no AI key. */
export const ENV: Record<string, string> = {
  GOOGLE_OAUTH_CLIENT_ID: 'fixture-client.apps.googleusercontent.com', GOOGLE_OAUTH_CLIENT_SECRET: 'fixture-client-secret',
  OPS_BASE_URL: 'https://ops.example.test', VERCEL_ENV: 'preview', MKT_SANDBOX_INBOX: SANDBOX,
  AWS_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:ops-ses-events',
};
const saved: Record<string, string | undefined> = {};
export function setEnv(): void {
  for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; process.env[k] = v; }
}
export function restoreEnv(): void {
  for (const k of Object.keys(ENV)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
}

// ── Gmail behind the mailbox seam: realistic token and id sizes; sync lists the mailbox incrementally ──────────────
const hex = (n: number) => randomBytes(n).toString('hex').slice(0, n);
const tokens = (): Tokens => ({
  accessToken: `ya29.a0AfB_byC${hex(8)}${'x7Kq2Lm9'.repeat(30)}`, refreshToken: `1//0g${hex(4)}${'Zr8Tn3Wq'.repeat(14)}`,
  expiresAt: '2030-01-01T00:00:00.000Z', scope: SEND_SCOPE,
});
export interface SentMail { id: string; threadId: string; to: string; subject: string; text: string }
/** The Gmail fixture's state: `sent` is every message Gmail accepted, `mail` is what sync lists. */
export const gm = { email: 'seller@acme-sales.test', clock: NOW, mail: [] as MailMessage[], sent: [] as SentMail[] };
function headersOf(raw: string): Record<string, string> {
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  const headers: Record<string, string> = {};
  for (const line of text.slice(0, text.indexOf('\r\n\r\n')).replace(/\r\n[ \t]+/g, ' ').split('\r\n')) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
  }
  return headers;
}
export const gmail: MailboxProvider = {
  name: 'Google',
  authUrl: (state) => `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}`,
  async exchangeCode() { return { ...tokens(), email: gm.email }; },
  async refresh() { return tokens(); },
  async revoke() { /* nothing */ },
  async listMessages(_t, cursor) {
    const from = Number(cursor ?? 0);
    return { items: gm.mail.slice(from), cursor: String(gm.mail.length), done: true };
  },
  async sendRaw(_t, raw, threadId) {
    const headers = headersOf(raw);
    const id = `19${hex(14)}`;
    const thread = threadId ?? `19${hex(14)}`;
    const subject = headers.subject ?? '';
    // The sandbox put the original address in the subject; Gmail lists the sent message with that recipient.
    const to = /^\[sandbox: ([^\]]+)\]/.exec(subject)?.[1] ?? headers.to ?? '';
    const from = /<([^>]+)>/.exec(headers.from ?? '')?.[1] ?? headers.from ?? '';
    gm.sent.push({ id, threadId: thread, to, subject, text: Buffer.from(raw, 'base64url').toString('utf8') });
    gm.mail.push({ id, threadId: thread, messageId: `<CAF${hex(24)}@mail.gmail.com>`, labels: ['SENT'], from, to: [to], cc: [], subject, snippet: '', date: gm.clock.toISOString() });
    return { id, threadId: thread };
  },
  async getBody() { return null; },
  async listEvents() { return { items: [], cursor: null, done: true }; },
};
/** An inbound reply from `from` on a Gmail thread, as Gmail would list it. */
export function gmailReply(from: string, threadId: string, when: Date): void {
  gm.mail.push({
    id: `19${hex(14)}`, threadId, messageId: `<CAK${hex(24)}@mail.gmail.com>`, labels: ['INBOX', 'UNREAD'], from: `Prospect <${from}>`, to: [gm.email], cc: [],
    subject: 'Re: Quick question', snippet: 'Thanks, happy to talk next week.', date: when.toISOString(),
  });
}
export const gmailTo = (address: string) => gm.sent.filter((s) => s.to.toLowerCase() === address.toLowerCase());

/** Messages a fake SES provider accepted for an original address (the sandbox keeps it in the subject). */
export const sesTo = (accepted: { msg: OutboundMessage }[], address: string) =>
  accepted.filter((a) => a.msg.subject.toLowerCase().includes(`[sandbox: ${address.toLowerCase()}]`));

export interface Kit { w: World; ctx: Ctx; ids: { settings: string; domain: string; news: string; mailbox: string } }

/**
 * A fresh world at NOW with: quiet hours off, a Verified default sending domain, a Subscribed-by-default subscription
 * type, the brand kit postal address, and (with `mailbox`) a Gmail connection that can send.
 */
export async function setup(opts: { mailbox?: boolean } = {}): Promise<Kit> {
  const w = await world(NOW.toISOString());
  const ctx = w.owner;
  const ids = { settings: '', domain: '', news: '', mailbox: '' };
  const s = await settingsRow(ctx);
  ids.settings = s.Id as string;
  await update(ctx, 'MarketingSettings', ids.settings, { QuietStartMinute: 0, QuietEndMinute: 0 }, SYS);
  await update(ctx, 'BrandKit', (await brandKitRow(ctx)).Id as string, { PostalAddress: POSTAL }, SYS);
  ids.domain = (await create(ctx, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS)).Id as string;
  ids.news = (await create(ctx, 'SubscriptionType', { Name: 'Acceptance news', PublicLabel: 'News', DefaultState: 'Subscribed', SortOrder: -1 }, SYS)).Id as string;
  if (opts.mailbox) {
    setMailboxProvider(gmail);
    const state = new URL(await startConnect(ctx)).searchParams.get('state')!;
    ids.mailbox = (await finishConnect(ctx, { code: 'fixture-code', state })).Id as string;
  }
  return { w, ctx, ids };
}

let n = 0;
/** A contact with a unique address (lowercase, at example.test unless `domain` is given). */
export async function contact(ctx: Ctx, extra: Row = {}, domain = 'example.test'): Promise<{ id: string; email: string }> {
  n += 1;
  const email = `acc${n}.${hex(4)}@${domain}`;
  const c = await create(ctx, 'Contact', { FirstName: `Avery${n}`, LastName: `Accept${n}`, Email: email, ...extra }, SYS);
  return { id: c.Id as string, email };
}

/** A Plain Marketing (or Operational) email with a stored, Ready current version that has an unsubscribe footer. */
export async function readyEmail(ctx: Ctx, subscriptionTypeId: string, cls: 'Marketing' | 'Operational' = 'Marketing'): Promise<{ emailId: string; versionId: string }> {
  n += 1;
  const e = await create(ctx, 'Email', { Name: `Acceptance email ${n}`, Kind: 'Plain', Class: cls, SubscriptionTypeId: cls === 'Marketing' ? subscriptionTypeId : null, Subject: `Hello ${n}` }, SYS);
  const v = await create(ctx, 'EmailVersion', {
    Name: `Acceptance email ${n} v1`, EmailId: e.Id, VersionNumber: 1, Document: { version: 1, root: [], blocks: {} }, Subject: 'Hello {{ contact.FirstName }}',
    Html: '<html><body><p>Hi {{ contact.FirstName }}</p><a href="https://example.com/x">Read</a><p><a href="{{ links.unsubscribe }}">Unsubscribe</a></p></body></html>',
    Text: 'Hi {{ contact.FirstName }}', Links: ['https://example.com/x'], CheckResults: [],
  }, SYS);
  await update(ctx, 'Email', e.Id as string, { CurrentVersionId: v.Id, Status: 'Ready' }, SYS);
  return { emailId: e.Id as string, versionId: v.Id as string };
}

/** Every marketing table (registry and ledger), plus contact and, unless excluded, audit_event. */
export const MARKETING_TABLES = MKT_OBJECTS.map((o) => o.table);

/** An md5 of each table's rows in id order: equal hashes mean nothing in the table changed. */
export async function tableHashes(db: Db, tables: string[] = [...MARKETING_TABLES, 'contact', 'audit_event']): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const t of tables) {
    const [r] = await rows<{ h: string | null }>(db, sql.raw(`select md5(coalesce(string_agg(t::text, '|' order by t."id"), '')) as "h" from "${t}" t`));
    out[t] = r!.h ?? '';
  }
  return out;
}

export const sendRows = (db: Db, where: ReturnType<typeof sql>) => rows<Row>(db, sql`select * from "send" where ${where} order by "created_date", "id"`);
