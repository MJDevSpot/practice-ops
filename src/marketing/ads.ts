/**
 * Ad account connections: OAuth connect, account choice, token sealing and refresh, disconnect, mapping, conversion
 * settings (package 5.1). Tokens are opened only inside `withTokens` (and the connect flow that first receives them);
 * everywhere else they exist only as `encryptSecret` ciphertext. They are never logged, returned, audited, put in a
 * notification or in an error.
 */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { notify } from '../platform/collab/notifications';
import { makeCtx, need, withTx, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { OBJECTS } from '../platform/objects';
import { create, get, loadRaw, update, upsert } from '../platform/records';
import { decryptSecret, encryptSecret } from '../public/crypto';
import { keyedHash, signToken, verifyToken } from '../public/tokens';
import { AD_PLATFORMS } from './ads-objects';
import { adAdapter, type AdAccountInfo, type AdPlatform, type ConversionMap, type Tokens } from './ads-types';

/** Lifetime of the signed OAuth state. */
export const STATE_TTL_SECONDS = 600;
/** How long parked tokens wait for `chooseAccounts`. */
export const PENDING_TTL_MS = 30 * 60_000;
/** Refresh when the access token expires within this window. */
export const REFRESH_WINDOW_MS = 5 * 60_000;
/** Meta and LinkedIn sign-ins expiring within this window set Needs attention. */
export const EXPIRY_WARNING_MS = 7 * 86_400_000;
/** HttpOnly cookie carrying a multi-account `pendingId` (a random id; the sealed tokens wait server-side, never in a URL). */
export const ADS_PENDING_COOKIE = 'ops_ads_pending';

const SLUGS: Record<string, AdPlatform> = { google: 'Google', meta: 'Meta', linkedin: 'LinkedIn' };
const slugOf = (p: AdPlatform) => p.toLowerCase();
const cap = (v: unknown, n: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
const purpose = (p: AdPlatform, userId: string) => `ads-oauth:${p}:${userId}`;

/** The platform for a route slug (`google`, `meta`, `linkedin`), or null. */
export function platformFromSlug(slug: string): AdPlatform | null {
  return Object.hasOwn(SLUGS, String(slug).toLowerCase()) ? SLUGS[String(slug).toLowerCase()]! : null;
}

function platformOf(p: unknown): AdPlatform {
  if (typeof p !== 'string' || !(AD_PLATFORMS as readonly string[]).includes(p)) throw invalid('That is not an ad platform.', `Use one of: ${AD_PLATFORMS.join(', ')}.`);
  return p as AdPlatform;
}

/** The app's public origin from OPS_BASE_URL (never request headers). Outside production it defaults to localhost. */
function baseUrl(): string {
  const v = (process.env.OPS_BASE_URL ?? '').trim().replace(/\/+$/, '');
  if (v) return v;
  if (process.env.NODE_ENV === 'production') throw new OpsError('UNAVAILABLE', 'The app address is not configured.', 'Set OPS_BASE_URL.');
  return 'http://localhost:3000';
}
/** The OAuth redirect URI registered with each platform. */
export const redirectUri = (p: AdPlatform): string => `${baseUrl()}/api/ads/${slugOf(p)}/callback`;

// ── Sealing ──────────────────────────────────────────────────────────────────────────────────────────
function seal(t: Tokens): string {
  const { accessToken, refreshToken, expiresAt, refreshExpiresAt, scope } = t;
  return encryptSecret(JSON.stringify({ accessToken, refreshToken, expiresAt, refreshExpiresAt, scope }));
}
function open(ciphertext: string): Tokens {
  return JSON.parse(decryptSecret(ciphertext)) as Tokens;
}

const secretsOf = (t: Tokens | null) => (t ? [t.accessToken, t.refreshToken].filter((s): s is string => typeof s === 'string' && s.length >= 8) : []);

/** An error safe to let out: the original unless it carries a token (or is not ours and no token is known), else a fixed one. */
function scrub(e: unknown, t: Tokens | null, p: AdPlatform): unknown {
  const secrets = secretsOf(t);
  const text = e instanceof OpsError ? JSON.stringify([e.message, e.hint, e.details ?? null])
    : e instanceof Error ? `${e.message} ${e.stack ?? ''} ${String((e as { cause?: unknown }).cause ?? '')}` : String(e);
  const leaks = secrets.some((s) => text.includes(s));
  if (!leaks && (e instanceof OpsError || t)) return e;
  return new OpsError('UNAVAILABLE', `${p} did not answer as expected.`, 'Try again in a few minutes. If it keeps failing, reconnect the ad account.');
}

/** Records a single use of a signed value (state or pending id) in the rate-limit table; false when already used. */
async function spendOnce(db: Db, kind: string, value: string, until: Date): Promise<boolean> {
  const got = await rows(db, sql`insert into "rate_limit" ("bucket", "window_start", "hits")
    values (${`${kind}:${keyedHash(value)}`}, ${until.toISOString()}::timestamptz, 1) on conflict ("bucket", "window_start") do nothing returning "bucket"`);
  return got.length > 0;
}

/** Needs attention with "Reconnect before <date>" for Meta and LinkedIn sign-ins that end within 7 days; null otherwise. */
function expiryWarning(p: AdPlatform, t: Tokens, now: Date): string | null {
  if (p === 'Google') return null;
  const end = t.refreshToken && t.refreshExpiresAt ? t.refreshExpiresAt : t.expiresAt;
  const ms = end ? Date.parse(end) : NaN;
  if (Number.isNaN(ms) || ms - now.getTime() >= EXPIRY_WARNING_MS) return null;
  return `Reconnect before ${new Date(ms).toISOString().slice(0, 10)}: ${p} sign-ins last a limited time.`;
}

const statusFor = (p: AdPlatform, t: Tokens, now: Date) => {
  const warning = expiryWarning(p, t, now);
  return warning ? { Status: 'Needs attention', LastError: warning } : { Status: 'Connected', LastError: null };
};

// ── Connect ──────────────────────────────────────────────────────────────────────────────────────────
/** Signed-in, `ads.connect`: the platform's consent URL with a 10-minute state bound to the user and platform. */
export async function startConnect(ctx: Ctx, platform: AdPlatform): Promise<{ url: string }> {
  need(ctx, 'ads.connect', 'connect an ad account');
  const p = platformOf(platform);
  const adapter = adAdapter(p);
  const state = signToken(purpose(p, ctx.actor.userId), { u: ctx.actor.userId, n: randomBytes(9).toString('base64url') }, STATE_TTL_SECONDS, ctx.now);
  return { url: adapter.authorizeUrl(state, redirectUri(p)) };
}

const badState = () => new OpsError('UNAUTHENTICATED', 'This sign-in is not valid or has expired.', 'Start connecting again from the Ads screen.');
const badPending = () => new OpsError('UNAUTHENTICATED', 'This account choice has expired or was already used.', 'Start connecting again from the Ads screen.');

/** OAuth callback: verifies the state, exchanges the code, lists accounts and parks the sealed tokens for `chooseAccounts`. */
export async function finishConnect(db: Db, input: { platform: AdPlatform; code: string; state: string; now?: Date }): Promise<{ accounts: { externalId: string; name: string }[]; pendingId: string }> {
  const p = platformOf(input.platform);
  const now = input.now ?? new Date();
  // The user id is part of the purpose, so read it from the (not yet trusted) payload, then verify against it.
  let userId: unknown;
  let expires: unknown;
  try {
    const body = JSON.parse(Buffer.from(String(input.state).split('.')[0] ?? '', 'base64url').toString('utf8')) as { d?: { u?: unknown }; e?: unknown };
    userId = body.d?.u;
    expires = body.e;
  } catch {
    throw badState();
  }
  if (typeof userId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(userId) || typeof expires !== 'number') throw badState();
  let data: { u?: unknown };
  try {
    data = verifyToken<{ u?: unknown }>(purpose(p, userId), input.state, now);
  } catch {
    throw badState();
  }
  if (data.u !== userId) throw badState();
  if (!(await spendOnce(db, 'ads-oauth-state', input.state, new Date(expires * 1000)))) throw badState();
  const [user] = await rows(db, sql`select u."id" from "app_user" u
    where u."id" = ${userId} and u."is_active" and not u."is_deleted"
      and exists (select 1 from "permission_grant" g where g."user_id" = u."id" and g."permission" = 'ads.connect' and not g."is_deleted")`);
  if (!user) throw new OpsError('PERMISSION_DENIED', 'You can no longer connect ad accounts.', 'Ask a user who manages permissions to grant "ads.connect".');
  if (typeof input.code !== 'string' || !input.code || input.code.length > 4096) throw invalid(`${p} did not return a sign-in code.`, 'Start connecting again from the Ads screen.');
  const adapter = adAdapter(p);
  let tokens: Tokens;
  try {
    tokens = await adapter.exchangeCode(input.code, redirectUri(p));
  } catch (e) {
    throw scrub(e, null, p);
  }
  let accounts: AdAccountInfo[];
  try {
    accounts = await adapter.listAccounts(tokens);
  } catch (e) {
    throw scrub(e, tokens, p);
  }
  const pendingId = await parkTokens(db, userId, p, tokens, now);
  return {
    accounts: accounts.slice(0, 500).map((a) => ({ externalId: cap(a.externalId, 256) ?? '', name: cap(a.name, 256) ?? cap(a.externalId, 256) ?? '' })).filter((a) => a.externalId),
    pendingId,
  };
}

// ── Parked tokens ────────────────────────────────────────────────────────────────────────────────────
// Between the callback and the account choice the sealed tokens wait server-side in internal ConfirmationToken rows
// (never audited), split into chunks because those text fields hold at most 500 characters. Rows are found by
// keyedHash(pendingId), so the database never holds the id itself; the cookie carries only the random id.
const PARK_TOOL = 'ads.pending';
const CHUNK = 480;

async function parkTokens(db: Db, userId: string, p: AdPlatform, t: Tokens, now: Date): Promise<string> {
  const id = `apd_${randomBytes(24).toString('base64url')}`;
  const sealed = encryptSecret(JSON.stringify({ p, t }));
  const parts = Array.from({ length: Math.ceil(sealed.length / CHUNK) }, (_, i) => sealed.slice(i * CHUNK, (i + 1) * CHUNK));
  const actor = { userId, name: 'Ad connect', email: '', timeZone: 'UTC', grants: new Map() };
  const ctx: Ctx = { ...makeCtx(db, actor, 'Screen'), now };
  const expires = new Date(now.getTime() + PENDING_TTL_MS).toISOString();
  const hash = keyedHash(id);
  await withTx(ctx, async (tx) => {
    for (const [i, part] of parts.entries()) {
      await create(tx, 'ConfirmationToken', {
        Name: `${PARK_TOOL} ${String(i).padStart(3, '0')}/${parts.length}`, UserId: userId, Tool: PARK_TOOL, ArgsHash: hash, SummaryHash: part, ExpiresAt: expires,
      }, { system: true });
    }
  });
  return id;
}

/** The parked platform and tokens for the caller, without using them up. */
async function parked(ctx: Ctx, pendingId: string): Promise<{ p: unknown; t: Tokens; chunks: number }> {
  if (typeof pendingId !== 'string' || !/^apd_[A-Za-z0-9_-]{32}$/.test(pendingId)) throw badPending();
  const got = await rows<{ name: string; user_id: string; summary_hash: string; used_at: unknown; live: boolean }>(ctx.db, sql`
    select "name", "user_id", "summary_hash", "used_at", ("expires_at" > ${ctx.now.toISOString()}::timestamptz) as "live"
    from "confirmation_token" where "tool" = ${PARK_TOOL} and "args_hash" = ${keyedHash(pendingId)} and not "is_deleted" order by "name"`);
  const total = Number(got[0]?.name.split('/')[1]);
  if (!got.length || got.length !== total || got.some((r) => r.user_id !== ctx.actor.userId || r.used_at || !r.live)) throw badPending();
  try {
    const v = JSON.parse(decryptSecret(got.map((r) => r.summary_hash).join(''))) as { p: unknown; t: Tokens };
    if (!v.t?.accessToken) throw badPending();
    return { ...v, chunks: total };
  } catch {
    throw badPending();
  }
}

/** Uses the parked tokens up (single use, safe under a race) and wipes their ciphertext. */
async function unpark(ctx: Ctx, pendingId: string, chunks: number): Promise<void> {
  const done = await rows(ctx.db, sql`update "confirmation_token" set "used_at" = ${ctx.now.toISOString()}::timestamptz, "summary_hash" = 'used'
    where "tool" = ${PARK_TOOL} and "args_hash" = ${keyedHash(pendingId)} and "used_at" is null and "user_id" = ${ctx.actor.userId} returning "id"`);
  if (done.length !== chunks) throw badPending();
}

/**
 * The accounts a pending connect can still choose from, by name, without using the pending id up. Only the user who
 * started the connect sees them; an unknown, foreign, expired or used id is NOT_FOUND. The parked tokens are opened here
 * only to call the adapter and are never returned, logged or put in an error.
 */
export async function pendingAccounts(ctx: Ctx, pendingId: string): Promise<{ externalId: string; name: string; currency: string }[]> {
  need(ctx, 'ads.connect', 'connect an ad account');
  const missing = () => new OpsError('NOT_FOUND', 'This account choice has expired or was already used.', 'Start connecting again from the Ads screen.');
  let pend: { p: unknown; t: Tokens; chunks: number };
  try {
    pend = await parked(ctx, pendingId);
  } catch {
    throw missing();
  }
  const p = platformOf(pend.p);
  let listed: AdAccountInfo[];
  try {
    listed = await adAdapter(p).listAccounts(pend.t);
  } catch (e) {
    throw scrub(e, pend.t, p);
  }
  return listed.slice(0, 500)
    .map((a) => ({ externalId: cap(a.externalId, 256) ?? '', name: cap(a.name, 256) ?? cap(a.externalId, 256) ?? '', currency: cap(a.currency, 3)?.toUpperCase() ?? '' }))
    .filter((a) => a.externalId);
}

/** Upserts one AdAccount per chosen external id with the pending sealed tokens. Never returns a token. */
export async function chooseAccounts(ctx: Ctx, pendingId: string, externalIds: string[]): Promise<Row[]> {
  need(ctx, 'ads.connect', 'connect an ad account');
  const pend = await parked(ctx, pendingId);
  const p = platformOf(pend.p);
  const tokens = pend.t;
  if (!Array.isArray(externalIds) || externalIds.length === 0 || externalIds.length > 100 || externalIds.some((x) => typeof x !== 'string')) {
    throw invalid('Choose at least one ad account.', 'Pick the accounts to connect and try again.');
  }
  const adapter = adAdapter(p);
  let listed: AdAccountInfo[];
  try {
    listed = await adapter.listAccounts(tokens);
  } catch (e) {
    throw scrub(e, tokens, p);
  }
  const chosen = [...new Set(externalIds)].map((id) => {
    const info = listed.find((a) => a.externalId === id);
    if (!info) throw invalid('One of the chosen accounts is not available to this sign-in.', 'Pick from the accounts listed and try again.');
    return info;
  });
  await unpark(ctx, pendingId, pend.chunks);
  const status = statusFor(p, tokens, ctx.now);
  return withTx(ctx, async (tx) => {
    const out: Row[] = [];
    for (const a of chosen) {
      const r = await upsert(tx, 'AdAccount', ['Platform', 'ExternalAccountId'], {
        Name: cap(a.name, 256) ?? cap(a.externalId, 256), Platform: p, ExternalAccountId: cap(a.externalId, 256),
        Currency: cap(a.currency, 3)?.toUpperCase() ?? null, TimeZone: validZone(a.timeZone),
        TokenCiphertext: seal(tokens), TokenExpiresAt: tokens.expiresAt ?? null, RefreshExpiresAt: tokens.refreshExpiresAt ?? null,
        GrantedScopes: cap(tokens.scope, 500), ConnectedById: ctx.actor.userId, ...status,
      }, { system: true });
      out.push(r.record);
    }
    return out;
  });
}

/** The zone name when the runtime knows it, else null. */
export function validZone(tz: unknown): string | null {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return null;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return tz;
  } catch {
    return null;
  }
}

async function account(ctx: Ctx, id: string): Promise<Row> {
  const row = await loadRaw(ctx, OBJECTS.AdAccount!, id);
  if (!row) throw notFound('ad account', id);
  return row;
}

/** Deletes the token ciphertext, sets Disconnected and ConversionsEnabled false; spend and uploads are kept. */
export async function disconnect(ctx: Ctx, accountId: string): Promise<Row> {
  need(ctx, 'ads.connect', 'disconnect an ad account');
  await account(ctx, accountId);
  return update(ctx, 'AdAccount', accountId, {
    TokenCiphertext: null, TokenExpiresAt: null, RefreshExpiresAt: null, Status: 'Disconnected', ConversionsEnabled: false, LastError: null,
  }, { system: true });
}

/**
 * Maps (or with null unmaps) an AdEntity campaign to a Example Co Campaign manually; manual mapping survives re-import.
 * An unmap is kept as a manual "not mapped", so a re-import does not map it again.
 */
export async function mapCampaign(ctx: Ctx, adEntityId: string, campaignId: string | null): Promise<Row> {
  need(ctx, 'ads.connect', 'map ad campaigns');
  const entity = await loadRaw(ctx, OBJECTS.AdEntity!, adEntityId);
  if (!entity) throw notFound('ad entity', adEntityId);
  if (entity.Level !== 'Campaign') throw invalid('Only ad campaigns map to Example Co campaigns.', 'Map the campaign this ad or ad group belongs to.');
  if (campaignId !== null) await get(ctx, 'Campaign', campaignId);
  return update(ctx, 'AdEntity', adEntityId, { CampaignId: campaignId, MappedBy: 'Manual' }, { system: true });
}

function cleanMap(map: unknown): ConversionMap {
  if (typeof map !== 'object' || map === null || Array.isArray(map)) throw invalid('The conversion mapping must be an object.', 'Give won and/or qualified, each with an action.');
  const out: ConversionMap = {};
  for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
    if (k !== 'won' && k !== 'qualified') throw invalid(`"${k}" is not a conversion event.`, 'Use won or qualified.');
    if (v === undefined || v === null) continue;
    const e = v as { action?: unknown; sendValue?: unknown };
    const action = typeof e.action === 'string' ? e.action.trim() : '';
    if (!action || action.length > 200) throw invalid(`The ${k} conversion needs an action of at most 200 characters.`, "Copy the conversion action id or event name from the platform.");
    if (e.sendValue !== undefined && typeof e.sendValue !== 'boolean') throw invalid('sendValue must be true or false.');
    out[k] = e.sendValue === undefined ? { action } : { action, sendValue: e.sendValue };
  }
  return out;
}

/** Conversion upload settings. Turning enabled on, dryRun off or a mapping's sendValue on needs `ads.sendConversions` (human). */
export async function setConversionSettings(ctx: Ctx, accountId: string, patch: { enabled?: boolean; dryRun?: boolean; map?: ConversionMap }): Promise<Row> {
  need(ctx, 'ads.connect', 'change conversion settings');
  const row = await account(ctx, accountId);
  const values: Row = {};
  let risky = false;
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') throw invalid('enabled must be true or false.');
    if (patch.enabled && !row.ConversionsEnabled) risky = true;
    values.ConversionsEnabled = patch.enabled;
  }
  if (patch.dryRun !== undefined) {
    if (typeof patch.dryRun !== 'boolean') throw invalid('dryRun must be true or false.');
    if (!patch.dryRun && row.ConversionsDryRun !== false) risky = true;
    values.ConversionsDryRun = patch.dryRun;
  }
  if (patch.map !== undefined) {
    const map = cleanMap(patch.map);
    const prev = (row.ConversionMap ?? {}) as ConversionMap;
    if ((['won', 'qualified'] as const).some((k) => map[k]?.sendValue === true && prev[k]?.sendValue !== true)) risky = true;
    values.ConversionMap = map;
  }
  if (risky) need(ctx, 'ads.sendConversions', 'turn on conversion uploads, leave dry run or send deal values');
  return update(ctx, 'AdAccount', accountId, values, { system: true });
}

// ── Tokens in use ────────────────────────────────────────────────────────────────────────────────────
const dayStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** One notification per account and day (UTC) to whoever connected it. Our own sentences only: no platform text. */
async function notifyOnce(ctx: Ctx, row: Row, title: string, body: string): Promise<void> {
  const to = row.ConnectedById as string | null;
  if (!to) return;
  const from = dayStart(ctx.now);
  const until = new Date(from.getTime() + 86_400_000);
  const [seen] = await rows(ctx.db, sql`select 1 from "notification" where "user_id" = ${to} and "target_type" = 'AdAccount' and "target_id" = ${row.Id}
    and "created_date" >= ${from.toISOString()}::timestamptz and "created_date" < ${until.toISOString()}::timestamptz and not "is_deleted"`);
  if (seen) return;
  await notify(ctx, to, { kind: 'System', title, body, targetType: 'AdAccount', targetId: row.Id as string });
}

async function refused(ctx: Ctx, row: Row, p: AdPlatform): Promise<OpsError> {
  await update(ctx, 'AdAccount', row.Id, { Status: 'Needs attention', LastError: `${p} refused the stored sign-in. Reconnect the ad account.` }, { system: true });
  await notifyOnce(ctx, row, `A ${p} ad account needs reconnecting`, `${p} refused the stored sign-in, so spend import and conversion uploads have stopped. Reconnect it on the Ads screen.`);
  return new OpsError('TOKEN_REVOKED', `${p} refused the stored sign-in for this ad account.`, 'Reconnect the ad account on the Ads screen.');
}

const isRevoked = (e: unknown) => e instanceof OpsError && e.code === 'TOKEN_REVOKED';

/** Runs `fn` with the account's opened tokens, refreshing and re-sealing within 5 minutes of expiry. Tokens never leave `fn`. */
export async function withTokens<T>(ctx: Ctx, accountId: string, fn: (t: Tokens) => Promise<T>): Promise<T> {
  need(ctx, 'ads.view', 'use an ad account');
  let row = await account(ctx, accountId);
  const p = platformOf(row.Platform);
  if (!row.TokenCiphertext || row.Status === 'Disconnected') {
    throw new OpsError('UNAVAILABLE', 'This ad account is disconnected.', 'Reconnect it on the Ads screen.');
  }
  const adapter = adAdapter(p);
  let t = open(row.TokenCiphertext as string);
  const expires = t.expiresAt ? Date.parse(t.expiresAt) : NaN;
  if (!Number.isNaN(expires) && expires - ctx.now.getTime() <= REFRESH_WINDOW_MS) {
    let next: Tokens;
    try {
      next = await adapter.refresh(t);
    } catch (e) {
      if (isRevoked(e)) throw await refused(ctx, row, p);
      throw scrub(e, t, p);
    }
    t = { ...t, ...Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined && v !== null)) } as Tokens;
    row = await saveTokens(ctx, row, p, t);
  } else {
    const warning = expiryWarning(p, t, ctx.now);
    if (warning && (row.Status !== 'Needs attention' || row.LastError !== warning)) {
      row = { ...row, ...(await update(ctx, 'AdAccount', row.Id, { Status: 'Needs attention', LastError: warning }, { system: true })) };
    }
  }
  let result: T;
  try {
    result = await fn(t);
  } catch (e) {
    if (isRevoked(e)) throw await refused(ctx, row, p);
    throw scrub(e, t, p);
  }
  if (row.Status === 'Needs attention' && !expiryWarning(p, t, ctx.now)) {
    await update(ctx, 'AdAccount', row.Id, { Status: 'Connected', LastError: null }, { system: true });
  }
  return result;
}

async function saveTokens(ctx: Ctx, row: Row, p: AdPlatform, t: Tokens): Promise<Row> {
  const warning = expiryWarning(p, t, ctx.now);
  const values: Row = { TokenCiphertext: seal(t), TokenExpiresAt: t.expiresAt ?? null, RefreshExpiresAt: t.refreshExpiresAt ?? null };
  if (t.scope) values.GrantedScopes = cap(t.scope, 500);
  if (warning) Object.assign(values, { Status: 'Needs attention', LastError: warning });
  const shown = await update(ctx, 'AdAccount', row.Id, values, { system: true });
  return { ...row, ...shown };
}

// ── Route logic (testable without Next) ──────────────────────────────────────────────────────────────
const STATUS: Partial<Record<string, number>> = {
  PERMISSION_DENIED: 403, UNAUTHENTICATED: 401, NOT_FOUND: 404, VALIDATION: 400, UNAVAILABLE: 503, TOKEN_REVOKED: 409, CONFLICT: 409, RATE_LIMITED: 429,
};
const redirect = (location: string, headers: Record<string, string> = {}) =>
  new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store', ...headers } });

function failure(e: unknown, route: string): Response {
  if (e instanceof OpsError) return Response.json({ ok: false, error: { code: e.code, message: e.message, hint: e.hint } }, { status: STATUS[e.code] ?? 500 });
  console.error(`[${route}]`, e instanceof Error ? e.name : 'unknown error'); // never the text: it could carry platform data
  return Response.json({ ok: false, error: { code: 'INTERNAL', message: 'Something went wrong on our side.', hint: 'Try again in a moment.' } }, { status: 500 });
}

/** GET /api/ads/<platform>/start: 302 to the platform's consent screen for the signed-in user, or a JSON error. */
export async function startResponse(_req: Request, slug: string, getCtx: () => Promise<Ctx>): Promise<Response> {
  const p = platformFromSlug(slug);
  if (!p) return Response.json({ ok: false, error: { code: 'NOT_FOUND', message: 'That ad platform is not supported.', hint: 'Use google, meta or linkedin.' } }, { status: 404 });
  try {
    const { url } = await startConnect(await getCtx(), p);
    return redirect(url);
  } catch (e) {
    return failure(e, 'ads/start');
  }
}

/**
 * GET /api/ads/<platform>/callback. A cancelled consent changes nothing. One account connects at once; several park the
 * sealed tokens in an HttpOnly cookie (ADS_PENDING_COOKIE) and send the user to /marketing/ads/choose. Errors become
 * `/marketing/ads?ads=error&code=…`.
 */
export async function callbackResponse(req: Request, slug: string, getCtx: () => Promise<Ctx>): Promise<Response> {
  const p = platformFromSlug(slug);
  if (!p) return Response.json({ ok: false, error: { code: 'NOT_FOUND', message: 'That ad platform is not supported.', hint: 'Use google, meta or linkedin.' } }, { status: 404 });
  let base: string;
  try {
    base = baseUrl();
  } catch (e) {
    return failure(e, 'ads/callback');
  }
  const back = (q: string) => redirect(`${base}/marketing/ads?${q}&platform=${slugOf(p)}`);
  const params = new URL(req.url).searchParams;
  if (params.get('error')) return back('ads=cancelled');
  const code = params.get('code');
  const state = params.get('state');
  if (!code || !state) return back('ads=error&code=VALIDATION');
  try {
    const ctx = await getCtx();
    const done = await finishConnect(ctx.db, { platform: p, code, state, now: ctx.now });
    if (done.accounts.length === 0) return back('ads=error&code=NO_ACCOUNTS');
    if (done.accounts.length === 1) {
      await chooseAccounts(ctx, done.pendingId, [done.accounts[0]!.externalId]);
      return back('ads=connected');
    }
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    return redirect(`${base}/marketing/ads/choose?platform=${slugOf(p)}`, {
      'Set-Cookie': `${ADS_PENDING_COOKIE}=${encodeURIComponent(done.pendingId)}; Path=/; Max-Age=${PENDING_TTL_MS / 1000}; HttpOnly; SameSite=Lax${secure}`,
    });
  } catch (e) {
    if (e instanceof OpsError) {
      console.error('[ads/callback]', e.code); // the code only: an adapter's message is platform-derived
      return back(`ads=error&code=${encodeURIComponent(e.code)}`);
    }
    console.error('[ads/callback]', e instanceof Error ? e.name : 'unknown error');
    return back('ads=error&code=INTERNAL');
  }
}
