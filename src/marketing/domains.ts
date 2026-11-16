/** Sending and links domains, DNS records, verification, warm-up (package 2.1). */
import { need, type Ctx } from '../platform/context';
import type { Row } from '../db/client';
import { OpsError, invalid } from '../platform/errors';
import { create, get, query, update } from '../platform/records';
import { fakeIdentityClient, sesIdentityClient, type SesIdentityClient } from '../integrations/ses';
import { DEFAULT_WARMUP } from './objects';
import type { CheckResult, DnsResolver } from './types';

type DnsRecord = { host: string; type: string; value: string; purpose: string; ok: boolean };

let identityClient: SesIdentityClient | null = null;
/** Test seam: the SES client that creates domain identities. Default: SES when MKT_EMAIL_PROVIDER=ses, else deterministic fakes. */
export function setSesIdentityClient(c: SesIdentityClient | null): void {
  identityClient = c;
}
const identities = () => identityClient ?? (process.env.MKT_EMAIL_PROVIDER === 'ses' ? sesIdentityClient() : fakeIdentityClient());

const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SPF = 'v=spf1 include:amazonses.com ~all';

/** Adds a domain (marketing.configure) and creates its SES identity with DKIM and a MAIL FROM bounce subdomain. */
export async function addSendingDomain(ctx: Ctx, input: { name: string; purpose: 'Sending' | 'Links' }): Promise<Row> {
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
    const dmarc = (domain: string) => `v=DMARC1; p=none; rua=mailto:dmarc@${domain}`;
    records = [
      ...dkimTokens.map((t) => ({ host: `${t}._domainkey.${name}`, type: 'CNAME', value: `${t}.dkim.amazonses.com`, purpose: 'DKIM', ok: false })),
      { host: `bounce.${name}`, type: 'MX', value: `10 feedback-smtp.${region}.amazonses.com`, purpose: 'MAIL FROM', ok: false },
      { host: `bounce.${name}`, type: 'TXT', value: SPF, purpose: 'MAIL FROM SPF', ok: false },
      { host: `_dmarc.${name}`, type: 'TXT', value: dmarc(root ?? name), purpose: 'DMARC', ok: false },
      ...(root ? [
        { host: root, type: 'TXT', value: SPF, purpose: 'Root SPF', ok: false },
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
  return ((d.DnsRecords as DnsRecord[] | null) ?? []).map((r) => ({ host: r.host, type: r.type, value: r.value, purpose: r.purpose, ok: r.ok === true }));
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
  return async (name, type) => {
    const res = await fetchImpl(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, { headers: { accept: 'application/dns-json' } });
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
