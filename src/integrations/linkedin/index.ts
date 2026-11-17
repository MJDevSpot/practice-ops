/** LinkedIn (ad analytics, Conversions API, lead forms), package 5.AL. Imports only platform code and `ads-types`; every request goes through the injected `fetch`. */
import { OpsError } from '../../platform/errors';
import {
  setAdAdapter, type AdAccountInfo, type AdAdapter, type ConversionInput, type LeadRow, type SpendRow, type Tokens,
} from '../../marketing/ads-types';

/** The LinkedIn Marketing API version every REST call pins (`LinkedIn-Version` header), checked against Microsoft Learn 2026-11. */
export const LINKEDIN_VERSION = '202610';
/** The OAuth scopes the connect flow asks for. */
export const LINKEDIN_SCOPES = ['r_ads', 'r_ads_reporting', 'rw_conversions', 'r_marketing_leadgen_automation'] as const;

const API = 'https://api.linkedin.com/rest';
const OAUTH = 'https://www.linkedin.com/oauth/v2';
const CAMPAIGN_STATUSES = 'ACTIVE,PAUSED,ARCHIVED,COMPLETED,CANCELED,DRAFT,PENDING_DELETION,REMOVED';
const GROUP_STATUSES = 'ACTIVE,PAUSED,ARCHIVED,CANCELED,DRAFT,PENDING_DELETION,REMOVED';
const CREATIVE_STATUSES = 'ACTIVE,PAUSED,DRAFT,ARCHIVED,CANCELED,PENDING_DELETION,REMOVED';
const ANALYTICS_FIELDS = 'dateRange,pivotValues,costInLocalCurrency,impressions,clicks,externalWebsiteConversions';
const ANALYTICS_LIMIT = 15_000; // LinkedIn caps an adAnalytics response at 15,000 elements and does not page
const CHUNK_DAYS = 30;
const LEAD_PAGE = 100;
const ANSWER_CAP = 2000;
const NAME_CAP = 256;
const BODY_CAP = 500;
const DAY = 86_400_000;

/** Platform JSON, parsed defensively field by field. */
type Json = any;

/** Rest.li 2.0 query-value encoding: URNs inside parameters are fully percent-encoded, parentheses and commas included. */
const enc = (s: string) => encodeURIComponent(s).replace(/[()!'*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const urnId = (s: string) => s.slice(s.lastIndexOf(':') + 1);
const cap = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

function numericId(raw: string, what: string): string {
  const id = raw.startsWith('urn:') ? urnId(raw) : raw;
  if (!/^\d+$/.test(id)) throw new OpsError('VALIDATION', `That is not a LinkedIn ${what} id.`, `Use the numeric ${what} id from Campaign Manager.`);
  return id;
}

/**
 * A decimal string (as LinkedIn sends money, e.g. "19.91833" or "1.0E-4") to integer micros, exactly: no floating
 * point; digits beyond the sixth decimal place round half-even.
 */
export function decimalToMicros(s: string): number {
  const m = /^\s*([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?\s*$/.exec(String(s));
  if (!m || (!m[2] && !m[3])) throw new OpsError('UNAVAILABLE', 'LinkedIn sent a cost that is not a number.', 'Try the import again later.');
  const whole = m[2] ?? '';
  const digits = `${whole}${m[3] ?? ''}`;
  const shift = whole.length + Number(m[4] ?? 0) + 6 - digits.length; // micros = digits × 10^shift
  let head: string;
  let rest = '';
  if (shift >= 0) head = digits + '0'.repeat(shift);
  else {
    const cut = digits.length + shift;
    head = cut > 0 ? digits.slice(0, cut) : '0';
    rest = cut > 0 ? digits.slice(cut) : '0'.repeat(-cut) + digits;
  }
  let n = BigInt(head || '0');
  if (/[1-9]/.test(rest)) {
    const first = rest[0]!;
    const tail = /[1-9]/.test(rest.slice(1));
    if (first > '5' || (first === '5' && (tail || n % BigInt(2) === BigInt(1)))) n += BigInt(1);
  }
  const out = Number(m[1] === '-' ? -n : n);
  if (!Number.isSafeInteger(out)) throw new OpsError('UNAVAILABLE', 'LinkedIn sent a cost too large to store.', 'Check the account in Campaign Manager.');
  return out;
}

/** Integer cents to LinkedIn's decimal amount string ("125.50"). */
const centsToAmount = (c: number) => {
  const a = Math.abs(Math.trunc(c));
  return `${c < 0 ? '-' : ''}${Math.floor(a / 100)}.${String(a % 100).padStart(2, '0')}`;
};

const isoDay = (d: { year: number; month: number; day: number }) =>
  `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
const restDate = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return `(year:${y},month:${m},day:${d})`;
};
const dayMs = (iso: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(Date.parse(`${iso}T00:00:00Z`))) {
    throw new OpsError('VALIDATION', `"${cap(iso, 20)}" is not a date.`, 'Use YYYY-MM-DD.');
  }
  return Date.parse(`${iso}T00:00:00Z`);
};
const msDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The adapter over an injected fetch and env; see `linkedInAdapter`. */
function build(deps?: { fetch?: typeof fetch; env?: Record<string, string | undefined> }): AdAdapter {
  const env = () => deps?.env ?? process.env;
  const doFetch: typeof fetch = (input, init) => (deps?.fetch ?? fetch)(input, init);
  const client = () => ({ id: env().LINKEDIN_CLIENT_ID?.trim() ?? '', secret: env().LINKEDIN_CLIENT_SECRET?.trim() ?? '' });

  /** Removes every secret we know of (and anything shaped like a LinkedIn token) from platform text, then caps it. */
  const scrub = (text: string, t?: Tokens) => {
    let s = text;
    for (const secret of [t?.accessToken, t?.refreshToken, client().secret]) if (secret && secret.length >= 8) s = s.split(secret).join('[redacted]');
    s = s.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').replace(/\bAQ[A-Za-z0-9_-]{20,}/g, '[redacted]');
    return cap(s, BODY_CAP);
  };
  const bodyOf = async (res: Response, t?: Tokens) => scrub(await res.text().catch(() => ''), t);

  /** Throws for the statuses every call treats alike: 401 revoked, 429 rate limited, 5xx unavailable. */
  async function common(res: Response, t?: Tokens): Promise<void> {
    if (res.status === 401) {
      throw new OpsError('TOKEN_REVOKED', 'LinkedIn refused the stored sign-in.', 'Reconnect the LinkedIn ad account.', { status: 401, untrustedPlatformText: await bodyOf(res, t) });
    }
    if (res.status === 429) {
      throw new OpsError('RATE_LIMITED', 'LinkedIn is rate limiting requests.', 'It will be retried later.', { status: 429, untrustedPlatformText: await bodyOf(res, t) });
    }
    if (res.status >= 500) {
      throw new OpsError('UNAVAILABLE', `LinkedIn had a server error (${res.status}).`, 'It will be retried later.', { status: res.status, untrustedPlatformText: await bodyOf(res, t) });
    }
  }

  async function send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await doFetch(url, init);
    } catch {
      throw new OpsError('UNAVAILABLE', 'LinkedIn could not be reached.', 'It will be retried later.');
    }
  }

  const headers = (t: Tokens, extra?: Record<string, string>) => ({
    Authorization: `Bearer ${t.accessToken}`, 'LinkedIn-Version': LINKEDIN_VERSION, 'X-Restli-Protocol-Version': '2.0.0', ...extra,
  });

  async function get(t: Tokens, url: string): Promise<Json> {
    const res = await send(url, { method: 'GET', headers: headers(t) });
    await common(res, t);
    if (!res.ok) {
      throw new OpsError('UNAVAILABLE', `LinkedIn refused the request (${res.status}).`, 'Check the account\'s access in Campaign Manager, then try again.',
        { status: res.status, untrustedPlatformText: await bodyOf(res, t) });
    }
    return res.json().catch(() => ({}));
  }

  /** Follows cursor paging (`metadata.nextPageToken`) to the end. */
  async function pages(t: Tokens, base: string): Promise<Json[]> {
    const out: Json[] = [];
    let token: string | undefined;
    for (let i = 0; i < 1000; i++) {
      const res = await get(t, token ? `${base}&pageToken=${enc(token)}` : base);
      out.push(...(Array.isArray(res.elements) ? res.elements : []));
      token = typeof res.metadata?.nextPageToken === 'string' && res.metadata.nextPageToken ? res.metadata.nextPageToken : undefined;
      if (!token) break;
    }
    return out;
  }

  async function token(body: Record<string, string>, refreshing: boolean): Promise<Json> {
    const res = await send(`${OAUTH}/accessToken`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString(),
    });
    if (refreshing && (res.status === 400 || res.status === 401)) {
      throw new OpsError('TOKEN_REVOKED', 'LinkedIn refused the stored sign-in.', 'Reconnect the LinkedIn ad account.', { status: res.status, untrustedPlatformText: await bodyOf(res) });
    }
    await common(res);
    if (!res.ok) {
      throw new OpsError('VALIDATION', 'LinkedIn did not accept the sign-in.', 'Start the LinkedIn connection again.', { status: res.status, untrustedPlatformText: await bodyOf(res) });
    }
    const j: Json = await res.json().catch(() => ({}));
    if (typeof j.access_token !== 'string' || !j.access_token) {
      throw new OpsError('UNAVAILABLE', 'LinkedIn returned no access token.', 'Start the LinkedIn connection again.');
    }
    return j;
  }

  const expiry = (seconds: unknown) => (typeof seconds === 'number' && seconds > 0 ? new Date(Date.now() + seconds * 1000).toISOString() : undefined);
  const strip = (t: Tokens): Tokens => Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined)) as unknown as Tokens;

  /** Pulls one adAnalytics pivot over [from, to], in chunks that stay under LinkedIn's 15,000-element cap. */
  async function analytics(t: Tokens, acct: string, pivot: string, from: number, to: number): Promise<Json[]> {
    const url = `${API}/adAnalytics?q=analytics&pivot=${pivot}&timeGranularity=DAILY&dateRange=(start:${restDate(msDay(from))},end:${restDate(msDay(to))})`
      + `&accounts=List(${enc(`urn:li:sponsoredAccount:${acct}`)})&fields=${ANALYTICS_FIELDS}`;
    const res = await get(t, url);
    const els: Json[] = Array.isArray(res.elements) ? res.elements : [];
    if (els.length >= ANALYTICS_LIMIT && to > from) {
      const mid = from + Math.floor((to - from) / DAY / 2) * DAY;
      return [...await analytics(t, acct, pivot, from, mid), ...await analytics(t, acct, pivot, mid + DAY, to)];
    }
    return els;
  }

  const metrics = (e: Json) => ({
    date: isoDay(e.dateRange.start), costMicros: decimalToMicros(String(e.costInLocalCurrency ?? '0')),
    impressions: Number(e.impressions ?? 0) || 0, clicks: Number(e.clicks ?? 0) || 0,
    ...(typeof e.externalWebsiteConversions === 'number' ? { conversions: e.externalWebsiteConversions } : {}),
  });

  const adapter: AdAdapter = {
    platform: 'LinkedIn',

    configured(e) {
      const v = e ?? env();
      return Boolean(v.LINKEDIN_CLIENT_ID?.trim() && v.LINKEDIN_CLIENT_SECRET?.trim());
    },

    authorizeUrl(state, redirectUri) {
      const q = new URLSearchParams({ response_type: 'code', client_id: client().id, redirect_uri: redirectUri, state, scope: LINKEDIN_SCOPES.join(' ') });
      return `${OAUTH}/authorization?${q.toString()}`;
    },

    async exchangeCode(code, redirectUri) {
      const c = client();
      const j = await token({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: c.id, client_secret: c.secret }, false);
      return strip({
        accessToken: j.access_token, refreshToken: typeof j.refresh_token === 'string' && j.refresh_token ? j.refresh_token : undefined,
        expiresAt: expiry(j.expires_in), refreshExpiresAt: j.refresh_token ? expiry(j.refresh_token_expires_in) : undefined,
        scope: typeof j.scope === 'string' ? j.scope : undefined,
      });
    },

    async refresh(t) {
      if (!t.refreshToken) {
        throw new OpsError('TOKEN_REVOKED', 'LinkedIn issued no refresh token for this connection.', 'Reconnect the LinkedIn ad account before the sign-in expires.');
      }
      const c = client();
      const j = await token({ grant_type: 'refresh_token', refresh_token: t.refreshToken, client_id: c.id, client_secret: c.secret }, true);
      const fresh = typeof j.refresh_token === 'string' && j.refresh_token;
      return strip({
        accessToken: j.access_token, refreshToken: fresh || t.refreshToken, expiresAt: expiry(j.expires_in),
        refreshExpiresAt: expiry(j.refresh_token_expires_in) ?? t.refreshExpiresAt,
        scope: typeof j.scope === 'string' ? j.scope : t.scope,
      });
    },

    async listAccounts(t): Promise<AdAccountInfo[]> {
      const els = await pages(t, `${API}/adAccounts?q=search&pageSize=1000`);
      return els.filter((a) => a && a.id !== undefined).map((a) => ({
        externalId: String(a.id), name: cap(String(a.name ?? `LinkedIn account ${a.id}`), NAME_CAP),
        currency: typeof a.currency === 'string' && a.currency ? a.currency : 'USD', timeZone: 'UTC', // LinkedIn reports days in UTC
      }));
    },

    async fetchSpend(t, accountId, from, to): Promise<SpendRow[]> {
      const acct = numericId(accountId, 'ad account');
      const start = dayMs(from);
      const end = dayMs(to);
      if (end < start) return [];
      const account = await get(t, `${API}/adAccounts/${acct}`);
      const currency = typeof account.currency === 'string' && account.currency ? account.currency : 'USD';
      const base = `${API}/adAccounts/${acct}`;
      const groups = new Map<string, Json>();
      for (const g of await pages(t, `${base}/adCampaignGroups?q=search&search=(status:(values:List(${GROUP_STATUSES})))&pageSize=1000`)) groups.set(String(g.id), g);
      const campaigns = new Map<string, Json>();
      for (const c of await pages(t, `${base}/adCampaigns?q=search&search=(status:(values:List(${CAMPAIGN_STATUSES})))&pageSize=1000`)) campaigns.set(String(c.id), c);
      const creatives = new Map<string, Json>();
      for (const c of await pages(t, `${base}/creatives?q=criteria&intendedStatuses=List(${CREATIVE_STATUSES})&pageSize=100`)) creatives.set(urnId(String(c.id)), c);

      const rows: SpendRow[] = [];
      for (let s = start; s <= end; s += CHUNK_DAYS * DAY) {
        const e = Math.min(end, s + (CHUNK_DAYS - 1) * DAY);
        for (const el of await analytics(t, acct, 'CAMPAIGN_GROUP', s, e)) {
          const id = urnId(String(el.pivotValues?.[0] ?? ''));
          if (!id) continue;
          const g = groups.get(id);
          rows.push({ level: 'AdGroup', externalId: id, campaignExternalId: id, name: cap(String(g?.name ?? `LinkedIn campaign group ${id}`), NAME_CAP),
            ...(g?.status ? { status: String(g.status) } : {}), currency, ...metrics(el) });
        }
        for (const el of await analytics(t, acct, 'CAMPAIGN', s, e)) {
          const id = urnId(String(el.pivotValues?.[0] ?? ''));
          if (!id) continue;
          const c = campaigns.get(id);
          rows.push({ level: 'Campaign', externalId: id, ...(c?.campaignGroup ? { parentExternalId: urnId(String(c.campaignGroup)) } : {}), campaignExternalId: id,
            name: cap(String(c?.name ?? `LinkedIn campaign ${id}`), NAME_CAP), ...(c?.status ? { status: String(c.status) } : {}), currency, ...metrics(el) });
        }
        for (const el of await analytics(t, acct, 'CREATIVE', s, e)) {
          const id = urnId(String(el.pivotValues?.[0] ?? ''));
          const cr = creatives.get(id);
          if (!id || !cr?.campaign) continue; // a creative we cannot place under a campaign; its spend is still in the campaign row
          const cmp = urnId(String(cr.campaign));
          rows.push({ level: 'Ad', externalId: id, parentExternalId: cmp, campaignExternalId: cmp,
            name: cap(String(cr.name ?? `LinkedIn ad ${id}`), NAME_CAP), ...(cr.intendedStatus ? { status: String(cr.intendedStatus) } : {}), currency, ...metrics(el) });
        }
      }
      return rows;
    },

    buildConversions(_accountId, rows: ConversionInput[]) {
      const elements = rows.map((r) => {
        const conversion = /^\d+$/.test(r.action) ? `urn:lla:llaPartnerConversion:${r.action}`
          : r.action.startsWith('urn:lla:llaPartnerConversion:') ? r.action : null;
        if (!conversion) throw new OpsError('VALIDATION', 'The LinkedIn conversion mapping is not a conversion rule id.', 'Use the numeric conversion rule id from Campaign Manager.');
        if ((r.valueCents === undefined) !== (r.currency === undefined)) {
          throw new OpsError('VALIDATION', 'A conversion value needs both an amount and a currency.', 'Send both or neither.');
        }
        const userIds: { idType: string; idValue: string }[] = [];
        if (r.emailSha256 !== undefined && r.consent.adUserData === 'GRANTED') {
          if (!/^[0-9a-f]{64}$/.test(r.emailSha256)) {
            throw new OpsError('VALIDATION', 'An email identifier was not a SHA-256 digest, so nothing was built.', 'Hash the email before building the upload.');
          }
          userIds.push({ idType: 'SHA256_EMAIL', idValue: r.emailSha256 });
        }
        if (r.clickIds.li_fat_id) userIds.push({ idType: 'LINKEDIN_FIRST_PARTY_ADS_TRACKING_UUID', idValue: r.clickIds.li_fat_id });
        return {
          conversion, conversionHappenedAt: r.occurredAt.getTime(),
          ...(r.valueCents !== undefined && r.currency !== undefined ? { conversionValue: { currencyCode: r.currency, amount: centsToAmount(r.valueCents) } } : {}),
          user: { userIds }, eventId: r.uploadKey,
        };
      });
      return { url: `${API}/conversionEvents`, body: { elements } };
    },

    async sendConversions(t, req) {
      const els: Json[] = Array.isArray((req.body as Json)?.elements) ? (req.body as Json).elements : [];
      const keys = els.map((e) => String(e.eventId));
      const res = await send(req.url, {
        method: 'POST', headers: headers(t, { 'Content-Type': 'application/json', 'X-RestLi-Method': 'BATCH_CREATE' }), body: JSON.stringify(req.body),
      });
      await common(res, t);
      const text = await res.text().catch(() => '');
      if (res.ok) {
        let parsed: Json = {};
        try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = {}; }
        const results: Json[] = Array.isArray(parsed.elements) ? parsed.elements : [];
        return { status: res.status, perRow: keys.map((uploadKey, i) => {
          const r = results[i];
          if (r && typeof r.status === 'number' && r.status >= 400) {
            return { uploadKey, ok: false, error: scrub(String(r.error?.message ?? `LinkedIn rejected this event (${r.status}).`), t) };
          }
          return { uploadKey, ok: true };
        }) };
      }
      // A rejected batch fails every row; LinkedIn names the offending rows by batchIndex.
      const clean = scrub(text, t);
      const named = new Map<number, string>();
      for (const m of text.matchAll(/batchIndex=(\d+)[^}]*?message=([^}]*)\}/g)) named.set(Number(m[1]), m[2]!.trim());
      return { status: res.status, perRow: keys.map((uploadKey, i) => {
        const own = named.get(i);
        const error = own !== undefined ? `LinkedIn rejected this event: ${own}`
          : named.size ? `LinkedIn rejected the whole batch (${res.status}) because of other rows; nothing was recorded.`
            : `LinkedIn rejected the batch (${res.status}): ${clean}`;
        return { uploadKey, ok: false, error: scrub(error, t) };
      }) };
    },

    async fetchLeads(t, accountId, formExternalId, cursor): Promise<{ leads: LeadRow[]; cursor?: string }> {
      const acct = numericId(accountId, 'ad account');
      const formId = numericId(formExternalId, 'lead form');
      if (cursor !== undefined && !/^\d+$/.test(cursor)) throw new OpsError('VALIDATION', 'The lead sync cursor is not a timestamp.', 'Clear the form\'s cursor to resync.');
      const form = await get(t, `${API}/leadForms/${formId}`);
      const lk = form.creationLocale?.language ? `${form.creationLocale.language}${form.creationLocale.country ? `_${form.creationLocale.country}` : ''}` : '';
      const loc = (m: Json): string => {
        const l = m?.localized;
        if (!l || typeof l !== 'object') return typeof m === 'string' ? m : '';
        return String(l[lk] ?? Object.values(l)[0] ?? '');
      };
      const questions = new Map<string, { text: string; options: Map<string, string> }>();
      for (const q of Array.isArray(form.content?.questions) ? form.content.questions : []) {
        const opts = new Map<string, string>();
        for (const o of q.questionDetails?.multipleChoiceQuestionDetails?.options ?? []) opts.set(String(o.id), loc(o.text));
        questions.set(String(q.questionId), { text: loc(q.question), options: opts });
      }
      const consents: { id: string; text: string }[] = (Array.isArray(form.content?.legalInfo?.consents) ? form.content.legalInfo.consents : [])
        .map((c: Json) => ({ id: String(c.id), text: cap(loc(c.consent), ANSWER_CAP) }));

      const range = cursor ? `&submittedAtTimeRange=(start:${cursor},end:${Date.now() + DAY})` : '';
      const owner = `(sponsoredAccount:${enc(`urn:li:sponsoredAccount:${acct}`)})`;
      const raw: Json[] = [];
      const versions = Math.max(1, Math.min(1000, Number(form.versionId) || 1));
      for (let v = 1; v <= versions; v++) {
        const formUrn = enc(`urn:li:versionedLeadGenForm:(urn:li:leadGenForm:${formId},${v})`);
        for (let start = 0, i = 0; i < 10_000; i++, start += LEAD_PAGE) {
          const res = await get(t, `${API}/leadFormResponses?q=owner&owner=${owner}&leadType=(leadType:SPONSORED)&limitedToTestLeads=false`
            + `&versionedLeadGenFormUrn=${formUrn}${range}&start=${start}&count=${LEAD_PAGE}`);
          const els: Json[] = Array.isArray(res.elements) ? res.elements : [];
          raw.push(...els);
          const total = typeof res.paging?.total === 'number' ? res.paging.total : undefined;
          if (els.length < LEAD_PAGE || (total !== undefined && start + LEAD_PAGE >= total)) break;
        }
      }

      const seen = new Set<string>();
      const leads: LeadRow[] = [];
      for (const el of raw.sort((a, b) => Number(a.submittedAt) - Number(b.submittedAt))) {
        const id = String(el.id ?? '');
        if (!id || seen.has(id) || typeof el.submittedAt !== 'number') continue;
        seen.add(id);
        const answers = (Array.isArray(el.formResponse?.answers) ? el.formResponse.answers : []).map((a: Json) => {
          const q = questions.get(String(a.questionId));
          const d = a.answerDetails ?? a.accepted ?? {};
          const value = d.textQuestionAnswer ? String(d.textQuestionAnswer.answer ?? '')
            : Array.isArray(d.multipleChoiceAnswer?.options) ? d.multipleChoiceAnswer.options.map((o: unknown) => q?.options.get(String(o)) ?? String(o)).join(', ') : '';
          return { question: cap(q?.text || String(a.name ?? `Question ${a.questionId}`), NAME_CAP), value: cap(value, ANSWER_CAP) };
        });
        const responses: Json[] = Array.isArray(el.formResponse?.consentResponses) ? el.formResponse.consentResponses : [];
        const campaign = el.leadMetadata?.sponsoredLeadMetadata?.campaign;
        leads.push({
          externalId: id, formExternalId: formId, submittedAt: new Date(el.submittedAt).toISOString(), answers,
          consents: consents.map((c) => ({ text: c.text, granted: responses.some((r) => String(r.consentId) === c.id && r.accepted === true) })),
          ...(typeof campaign === 'string' && campaign ? { campaignExternalId: urnId(campaign) } : {}),
        });
      }
      const latest = leads.length ? Math.max(...leads.map((l) => Date.parse(l.submittedAt))) : undefined;
      const next = latest !== undefined ? String(Math.max(latest, Number(cursor ?? 0))) : cursor;
      return next !== undefined ? { leads, cursor: next } : { leads };
    },
  };
  return adapter;
}

/** The platform adapter over an injected `fetch` and environment (defaults: global fetch, process.env). */
export function linkedInAdapter(deps?: { fetch?: typeof fetch; env?: Record<string, string | undefined> }): AdAdapter {
  return build(deps);
}

setAdAdapter('LinkedIn', linkedInAdapter());
