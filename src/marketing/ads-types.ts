/**
 * Types shared across the Phase 5 ad packages (PM-owned, contract `docs/build/contract/crm-phase-5.md`), the adapter
 * registry every marketing service reaches platforms through, and a deterministic fake adapter for tests. Changing an
 * exported type needs the PM. Integrations import only this file and platform code.
 */
import { OpsError } from '../platform/errors';
import type { AD_PLATFORMS, ATTRIBUTION_MODELS, CHANNELS } from './ads-objects';

export type AdPlatform = (typeof AD_PLATFORMS)[number];
/** A touch's marketing channel (Touchpoint.Channel). */
export type Channel = (typeof CHANNELS)[number];
export type AttributionModel = (typeof ATTRIBUTION_MODELS)[number];

export interface ClickIds { gclid?: string; gbraid?: string; wbraid?: string; fbclid?: string; li_fat_id?: string; capturedAt: string }
/** Contact.FirstTouch / LatestTouch and the touch passed to matchOrCreateContact. Values capped at 512 chars. */
export interface Touch { utm?: Record<string, string>; referrer?: string; landingPath?: string; clickIds?: ClickIds; at: string }
export interface Tokens { accessToken: string; refreshToken?: string; expiresAt?: string; refreshExpiresAt?: string; scope?: string }
export interface SpendRow { level: 'Campaign' | 'AdGroup' | 'Ad'; externalId: string; parentExternalId?: string; campaignExternalId: string;
  name: string; status?: string; date: string; currency: string; costMicros: number; impressions: number; clicks: number; conversions?: number;
  /** Campaign level only: utm_campaign from the platform's tracking template, when it returns one. */ utmCampaign?: string }
/** action = platform conversion action id or event name. sendValue false (default): no value and no currency leave (Ruling 4). */
export interface ConversionMap { won?: { action: string; sendValue?: boolean }; qualified?: { action: string; sendValue?: boolean } }
/** No phone identifier in Phase 5 (Ruling 5). valueCents and currency are both present or both absent (Ruling 4). */
export interface ConversionInput { uploadKey: string; action: string; occurredAt: Date; valueCents?: number; currency?: string;
  clickIds: ClickIds; emailSha256?: string; consent: { adUserData: 'GRANTED' | 'DENIED'; adPersonalization: 'DENIED' } }
export interface LeadRow { externalId: string; formExternalId: string; submittedAt: string; answers: { question: string; value: string }[];
  consents: { text: string; granted: boolean }[]; campaignExternalId?: string }
export interface AdAccountInfo { externalId: string; name: string; currency: string; timeZone: string }
/** One per platform. Every call takes the account's opened tokens; none persists anything. `fetch` is injected. */
export interface AdAdapter {
  platform: AdPlatform; configured(env?: Record<string, string | undefined>): boolean;
  authorizeUrl(state: string, redirectUri: string): string;
  exchangeCode(code: string, redirectUri: string): Promise<Tokens>;
  /** Throws OpsError TOKEN_REVOKED when the platform refuses. */
  refresh(t: Tokens): Promise<Tokens>;
  listAccounts(t: Tokens): Promise<AdAccountInfo[]>;
  fetchSpend(t: Tokens, accountId: string, from: string, to: string): Promise<SpendRow[]>;
  /** Pure; used by dry-run and send. */
  buildConversions(accountId: string, rows: ConversionInput[]): { url: string; body: unknown };
  sendConversions(t: Tokens, req: { url: string; body: unknown }): Promise<{ status: number; perRow: { uploadKey: string; ok: boolean; error?: string }[] }>;
  fetchLeads?(t: Tokens, accountId: string, formExternalId: string, cursor?: string): Promise<{ leads: LeadRow[]; cursor?: string }>;
  // Audience sync (plan V5) is Later: no method; a future `syncAudience` goes here.
}

const registry = new Map<AdPlatform, AdAdapter>();

/** The adapter for a platform. Throws OpsError UNAVAILABLE when none is registered or the platform is not configured. */
export function adAdapter(p: AdPlatform): AdAdapter {
  const a = registry.get(p);
  if (!a || !a.configured(process.env)) {
    throw new OpsError('UNAVAILABLE', `${p} ads is not configured.`, 'Ask whoever looks after Practice Ops to add the platform keys, then try again.');
  }
  return a;
}

/** Registers (or with null removes) a platform's adapter. Adapters register at module load; tests use it as a seam. */
export function setAdAdapter(p: AdPlatform, a: AdAdapter | null): void {
  if (a) registry.set(p, a);
  else registry.delete(p);
}

/** What the fake adapter returns. Every part is optional; defaults are deterministic per platform. */
export interface FakeSeed {
  configured: boolean;
  tokens: Tokens;
  accounts: AdAccountInfo[];
  /** Fixed spend rows, filtered to the requested window. Omitted: one campaign row per day, generated. */
  spend: SpendRow[];
  leads: LeadRow[];
  /** Leads per fetchLeads page. */
  pageSize: number;
  /** HTTP status sendConversions reports. */
  sendStatus: number;
  /** Upload keys the platform rejects row by row. */
  failKeys: string[];
  /** refresh throws TOKEN_REVOKED. */
  revoked: boolean;
}

const short = (p: AdPlatform) => ({ Google: 'g', Meta: 'm', LinkedIn: 'l' })[p];

function days(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`) && out.length < 400; d = new Date(d.getTime() + 86_400_000)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/**
 * A network-free adapter with deterministic data. Records every call (method and arguments) in `calls`. Spend is
 * seeded or generated per day; leads page by `pageSize` with a numeric cursor (returned even on the last page, so a
 * sync resumes after it); sendConversions marks `failKeys` failed. `configured` is not recorded.
 */
export function fakeAdAdapter(p: AdPlatform, seed?: Partial<FakeSeed>): AdAdapter & { calls: { method: string; args: unknown[] }[] } {
  const k = short(p);
  const s: FakeSeed = {
    configured: true,
    tokens: { accessToken: `fake-${k}-access`, refreshToken: `fake-${k}-refresh`, expiresAt: '2030-01-01T00:00:00.000Z', scope: 'fake' },
    accounts: [{ externalId: `${k}-acct-1`, name: `${p} account 1`, currency: 'USD', timeZone: 'America/Chicago' }],
    spend: [], leads: [], pageSize: 2, sendStatus: 200, failKeys: [], revoked: false,
    ...seed,
  };
  const calls: { method: string; args: unknown[] }[] = [];
  const log = (method: string, args: unknown[]) => { calls.push({ method, args }); };
  const adapter: AdAdapter & { calls: typeof calls } = {
    platform: p,
    calls,
    configured() { return s.configured; }, // not recorded: adAdapter() calls it on every lookup
    authorizeUrl(state, redirectUri) {
      log('authorizeUrl', [state, redirectUri]);
      return `https://fake-${k}.ads.test/oauth?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`;
    },
    async exchangeCode(code, redirectUri) { log('exchangeCode', [code, redirectUri]); return { ...s.tokens, accessToken: `${s.tokens.accessToken}-${code}` }; },
    async refresh(t) {
      log('refresh', [t]);
      if (s.revoked) throw new OpsError('TOKEN_REVOKED', `${p} refused the stored sign-in.`, 'Reconnect the ad account.');
      return { ...t, accessToken: `${t.accessToken.split('~')[0]}~r${calls.filter((c) => c.method === 'refresh').length}`, expiresAt: '2030-01-01T00:00:00.000Z' };
    },
    async listAccounts(t) { log('listAccounts', [t]); return s.accounts.map((a) => ({ ...a })); },
    async fetchSpend(t, accountId, from, to) {
      log('fetchSpend', [t, accountId, from, to]);
      if (seed?.spend) return s.spend.filter((r) => r.date >= from && r.date <= to).map((r) => ({ ...r }));
      const currency = s.accounts.find((a) => a.externalId === accountId)?.currency ?? 'USD';
      return days(from, to).map((date, i) => ({
        level: 'Campaign' as const, externalId: `${k}-cmp-1`, campaignExternalId: `${k}-cmp-1`, name: `${p} campaign 1`, status: 'ENABLED',
        date, currency, costMicros: 1_250_000 * ((i % 5) + 1), impressions: 1000 + i * 10, clicks: 20 + (i % 7), conversions: i % 3,
      }));
    },
    buildConversions(accountId, rows) {
      log('buildConversions', [accountId, rows]);
      return {
        url: `https://fake-${k}.ads.test/accounts/${encodeURIComponent(accountId)}/conversions`,
        body: { rows: rows.map((r) => ({ id: r.uploadKey, action: r.action, at: r.occurredAt.toISOString(), value: r.valueCents, currency: r.currency,
          clickIds: r.clickIds, email: r.emailSha256, consent: r.consent })) },
      };
    },
    async sendConversions(t, req) {
      log('sendConversions', [t, req]);
      const rows = ((req.body as { rows?: { id: string }[] }).rows ?? []);
      return { status: s.sendStatus, perRow: rows.map((r) => (s.failKeys.includes(r.id) ? { uploadKey: r.id, ok: false, error: 'Rejected by the fake platform.' } : { uploadKey: r.id, ok: true })) };
    },
    async fetchLeads(t, accountId, formExternalId, cursor) {
      log('fetchLeads', [t, accountId, formExternalId, cursor]);
      const all = s.leads.filter((l) => l.formExternalId === formExternalId);
      const start = cursor ? Number(cursor) : 0;
      const end = start + s.pageSize;
      return { leads: all.slice(start, end).map((l) => ({ ...l })), cursor: String(Math.min(end, all.length)) };
    },
  };
  return adapter;
}
