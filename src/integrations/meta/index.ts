/** Meta (Insights, Conversions API), package 5.AM. Imports only platform code and `ads-types`; every request goes through the injected `fetch`. */
import { OpsError } from '../../platform/errors';
import { setAdAdapter, type AdAccountInfo, type AdAdapter, type ConversionInput, type SpendRow, type Tokens } from '../../marketing/ads-types';

/** The Graph API version every request uses (current as of 2026-11-04). */
export const META_GRAPH_VERSION = 'v27.0';
const HOST = 'graph.facebook.com';
const GRAPH = `https://${HOST}/${META_GRAPH_VERSION}`;
/** ads_read for accounts and Insights; ads_management for sending Conversions API events to the account's dataset. */
const SCOPES = ['ads_read', 'ads_management'];
/** Graph throttling codes (app, user, account and Insights limits): retry later. */
const RATE_CODES = new Set([4, 17, 32, 613, ...Array.from({ length: 15 }, (_, i) => 80000 + i)]);
const MAX_PAGES = 2000;
const MAX_EVENTS = 1000;
const CAP = 500;

type Env = Record<string, string | undefined>;
type Json = Record<string, unknown>;

/** Removes anything token-shaped and every known secret from third-party text, then caps it. */
function scrub(text: string, secrets: (string | undefined)[], cap = CAP): string {
  let s = text;
  for (const x of secrets) if (x && x.length >= 6) s = s.split(x).join('[redacted]');
  s = s.replace(/(access_token|client_secret|fb_exchange_token|input_token|code)=[^&\s"']*/gi, '$1=[redacted]')
    .replace(/EAA[A-Za-z0-9]{20,}/g, '[redacted]')
    .replace(/\s+/g, ' ').trim();
  return s.length > cap ? `${s.slice(0, cap - 1)}…` : s;
}

interface Failure { status: number; code?: number; text: string }

async function readFailure(res: Response): Promise<Failure> {
  const raw = await res.text().catch(() => '');
  let code: number | undefined;
  let text = raw;
  try {
    const e = (JSON.parse(raw) as { error?: { message?: unknown; code?: unknown; error_user_msg?: unknown } }).error;
    if (e) {
      code = typeof e.code === 'number' ? e.code : undefined;
      text = [e.message, e.error_user_msg].filter((x) => typeof x === 'string' && x).join(' ') || raw;
    }
  } catch { /* not JSON: keep the raw body */ }
  return { status: res.status, code, text };
}

/** Throws for refusals that are not the caller's to handle: revoked token, throttling and server errors. */
function throwIfFatal(f: Failure, secrets: (string | undefined)[]): void {
  const detail = scrub(f.text, secrets, 380);
  if (f.status === 401 || f.code === 190) {
    throw new OpsError('TOKEN_REVOKED', 'Meta refused the stored sign-in.', 'Reconnect the Meta ad account.');
  }
  // SR-19: our own sentence is the message; Meta's text is data, under details.untrustedPlatformText.
  if (f.status === 429 || (f.code !== undefined && RATE_CODES.has(f.code))) {
    throw new OpsError('RATE_LIMITED', `Meta is rate limiting requests (${f.status}).`, 'This retries automatically.',
      { retry: true, status: f.status, untrustedPlatformText: detail });
  }
  if (f.status >= 500) {
    throw new OpsError('UNAVAILABLE', `Meta had a server error (${f.status}).`, 'This retries automatically.',
      { retry: true, status: f.status, untrustedPlatformText: detail });
  }
}

function refusal(f: Failure, secrets: (string | undefined)[]): OpsError {
  throwIfFatal(f, secrets);
  return new OpsError('UNAVAILABLE', `Meta refused the request (${f.status}).`, 'Check the Meta connection and the account settings, then try again.',
    { status: f.status, untrustedPlatformText: scrub(f.text, secrets, 400) });
}

/** A Graph URL we may send a token to; strips any access_token a paging link carries. */
function graphUrl(u: string): URL {
  let url: URL;
  try { url = new URL(u); } catch { throw new OpsError('UNAVAILABLE', 'Meta returned a link that is not a URL.'); }
  if (url.protocol !== 'https:' || url.hostname !== HOST) throw new OpsError('UNAVAILABLE', 'Meta returned a link outside the Graph API; it was not followed.');
  url.searchParams.delete('access_token');
  return url;
}

/** Decimal string in account currency to integer micros, exactly (half-up past the sixth decimal). */
export function decimalToMicros(v: unknown): number {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  if (s === '') return 0;
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new OpsError('UNAVAILABLE', 'Meta returned a spend value that is not a decimal number.');
  const frac = (m[2] ?? '').padEnd(7, '0');
  const micros = Number(m[1]) * 1_000_000 + Number(frac.slice(0, 6)) + (Number(frac[6]) >= 5 ? 1 : 0);
  if (!Number.isSafeInteger(micros)) throw new OpsError('UNAVAILABLE', 'Meta returned a spend value too large to store.');
  return micros;
}

const int = (v: unknown) => { const n = typeof v === 'number' ? v : Number.parseInt(String(v ?? '0'), 10); return Number.isFinite(n) ? Math.trunc(n) : 0; };
const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const accountNumber = (id: string) => {
  const n = id.trim().replace(/^act_/, '');
  if (!/^\d{1,32}$/.test(n)) throw new OpsError('VALIDATION', 'A Meta ad account id is digits, optionally prefixed with act_.');
  return n;
};

const LEVELS = [
  { api: 'campaign', level: 'Campaign', fields: ['campaign_id', 'campaign_name'] },
  { api: 'adset', level: 'AdGroup', fields: ['campaign_id', 'campaign_name', 'adset_id', 'adset_name'] },
  { api: 'ad', level: 'Ad', fields: ['campaign_id', 'campaign_name', 'adset_id', 'adset_name', 'ad_id', 'ad_name'] },
] as const;
const METRICS = ['account_currency', 'spend', 'impressions', 'clicks'];

/** Splits a Meta conversion action `<datasetId>` or `<datasetId>:<eventName>`; throws before any network call when malformed. */
function parseAction(action: string): { dataset: string; eventName?: string } {
  const m = /^(\d{1,32})(?::([A-Za-z0-9_ ]{1,64}))?$/.exec((action ?? '').trim());
  if (!m) {
    throw new OpsError('VALIDATION', 'The Meta conversion action is <datasetId> or <datasetId>:<eventName>: digits for the dataset, and 1 to 64 letters, digits, spaces or underscores for the event name.');
  }
  return { dataset: m[1]!, eventName: m[2] };
}

/**
 * The platform adapter over an injected `fetch` and environment (defaults: global fetch, process.env).
 *
 * Conversion action format (shown on mapping screens): `<datasetId>` or `<datasetId>:<eventName>`.
 * The dataset id (digits only) is the pixel/dataset in the request URL. The event name (`[A-Za-z0-9_ ]{1,64}`) is sent as
 * the Conversions API `event_name`; without it the event is the last segment of the upload key (`Won`, `Qualified`).
 */
export function metaAdapter(deps?: { fetch?: typeof fetch; env?: Record<string, string | undefined> }): AdAdapter {
  const env = (): Env => deps?.env ?? process.env;
  const doFetch: typeof fetch = (input, init) => (deps?.fetch ?? globalThis.fetch)(input, init);
  const app = () => {
    const e = env();
    const id = e.META_APP_ID?.trim(); const secret = e.META_APP_SECRET?.trim();
    if (!id || !secret) throw new OpsError('UNAVAILABLE', 'Meta ads is not configured.', 'Ask whoever looks after Practice Ops to add the Meta app keys.');
    return { id, secret };
  };

  /** GET with the token in the Authorization header only. */
  async function get(t: Tokens, url: URL): Promise<Json> {
    const res = await doFetch(url.toString(), { method: 'GET', headers: { authorization: `Bearer ${t.accessToken}`, accept: 'application/json' } });
    if (!res.ok) throw refusal(await readFailure(res), [t.accessToken, t.refreshToken]);
    return (await res.json()) as Json;
  }

  /** Follows `paging.next` (Graph host only, token kept out of the URL) and returns every `data` item. */
  async function paged(t: Tokens, first: URL): Promise<Json[]> {
    const out: Json[] = [];
    let url: URL | undefined = first;
    for (let i = 0; url; i++) {
      if (i >= MAX_PAGES) throw new OpsError('UNAVAILABLE', 'Meta kept returning more pages than expected; the import stopped.');
      const page = await get(t, url);
      const data = page.data;
      if (Array.isArray(data)) for (const d of data) if (d && typeof d === 'object') out.push(d as Json);
      const next = (page.paging as { next?: unknown } | undefined)?.next;
      url = typeof next === 'string' && next ? graphUrl(next) : undefined;
    }
    return out;
  }

  /** Token endpoint call (GET as documented); app secret and code never reach an error. */
  async function tokenCall(params: Record<string, string>, secrets: string[]): Promise<{ access_token: string; expires_in?: number }> {
    const url = new URL(`${GRAPH}/oauth/access_token`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await doFetch(url.toString(), { method: 'GET', headers: { accept: 'application/json' } });
    if (!res.ok) throw refusal(await readFailure(res), secrets);
    const j = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
    if (typeof j.access_token !== 'string' || !j.access_token) throw new OpsError('UNAVAILABLE', 'Meta did not return an access token.', 'Try connecting again.');
    return { access_token: j.access_token, expires_in: typeof j.expires_in === 'number' ? j.expires_in : undefined };
  }

  function event(r: ConversionInput, mappedName?: string): Json {
    const user: Json = {};
    const fbclid = r.clickIds?.fbclid;
    const captured = r.clickIds?.capturedAt ? Date.parse(r.clickIds.capturedAt) : Number.NaN;
    if (fbclid && Number.isFinite(captured)) user.fbc = `fb.1.${captured}.${fbclid}`;
    if (r.emailSha256 !== undefined) {
      if (!/^[0-9a-f]{64}$/.test(r.emailSha256)) throw new OpsError('VALIDATION', 'A conversion email must be a lower-case SHA-256 hex hash.');
      if (r.consent?.adUserData === 'GRANTED') user.em = [r.emailSha256];
    }
    if (!user.fbc && !user.em) throw new OpsError('VALIDATION', 'A Meta conversion needs an fbclid or a consented hashed email.');
    const custom: Json = { event_source: 'crm', lead_event_source: 'Practice Ops' };
    const hasValue = r.valueCents !== undefined; const hasCurrency = r.currency !== undefined;
    if (hasValue !== hasCurrency) throw new OpsError('VALIDATION', 'A conversion value and its currency go together or not at all.');
    if (hasValue) {
      if (!Number.isSafeInteger(r.valueCents) || !/^[A-Z]{3}$/.test(r.currency!)) throw new OpsError('VALIDATION', 'A conversion value is whole cents with a 3-letter currency.');
      custom.value = r.valueCents! / 100;
      custom.currency = r.currency;
    }
    const time = r.occurredAt.getTime();
    if (!Number.isFinite(time)) throw new OpsError('VALIDATION', 'A conversion needs a valid time.');
    const name = mappedName ?? (r.uploadKey.split(':').pop() || 'Lead');
    return { event_name: name, event_time: Math.floor(time / 1000), action_source: 'system_generated', event_id: r.uploadKey, user_data: user, custom_data: custom };
  }

  return {
    platform: 'Meta',
    configured(e?: Env) {
      const x = e ?? env();
      return Boolean(x.META_APP_ID?.trim() && x.META_APP_SECRET?.trim());
    },

    authorizeUrl(state, redirectUri) {
      const u = new URL(`https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth`);
      u.searchParams.set('client_id', app().id);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('state', state);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('scope', SCOPES.join(','));
      return u.toString();
    },

    async exchangeCode(code, redirectUri) {
      const { id, secret } = app();
      const short = await tokenCall({ client_id: id, client_secret: secret, redirect_uri: redirectUri, code }, [secret, code]);
      const long = await tokenCall({ grant_type: 'fb_exchange_token', client_id: id, client_secret: secret, fb_exchange_token: short.access_token },
        [secret, code, short.access_token]);
      const t: Tokens = { accessToken: long.access_token };
      if (long.expires_in && long.expires_in > 0) t.expiresAt = new Date(Date.now() + long.expires_in * 1000).toISOString();
      const perms = await paged(t, new URL(`${GRAPH}/me/permissions`));
      const granted = perms.filter((p) => p.status === 'granted').map((p) => str(p.permission)).filter(Boolean);
      if (granted.length) t.scope = granted.join(',');
      return t;
    },

    async refresh(t) {
      // Meta issues no refresh token: a long-lived token stays as it is while Meta still accepts it.
      const url = new URL(`${GRAPH}/me`);
      url.searchParams.set('fields', 'id');
      await get(t, url);
      return { ...t };
    },

    async listAccounts(t) {
      const url = new URL(`${GRAPH}/me/adaccounts`);
      url.searchParams.set('fields', 'account_id,name,currency,timezone_name');
      url.searchParams.set('limit', '100');
      return (await paged(t, url)).map((a): AdAccountInfo => ({
        externalId: str(a.account_id) || str(a.id).replace(/^act_/, ''),
        name: str(a.name).slice(0, 256), currency: str(a.currency), timeZone: str(a.timezone_name),
      }));
    },

    async fetchSpend(t, accountId, from, to) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new OpsError('VALIDATION', 'Spend windows are YYYY-MM-DD dates.');
      const act = accountNumber(accountId);
      const out: SpendRow[] = [];
      for (const L of LEVELS) {
        const url = new URL(`${GRAPH}/act_${act}/insights`);
        url.searchParams.set('level', L.api);
        url.searchParams.set('time_increment', '1');
        url.searchParams.set('time_range', JSON.stringify({ since: from, until: to }));
        url.searchParams.set('fields', [...L.fields, ...METRICS].join(','));
        url.searchParams.set('limit', '500');
        for (const r of await paged(t, url)) {
          const campaign = str(r.campaign_id);
          const externalId = L.api === 'campaign' ? campaign : L.api === 'adset' ? str(r.adset_id) : str(r.ad_id);
          const name = L.api === 'campaign' ? r.campaign_name : L.api === 'adset' ? r.adset_name : r.ad_name;
          const row: SpendRow = {
            level: L.level, externalId, campaignExternalId: campaign, name: str(name).slice(0, 256), date: str(r.date_start),
            currency: str(r.account_currency), costMicros: decimalToMicros(r.spend), impressions: int(r.impressions), clicks: int(r.clicks),
          };
          if (L.api === 'adset') row.parentExternalId = campaign;
          if (L.api === 'ad') row.parentExternalId = str(r.adset_id);
          if (externalId && row.date) out.push(row);
        }
      }
      return out;
    },

    buildConversions(_accountId, rows) {
      if (rows.length === 0) throw new OpsError('VALIDATION', 'There are no conversions to build.');
      if (rows.length > MAX_EVENTS) throw new OpsError('VALIDATION', `Meta takes at most ${MAX_EVENTS} events per request.`);
      const parsed = rows.map((r) => parseAction(r.action));
      const dataset = parsed[0]!.dataset;
      if (parsed.some((p) => p.dataset !== dataset)) throw new OpsError('VALIDATION', 'One Meta request goes to one dataset; split rows by conversion action.');
      return { url: `${GRAPH}/${dataset}/events`, body: { data: rows.map((r, i) => event(r, parsed[i]!.eventName)) } };
    },

    async sendConversions(t, req) {
      const url = graphUrl(req.url);
      if (!/^\/v\d+\.\d+\/\d+\/events$/.test(url.pathname)) throw new OpsError('VALIDATION', 'A Meta conversion request goes to /<dataset id>/events.');
      const data = (req.body as { data?: { event_id?: unknown }[] } | null)?.data;
      const keys = Array.isArray(data) ? data.map((d) => str(d?.event_id)) : [];
      const res = await doFetch(url.toString(), {
        method: 'POST', headers: { authorization: `Bearer ${t.accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(req.body),
      });
      if (!res.ok) {
        const f = await readFailure(res);
        throwIfFatal(f, [t.accessToken, t.refreshToken]);
        const error = scrub(`Meta rejected the batch (${f.status}): ${scrub(f.text, [t.accessToken], 400)}`, [t.accessToken]);
        return { status: res.status, perRow: keys.map((uploadKey) => ({ uploadKey, ok: false, error })) };
      }
      const j = (await res.json().catch(() => ({}))) as { events_received?: unknown };
      const received = typeof j.events_received === 'number' ? j.events_received : -1;
      if (received === keys.length) return { status: res.status, perRow: keys.map((uploadKey) => ({ uploadKey, ok: true })) };
      // Meta does not say which events it dropped; every row retries, and Meta dedupes on event_id.
      const error = `Meta received ${Math.max(received, 0)} of ${keys.length} events; the batch will be retried.`;
      return { status: res.status, perRow: keys.map((uploadKey) => ({ uploadKey, ok: false, error })) };
    },
  };
}

setAdAdapter('Meta', metaAdapter());
