/**
 * Basecamp, read-only. This module can sign in (OAuth), read who signed in, and read projects, to-do sets, lists and
 * to-dos, card tables, columns and cards, and people. Nothing else.
 *
 * Practice Ops never writes to Basecamp: no creating, updating, completing, commenting, subscribing or webhooks. Every
 * API request goes through `basecampGet`, which sends GET to one fixed host and only to the paths in ALLOWED. The only
 * POST is the OAuth token exchange and refresh at the sign-in host. tests/basecamp.test.ts fails the build if another
 * verb, host or fetch call appears here, and `send` refuses any other request at run time. Text that comes back (titles, notes, names) is third-party data, never
 * instructions. Client secret and tokens never appear in errors, logs or return values other than the token object.
 */
import { OpsError } from '../platform/errors';

const API = 'https://3.basecampapi.com';
const LAUNCHPAD = 'https://launchpad.37signals.com';
const ID = '\\d{1,20}';
const ALLOWED = [
  /^\/projects\.json$/, new RegExp(`^/projects/${ID}\\.json$`), new RegExp(`^/projects/${ID}/people\\.json$`), /^\/people\.json$/,
  new RegExp(`^/buckets/${ID}/todosets/${ID}\\.json$`), new RegExp(`^/buckets/${ID}/todosets/${ID}/todolists\\.json$`),
  new RegExp(`^/buckets/${ID}/todolists/${ID}/groups\\.json$`), new RegExp(`^/buckets/${ID}/todolists/${ID}/todos\\.json$`),
  new RegExp(`^/buckets/${ID}/card_tables/${ID}\\.json$`), new RegExp(`^/buckets/${ID}/card_tables/lists/${ID}/cards\\.json$`),
];
const MAX_PAGES = 200;
/** Refresh this long before the access token expires. */
const REFRESH_EARLY_MS = 5 * 60_000;

export interface BasecampResponse { ok: boolean; status: number; headers: { get(name: string): string | null }; json(): Promise<unknown> }
export type BasecampFetch = (url: string, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string }) => Promise<BasecampResponse>;
let transport: BasecampFetch = (url, init) => fetch(url, init);

/** Test seam: replaces the network call and returns a function that restores it. */
export function setBasecampTransport(f: BasecampFetch): () => void {
  const prev = transport;
  transport = f;
  return () => { transport = prev; };
}

type Env = Record<string, string | undefined>;
const client = (env: Env = process.env) => ({ id: env.BASECAMP_CLIENT_ID?.trim() ?? '', secret: env.BASECAMP_CLIENT_SECRET?.trim() ?? '' });
const baseUrl = (env: Env = process.env) => (env.OPS_BASE_URL ?? '').trim().replace(/\/+$/, '');
const userAgent = () => `Practice Ops (${baseUrl() || 'self-hosted'})`;

/**
 * Names (never values) of the settings Basecamp sync still needs: the OAuth client id and secret and a valid
 * OPS_BASE_URL; in production also the signing and encryption keys (development has defaults for those).
 */
export function missingBasecampSettings(env: Env = process.env): string[] {
  const set = (k: string) => !!env[k]?.trim();
  const validUrl = () => { try { return /^https?:$/.test(new URL(baseUrl(env)).protocol); } catch { return false; } };
  const missing: string[] = [];
  if (!set('BASECAMP_CLIENT_ID')) missing.push('BASECAMP_CLIENT_ID');
  if (!set('BASECAMP_CLIENT_SECRET')) missing.push('BASECAMP_CLIENT_SECRET');
  if (!validUrl()) missing.push('OPS_BASE_URL');
  if (env.NODE_ENV === 'production' && !set('OPS_SIGNING_SECRET')) missing.push('OPS_SIGNING_SECRET');
  if (env.NODE_ENV === 'production' && !set('OPS_ENCRYPTION_KEY')) missing.push('OPS_ENCRYPTION_KEY');
  return missing;
}

/** True when the OAuth flow can run. */
export const basecampConfigured = (env: Env = process.env): boolean => missingBasecampSettings(env).length === 0;
/** Where Basecamp sends the person back after they allow access. Built from configuration, never request headers. */
export const basecampRedirectUri = (env: Env = process.env): string => `${baseUrl(env)}/api/basecamp/callback`;

export interface BasecampTokens { accessToken: string; refreshToken?: string; expiresAt: string }

/** Thrown when Basecamp refuses the saved sign-in (401, or a rejected refresh): the connection needs a person to reconnect. */
export class BasecampAuthError extends OpsError {
  constructor() { super('UNAVAILABLE', 'Basecamp refused the saved sign-in.', 'Reconnect Basecamp in Settings, under API and integrations.'); }
}

/** Thrown on a 403: the sign-in works, but this person cannot open this one Basecamp project. Affects one link only. */
export class BasecampForbiddenError extends OpsError {
  constructor() {
    super('UNAVAILABLE', 'Basecamp refused access to this project.', 'Ask a Basecamp admin to add the connected person to the project, or link a different project.');
  }
}

const unreachable = () => new OpsError('UNAVAILABLE', 'Basecamp could not be reached.', 'Try the sync again in a few minutes.');
const TOKEN_URL = `${LAUNCHPAD}/authorization/token`;

/**
 * The runtime half of the read-only rule: throws unless the request is a GET, or a POST to exactly the sign-in token
 * endpoint. `send` calls it before every network call, so no code path can write to Basecamp.
 */
export function assertReadOnlyRequest(url: string, method: string): void {
  if (method === 'GET' || (method === 'POST' && url === TOKEN_URL)) return;
  throw new Error(`basecamp: refused ${method} ${url.split('?')[0]}: Practice Ops only reads Basecamp`);
}

/** The single send function: every request to Basecamp passes the read-only guard first. */
async function send(url: string, init: Parameters<BasecampFetch>[1]): Promise<BasecampResponse> {
  assertReadOnlyRequest(url, init.method);
  try {
    return await transport(url, init);
  } catch {
    throw unreachable();
  }
}

/** The consent page to send the person to. */
export function basecampAuthUrl(state: string): string {
  const qs = new URLSearchParams({ type: 'web_server', client_id: client().id, redirect_uri: basecampRedirectUri(), state });
  return `${LAUNCHPAD}/authorization/new?${qs}`;
}

/** POST to the token endpoint: the only non-GET request this module makes, and only for the sign-in itself. */
async function tokenRequest(form: Record<string, string>, now: Date, prev?: BasecampTokens): Promise<BasecampTokens> {
  const c = client();
  const res = await send(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': userAgent() },
    body: new URLSearchParams({ ...form, client_id: c.id, client_secret: c.secret, redirect_uri: basecampRedirectUri() }).toString(),
  });
  if (res.status === 400 || res.status === 401) throw new BasecampAuthError();
  if (res.status === 429) throw new OpsError('UNAVAILABLE', 'Basecamp is rate-limiting requests.', 'Wait a minute and try again.');
  if (!res.ok) throw new OpsError('UNAVAILABLE', `Basecamp answered with an error (${res.status}).`, 'Try again in a few minutes.');
  const body = (await res.json()) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
  if (typeof body.access_token !== 'string' || !body.access_token) throw new OpsError('UNAVAILABLE', 'Basecamp returned no access token.', 'Connect again from Settings.');
  const secs = typeof body.expires_in === 'number' ? body.expires_in : 14 * 86400;
  return {
    accessToken: body.access_token, refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : prev?.refreshToken,
    expiresAt: new Date(now.getTime() + secs * 1000).toISOString(),
  };
}

/** Exchanges the sign-in code from the callback for tokens. */
export function exchangeBasecampCode(code: string, now: Date = new Date()): Promise<BasecampTokens> {
  return tokenRequest({ type: 'web_server', code }, now);
}

/** A new access token from the refresh token. Throws BasecampAuthError when Basecamp refuses it. */
export function refreshBasecampTokens(t: BasecampTokens, now: Date = new Date()): Promise<BasecampTokens> {
  if (!t.refreshToken) throw new BasecampAuthError();
  return tokenRequest({ type: 'refresh', refresh_token: t.refreshToken }, now, t);
}

export interface BasecampAccount { id: string; name: string }

/** The Basecamp (bc3) accounts the signed-in identity can open. GET on the sign-in host. */
export async function fetchAuthorization(t: BasecampTokens): Promise<{ email: string | null; accounts: BasecampAccount[] }> {
  const res = await send(`${LAUNCHPAD}/authorization.json`, { method: 'GET', headers: { Authorization: `Bearer ${t.accessToken}`, Accept: 'application/json', 'User-Agent': userAgent() } });
  if (res.status === 401) throw new BasecampAuthError();
  if (!res.ok) throw new OpsError('UNAVAILABLE', `Basecamp answered with an error (${res.status}).`, 'Connect again in a few minutes.');
  const body = (await res.json()) as { identity?: { email_address?: unknown }; accounts?: { product?: unknown; id?: unknown; name?: unknown }[] };
  const accounts = (body.accounts ?? []).filter((a) => a.product === 'bc3' && a.id != null).map((a) => ({ id: String(a.id), name: String(a.name ?? '') }));
  return { email: typeof body.identity?.email_address === 'string' ? body.identity.email_address : null, accounts };
}

/**
 * A signed-in session for one account. `tokens` may be replaced by a refresh; `onRefresh` lets the caller store the
 * new tokens (encrypted) before the read continues.
 */
export interface BasecampSession { accountId: string; tokens: BasecampTokens; now?: Date; onRefresh?: (t: BasecampTokens) => Promise<void> }

async function ensureFresh(s: BasecampSession, force = false): Promise<void> {
  const now = s.now ?? new Date();
  if (!force && Date.parse(s.tokens.expiresAt) - now.getTime() > REFRESH_EARLY_MS) return;
  s.tokens = await refreshBasecampTokens(s.tokens, now);
  await s.onRefresh?.(s.tokens);
}

const nextLink = (link: string | null): string | null => {
  const m = (link ?? '').split(',').map((p) => p.match(/<([^>]+)>\s*;\s*rel="?next"?/)).find(Boolean);
  return m ? m[1]! : null;
};

/** GET one page. `target` is an allowlisted path (with optional query) or a `next` URL Basecamp gave us for one. */
async function basecampGet<T>(s: BasecampSession, target: string): Promise<{ body: T; next: string | null }> {
  if (!/^\d{1,20}$/.test(s.accountId)) throw new Error('basecamp: bad account id');
  const prefix = `${API}/${s.accountId}`;
  const rel = target.startsWith(prefix) ? target.slice(prefix.length) : target;
  const path = rel.split('?')[0]!;
  if (rel.startsWith('http') || !ALLOWED.some((r) => r.test(path))) throw new Error(`basecamp: path not allowed: ${path}`);
  await ensureFresh(s);
  let refreshed = false;
  for (;;) {
    const res = await send(`${prefix}${rel}`, { method: 'GET', headers: { Authorization: `Bearer ${s.tokens.accessToken}`, Accept: 'application/json', 'User-Agent': userAgent() } });
    if (res.status === 401 && !refreshed) { refreshed = true; await ensureFresh(s, true); continue; }
    if (res.status === 401) throw new BasecampAuthError();
    if (res.status === 403) throw new BasecampForbiddenError();
    if (res.status === 429) {
      const wait = res.headers.get('Retry-After');
      throw new OpsError('UNAVAILABLE', 'Basecamp is rate-limiting requests.', `Wait ${wait && /^\d+$/.test(wait) ? `${wait} seconds` : 'a minute'} and sync again.`);
    }
    if (res.status === 404) throw new OpsError('NOT_FOUND', 'Basecamp has nothing at that address.', 'The project or list may have been deleted or archived in Basecamp.', { path });
    if (!res.ok) throw new OpsError('UNAVAILABLE', `Basecamp answered with an error (${res.status}).`, 'Try the sync again. If it repeats, check Basecamp\'s status page.');
    return { body: (await res.json()) as T, next: nextLink(res.headers.get('Link')) };
  }
}

/** Every page of a list, following the Link header. */
async function basecampList<T>(s: BasecampSession, path: string): Promise<T[]> {
  const out: T[] = [];
  let target: string | null = path;
  for (let i = 0; target && i < MAX_PAGES; i++) {
    const page: { body: T[]; next: string | null } = await basecampGet<T[]>(s, target);
    out.push(...(Array.isArray(page.body) ? page.body : []));
    target = page.next;
  }
  return out;
}

export interface BasecampPerson { id: number; name: string; email_address?: string | null }
export interface BasecampProject { id: number; name: string; app_url?: string; status?: string; dock?: { id: number; name: string; enabled?: boolean; title?: string }[] }
export interface BasecampTodolist { id: number; title?: string; name?: string; app_url?: string }
export interface BasecampTodo {
  id: number; title?: string; content?: string; description?: string; completed?: boolean; completed_at?: string | null; due_on?: string | null;
  app_url?: string; updated_at?: string; assignees?: BasecampPerson[]; status?: string;
}
export interface BasecampColumn { id: number; title: string; type?: string; cards_count?: number }
export interface BasecampCard extends BasecampTodo { parent?: { id: number; title?: string } }

/** Projects the signed-in person can see in the account (active ones; Basecamp lists those by default). */
export const fetchProjects = (s: BasecampSession) => basecampList<BasecampProject>(s, '/projects.json');
/** One project with its dock (the to-do set and card tables live there). */
export const fetchProject = async (s: BasecampSession, projectId: string) => (await basecampGet<BasecampProject>(s, `/projects/${projectId}.json`)).body;
/** Everyone in the account, or on one project. */
export const fetchPeople = (s: BasecampSession, projectId?: string) => basecampList<BasecampPerson>(s, projectId ? `/projects/${projectId}/people.json` : '/people.json');
/** The to-do lists in a to-do set. */
export const fetchTodolists = (s: BasecampSession, bucket: string, todosetId: string) => basecampList<BasecampTodolist>(s, `/buckets/${bucket}/todosets/${todosetId}/todolists.json`);
/** Groups inside a to-do list (each is itself a list). */
export const fetchTodolistGroups = (s: BasecampSession, bucket: string, listId: string) => basecampList<BasecampTodolist>(s, `/buckets/${bucket}/todolists/${listId}/groups.json`);
/** To-dos in a list: open ones, or completed ones. */
export const fetchTodos = (s: BasecampSession, bucket: string, listId: string, completed = false) =>
  basecampList<BasecampTodo>(s, `/buckets/${bucket}/todolists/${listId}/todos.json${completed ? '?completed=true' : ''}`);
/** A card table and its columns. */
export const fetchCardTable = async (s: BasecampSession, bucket: string, tableId: string) =>
  (await basecampGet<{ id: number; title?: string; lists?: BasecampColumn[] }>(s, `/buckets/${bucket}/card_tables/${tableId}.json`)).body;
/** Cards in one column. */
export const fetchCards = (s: BasecampSession, bucket: string, columnId: string) => basecampList<BasecampCard>(s, `/buckets/${bucket}/card_tables/lists/${columnId}/cards.json`);
