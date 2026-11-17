/** Sending and links domains, DNS records, verification, warm-up (package 2.1). */
import { sql } from 'drizzle-orm';
import { onOperationalEvent } from '../ops/alerts';
import { need, withTx, type Ctx } from '../platform/context';
import { rows, type Row } from '../db/client';
import { notify } from '../platform/collab/notifications';
import { OpsError, invalid } from '../platform/errors';
import { register, schedule } from '../platform/jobs';
import { create, get, query, remove, update } from '../platform/records';
import { senderCheck } from './checks';
import { allowedSenders, usableDomain } from './merge';
import { fakeIdentityClient, sesIdentityClient, type SesIdentityClient } from '../integrations/ses';
import { DEFAULT_WARMUP } from './objects';
import type { CheckResult, DnsResolver } from './types';

type DnsRecord = { host: string; type: string; value: string; purpose: string; ok: boolean; note?: string };

let identityClient: SesIdentityClient | null = null;
/** Test seam: the SES client that creates domain identities. Default: SES when MKT_EMAIL_PROVIDER=ses, else deterministic fakes. */
export function setSesIdentityClient(c: SesIdentityClient | null): void {
  identityClient = c;
}
const identities = () => identityClient ?? (process.env.MKT_EMAIL_PROVIDER === 'ses' ? sesIdentityClient() : fakeIdentityClient());

const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SPF = 'v=spf1 include:amazonses.com ~all';

const ROOT_LOOKUP_MS = 3000;
const GOOGLE_SPF = 'v=spf1 include:_spf.google.com ~all';
const MICROSOFT_SPF = 'v=spf1 include:spf.protection.outlook.com ~all';
const PLACEHOLDER_SPF = 'v=spf1 include:<your mail provider> ~all';

/**
 * The root domain's SPF suggestion. The root does not need amazonses.com (SES uses the bounce MAIL FROM subdomain); it
 * needs to keep whatever already sends its everyday mail. A failed lookup counts as nothing found.
 */
async function rootSpf(root: string, resolve: DnsResolver): Promise<{ value: string; note?: string }> {
  // Both lookups at once, each bounded; a failure, timeout or malformed answer is "nothing found".
  const ask = async (type: 'TXT' | 'MX'): Promise<string[]> => {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<null>((done) => { timer = setTimeout(() => { ctl.abort(); done(null); }, ROOT_LOOKUP_MS); });
    try {
      const got: unknown = await Promise.race([resolve(root, type, ctl.signal), limit]);
      return Array.isArray(got) ? got.filter((x): x is string => typeof x === 'string') : [];
    } catch { return []; } finally { clearTimeout(timer); }
  };
  const [txtAnswers, mxAnswers] = await Promise.all([ask('TXT'), ask('MX')]);
  const existing = txtAnswers.map(unquote).find((t) => /^v=spf1\b/i.test(t.trim()));
  if (existing) return { value: existing.trim(), note: 'Already in place: keep this record as it is.' };
  const hosts = mxAnswers.map((m) => norm(m).split(' ').pop() ?? '');
  if (hosts.some((h) => /(^|\.)(google|googlemail)\.com$/.test(h))) return { value: GOOGLE_SPF };
  if (hosts.some((h) => /\.mail\.protection\.outlook\.com$/.test(h))) return { value: MICROSOFT_SPF };
  return { value: PLACEHOLDER_SPF, note: 'Replace the placeholder "<your mail provider>" with the include from the provider that sends your everyday mail (for example _spf.google.com), then publish this record.' };
}

/** Adds a domain (marketing.configure) and creates its SES identity with DKIM and a MAIL FROM bounce subdomain. */
export async function addSendingDomain(ctx: Ctx, input: { name: string; purpose: 'Sending' | 'Links' }, opts: { resolve?: DnsResolver } = {}): Promise<Row> {
  need(ctx, 'marketing.configure');
  const name = String(input.name ?? '').trim().toLowerCase().replace(/\.$/, '');
  if (!DOMAIN.test(name)) throw invalid(`"${input.name}" is not a valid domain name.`, 'Use a name like mail.example.com, without http:// or a path.');
  if (input.purpose !== 'Sending' && input.purpose !== 'Links') throw invalid('A domain is for either Sending or Links.');
  const clash = await query(ctx, 'SendingDomain', { where: [{ field: 'Name', value: name }], fields: ['Name'], limit: 1 });
  if (clash.records.length) throw new OpsError('CONFLICT', `${name} is already added.`, 'Open the existing domain instead.');
  const region = process.env.AWS_SES_REGION || 'us-east-1';
  let records: DnsRecord[];
  let isDefault = false;
  if (input.purpose === 'Links') {
    records = [{ host: name, type: 'CNAME', value: 'cname.vercel-dns.com', purpose: 'Links', ok: false }];
  } else {
    const { dkimTokens } = await identities().createDomainIdentity({ domain: name, mailFromDomain: `bounce.${name}` });
    const labels = name.split('.');
    const root = labels.length > 2 ? labels.slice(1).join('.') : null;
    // Real lookups only when SES is the provider (as the daily check does); fakes mode never touches the network.
    const rootValue = root ? await rootSpf(root, opts.resolve ?? (process.env.MKT_EMAIL_PROVIDER === 'ses' ? dohResolver() : async () => [])) : null;
    const dmarc = (domain: string) => `v=DMARC1; p=none; rua=mailto:dmarc@${domain}`;
    records = [
      ...dkimTokens.map((t) => ({ host: `${t}._domainkey.${name}`, type: 'CNAME', value: `${t}.dkim.amazonses.com`, purpose: 'DKIM', ok: false })),
      { host: `bounce.${name}`, type: 'MX', value: `10 feedback-smtp.${region}.amazonses.com`, purpose: 'MAIL FROM', ok: false },
      { host: `bounce.${name}`, type: 'TXT', value: SPF, purpose: 'MAIL FROM SPF', ok: false },
      { host: `_dmarc.${name}`, type: 'TXT', value: dmarc(root ?? name), purpose: 'DMARC', ok: false },
      ...(root ? [
        { host: root, type: 'TXT', value: rootValue!.value, purpose: 'Root SPF', ok: false, ...(rootValue!.note ? { note: rootValue!.note } : {}) },
        { host: `_dmarc.${root}`, type: 'TXT', value: dmarc(root), purpose: 'Root DMARC', ok: false },
      ] : [{ host: name, type: 'TXT', value: SPF, purpose: 'Root SPF', ok: false }]),
    ];
    const existing = await query(ctx, 'SendingDomain', { where: [{ field: 'Purpose', value: 'Sending' }, { field: 'IsDefault', value: true }], fields: ['Name'], limit: 1 });
    isDefault = existing.records.length === 0;
  }
  return create(ctx, 'SendingDomain', { Name: name, Purpose: input.purpose, Status: 'Pending', DnsRecords: records, IsDefault: isDefault }, { system: true });
}

/** DKIM (3 CNAME), MAIL FROM (MX + SPF TXT), DMARC on the subdomain; SPF and DMARC on the root; links CNAME. */
export async function dnsRecords(ctx: Ctx, domainId: string): Promise<DnsRecord[]> {
  need(ctx, 'marketing.view');
  const d = await get(ctx, 'SendingDomain', domainId);
  return ((d.DnsRecords as DnsRecord[] | null) ?? []).map((r) => ({ host: r.host, type: r.type, value: r.value, purpose: r.purpose, ok: r.ok === true, ...(r.note ? { note: r.note } : {}) }));
}

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ').replace(/\.$/, '');
const unquote = (s: string) => s.replace(/"\s+"/g, '').replace(/^"|"$/g, '');

function passes(r: DnsRecord, answers: string[]): boolean {
  if (r.type === 'TXT') {
    const txt = answers.map(unquote);
    if (r.purpose === 'Root SPF') return txt.some((t) => /^v=spf1\b/i.test(t));
    if (r.purpose.includes('SPF')) return txt.some((t) => /^v=spf1\b/i.test(t) && /\binclude:amazonses\.com\b/i.test(t));
    if (r.purpose.includes('DMARC')) return txt.some((t) => /^v=DMARC1\b/i.test(t));
    return txt.some((t) => t.trim() === r.value);
  }
  return answers.some((a) => norm(a) === norm(r.value));
}

/** DNS over HTTPS (Cloudflare JSON API) through an injected fetch; answers come back as plain strings (TXT unquoted by the caller). */
export function dohResolver(fetchImpl: typeof fetch = globalThis.fetch): DnsResolver {
  const codes = { TXT: 16, CNAME: 5, MX: 15 } as const;
  return async (name, type, signal) => {
    const res = await fetchImpl(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, { headers: { accept: 'application/dns-json' }, ...(signal ? { signal } : {}) });
    if (!res.ok) throw new OpsError('UNAVAILABLE', 'The DNS lookup service did not answer.', 'Try the check again in a minute.');
    const j = (await res.json()) as { Answer?: { type: number; data: string }[] };
    return (j.Answer ?? []).filter((a) => a.type === codes[type]).map((a) => (type === 'TXT' ? unquote(a.data) : a.data));
  };
}

/** Verified only when every record passes; otherwise Failed with CheckResults. */
export async function verifySendingDomain(ctx: Ctx, domainId: string, opts: { resolve?: DnsResolver; now?: Date } = {}): Promise<Row> {
  need(ctx, 'marketing.configure');
  const d = await get(ctx, 'SendingDomain', domainId);
  const resolve = opts.resolve ?? dohResolver();
  const now = opts.now ?? ctx.now;
  const records = (d.DnsRecords as DnsRecord[] | null) ?? [];
  const checked: DnsRecord[] = [];
  const results: CheckResult[] = [];
  for (const r of records) {
    let ok = false;
    try { ok = passes(r, await resolve(r.host, r.type as 'TXT' | 'CNAME' | 'MX')); } catch { ok = false; }
    checked.push({ ...r, ok });
    if (!ok) results.push({ code: 'dns_record_failed', level: 'error', message: `The ${r.purpose} ${r.type} record for ${r.host} is missing or does not match. Expected: ${r.value}` });
  }
  const verified = records.length > 0 && results.length === 0;
  if (!verified) await onOperationalEvent(ctx, { kind: 'DomainVerifyFailed', id: domainId });
  return update(ctx, 'SendingDomain', domainId, {
    Status: verified ? 'Verified' : 'Failed', DnsRecords: checked, CheckResults: results, LastCheckedAt: now.toISOString(),
    VerifiedAt: verified ? (d.VerifiedAt ?? now.toISOString()) : null,
  }, { system: true });
}

export async function startWarmup(ctx: Ctx, domainId: string, startOn: string): Promise<Row> {
  need(ctx, 'marketing.configure');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startOn) || Number.isNaN(Date.parse(startOn))) throw invalid('The warm-up start must be a date like 2026-11-12.');
  return update(ctx, 'SendingDomain', domainId, { WarmupStartedOn: startOn }, { system: true });
}

const dayNumber = (v: unknown) => {
  const [y, m, d] = String(v instanceof Date ? v.toISOString() : v).slice(0, 10).split('-').map(Number);
  return Date.UTC(y!, m! - 1, d!) / 86_400_000;
};

/** Daily limit on `day` (YYYY-MM-DD) under the domain's warm-up plan; null = no limit. */
export function warmupLimit(domain: Row, day: string): number | null {
  if (!domain.WarmupStartedOn) return null;
  const plan: readonly number[] = Array.isArray(domain.WarmupPlan) && domain.WarmupPlan.length ? (domain.WarmupPlan as number[]) : DEFAULT_WARMUP;
  const n = Math.max(0, dayNumber(day) - dayNumber(domain.WarmupStartedOn));
  return plan[n] ?? null;
}

/** The default Verified Sending domain, or null. */
export async function defaultSendingDomain(ctx: Ctx): Promise<Row | null> {
  const r = await query(ctx, 'SendingDomain', {
    where: [{ field: 'Purpose', value: 'Sending' }, { field: 'Status', value: 'Verified' }],
    orderBy: [{ field: 'IsDefault', dir: 'desc' }, { field: 'CreatedDate', dir: 'asc' }], limit: 1,
  });
  return r.records[0] ?? null;
}

// ── Phase 8 (P8.2, #39): sender identity, default, disable, remove, DMARC steps, warm-up edit ─────────────

const LOCAL_PART = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/;
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
const MAX_SENDERS = 50;
const MAX_PLAN_DAYS = 365;
const SENDER_CODES = new Set(['sending_domain_unusable', 'from_address_not_allowed']);

function localPart(v: unknown, label: string): string {
  const lp = String(v ?? '').trim().toLowerCase();
  if (!LOCAL_PART.test(lp) || lp.includes('..')) {
    throw invalid(`${label} "${String(v ?? '').slice(0, 80)}" is not a valid address name.`,
      'Use letters, digits, dots, dashes or underscores, such as hello or news, without the @ and domain.');
  }
  return lp;
}
function displayName(v: unknown, label: string): string {
  const s = String(v ?? '').trim();
  if (!s || s.length > 120 || /[\r\n\0<>"]/.test(s)) throw invalid(`${label} must be 1 to 120 characters on one line, without < > or quotes.`);
  return s;
}
async function sendingDomain(ctx: Ctx, domainId: string): Promise<Row> {
  const d = await get(ctx, 'SendingDomain', domainId);
  if (d.Purpose !== 'Sending') throw invalid(`${String(d.Name)} is a links domain; only a sending domain has senders, a default, a warm-up or DMARC steps.`);
  return d;
}

/**
 * Changes a Sending domain's identity (from local part, from name, reply-to, allowed senders), warm-up plan (null: the
 * default plan; the gate's warm-up limit reads it) and the DMARC stage the owner has published (a change restarts the
 * clean month). marketing.configure. Never disables, removes or sends.
 */
export async function updateSendingDomain(ctx: Ctx, input: { domainId: string; fromLocalPart?: string; fromName?: string; replyTo?: string | null;
  allowedSenders?: { localPart: string; name?: string }[]; warmupPlan?: number[] | null; dmarcStage?: 'None' | 'Quarantine' | 'Reject' }): Promise<Row> {
  need(ctx, 'marketing.configure', 'change a sending domain');
  const d = await sendingDomain(ctx, input.domainId);
  const patch: Row = {};
  if (input.fromLocalPart !== undefined) patch.FromLocalPart = localPart(input.fromLocalPart, 'The from address');
  if (input.fromName !== undefined) patch.FromName = displayName(input.fromName, 'The from name');
  if (input.replyTo !== undefined) {
    const r = input.replyTo === null ? '' : String(input.replyTo).trim();
    if (r && (!EMAIL.test(r) || r.length > 254)) throw invalid('The reply-to address is not an email address.', 'Use a full address such as name@company.com, or clear it.');
    patch.ReplyTo = r || null;
  }
  if (input.allowedSenders !== undefined) {
    if (!Array.isArray(input.allowedSenders) || input.allowedSenders.length > MAX_SENDERS) throw invalid(`Allowed senders must be a list of at most ${MAX_SENDERS}.`);
    const seen = new Set<string>();
    patch.AllowedSenders = input.allowedSenders.map((a) => {
      const lp = localPart(a?.localPart, 'The allowed sender');
      if (seen.has(lp)) throw invalid(`${lp} is listed twice in the allowed senders.`, 'List each sender once.');
      seen.add(lp);
      const name = a?.name == null ? '' : String(a.name).trim();
      return name ? { localPart: lp, name: displayName(name, 'An allowed sender\'s name') } : { localPart: lp };
    });
  }
  if (input.warmupPlan !== undefined) {
    const plan = input.warmupPlan;
    if (plan !== null && (!Array.isArray(plan) || plan.length < 1 || plan.length > MAX_PLAN_DAYS
      || !plan.every((x) => typeof x === 'number' && Number.isInteger(x) && x > 0 && x <= 10_000_000))) {
      throw invalid(`The warm-up plan must list 1 to ${MAX_PLAN_DAYS} daily limits, each a whole number above 0.`, 'For example 50, 100, 250, 500. Clear it to use the default plan.');
    }
    patch.WarmupPlan = plan;
  }
  if (input.dmarcStage !== undefined) {
    if (!(STAGES as readonly string[]).includes(input.dmarcStage)) throw invalid('The DMARC stage is None, Quarantine or Reject.');
    if (input.dmarcStage !== (d.DmarcStage ?? 'None')) { patch.DmarcStage = input.dmarcStage; patch.CleanSince = null; }
  }
  if (!Object.keys(patch).length) return d;
  return update(ctx, 'SendingDomain', input.domainId, patch, { system: true });
}

async function makeDefault(tx: Ctx, domainId: string): Promise<Row> {
  const others = await rows<{ id: string }>(tx.db, sql`select "id" from "sending_domain" where "is_default" and "id" <> ${domainId} and not "is_deleted"`);
  for (const o of others) await update(tx, 'SendingDomain', o.id, { IsDefault: false }, { system: true });
  return update(tx, 'SendingDomain', domainId, { IsDefault: true }, { system: true });
}

async function otherVerified(tx: Ctx, domainId: string): Promise<string | null> {
  const [r] = await rows<{ id: string }>(tx.db, sql`select "id" from "sending_domain" where "purpose" = 'Sending' and "status" = 'Verified'
    and "id" <> ${domainId} and not "is_deleted" order by "created_date", "id" limit 1`);
  return r?.id ?? null;
}

/** Makes a Verified Sending domain the default and clears the flag on every other domain, so exactly one is default. */
export async function setDefaultDomain(ctx: Ctx, domainId: string): Promise<Row> {
  need(ctx, 'marketing.configure', 'change the default sending domain');
  const d = await sendingDomain(ctx, domainId);
  if (d.Status !== 'Verified') {
    throw invalid(`${String(d.Name)} is ${String(d.Status ?? 'Pending').toLowerCase()}, so it cannot be the default.`,
      'Check its DNS records until it is Verified, then make it the default.');
  }
  return withTx(ctx, (tx) => makeDefault(tx, domainId));
}

/**
 * Disables a Sending domain: nothing sends from it again (fromAddress skips it). Refused for the default while no other
 * domain is Verified; otherwise the default moves to the oldest other Verified domain. Each Ready email naming it gets a
 * failing sender check on its current version and goes back to Draft.
 */
export async function disableDomain(ctx: Ctx, domainId: string): Promise<Row> {
  need(ctx, 'marketing.configure', 'disable a sending domain');
  const d = await sendingDomain(ctx, domainId);
  if (d.Status === 'Disabled') return d;
  return withTx(ctx, async (tx) => {
    let next: string | null = null;
    if (d.IsDefault === true) {
      next = await otherVerified(tx, domainId);
      if (!next) {
        throw new OpsError('CONFLICT', `${String(d.Name)} is the default and no other sending domain is verified.`,
          'Verify another sending domain and make it the default first.');
      }
    }
    const row = await update(tx, 'SendingDomain', domainId, { Status: 'Disabled', IsDefault: false }, { system: true });
    if (next) await makeDefault(tx, next);
    const ready = await rows<{ id: string; v: string | null }>(tx.db, sql`select "id", "current_version_id" as "v" from "email"
      where "sending_domain_id" = ${domainId} and "status" = 'Ready' and not "is_deleted"`);
    for (const e of ready) {
      const found = await senderCheck(tx, await get(tx, 'Email', e.id));
      if (e.v) {
        const v = await get(tx, 'EmailVersion', e.v);
        const kept = (Array.isArray(v.CheckResults) ? (v.CheckResults as { code?: string }[]) : []).filter((c) => !SENDER_CODES.has(String(c?.code)));
        await update(tx, 'EmailVersion', e.v, { CheckResults: [...kept, ...found] }, { system: true });
      }
      await update(tx, 'Email', e.id, { Status: 'Draft' }, { system: true });
    }
    return row;
  });
}

/**
 * Removes (soft-deletes) a domain. Refused while a Scheduled or Sending broadcast's email or a Ready email names it (the
 * default is also named by every email with a blank domain). Other emails naming it go back to the default sender; a
 * removed default passes the flag to the oldest other Verified domain.
 */
export async function removeDomain(ctx: Ctx, domainId: string): Promise<void> {
  need(ctx, 'marketing.configure', 'remove a sending domain');
  const d = await get(ctx, 'SendingDomain', domainId);
  const isDefault = d.IsDefault === true;
  await withTx(ctx, async (tx) => {
    const names = isDefault ? sql`(e."sending_domain_id" = ${domainId} or e."sending_domain_id" is null)` : sql`e."sending_domain_id" = ${domainId}`;
    const [b] = await rows<{ name: string }>(tx.db, sql`select b."name" from "broadcast" b join "email" e on e."id" = b."email_id"
      where b."status" in ('Scheduled', 'Sending') and not b."is_deleted" and ${names} limit 1`);
    if (b) throw new OpsError('CONFLICT', `The broadcast "${b.name}" is scheduled or sending from ${String(d.Name)}.`, 'Wait for it to finish, or cancel it, then remove the domain.');
    const [r] = await rows<{ name: string }>(tx.db, sql`select "name" from "email" where "sending_domain_id" = ${domainId} and "status" = 'Ready' and not "is_deleted" limit 1`);
    if (r) throw new OpsError('CONFLICT', `The ready email "${r.name}" sends from ${String(d.Name)}.`, 'Choose another sending domain for it first.');
    const named = await rows<{ id: string }>(tx.db, sql`select "id" from "email" where "sending_domain_id" = ${domainId} and not "is_deleted"`);
    for (const e of named) await update(tx, 'Email', e.id, { SendingDomainId: null, FromLocalPart: null }, { system: true });
    if (isDefault) {
      const next = await otherVerified(tx, domainId);
      await update(tx, 'SendingDomain', domainId, { IsDefault: false }, { system: true });
      if (next) await makeDefault(tx, next);
    }
    await remove(tx, 'SendingDomain', domainId, { system: true });
  });
}

const STAGES = ['None', 'Quarantine', 'Reject'] as const;
const stageIndex = (d: Row) => Math.max(0, (STAGES as readonly unknown[]).indexOf(d.DmarcStage ?? 'None'));
const dateOnly = (v: unknown): string | null => {
  if (v == null || v === '') return null;
  const s = v instanceof Date ? v.toISOString() : String(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
};
/** True when `since` (YYYY-MM-DD) is at least one calendar month before `now`. */
function monthOld(since: string | null, now: Date): boolean {
  if (!since) return false;
  const [y, m, day] = since.split('-').map(Number);
  // The same day next month, clamped to that month's last day (31 January → 28 or 29 February).
  const last = new Date(Date.UTC(y!, m! + 1, 0)).getUTCDate();
  return now.getTime() >= Date.UTC(y!, m!, Math.min(day!, last));
}

/**
 * The DMARC path for a Sending domain: Monitor (p=none), Quarantine, Reject, each with the exact TXT value for its _dmarc
 * host. Steps up to the published stage are ready; the next step is ready only when the domain is Verified and clean
 * (CleanSince) for at least a month; later steps wait.
 */
export function dmarcSteps(domain: Row, now: Date): { step: 'Monitor' | 'Quarantine' | 'Reject'; record: string; ready: boolean; reason: string }[] {
  const name = String(domain.Name ?? '').toLowerCase();
  const labels = name.split('.');
  const rua = labels.length > 2 ? labels.slice(1).join('.') : name;
  const host = `_dmarc.${name}`;
  const stage = stageIndex(domain);
  const since = dateOnly(domain.CleanSince);
  const verified = domain.Status === 'Verified';
  const clean = verified && monthOld(since, now);
  const steps = [['Monitor', 'none'], ['Quarantine', 'quarantine'], ['Reject', 'reject']] as const;
  return steps.map(([step, p], i) => {
    const record = `v=DMARC1; p=${p}; rua=mailto:dmarc@${rua}`;
    const at = `Publish as the TXT record at ${host}.`;
    if (i === 0) return { step, record, ready: true, reason: `${at} Monitoring only: reports arrive and nothing is blocked.` };
    if (i <= stage) return { step, record, ready: true, reason: `${at} Published, by your say.` };
    if (i === stage + 1) {
      const reason = clean ? `${at} Ready: no DMARC-relevant failure since ${since}.`
        : !verified ? `${at} Waits until the domain is verified and then clean for a month.`
          : since ? `${at} Waits until a month after ${since} with no DMARC-relevant failure.`
            : `${at} Waits for a clean month; the daily check starts counting once the domain is verified.`;
      return { step, record, ready: clean, reason };
    }
    return { step, record, ready: false, reason: `${at} Comes after ${steps[i - 1]![0]}.` };
  });
}

/** Every active user holding marketing.configure. */
async function configurers(ctx: Ctx): Promise<string[]> {
  const r = await rows<{ id: string }>(ctx.db, sql`select distinct u."id" from "app_user" u join "permission_grant" g on g."user_id" = u."id"
    where g."permission" = 'marketing.configure' and not g."is_deleted" and u."is_active" and not u."is_deleted"`);
  return r.map((x) => x.id);
}

/**
 * The daily check: a Verified Sending domain keeps (or starts, today) CleanSince; any other domain loses it. With
 * `resolve`, Verified domains have their DNS re-checked first (a failing record makes them Failed). When the next DMARC
 * step becomes ready, each marketing.configure holder gets one reminder per domain and step, ever.
 */
export async function dailyDomainCheck(ctx: Ctx, opts: { resolve?: DnsResolver } = {}): Promise<{ checked: number; reminded: number }> {
  need(ctx, 'marketing.configure', 'run the daily domain check');
  const day = ctx.now.toISOString().slice(0, 10);
  const list = await rows<{ id: string }>(ctx.db, sql`select "id" from "sending_domain" where "purpose" = 'Sending' and not "is_deleted" order by "created_date", "id"`);
  let reminded = 0;
  for (const { id } of list) {
    let d = await get(ctx, 'SendingDomain', id);
    if (opts.resolve && d.Status === 'Verified') d = await verifySendingDomain(ctx, id, { resolve: opts.resolve, now: ctx.now });
    const since = dateOnly(d.CleanSince);
    const want = usableDomain(d) ? (since ?? day) : null;
    if (want !== since) d = await update(ctx, 'SendingDomain', id, { CleanSince: want }, { system: true });
    const next = dmarcSteps(d, ctx.now)[stageIndex(d) + 1];
    if (!next?.ready) continue;
    const title = `DMARC: ${String(d.Name)} is ready for ${next.step}`;
    const [seen] = await rows(ctx.db, sql`select 1 from "notification" where "target_type" = 'SendingDomain' and "target_id" = ${id} and "title" = ${title} limit 1`);
    if (seen) continue;
    for (const user of await configurers(ctx)) {
      const sent = await notify(ctx, user, {
        kind: 'System', title, targetType: 'SendingDomain', targetId: id,
        body: `A month has passed with no DMARC-relevant failure. When you are ready, change the TXT record at _dmarc.${String(d.Name)} to: ${next.record} `
          + `Then set the DMARC stage to ${next.step} in the sending domain settings.`,
      });
      if (sent) reminded += 1;
    }
  }
  return { checked: list.length, reminded };
}

register('mkt.domain.daily', async (ctx) => { await dailyDomainCheck(ctx, process.env.MKT_EMAIL_PROVIDER === 'ses' ? { resolve: dohResolver() } : {}); });
// Scheduled only when SES is configured (sending domains matter only then), so unrelated tests never run it.
if (process.env.MKT_EMAIL_PROVIDER === 'ses') schedule('mkt.domain.daily', 1440, 'mkt.domain.daily');

/** The editor's sender picker: Verified Sending domains (default first) with their allowed senders. marketing.view. */
export async function senderOptions(ctx: Ctx): Promise<{ id: string; name: string; isDefault: boolean; senders: { localPart: string; name?: string }[] }[]> {
  need(ctx, 'marketing.view', 'see sending domains');
  const r = await query(ctx, 'SendingDomain', {
    where: [{ field: 'Purpose', value: 'Sending' }, { field: 'Status', value: 'Verified' }],
    orderBy: [{ field: 'IsDefault', dir: 'desc' }, { field: 'CreatedDate', dir: 'asc' }], limit: 100,
  });
  return r.records.map((d) => ({ id: String(d.Id), name: String(d.Name), isDefault: d.IsDefault === true, senders: allowedSenders(d) }));
}

/**
 * Sets an email's sending domain (null: the default), from address (an allowed sender of that domain; null: its
 * FromLocalPart) and the send-as-owner switch. marketing.edit. A domain that is not Verified, or a sender it does not
 * allow, is refused. Changing the domain alone resets the from address.
 */
export async function setEmailSender(ctx: Ctx, input: { emailId: string; sendingDomainId?: string | null; fromLocalPart?: string | null; sendAsOwner?: boolean }): Promise<Row> {
  need(ctx, 'marketing.edit', 'change an email\'s sender');
  const email = await get(ctx, 'Email', input.emailId);
  const patch: Row = {};
  const domainChanged = input.sendingDomainId !== undefined;
  const domainId = domainChanged ? input.sendingDomainId || null : ((email.SendingDomainId as string | null) ?? null);
  const lp = input.fromLocalPart !== undefined ? (input.fromLocalPart ? String(input.fromLocalPart).trim().toLowerCase() : null)
    : domainChanged ? null : ((email.FromLocalPart as string | null) ?? null);
  if (domainChanged) patch.SendingDomainId = domainId;
  if (domainChanged || input.fromLocalPart !== undefined) patch.FromLocalPart = lp;
  if (domainChanged || input.fromLocalPart !== undefined) {
    const d = domainId ? await get(ctx, 'SendingDomain', domainId).catch(() => null) : await defaultSendingDomain(ctx);
    if (domainId && !usableDomain(d)) {
      throw invalid('Choose a verified sending domain.', 'Only a domain whose DNS records all check out can send. Leave it blank to use the default.');
    }
    if (lp && (!d || !allowedSenders(d).some((s) => s.localPart === lp))) {
      throw invalid(`${lp} is not an allowed sender${d ? ` on ${String(d.Name)}` : ''}.`, 'Pick one from the list, or ask for it to be added in the sending domain settings.');
    }
  }
  if (input.sendAsOwner !== undefined) patch.SendAsOwner = input.sendAsOwner === true;
  if (!Object.keys(patch).length) return email;
  return update(ctx, 'Email', input.emailId, patch);
}
