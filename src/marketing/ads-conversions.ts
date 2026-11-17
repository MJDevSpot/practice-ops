/**
 * Offline conversion planning, consent and identifier checks, hashing, dry-run and sending (package 5.V).
 *
 * Consent provenance (Ruling 1). A click id counts as consented only when it can be traced to consented collection:
 *  - a WebSession of one of the contact's visitors (Visitor.ContactId). Sessions are written only by `collect`, which
 *    refuses any payload without consent 'granted', so every non-bot session is consented collection; bot sessions are
 *    not a person's consent and are ignored;
 *  - the PageUrl of one of the contact's FormSubmissions with ConsentGiven true.
 * Contact.FirstTouch and LatestTouch carry no provenance of their own: a touch's click id counts only when the same
 * value is found in one of the two sources above. A click id that reached a touch any other way (an intake body's
 * `clickIds`, an unconsented form page) cannot be shown to have arrived with consent and is never sent.
 * A hashed email goes only when the platform accepts one, the contact has not opted out of all marketing and one of
 * the contact's FormSubmissions has ConsentGiven true. No phone is ever sent (Ruling 5).
 *
 * Raw email and phone never enter a payload, preview, log or error: only SHA-256 hashes leave `hashIdentifier`, and
 * previews keep 8 characters of each hash.
 */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { need, withTx, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { enqueue, register, systemCtx, type JobInfo } from '../platform/jobs';
import * as ledger from '../platform/ledger';
import { get, registerWriteListener } from '../platform/records';
import { withTokens } from './ads';
import { adAdapter, type AdPlatform, type ClickIds, type ConversionInput, type ConversionMap } from './ads-types';
import { clickIdsFromUrl, type ClickIdKey } from './clicks';
import { consentState } from './consent';
import { attributionSettingsRow } from './setup';

type Event = 'Won' | 'Qualified';
type SkipReason = 'NotMapped' | 'NoConsent' | 'NoIdentifier' | 'OutsideWindow' | 'Disabled';

/** Click id keys each platform takes, in preference order. */
export const PLATFORM_CLICK_KEYS: Record<AdPlatform, readonly ClickIdKey[]> = { Google: ['gclid', 'gbraid', 'wbraid'], Meta: ['fbclid'], LinkedIn: ['li_fat_id'] };
/** How old a click may be at the conversion, in days; null = any age (Meta, with `fbc`). */
export const CLICK_WINDOW_DAYS: Record<AdPlatform, number | null> = { Google: 90, Meta: null, LinkedIn: 90 };
/** Platforms that accept a hashed email (all three in Phase 5). */
export const ACCEPTS_EMAIL: Record<AdPlatform, boolean> = { Google: true, Meta: true, LinkedIn: true };
/** Attempts before a Failed upload stops retrying (sendNow may still try again). */
export const MAX_ATTEMPTS = 5;
/** Backoff after attempt n: RETRY_BASE_MINUTES × 2^(n-1). */
export const RETRY_BASE_MINUTES = 5;
/** Uploads per platform request. */
export const BATCH = 100;
const PREVIEW_MAX_BYTES = 2048;
const DAY = 86_400_000;
const CONSENT = { adUserData: 'GRANTED', adPersonalization: 'DENIED' } as const;

// ── Hashing ────────────────────────────────────────────────────────────────────────────────────────
function normalEmail(value: string, platform: AdPlatform): string | null {
  const s = String(value ?? '').trim().toLowerCase();
  if (!s || /\s/.test(s)) return null;
  const parts = s.split('@');
  if (parts.length !== 2) return null;
  let [local, domain] = parts as [string, string];
  if (!local || !domain || !domain.includes('.')) return null;
  if (platform === 'Google' && (domain === 'gmail.com' || domain === 'googlemail.com')) local = local.split('+')[0]!.replace(/\./g, '');
  return local ? `${local}@${domain}` : null;
}

function normalPhone(value: string): string | null {
  const s = String(value ?? '').trim();
  if (!s || /[a-z]/i.test(s)) return null;
  const digits = s.replace(/\D/g, '');
  let e164: string;
  if (s.startsWith('+')) e164 = digits;
  else if (digits.startsWith('00')) e164 = digits.slice(2);
  else if (digits.length === 10) e164 = `1${digits}`; // a bare 10-digit number is North American
  else if (digits.length === 11 && digits.startsWith('1')) e164 = digits;
  else return null;
  if (e164.length < 8 || e164.length > 15 || e164.startsWith('0')) return null;
  return `+${e164}`;
}

/** SHA-256 lower-case hex of a normalised email or E.164 phone, or null when the value cannot be normalised. */
export function hashIdentifier(kind: 'email' | 'phone', value: string, platform: AdPlatform): string | null {
  const n = kind === 'email' ? normalEmail(value, platform) : normalPhone(value);
  return n ? createHash('sha256').update(n).digest('hex') : null;
}

/** True only in the production deployment (VERCEL_ENV === 'production', the email sandbox rule). Elsewhere every upload is a dry run. */
export function isProduction(env: Record<string, string | undefined> = process.env): boolean {
  return env.VERCEL_ENV === 'production';
}

/** The sentence the human confirm shows when a mapping's sendValue is turned on (Ruling 4). */
export function sendValueConfirmText(platform: AdPlatform): string {
  return `Deal amounts will be sent to ${platform}: each conversion will carry the deal's amount in USD.`;
}

// ── Evidence and decisions ─────────────────────────────────────────────────────────────────────────
interface Click { key: ClickIdKey; value: string; at: number; consented: boolean }
interface Evidence { email: string | null; optedOut: boolean; emailConsented: boolean; clicks: Click[] }
type Decision = { skip: SkipReason } | { click: Click | null; emailSha256: string | null };

const json = (v: unknown): unknown => {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return null; }
};
const ms = (v: unknown): number => (v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : NaN);
const KEYS = Object.values(PLATFORM_CLICK_KEYS).flat();

function idsOf(v: unknown, fallbackAt: number): { key: ClickIdKey; value: string; at: number }[] {
  const o = json(v);
  if (!o || typeof o !== 'object' || Array.isArray(o)) return [];
  const ids = o as Partial<ClickIds>;
  const at = Number.isFinite(ms(ids.capturedAt)) ? ms(ids.capturedAt) : fallbackAt;
  return KEYS.filter((k) => typeof ids[k] === 'string' && ids[k]).map((k) => ({ key: k, value: ids[k]!, at }));
}

/** What the database shows about one contact's identifiers and where they came from. */
async function evidence(ctx: Ctx, contactId: string): Promise<Evidence> {
  const [c] = await rows<{ email: string | null; first_touch: unknown; latest_touch: unknown }>(ctx.db,
    sql`select "email", "first_touch", "latest_touch" from "contact" where "id" = ${contactId} and not "is_deleted"`);
  if (!c) return { email: null, optedOut: false, emailConsented: false, clicks: [] };
  const sessions = await rows<{ click_ids: unknown; started_at: unknown }>(ctx.db, sql`select s."click_ids", s."started_at" from "web_session" s
    join "visitor" v on v."visitor_id" = s."visitor_id" where v."contact_id" = ${contactId} and s."click_ids" is not null and not coalesce(s."is_bot", false)`);
  const subs = await rows<{ page_url: string | null; consent_given: boolean | null; submitted_at: unknown; channel: string | null }>(ctx.db,
    // SR-15: only a submission that stands as an opt-in counts (an unconfirmed double opt-in, spam or a rejection never does).
    sql`select "page_url", "consent_given", "submitted_at", "channel" from "form_submission" where "contact_id" = ${contactId} and "status" in ('Accepted', 'Confirmed')`);
  const clicks: Click[] = [];
  for (const s of sessions) for (const id of idsOf(s.click_ids, ms(s.started_at))) clicks.push({ ...id, consented: true });
  for (const s of subs) {
    const at = Number.isFinite(ms(s.submitted_at)) ? new Date(ms(s.submitted_at)) : ctx.now;
    // SR-20: a browser (Hosted, Embed) posts its own page URL, so its ids prove nothing; only the signed Intake channel's count.
    const counts = s.channel === 'Intake' && s.consent_given === true;
    for (const id of idsOf(clickIdsFromUrl(s.page_url ?? '', at), at.getTime())) clicks.push({ ...id, consented: counts });
  }
  // Touches prove nothing by themselves: an id already traced to consent adds nothing; any other is unconsented.
  const consented = new Set(clicks.filter((x) => x.consented).map((x) => `${x.key}:${x.value}`));
  for (const t of [c.first_touch, c.latest_touch]) {
    const touch = json(t) as { clickIds?: unknown; at?: unknown } | null;
    for (const id of idsOf(touch?.clickIds, ms(touch?.at))) if (!consented.has(`${id.key}:${id.value}`)) clicks.push({ ...id, consented: false });
  }
  const email = c.email?.trim() || null;
  const optedOut = email ? (await consentState(ctx, [email]))[email.toLowerCase()]?.all === 'out' : false;
  return { email, optedOut, emailConsented: subs.some((s) => s.consent_given === true), clicks };
}

/** The contract's order of refusal for one contact and platform; otherwise the click and email to send. */
function decide(ev: Evidence, platform: AdPlatform, occurredAt: Date): Decision {
  if (ev.optedOut) return { skip: 'NoConsent' };
  const keys = PLATFORM_CLICK_KEYS[platform];
  const mine = ev.clicks.filter((c) => keys.includes(c.key));
  const email = ACCEPTS_EMAIL[platform] && ev.email ? hashIdentifier('email', ev.email, platform) : null;
  const ok = mine.filter((c) => c.consented);
  const emailOk = !!email && ev.emailConsented;
  if (!ok.length && !emailOk) return { skip: mine.length || email ? 'NoConsent' : 'NoIdentifier' };
  const days = CLICK_WINDOW_DAYS[platform];
  const t = occurredAt.getTime();
  const inWindow = ok.filter((c) => Number.isFinite(c.at) && (days === null || t - c.at <= days * DAY));
  if (!inWindow.length && !emailOk) return { skip: 'OutsideWindow' };
  inWindow.sort((a, b) => b.at - a.at || keys.indexOf(a.key) - keys.indexOf(b.key));
  return { click: inWindow[0] ?? null, emailSha256: emailOk ? email : null };
}

const mapKey = (e: Event) => (e === 'Won' ? 'won' : 'qualified');
function mappingOf(map: unknown, e: Event): { action: string; sendValue?: boolean } | null {
  const m = json(map) as ConversionMap | null;
  const x = m && typeof m === 'object' ? m[mapKey(e)] : undefined;
  return x && typeof x.action === 'string' && x.action.trim() ? x : null;
}

// ── Planning ───────────────────────────────────────────────────────────────────────────────────────
interface AccountRow { id: string; platform: AdPlatform; external_account_id: string; status: string; conversions_enabled: boolean | null; conversions_dry_run: boolean | null; conversion_map: unknown; is_deleted: boolean }
const ACCOUNT_COLS = sql`"id", "platform", "external_account_id", "status", "conversions_enabled", "conversions_dry_run", "conversion_map", "is_deleted"`;

async function dealContacts(ctx: Ctx, dealId: string, primary: string | null): Promise<string[]> {
  const others = await rows<{ contact_id: string }>(ctx.db, sql`select "contact_id" from "deal_contact" where "deal_id" = ${dealId} and not "is_deleted" order by "created_date", "id"`);
  return [...new Set([primary, ...others.map((o) => o.contact_id)].filter((x): x is string => !!x))];
}

/** One ConversionUpload per connected account mapped for the event (Pending, DryRun-ready or Skipped with a reason). Idempotent. */
export async function planConversions(ctx: Ctx, dealId: string, event: 'Won' | 'Qualified', now?: Date): Promise<Row[]> {
  need(ctx, 'ads.view', 'plan conversion uploads');
  if (event !== 'Won' && event !== 'Qualified') throw invalid('The conversion event must be Won or Qualified.');
  const at = now ?? ctx.now;
  const [deal] = await rows<{ id: string; primary_contact_id: string | null; amount: unknown }>(ctx.db,
    sql`select "id", "primary_contact_id", "amount" from "deal" where "id" = ${dealId} and not "is_deleted"`);
  if (!deal) throw notFound('deal', dealId);
  const accounts = await rows<AccountRow>(ctx.db, sql`select ${ACCOUNT_COLS} from "ad_account" where not "is_deleted" and "status" <> 'Disconnected' order by "platform", "id"`);
  const keys = accounts.map((a) => `${a.id}:${dealId}:${event}`);
  const done = new Set(keys.length ? (await rows<{ k: string }>(ctx.db, sql`select "upload_key" as "k" from "conversion_upload"
    where "upload_key" in (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})`)).map((r) => r.k) : []);
  const contacts = await dealContacts(ctx, dealId, deal.primary_contact_id);
  const evs = new Map<string, Evidence>();
  const evOf = async (id: string) => { if (!evs.has(id)) evs.set(id, await evidence(ctx, id)); return evs.get(id)!; };
  const amount = deal.amount === null || deal.amount === undefined ? null : Number(deal.amount);
  const out: Row[] = [];
  for (const a of accounts) {
    const key = `${a.id}:${dealId}:${event}`;
    if (done.has(key) || !contacts.length) continue;
    const base: Row = { AdAccountId: a.id, Platform: a.platform, DealId: dealId, Event: event, OccurredAt: at.toISOString(), UploadKey: key, Attempts: 0 };
    const mapping = mappingOf(a.conversion_map, event);
    if (!mapping) { out.push({ ...base, ContactId: contacts[0], ConversionAction: 'Not mapped', Status: 'Skipped', SkipReason: 'NotMapped' }); continue; }
    const action = mapping.action.trim().slice(0, 200);
    let first: { contactId: string; reason: SkipReason } | null = null;
    let chosen: { contactId: string; click: Click | null } | null = null;
    for (const contactId of contacts) {
      const d = decide(await evOf(contactId), a.platform, at);
      if ('skip' in d) { first ??= { contactId, reason: d.skip }; continue; }
      chosen = { contactId, click: d.click };
      break;
    }
    if (!chosen) { out.push({ ...base, ContactId: first!.contactId, ConversionAction: action, Status: 'Skipped', SkipReason: first!.reason }); continue; }
    const value = mapping.sendValue === true && amount !== null && Number.isFinite(amount) ? { Value: Math.round(amount), Currency: 'USD' } : {};
    out.push({
      ...base, ContactId: chosen.contactId, ConversionAction: action, ClickIdType: chosen.click?.key ?? null, ...value,
      ...(a.conversions_enabled === true ? { Status: 'Pending' } : { Status: 'Skipped', SkipReason: 'Disabled' }),
    });
  }
  if (out.length) await ledger.upsert(ctx, 'ConversionUpload', out, ['UploadKey']); // a concurrent plan of the same key is a no-op
  if (!keys.length) return [];
  const ids = await rows<{ id: string }>(ctx.db, sql`select "id" from "conversion_upload" where "upload_key" in (${sql.join(keys.map((k) => sql`${k}`), sql`, `)}) order by "platform", "id"`);
  return Promise.all(ids.map((r) => get(ctx, 'ConversionUpload', r.id)));
}

// ── Sending ────────────────────────────────────────────────────────────────────────────────────────
interface UploadRow {
  id: string; ad_account_id: string; platform: AdPlatform; contact_id: string; event: Event; conversion_action: string; value: number | null;
  occurred_at: unknown; attempts: number | null; upload_key: string; status: string;
}
const UPLOAD_COLS = sql`"id", "ad_account_id", "platform", "contact_id", "event", "conversion_action", "value", "occurred_at", "attempts", "upload_key", "status"`;
const cap = (s: string, n = 500) => s.slice(0, n);
const errorText = (e: unknown) => cap(e instanceof OpsError ? e.message : 'The platform did not answer as expected.');

/** What a stored preview must never show: the full click id and the deal amount (SR-14; the amount lives only in Value). */
interface Withheld { click?: string; cents?: number }
const VALUE_KEYS = /^(value|valuecents|conversionvalue|amount)$/i;
const HIDDEN = '[withheld]';
const short = (id: string) => `${id.slice(0, 8)}…`;

/** Hashes keep 8 characters, the click id keeps 8, any value field or copy of the amount is withheld; long strings are capped. */
function redact(v: unknown, w: Withheld, depth = 0): unknown {
  const amounts = w.cents === undefined ? [] : [w.cents, w.cents / 100];
  if (typeof v === 'number') return amounts.includes(v) ? HIDDEN : v;
  if (typeof v === 'string') {
    let s = w.click && w.click.length > 8 ? v.split(w.click).join(short(w.click)) : v;
    s = s.replace(/[0-9a-f]{64}/gi, (m) => m.slice(0, 8));
    if (amounts.some((a) => s === String(a) || s === a.toFixed(2))) return HIDDEN;
    return s.slice(0, 600);
  }
  if (depth > 8 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => redact(x, w, depth + 1));
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, VALUE_KEYS.test(k) && x !== undefined && x !== null ? HIDDEN : redact(x, w, depth + 1)]));
}

function preview(adapter: ReturnType<typeof adAdapter>, accountExternalId: string, input: ConversionInput, clickKey: string | null): unknown {
  const built = adapter.buildConversions(accountExternalId, [input]);
  const click = clickKey ? (input.clickIds as unknown as Record<string, string>)[clickKey] : undefined;
  const w: Withheld = { click, cents: input.valueCents };
  const full = { url: cap(built.url, 300), body: redact(built.body, w) };
  if (Buffer.byteLength(JSON.stringify(full)) <= PREVIEW_MAX_BYTES) return full;
  return {
    url: cap(built.url, 300), action: cap(input.action, 200), occurredAt: input.occurredAt.toISOString(), clickIdType: clickKey,
    clickId: click ? short(click) : undefined, emailSha256: input.emailSha256?.slice(0, 8), value: input.valueCents === undefined ? undefined : HIDDEN,
    currency: input.currency, consent: input.consent,
  };
}

interface Counts { sent: number; dryRun: number; failed: number }
interface Ready { row: UploadRow; input: ConversionInput; clickKey: string | null; preview: unknown }
interface Live { accountId: string; externalId: string; adapter: ReturnType<typeof adAdapter>; items: Ready[] }

/** A Sending row older than this many minutes may be claimed again and re-sent with the same UploadKey (platforms dedupe on it). */
export const SENDING_TIMEOUT_MINUTES = 15;
const TIMEOUT_MS = SENDING_TIMEOUT_MINUTES * 60_000;
/** Upload ids per ads.convert.send job. */
const SEND_JOB_CHUNK = 500;
const LOST = 'The answer to the last attempt was lost and every attempt is used; this upload is not sent again.';

/**
 * Re-checks the given (locked) rows per account: Skipped, NotMapped, Failed (no adapter) and DryRun outcomes are written
 * here, on ctx. Returns what would really go to a platform. Consent is checked again every time this runs.
 */
async function prepare(ctx: Ctx, list: UploadRow[], counts: Counts): Promise<Live[]> {
  const byAccount = new Map<string, UploadRow[]>();
  for (const r of list) byAccount.set(r.ad_account_id, [...(byAccount.get(r.ad_account_id) ?? []), r]);
  const now = ctx.now.toISOString();
  const evs = new Map<string, Evidence>();
  const live: Live[] = [];
  for (const [accountId, group] of byAccount) {
    const [a] = await rows<AccountRow>(ctx.db, sql`select ${ACCOUNT_COLS} from "ad_account" where "id" = ${accountId}`);
    const skip = async (r: UploadRow, reason: SkipReason) => ledger.update(ctx, 'ConversionUpload', [r.id], { Status: 'Skipped', SkipReason: reason });
    if (!a || a.is_deleted || a.status === 'Disconnected' || a.conversions_enabled !== true) { for (const r of group) await skip(r, 'Disabled'); continue; }
    let adapter: ReturnType<typeof adAdapter>;
    try {
      adapter = adAdapter(a.platform);
    } catch (e) {
      for (const r of group) await ledger.update(ctx, 'ConversionUpload', [r.id], { Status: 'Failed', Attempts: (r.attempts ?? 0) + 1, Error: errorText(e), SentAt: now });
      counts.failed += group.length;
      continue;
    }
    const ready: Ready[] = [];
    for (const r of group) {
      const mapping = mappingOf(a.conversion_map, r.event);
      if (!mapping) { await skip(r, 'NotMapped'); continue; }
      const occurredAt = new Date(ms(r.occurred_at));
      if (!evs.has(r.contact_id)) evs.set(r.contact_id, await evidence(ctx, r.contact_id));
      const d = decide(evs.get(r.contact_id)!, a.platform, occurredAt); // consent is checked again at send time
      if ('skip' in d) { await skip(r, d.skip); continue; }
      const clickIds: ClickIds = { capturedAt: new Date(d.click ? d.click.at : occurredAt.getTime()).toISOString(), ...(d.click ? { [d.click.key]: d.click.value } : {}) };
      const input: ConversionInput = { uploadKey: r.upload_key, action: r.conversion_action, occurredAt, clickIds, consent: { ...CONSENT } };
      if (d.emailSha256) input.emailSha256 = d.emailSha256;
      if (mapping.sendValue === true && r.value !== null && r.value !== undefined) { input.valueCents = Number(r.value); input.currency = 'USD'; }
      ready.push({ row: r, input, clickKey: d.click?.key ?? null, preview: preview(adapter, a.external_account_id, input, d.click?.key ?? null) });
    }
    if (!isProduction() || a.conversions_dry_run !== false) {
      for (const x of ready) {
        await ledger.update(ctx, 'ConversionUpload', [x.row.id], { Status: 'DryRun', SkipReason: null, ClickIdType: x.clickKey, PayloadPreview: x.preview, Error: null });
      }
      counts.dryRun += ready.length;
      continue;
    }
    if (ready.length) live.push({ accountId, externalId: a.external_account_id, adapter, items: ready });
  }
  return live;
}

/** Marks the rows about to go out Sending: SentAt is the claim time, and the attempt is counted now (a crash still used one). */
async function markSending(ctx: Ctx, live: Live[], stamp: string): Promise<void> {
  const byAttempts = new Map<number, string[]>();
  for (const x of live.flatMap((g) => g.items)) {
    const n = (x.row.attempts ?? 0) + 1;
    byAttempts.set(n, [...(byAttempts.get(n) ?? []), x.row.id]);
  }
  for (const [n, ids] of byAttempts) await ledger.update(ctx, 'ConversionUpload', ids, { Status: 'Sending', SentAt: stamp, Attempts: n });
}

/** Writes one row's outcome in its own short transaction, only while the row is still this claim's (Sending since `stamp`). */
async function record(ctx: Ctx, id: string, stamp: string, patch: Row): Promise<boolean> {
  return withTx(ctx, async (tx) => {
    const [cur] = await rows<{ status: string; sent_at: unknown }>(tx.db, sql`select "status", "sent_at" from "conversion_upload" where "id" = ${id} for update`);
    if (!cur || cur.status !== 'Sending' || ms(cur.sent_at) !== Date.parse(stamp)) return false;
    await ledger.update(tx, 'ConversionUpload', [id], patch);
    return true;
  });
}

/**
 * Calls the platform for rows already committed as Sending, then records each outcome. Called with no transaction open
 * (sendPending, sendNow) the call holds no locks; inside the ads.convert.send job only that job's transaction is open.
 */
async function deliver(ctx: Ctx, live: Live[], stamp: string, counts: Counts): Promise<void> {
  for (const g of live) {
    for (let i = 0; i < g.items.length; i += BATCH) {
      const chunk = g.items.slice(i, i + BATCH);
      const req = g.adapter.buildConversions(g.externalId, chunk.map((x) => x.input));
      let res: Awaited<ReturnType<typeof g.adapter.sendConversions>> | null = null;
      let failure: string | null = null;
      try {
        res = await withTokens(ctx, g.accountId, (t) => g.adapter.sendConversions(t, req));
      } catch (e) {
        failure = errorText(e);
      }
      for (const x of chunk) {
        const r = res?.perRow.find((p) => p.uploadKey === x.row.upload_key);
        const ok = !!res && !!r?.ok && res.status >= 200 && res.status < 300;
        const common = { ClickIdType: x.clickKey, PayloadPreview: x.preview, ResponseCode: res?.status ?? null, SkipReason: null };
        if (ok) {
          if (await record(ctx, x.row.id, stamp, { ...common, Status: 'Sent', Error: null })) counts.sent++;
        } else {
          const why = failure ?? (r?.error ? cap(String(r.error)) : r ? `The platform refused this row (HTTP ${res!.status}).` : 'The platform did not report on this row.');
          if (await record(ctx, x.row.id, stamp, { ...common, Status: 'Failed', Error: why })) counts.failed++;
        }
      }
    }
  }
}

/**
 * Sends (or outside production, dry-runs) pending uploads; failed rows retry up to 5 attempts. Rows are claimed and
 * committed as Sending in a short transaction, the platform is called with no transaction open, and each outcome is
 * recorded in its own short transaction. A Sending row older than SENDING_TIMEOUT_MINUTES (a run that died after the
 * commit) is claimed again and re-sent with the same UploadKey, never before. Inside a transaction (the ads.convert job)
 * the claim commits with the caller and the calls run in ads.convert.send jobs; `sent` then counts nothing.
 */
export async function sendPending(ctx: Ctx, opts?: { now?: Date; limit?: number }): Promise<{ sent: number; dryRun: number; failed: number }> {
  need(ctx, 'ads.view', 'send conversion uploads');
  const run: Ctx = { ...ctx, now: opts?.now ?? ctx.now };
  const limit = Math.min(Math.max(Math.floor(opts?.limit ?? 500), 1), 5000);
  const at = run.now.toISOString();
  const stale = new Date(run.now.getTime() - TIMEOUT_MS).toISOString();
  const counts: Counts = { sent: 0, dryRun: 0, failed: 0 };
  const live = await withTx(run, async (tx) => {
    // SentAt is the time of the last attempt; a Failed row waits RETRY_BASE_MINUTES × 2^(attempts-1) before the next.
    const due = await rows<UploadRow>(tx.db, sql`select ${UPLOAD_COLS} from "conversion_upload"
      where "status" = 'Pending' or ("status" = 'Failed' and coalesce("attempts", 0) < ${MAX_ATTEMPTS}
        and ("sent_at" is null or "sent_at" + make_interval(mins => (${RETRY_BASE_MINUTES} * power(2, greatest(coalesce("attempts", 1), 1) - 1))::int) <= ${at}::timestamptz))
        or ("status" = 'Sending' and ("sent_at" is null or "sent_at" <= ${stale}::timestamptz))
      order by "created_date", "id" limit ${limit} for update skip locked`);
    const spent = due.filter((r) => r.status === 'Sending' && (r.attempts ?? 0) >= MAX_ATTEMPTS);
    if (spent.length) await ledger.update(tx, 'ConversionUpload', spent.map((r) => r.id), { Status: 'Failed', Error: LOST });
    counts.failed += spent.length;
    const list = due.filter((r) => !spent.includes(r));
    const ready = list.length ? await prepare(tx, list, counts) : [];
    await markSending(tx, ready, at);
    if (!run.inTx) return ready;
    const ids = ready.flatMap((g) => g.items.map((x) => x.row.id));
    for (let i = 0; i < ids.length; i += SEND_JOB_CHUNK) {
      const chunk = ids.slice(i, i + SEND_JOB_CHUNK);
      await enqueue(tx, 'ads.convert.send', { ids: chunk, claimedAt: at }, { dedupeKey: `ads.convert.send:${chunk[0]}:${at}`, maxAttempts: 2 });
    }
    return [];
  });
  if (live.length) await deliver(run, live, at, counts);
  return counts;
}

/**
 * Sends one upload now (human, `ads.sendConversions`). A Sent upload, or one Sending for less than the timeout, is
 * returned as it is; outside production it is a dry run.
 */
export async function sendNow(ctx: Ctx, uploadId: string): Promise<Row> {
  need(ctx, 'ads.sendConversions', 'send a conversion upload now');
  const at = ctx.now.toISOString();
  const counts: Counts = { sent: 0, dryRun: 0, failed: 0 };
  const live = await withTx(ctx, async (tx) => {
    const [r] = await rows<UploadRow & { sent_at: unknown }>(tx.db, sql`select ${UPLOAD_COLS}, "sent_at" from "conversion_upload" where "id" = ${String(uploadId)} for update`);
    if (!r) throw notFound('conversion upload', String(uploadId));
    if (r.status === 'Sent') return [];
    if (r.status === 'Sending' && ctx.now.getTime() - ms(r.sent_at) < TIMEOUT_MS) return [];
    const ready = await prepare(tx, [r], counts);
    await markSending(tx, ready, at);
    return ready;
  });
  if (live.length) await deliver(ctx, live, at, counts);
  return get(ctx, 'ConversionUpload', String(uploadId));
}

/**
 * Job `ads.convert.send`: calls the platform for rows the ads.convert job committed as Sending, and records the outcomes.
 * A retried run (the first may have died after the platform accepted) and a run starting after the timeout send nothing:
 * the rows stay Sending and the first run after the timeout re-sends them with the same UploadKey.
 */
export async function sendClaimed(ctx: Ctx, payload: { ids?: unknown; claimedAt?: unknown } | null, job: JobInfo): Promise<void> {
  if (job.attempt > 1) return;
  const ids = Array.isArray(payload?.ids) ? payload.ids.filter((x): x is string => typeof x === 'string').slice(0, SEND_JOB_CHUNK) : [];
  const claimedAt = typeof payload?.claimedAt === 'string' ? Date.parse(payload.claimedAt) : NaN;
  if (!ids.length || !Number.isFinite(claimedAt) || ctx.now.getTime() - claimedAt >= TIMEOUT_MS) return;
  const stamp = new Date(claimedAt).toISOString();
  const sys: Ctx = { ...(await systemCtx(ctx.db, ctx.now)), inTx: ctx.inTx };
  const list = await rows<UploadRow>(sys.db, sql`select ${UPLOAD_COLS} from "conversion_upload"
    where "id" in (select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)) and "status" = 'Sending' and "sent_at" = ${stamp}::timestamptz
    order by "created_date", "id"`);
  if (!list.length) return;
  const counts: Counts = { sent: 0, dryRun: 0, failed: 0 };
  const live = await withTx(sys, (tx) => prepare(tx, list, counts));
  if (live.length) await deliver(sys, live, stamp, counts);
}

// ── Job and trigger ────────────────────────────────────────────────────────────────────────────────
/** Queues a retry run at the earliest time a Failed upload may be tried again or a Sending one passes the timeout. */
async function scheduleRetry(ctx: Ctx): Promise<void> {
  const [r] = await rows<{ next: unknown }>(ctx.db, sql`select min("t") as "next" from (
      select "sent_at" + make_interval(mins => (${RETRY_BASE_MINUTES} * power(2, greatest(coalesce("attempts", 1), 1) - 1))::int) as "t"
        from "conversion_upload" where "status" = 'Failed' and coalesce("attempts", 0) < ${MAX_ATTEMPTS}
      union all
      select "sent_at" + make_interval(mins => ${SENDING_TIMEOUT_MINUTES}) as "t" from "conversion_upload" where "status" = 'Sending'
    ) x`);
  const next = ms(r?.next);
  if (!Number.isFinite(next)) return;
  const runAt = new Date(Math.max(next, ctx.now.getTime()));
  await enqueue(ctx, 'ads.convert', { retry: true }, { runAt, dedupeKey: `ads.convert:retry:${runAt.toISOString()}` });
}

register('ads.convert.send', sendClaimed);

register<{ dealId?: unknown; event?: unknown; at?: unknown; retry?: unknown } | null>('ads.convert', async (ctx, payload) => {
  const sys: Ctx = { ...(await systemCtx(ctx.db, ctx.now)), inTx: ctx.inTx };
  if (typeof payload?.dealId === 'string' && (payload.event === 'Won' || payload.event === 'Qualified')) {
    const at = typeof payload.at === 'string' && Number.isFinite(Date.parse(payload.at)) ? new Date(payload.at) : ctx.now;
    const [live] = await rows(sys.db, sql`select 1 from "deal" where "id" = ${payload.dealId} and not "is_deleted"`);
    if (live) await planConversions(sys, payload.dealId, payload.event, at);
  }
  await sendPending(sys, { now: ctx.now });
  await scheduleRetry(sys);
});

/** Deal → Won, or StageId entering AttributionSettings.QualifiedStageIds: enqueue ads.convert once per deal and event. */
registerWriteListener(async (ctx, e) => {
  if (e.object !== 'Deal' || !e.after) return;
  const won = e.after.Status === 'Won' && e.before?.Status !== 'Won';
  const moved = !!e.after.StageId && e.before?.StageId !== e.after.StageId;
  if (!won && !moved) return;
  const [acct] = await rows(ctx.db, sql`select 1 from "ad_account" where not "is_deleted" and "status" <> 'Disconnected' limit 1`);
  if (!acct) return; // nothing to upload to: no job
  const events: Event[] = won ? ['Won'] : [];
  if (moved) {
    let ids: unknown = [];
    try { ids = json((await attributionSettingsRow(ctx)).QualifiedStageIds); } catch { ids = []; }
    if (Array.isArray(ids) && ids.includes(e.after.StageId)) events.push('Qualified');
  }
  for (const event of events) {
    await enqueue(ctx, 'ads.convert', { dealId: e.id, event, at: ctx.now.toISOString() }, { dedupeKey: `${e.id}:${event}` });
  }
});
