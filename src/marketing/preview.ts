/** Preview as a contact, test sends, operational sends (package 2.11). */
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { deliver } from '../integrations/outbound/channel';
import { emailChannel } from '../integrations/ses';
import type { Ctx } from '../platform/context';
import { need } from '../platform/context';
import { invalid, notFound } from '../platform/errors';
import * as ledger from '../platform/ledger';
import { get, loadRaw, obj, query } from '../platform/records';
import { draftVersion } from './content';
import { defaultSendingDomain } from './domains';
import { evaluate } from './gate';
import { mergeForRecipient } from './merge';
import { MERGE_FIELDS } from './objects';
import { renderDocument } from './render';
import { brandKitRow, settingsRow } from './setup';
import type { BlockDocument, BlockReason, GateDecision, SendSource } from './types';

const PREVIEW_SEND_ID = 'snd_PREVIEW00000000000000000';
const PLACEHOLDER_CONTACT_ID = 'ctc_TESTRECIPIENT0000000000';
const lower = (s: string) => s.trim().toLowerCase();
const empty = (v: unknown) => v == null || v === '' || typeof v === 'object';

async function currentVersion(ctx: Ctx, email: Row): Promise<Row> {
  if (typeof email.CurrentVersionId !== 'string' || !email.CurrentVersionId) {
    throw invalid('This email has no saved version yet.', 'Save the email, then try again.');
  }
  return get(ctx, 'EmailVersion', email.CurrentVersionId);
}

async function senderRow(ctx: Ctx): Promise<Row> {
  const u = await loadRaw(ctx, obj('User'), ctx.actor.userId, { unscoped: true });
  if (!u) throw notFound('user', ctx.actor.userId);
  return u;
}

/** Merge tokens in the stored source that would render empty for this contact and carry no default filter. */
async function unresolvedFor(ctx: Ctx, version: Row, contact: Row, sender: Row): Promise<string[]> {
  const account = typeof contact.AccountId === 'string' ? await loadRaw(ctx, obj('Account'), contact.AccountId, { unscoped: true }) : null;
  let deal: Row | null = null;
  if (typeof contact.Id === 'string') {
    try {
      deal = (await query(ctx, 'Deal', { where: [{ field: 'PrimaryContactId', value: contact.Id }, { field: 'Status', value: 'Open' }], limit: 1 })).records[0] ?? null;
    } catch {
      deal = null;
    }
  }
  const roots: Record<string, Row | null> = { contact, account, deal, sender };
  const src = [version.Html, version.Text, version.Subject, version.PreviewText].map((x) => String(x ?? '')).join('\n');
  const out = new Set<string>();
  for (const m of src.replace(/&quot;|&#34;/gi, '"').matchAll(/\{\{-?([\s\S]*?)-?\}\}/g)) {
    const [pathPart = '', ...filters] = m[1]!.split('|');
    const path = pathPart.trim();
    if (filters.some((f) => /^\s*default\b/.test(f)) || /^(["'].*["']|-?\d+(\.\d+)?|true|false|nil)$/s.test(path)) continue;
    const [root, field, ...rest] = path.split('.');
    if (root === 'links') continue;
    const known = !!root && !!field && !rest.length && Object.hasOwn(MERGE_FIELDS, root)
      && (MERGE_FIELDS as Record<string, readonly string[]>)[root]!.includes(field);
    if (!known || empty(roots[root!]?.[field!])) out.add(path.slice(0, 80));
  }
  return [...out];
}

/** Live marketing links (click, unsubscribe, preferences) as they appear in merged output, with any links base. */
const LIVE_LINK = /https?:\/\/[^"'\s<>]*?\/p\/mkt\/(c|u|pref)\/[^"'\s<>]+/g;
const PREVIEW_HREF: Record<string, string> = { c: '#preview-link', u: '#preview-unsubscribe', pref: '#preview-preferences' };
/** Replaces every live marketing link with its fixed placeholder, so a preview can never record a click or unsubscribe anyone. */
const inert = (s: string) => s.replace(LIVE_LINK, (_m, kind: string) => PREVIEW_HREF[kind]!);

/**
 * Never sends and never writes a Send: merges the stored version for the contact. mobile adds a 375 px width hint, dark
 * re-renders designed emails in dark mode. A preview carries no live tokens and is deterministic for the same input:
 * content links stay their plain destination URLs (the version is merged with an empty link list, so nothing is
 * rewritten to /p/mkt/c/), and the unsubscribe and preferences links become the fixed placeholders
 * #preview-unsubscribe and #preview-preferences. No token is signed into the output, so neither the wall clock nor
 * ctx.now can change it. An email with audience rules (#35) is shown as this contact would receive it: their variants,
 * their smart subject, and none of the blocks hidden from them.
 */
export async function previewAs(ctx: Ctx, input: { emailId: string; contactId: string; mode: 'desktop' | 'mobile' | 'dark' | 'text' }): Promise<{ subject: string; html: string; text: string; unresolved: string[]; width?: number }> {
  need(ctx, 'marketing.view');
  const email = await get(ctx, 'Email', input.emailId);
  return previewVersion(ctx, email, await currentVersion(ctx, email), input);
}

/**
 * The same preview as previewAs, of the email's current draft instead of its saved version (the editor's live preview).
 * Nothing is stored: no EmailVersion, no Send. The draft is rendered as saveVersion would render it.
 */
export async function previewDraftAs(ctx: Ctx, input: { emailId: string; contactId: string; mode: 'desktop' | 'mobile' | 'dark' | 'text' }): Promise<{ subject: string; html: string; text: string; unresolved: string[]; width?: number }> {
  need(ctx, 'marketing.view');
  const email = await get(ctx, 'Email', input.emailId);
  return previewVersion(ctx, email, await draftVersion(ctx, input.emailId), input);
}

async function previewVersion(ctx: Ctx, email: Row, stored: Row, input: { contactId: string; mode: 'desktop' | 'mobile' | 'dark' | 'text' }) {
  const full = await loadRaw(ctx, obj('Contact'), input.contactId);
  if (!full) throw notFound('contact', input.contactId);
  const sender = await senderRow(ctx);
  let version = stored;
  if (input.mode === 'dark' && email.Kind === 'Designed' && stored.Document && typeof stored.Document === 'object') {
    const r = await renderDocument(stored.Document as BlockDocument, await brandKitRow(ctx), { mode: 'dark', messageClass: email.Class as 'Marketing' | 'Operational' });
    if (r.html && !r.errors.length) version = { ...stored, Html: r.html, Text: r.text };
  }
  const domain = await defaultSendingDomain(ctx);
  const send: Row = {
    Id: PREVIEW_SEND_ID, ToAddress: String(full.Email ?? 'preview@example.invalid'), Class: email.Class, Channel: 'Ses', Origin: 'Test',
    EmailId: email.Id, EmailVersionId: version.Id, SendingDomainId: domain?.Id ?? null,
  };
  const merged = await mergeForRecipient(ctx, { version: { ...version, Links: [] }, send, contact: full, sender, ...(input.mode === 'dark' ? { mode: 'dark' as const } : {}) });
  const msg = { subject: inert(merged.subject), text: inert(merged.text), html: merged.html === undefined ? undefined : inert(merged.html) };
  const unresolved = await unresolvedFor(ctx, stored, full, sender);
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = input.mode === 'text' ? `<pre style="white-space:pre-wrap;font-family:monospace">${esc(msg.text)}</pre>` : (msg.html ?? '');
  return { subject: msg.subject, html, text: msg.text, unresolved, ...(input.mode === 'mobile' ? { width: 375 } : {}) };
}

interface Prepared { email: Row; version: Row; address: string; contact: Row; contactId: string; source: SendSource; origin: 'Test' | 'Operational'; dedupeKey: string; subject?: string }

/** Creates the Send, runs the gate with sendId set, then merges and delivers. A block marks the Send Blocked with its reason. */
async function run(ctx: Ctx, p: Prepared): Promise<{ send: Row; blocked?: { reason: BlockReason } }> {
  const domain = await defaultSendingDomain(ctx);
  const [id] = await ledger.append(ctx, 'Send', [{
    ContactId: p.contactId, ToAddress: p.address, Origin: p.origin, EmailId: p.email.Id, EmailVersionId: p.version.Id, Class: p.email.Class,
    Channel: 'Ses', SubscriptionTypeId: p.origin === 'Operational' ? null : p.email.SubscriptionTypeId ?? null, SendingDomainId: domain?.Id ?? null,
    Status: 'Queued', DedupeKey: p.dedupeKey,
  }]);
  const sendId = id!;
  const [decision] = (await evaluate(ctx, [{ source: p.source, sendId, contactId: p.contactId, address: p.address, channel: 'Ses', now: ctx.now }])) as [GateDecision];
  const reload = async () => (await loadRaw(ctx, obj('Send'), sendId, { unscoped: true }))!;
  if (decision.outcome === 'block') {
    await ledger.update(ctx, 'Send', [sendId], { Status: 'Blocked', BlockReason: decision.reason, BlockDetail: decision.detail });
    return { send: await reload(), blocked: { reason: decision.reason } };
  }
  if (decision.outcome === 'defer') {
    await ledger.update(ctx, 'Send', [sendId], { Status: 'Blocked', BlockReason: 'cancelled', BlockDetail: `The gate deferred this send (${decision.reason}); one-off sends are not queued.` });
    return { send: await reload(), blocked: { reason: 'cancelled' } };
  }
  const msg = await mergeForRecipient(ctx, {
    version: p.subject ? { ...p.version, Subject: p.subject } : p.version, send: await reload(), contact: p.contact, sender: await senderRow(ctx),
  });
  await ledger.update(ctx, 'Send', [sendId], { Status: 'Sending', SendingAt: ctx.now.toISOString() });
  try {
    const r = await deliver(ctx, decision.ticket, sendId, emailChannel(), msg);
    await ledger.update(ctx, 'Send', [sendId], {
      Status: 'Sent', SentAt: ctx.now.toISOString(), ProviderMessageId: r.providerMessageId, Redirected: r.redirected, ...(r.threadId ? { ThreadId: r.threadId } : {}),
    });
  } catch (e) {
    await ledger.update(ctx, 'Send', [sendId], { Status: 'Failed' });
    throw e;
  }
  return { send: await reload() };
}

async function seedAddresses(ctx: Ctx, addrs: string[]): Promise<Set<string>> {
  const seeds = new Set<string>();
  const list = (await settingsRow(ctx)).SeedList;
  if (Array.isArray(list)) for (const a of list) if (typeof a === 'string') seeds.add(lower(a));
  const users = await rows<{ e: string }>(ctx.db, sql`select lower("email") as "e" from "app_user" where lower("email") in (select jsonb_array_elements_text(${JSON.stringify(addrs)}::jsonb))
    and not "is_deleted" and "is_active"`);
  for (const u of users) seeds.add(u.e);
  return seeds;
}

/** Seed list only: active Practice Ops users and MarketingSettings.SeedList. Others are blocked `not_seed_address` without a Send. Subject is prefixed [Test]. */
export async function sendTest(ctx: Ctx, input: { emailId: string; to: string[]; asContactId?: string }): Promise<{ sent: number; blocked: { to: string; reason: BlockReason }[] }> {
  need(ctx, 'marketing.edit');
  const email = await get(ctx, 'Email', input.emailId);
  const version = await currentVersion(ctx, email);
  const asContact = input.asContactId ? await loadRaw(ctx, obj('Contact'), input.asContactId) : null;
  if (input.asContactId && !asContact) throw notFound('contact', input.asContactId);
  const addrs = [...new Set(input.to.map(lower).filter(Boolean))];
  const seeds = await seedAddresses(ctx, addrs);
  const out: { sent: number; blocked: { to: string; reason: BlockReason }[] } = { sent: 0, blocked: [] };
  const prefixed = `[Test] ${String(version.Subject ?? email.Subject ?? '')}`.trim();
  for (const to of addrs) {
    if (!seeds.has(to)) { out.blocked.push({ to, reason: 'not_seed_address' }); continue; }
    const contact: Row = asContact ?? { Id: PLACEHOLDER_CONTACT_ID, FirstName: 'Test', LastName: 'Recipient', Name: 'Test Recipient', Email: to };
    const r = await run(ctx, {
      email, version, address: to, contact, contactId: String(contact.Id), source: { test: true, emailId: input.emailId }, origin: 'Test',
      dedupeKey: `t:${String(version.Id)}:${to}:${randomUUID()}`, subject: prefixed,
    });
    if (r.blocked) out.blocked.push({ to, reason: r.blocked.reason });
    else out.sent += 1;
  }
  return out;
}

/** One recipient, Operational class only, through the gate. Repeating the same (recordType, recordId, email) returns the first Send. */
export async function sendOperational(ctx: Ctx, input: { emailId: string; contactId: string; recordType: string; recordId: string }): Promise<Row> {
  need(ctx, 'marketing.configure');
  const email = await get(ctx, 'Email', input.emailId);
  if (email.Class !== 'Operational') {
    throw invalid('Only an Operational email can be sent this way.', 'Marketing email goes out as a broadcast or sequence to people who have not unsubscribed.');
  }
  const version = await currentVersion(ctx, email);
  const contact = await loadRaw(ctx, obj('Contact'), input.contactId, { unscoped: true });
  if (!contact) throw notFound('contact', input.contactId);
  const dedupeKey = `o:${input.recordType}:${input.recordId}:${input.emailId}`;
  const [prior] = await rows<{ id: string }>(ctx.db, sql`select "id" from "send" where "dedupe_key" = ${dedupeKey} limit 1`);
  if (prior) return (await loadRaw(ctx, obj('Send'), prior.id, { unscoped: true }))!;
  const address = String(contact.Email ?? '').trim();
  if (!address) throw invalid('This contact has no email address.', 'Add an email address to the contact first.');
  const r = await run(ctx, {
    email, version, address, contact, contactId: input.contactId, origin: 'Operational', dedupeKey,
    source: { operational: true, emailId: input.emailId, recordType: input.recordType, recordId: input.recordId },
  });
  return r.send;
}
