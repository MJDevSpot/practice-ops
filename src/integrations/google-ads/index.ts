/** Google Ads (Ads API spend, Data Manager conversions), package 5.AG. Imports only platform code and `ads-types`; every request goes through the injected `fetch`. */
import { invalid, OpsError } from '../../platform/errors';
import { setAdAdapter, type AdAccountInfo, type AdAdapter, type ConversionInput, type SpendRow, type Tokens } from '../../marketing/ads-types';
import { httpError, parseJson, readText, rpcToHttp, safeText } from './http';

/** Google Ads API version used for accounts and spend (v26, current stable as of 2026-11; minor releases share the path). */
export const GOOGLE_ADS_API_VERSION = 'v26';
/** Data Manager API ingest endpoint (v1) for offline conversions. */
export const DATA_MANAGER_INGEST_URL = 'https://datamanager.googleapis.com/v1/events:ingest';
/** The OAuth scopes requested: Ads API reads and Data Manager ingestion. */
export const GOOGLE_ADS_SCOPES = ['https://www.googleapis.com/auth/adwords', 'https://www.googleapis.com/auth/datamanager'] as const;
/** Most events Data Manager accepts in one request. */
export const MAX_EVENTS = 2000;

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const ADS_BASE = `https://googleads.googleapis.com/${GOOGLE_ADS_API_VERSION}`;

type Env = Record<string, string | undefined>;
/** Parsed Google JSON: read defensively with optional chaining; never exported. */
type Json = Record<string, any>;

const customerId = (raw: string): string => {
  const id = String(raw ?? '').replace(/-/g, '').trim();
  if (!/^\d{1,20}$/.test(id)) throw invalid('That is not a Google Ads customer id.', 'Use the ten-digit id, with or without dashes.');
  return id;
};
const isDay = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
const num = (v: unknown): number => (v === undefined || v === null || v === '' ? 0 : Number(v));

/** The platform adapter over an injected `fetch` and environment (defaults: global fetch, process.env). */
export function googleAdsAdapter(deps?: { fetch?: typeof fetch; env?: Record<string, string | undefined> }): AdAdapter {
  const doFetch: typeof fetch = (input, init) => (deps?.fetch ?? globalThis.fetch)(input, init);
  const env = (): Env => deps?.env ?? process.env;
  const clientId = () => env().GOOGLE_ADS_CLIENT_ID ?? '';
  const clientSecret = () => env().GOOGLE_ADS_CLIENT_SECRET ?? '';
  const devToken = () => env().GOOGLE_ADS_DEVELOPER_TOKEN ?? '';
  const loginId = (fallback: string) => {
    const raw = (env().GOOGLE_ADS_LOGIN_CUSTOMER_ID ?? '').replace(/-/g, '').trim();
    return raw ? customerId(raw) : fallback;
  };
  const secrets = (t?: Tokens) => [t?.accessToken, t?.refreshToken, clientSecret(), devToken()];

  /** Token endpoint call; `refreshing` decides whether invalid_grant means a revoked token or a bad code. */
  async function tokenCall(form: Record<string, string>, prev: Tokens | undefined, refreshing: boolean): Promise<Tokens> {
    const res = await doFetch(TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
    const text = await readText(res);
    const sec = [...secrets(prev), form.code];
    if (!res.ok) {
      const err = (parseJson(text) as Json | undefined)?.error;
      if (res.status === 400 && err === 'invalid_grant') {
        if (refreshing) return Promise.reject(new OpsError('TOKEN_REVOKED', 'Google refused the stored sign-in.', 'Reconnect the Google Ads account.', { status: 400, untrustedPlatformText: safeText(text, sec) }));
        return Promise.reject(invalid('Google refused the sign-in code.', 'Start the connection again.', { status: 400, untrustedPlatformText: safeText(text, sec) }));
      }
      throw httpError(res.status, text, sec, refreshing ? 'refreshing the sign-in' : 'finishing the sign-in');
    }
    const j = (parseJson(text) ?? {}) as Json;
    if (typeof j.access_token !== 'string' || !j.access_token) throw new OpsError('UNAVAILABLE', 'Google returned no access token.', 'Try connecting again.');
    const now = Date.now();
    const out: Tokens = { accessToken: j.access_token };
    const refreshToken = typeof j.refresh_token === 'string' && j.refresh_token ? j.refresh_token : prev?.refreshToken;
    if (refreshToken) out.refreshToken = refreshToken;
    if (Number(j.expires_in) > 0) out.expiresAt = new Date(now + Number(j.expires_in) * 1000).toISOString();
    if (Number(j.refresh_token_expires_in) > 0) out.refreshExpiresAt = new Date(now + Number(j.refresh_token_expires_in) * 1000).toISOString();
    else if (prev?.refreshExpiresAt && !j.refresh_token) out.refreshExpiresAt = prev.refreshExpiresAt;
    const scope = typeof j.scope === 'string' ? j.scope : prev?.scope;
    if (scope) out.scope = scope;
    return out;
  }

  /** One Google Ads API call; returns parsed JSON or throws the mapped error. */
  async function ads(t: Tokens, path: string, login: string | null, body: unknown, what: string): Promise<unknown> {
    const headers: Record<string, string> = { authorization: `Bearer ${t.accessToken}`, 'developer-token': devToken() };
    if (login) headers['login-customer-id'] = login;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await doFetch(`${ADS_BASE}/${path}`, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await readText(res);
    if (!res.ok) throw httpError(res.status, text, secrets(t), what);
    const j = parseJson(text);
    if (j === undefined) throw new OpsError('UNAVAILABLE', `Google returned an unreadable answer while ${what}.`, 'It will be retried automatically.');
    return j;
  }

  /** googleAds:search with paging (the page size is fixed by Google). */
  async function search(t: Tokens, id: string, login: string, query: string, what: string): Promise<Json[]> {
    const out: Json[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 1000; page++) {
      const j = (await ads(t, `customers/${id}/googleAds:search`, login, pageToken ? { query, pageToken } : { query }, what)) as Json;
      out.push(...((j.results ?? []) as Json[]));
      pageToken = typeof j.nextPageToken === 'string' && j.nextPageToken ? j.nextPageToken : undefined;
      if (!pageToken) break;
    }
    return out;
  }

  /** googleAds:searchStream: one response holding an array of result batches; an error element throws. */
  async function stream(t: Tokens, id: string, login: string, query: string, what: string): Promise<Json[]> {
    const j = await ads(t, `customers/${id}/googleAds:searchStream`, login, { query }, what);
    const parts = (Array.isArray(j) ? j : [j]) as Json[];
    const out: Json[] = [];
    for (const p of parts) {
      if (p?.error) throw httpError(rpcToHttp(p.error.code), JSON.stringify(p.error), secrets(t), what);
      for (const r of (p?.results ?? []) as Json[]) out.push(r);
    }
    return out;
  }

  const adapter: AdAdapter = {
    platform: 'Google',

    configured(e?: Env) {
      const v = e ?? env();
      return Boolean(v.GOOGLE_ADS_CLIENT_ID && v.GOOGLE_ADS_CLIENT_SECRET && v.GOOGLE_ADS_DEVELOPER_TOKEN);
    },

    authorizeUrl(state, redirectUri) {
      const p = new URLSearchParams({
        client_id: clientId(), redirect_uri: redirectUri, response_type: 'code', scope: GOOGLE_ADS_SCOPES.join(' '),
        access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
      });
      return `${AUTH_URL}?${p.toString()}`;
    },

    exchangeCode(code, redirectUri) {
      return tokenCall({ code, client_id: clientId(), client_secret: clientSecret(), redirect_uri: redirectUri, grant_type: 'authorization_code' }, undefined, false);
    },

    async refresh(t) {
      if (!t.refreshToken) throw new OpsError('TOKEN_REVOKED', 'There is no stored Google refresh token.', 'Reconnect the Google Ads account.');
      return tokenCall({ grant_type: 'refresh_token', refresh_token: t.refreshToken, client_id: clientId(), client_secret: clientSecret() }, t, true);
    },

    async listAccounts(t) {
      const j = (await ads(t, 'customers:listAccessibleCustomers', null, undefined, 'listing accounts')) as Json;
      const ids = ((j.resourceNames ?? []) as string[]).map((n) => /^customers\/(\d+)$/.exec(n)?.[1]).filter((x): x is string => Boolean(x));
      const found = new Map<string, AdAccountInfo>();
      for (const id of ids) {
        let rows: Json[];
        try {
          rows = await search(t, id, id, 'SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone, customer.manager FROM customer LIMIT 1', 'reading an account');
        } catch (e) {
          // A cancelled or not-yet-enabled account answers 403; it has no spend to import.
          if (e instanceof OpsError && e.details?.status === 403) continue;
          throw e;
        }
        const c = rows[0]?.customer as Json | undefined;
        if (!c) continue;
        if (!c.manager) {
          found.set(id, { externalId: id, name: String(c.descriptiveName ?? '') || `Google Ads ${id}`, currency: String(c.currencyCode ?? ''), timeZone: String(c.timeZone ?? '') });
          continue;
        }
        const clients = await search(t, id, id, 'SELECT customer_client.client_customer, customer_client.id, customer_client.descriptive_name, customer_client.currency_code, '
          + "customer_client.time_zone, customer_client.manager, customer_client.level, customer_client.status FROM customer_client WHERE customer_client.manager = FALSE AND customer_client.status = 'ENABLED'",
        'listing a manager account\'s clients');
        for (const r of clients) {
          const cc = r.customerClient as Json | undefined;
          const cid = String(cc?.id ?? '');
          if (!cc || !/^\d+$/.test(cid) || cc.manager || found.has(cid)) continue;
          found.set(cid, { externalId: cid, name: String(cc.descriptiveName ?? '') || `Google Ads ${cid}`, currency: String(cc.currencyCode ?? ''), timeZone: String(cc.timeZone ?? '') });
        }
      }
      return [...found.values()].sort((a, b) => a.externalId.localeCompare(b.externalId));
    },

    async fetchSpend(t, accountId, from, to) {
      const id = customerId(accountId);
      if (!isDay(from) || !isDay(to) || from > to) throw invalid('The spend window must be two dates (YYYY-MM-DD), the first not after the second.');
      const login = loginId(id);
      const where = `WHERE segments.date BETWEEN '${from}' AND '${to}'`;
      const metrics = 'segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions';
      const base = (r: Json) => ({
        date: String(r.segments?.date ?? ''), currency: String(r.customer?.currencyCode ?? ''),
        costMicros: num(r.metrics?.costMicros), impressions: num(r.metrics?.impressions), clicks: num(r.metrics?.clicks), conversions: num(r.metrics?.conversions),
      });
      const out: SpendRow[] = [];
      const campaigns = await stream(t, id, login, `SELECT customer.currency_code, campaign.id, campaign.name, campaign.status, ${metrics} FROM campaign ${where}`, 'importing campaign spend');
      for (const r of campaigns) {
        const cid = String(r.campaign?.id ?? '');
        out.push({ level: 'Campaign', externalId: cid, campaignExternalId: cid, name: String(r.campaign?.name ?? '') || `Campaign ${cid}`, status: r.campaign?.status, ...base(r) });
      }
      const groups = await stream(t, id, login, `SELECT customer.currency_code, campaign.id, ad_group.id, ad_group.name, ad_group.status, ${metrics} FROM ad_group ${where}`, 'importing ad group spend');
      for (const r of groups) {
        const gid = String(r.adGroup?.id ?? '');
        const cid = String(r.campaign?.id ?? '');
        out.push({ level: 'AdGroup', externalId: gid, parentExternalId: cid, campaignExternalId: cid, name: String(r.adGroup?.name ?? '') || `Ad group ${gid}`, status: r.adGroup?.status, ...base(r) });
      }
      const adsRows = await stream(t, id, login, 'SELECT customer.currency_code, campaign.id, ad_group.id, ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.status, '
        + `${metrics} FROM ad_group_ad ${where}`, 'importing ad spend');
      for (const r of adsRows) {
        const aid = String(r.adGroupAd?.ad?.id ?? '');
        out.push({ level: 'Ad', externalId: aid, parentExternalId: String(r.adGroup?.id ?? ''), campaignExternalId: String(r.campaign?.id ?? ''),
          name: String(r.adGroupAd?.ad?.name ?? '') || `Ad ${aid}`, status: r.adGroupAd?.status, ...base(r) });
      }
      return out;
    },

    buildConversions(accountId, rows) {
      const id = customerId(accountId);
      if (rows.length > MAX_EVENTS) throw invalid(`Google accepts at most ${MAX_EVENTS} conversions per request.`, 'Send them in smaller batches.');
      const account = { accountType: 'GOOGLE_ADS', accountId: id };
      const login = { accountType: 'GOOGLE_ADS', accountId: loginId(id) };
      const destinations: Json[] = [];
      const events = rows.map((r: ConversionInput) => {
        const action = actionId(r.action);
        if (!destinations.some((d) => d.reference === action)) destinations.push({ reference: action, operatingAccount: account, loginAccount: login, productDestinationId: action });
        const e: Json = { destinationReferences: [action], transactionId: r.uploadKey, eventTimestamp: r.occurredAt.toISOString(), eventSource: 'WEB' };
        // Google takes one click identifier per conversion: gclid, else gbraid (iOS app), else wbraid (iOS web).
        const c = r.clickIds ?? { capturedAt: '' };
        if (c.gclid) e.adIdentifiers = { gclid: c.gclid };
        else if (c.gbraid) e.adIdentifiers = { gbraid: c.gbraid };
        else if (c.wbraid) e.adIdentifiers = { wbraid: c.wbraid };
        if (r.emailSha256 !== undefined) {
          if (!/^[0-9a-f]{64}$/.test(r.emailSha256)) throw invalid('A conversion email must be a lower-case SHA-256 hex hash.', 'Hash identifiers before building the upload.', { uploadKey: r.uploadKey });
          e.userData = { userIdentifiers: [{ emailAddress: r.emailSha256 }] }; // never a phone (Ruling 5)
        }
        if (!e.adIdentifiers && !e.userData) throw invalid('A conversion needs a click id or a hashed email.', undefined, { uploadKey: r.uploadKey });
        if (r.valueCents !== undefined && r.currency) { // Ruling 4: both or neither
          if (!Number.isFinite(r.valueCents) || !/^[A-Z]{3}$/.test(r.currency)) throw invalid('A conversion value needs whole cents and a three-letter currency.', undefined, { uploadKey: r.uploadKey });
          e.conversionValue = r.valueCents / 100;
          e.currency = r.currency;
        }
        e.consent = { adUserData: r.consent.adUserData === 'GRANTED' ? 'CONSENT_GRANTED' : 'CONSENT_DENIED', adPersonalization: 'CONSENT_DENIED' };
        return e;
      });
      return { url: DATA_MANAGER_INGEST_URL, body: { destinations, encoding: 'HEX', events } };
    },

    async sendConversions(t, req) {
      if (req.url !== DATA_MANAGER_INGEST_URL) throw invalid('Google conversions go only to the Data Manager ingest endpoint.');
      const body = req.body as Json;
      const events = (Array.isArray(body?.events) ? body.events : []) as Json[];
      const keys = events.map((e) => String(e.transactionId ?? ''));
      const post = async (b: Json) => {
        const res = await doFetch(DATA_MANAGER_INGEST_URL, { method: 'POST', headers: { authorization: `Bearer ${t.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify(b) });
        const text = await readText(res);
        if (res.status === 401 || res.status === 429 || res.status >= 500) throw httpError(res.status, text, secrets(t), 'uploading conversions');
        return { status: res.status, ok: res.ok, text };
      };
      const result = new Map<string, { uploadKey: string; ok: boolean; error?: string }>();
      const finish = (status: number) => ({ status, perRow: keys.map((k) => result.get(k) ?? { uploadKey: k, ok: false, error: 'Not processed.' }) });

      let pending = events.map((event, i) => ({ event, key: keys[i] ?? '' }));
      let status = 0;
      for (let attempt = 0; attempt < 2 && pending.length; attempt++) {
        const r = await post({ ...body, events: pending.map((p) => p.event) });
        status = r.status;
        if (r.ok) { for (const p of pending) result.set(p.key, { uploadKey: p.key, ok: true }); return finish(status); }
        const { general, byIndex } = violations(r.text, secrets(t));
        // Data Manager fails fast: nothing in the request was ingested. Rows named in field violations fail; the rest are resent once.
        const named = pending.filter((_, j) => byIndex.has(j)).length;
        const last = attempt === 1 || named === 0 || named === pending.length;
        pending.forEach((p, j) => {
          const own = byIndex.get(j);
          if (own || last) result.set(p.key, { uploadKey: p.key, ok: false, error: safeText(own ? own.join('; ') : `Google refused the upload (HTTP ${r.status}): ${general}`, secrets(t)) });
        });
        if (last) return finish(status);
        pending = pending.filter((_, j) => !byIndex.has(j));
      }
      return finish(status);
    },
  };
  return adapter;
}

/** A conversion action id (digits), from an id or a `customers/<id>/conversionActions/<id>` resource name. */
function actionId(raw: string): string {
  const s = String(raw ?? '').trim();
  const m = /^customers\/\d+\/conversionActions\/(\d+)$/.exec(s);
  const id = m?.[1] ?? s;
  if (!/^\d{1,20}$/.test(id)) throw invalid('A Google conversion action must be its numeric id.', 'Copy the conversion action id from Google Ads.');
  return id;
}

/** Field violations from a google.rpc.Status error body, grouped by event index (`events.events[i]...`), plus a general message. */
function violations(text: string, secrets: (string | undefined)[]): { general: string; byIndex: Map<number, string[]> } {
  const j = parseJson(text) as Json | undefined;
  const err = (j?.error ?? {}) as Json;
  const byIndex = new Map<number, string[]>();
  for (const d of (Array.isArray(err.details) ? err.details : []) as Json[]) {
    for (const v of (Array.isArray(d?.fieldViolations) ? d.fieldViolations : []) as Json[]) {
      const m = /^(?:events\.)?events\[(\d+)\]/.exec(String(v?.field ?? ''));
      if (!m) continue;
      const i = Number(m[1]);
      const list = byIndex.get(i) ?? [];
      list.push(String(v.description ?? v.reason ?? 'Rejected.'));
      byIndex.set(i, list);
    }
  }
  return { general: safeText(typeof err.message === 'string' ? err.message : text, secrets), byIndex };
}

setAdAdapter('Google', googleAdsAdapter());
