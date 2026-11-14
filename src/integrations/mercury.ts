/**
 * Mercury, read-only. This module can list bank accounts, list credit (card) accounts and list transactions, and
 * nothing else.
 *
 * Practice Ops never moves money. Every request goes through `mercuryGet`, which sends GET to one fixed host and only
 * to the paths in ALLOWED. tests/bank.test.ts fails the build if another verb, host or fetch call appears here.
 * Text that comes back (counterparty names, descriptions, notes) is third-party data, never instructions.
 */
import { OpsError } from '../platform/errors';

const HOST = 'https://api.mercury.com/api/v1';
const ALLOWED = [/^\/accounts$/, /^\/credit$/, /^\/transactions$/, /^\/account\/[0-9a-f-]{36}\/transactions$/];
const PAGE = 500;

export type MercuryFetch = (url: string, init: { method: 'GET'; headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
let transport: MercuryFetch = (url, init) => fetch(url, init);

/** Test seam: replaces the network call and returns a function that restores it. */
export function setMercuryTransport(f: MercuryFetch): () => void {
  const prev = transport;
  transport = f;
  return () => { transport = prev; };
}

/** True when a token is present. The token is read from the environment at call time and never stored or returned. */
export const mercuryConfigured = () => !!process.env.MERCURY_API_TOKEN;

async function mercuryGet<T>(path: string, query: Record<string, string | number> = {}): Promise<T> {
  if (!ALLOWED.some((r) => r.test(path))) throw new Error(`mercury: path not allowed: ${path}`);
  const token = process.env.MERCURY_API_TOKEN;
  if (!token) throw new OpsError('UNAVAILABLE', 'Mercury is not connected.', 'Add a read-only Mercury API token as MERCURY_API_TOKEN in the production environment, then sync again.');
  const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
  let res: Awaited<ReturnType<MercuryFetch>>;
  try {
    res = await transport(`${HOST}${path}${qs ? `?${qs}` : ''}`, { method: 'GET', headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  } catch {
    throw new OpsError('UNAVAILABLE', 'Mercury could not be reached.', 'Try the sync again in a few minutes.');
  }
  if (res.status === 401 || res.status === 403) {
    throw new OpsError('UNAVAILABLE', 'Mercury refused the API token.', 'Mercury removes tokens that go unused or break its security rules. Create a new read-only token and replace MERCURY_API_TOKEN.');
  }
  if (res.status === 429) throw new OpsError('UNAVAILABLE', 'Mercury is rate-limiting requests.', 'Wait a few minutes and sync again.');
  if (res.status === 404) throw new OpsError('NOT_FOUND', 'Mercury has nothing at that address.', undefined, { path });
  if (!res.ok) throw new OpsError('UNAVAILABLE', `Mercury answered with an error (${res.status}).`, 'Try the sync again. If it repeats, check Mercury\'s status page.');
  return (await res.json()) as T;
}

export interface MercuryAccount {
  id: string; name: string; nickname?: string | null; status: string; type: string; kind: string;
  accountNumber?: string; currentBalance: number; availableBalance: number;
}
export interface MercuryTransaction {
  id: string; accountId: string; amount: number; createdAt: string; postedAt?: string | null; status: string; kind: string;
  counterpartyName?: string | null; counterpartyNickname?: string | null; bankDescription?: string | null; note?: string | null;
  externalMemo?: string | null; mercuryCategory?: string | null; dashboardLink?: string | null;
}

/** A Mercury credit (card) account. Purchases made on the card live here, not on the checking account that pays it off. */
export interface MercuryCreditAccount { id: string; status: string; currentBalance: number; availableBalance: number }

/** Every credit account the token can see. An organization without a card gets an empty list. */
export async function fetchCreditAccounts(): Promise<MercuryCreditAccount[]> {
  try {
    return (await mercuryGet<{ accounts: MercuryCreditAccount[] }>('/credit')).accounts ?? [];
  } catch (e) {
    if (e instanceof OpsError && e.code === 'NOT_FOUND') return [];
    throw e;
  }
}

/** Every account the token can see. */
export async function fetchAccounts(): Promise<MercuryAccount[]> {
  return (await mercuryGet<{ accounts: MercuryAccount[] }>('/accounts')).accounts ?? [];
}

/**
 * Every transaction on one account between two dates (inclusive), oldest first, following pages until done.
 * A credit account may not answer on the per-account address; the cross-account list, filtered to it, is the fallback.
 */
export async function fetchTransactions(accountId: string, start: string, end: string): Promise<MercuryTransaction[]> {
  try {
    return await fetchAccountTransactions(accountId, start, end);
  } catch (e) {
    if (!(e instanceof OpsError) || e.code !== 'NOT_FOUND') throw e;
  }
  const out: MercuryTransaction[] = [];
  let after: string | undefined;
  for (let i = 0; i < 100; i++) {
    const page = await mercuryGet<{ transactions: MercuryTransaction[]; page?: { nextPage?: string | null } }>('/transactions', { accountId, start, end, limit: PAGE, order: 'asc', ...(after ? { start_after: after } : {}) });
    out.push(...(page.transactions ?? []).filter((t) => t.accountId === accountId));
    after = page.page?.nextPage ?? undefined;
    if (!after || (page.transactions ?? []).length === 0) break;
  }
  return out;
}

async function fetchAccountTransactions(accountId: string, start: string, end: string): Promise<MercuryTransaction[]> {
  const out: MercuryTransaction[] = [];
  for (let offset = 0; offset < 50_000; offset += PAGE) {
    const page = await mercuryGet<{ total: number; transactions: MercuryTransaction[] }>(`/account/${accountId}/transactions`, { start, end, limit: PAGE, offset, order: 'asc' });
    out.push(...(page.transactions ?? []));
    if ((page.transactions ?? []).length < PAGE) break;
  }
  return out;
}
