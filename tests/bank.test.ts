import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { listBank, matchTransaction, syncBank, unmatchTransaction } from '../src/domain/bank';
import { answerCloseItem, closePeriod, closeStatus, runCloseChecks } from '../src/domain/close';
import { ALLOWED, setMercuryTransport, type MercuryFetch } from '../src/integrations/mercury';
import { create } from '../src/platform/records';
import { loadRetainerClient } from './fixtures/retainer-client';
import { addUser, world, type World } from './helpers';

const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const CARD = '22222222-2222-4222-8222-222222222222';
const txn = (id: string, amount: number, postedAt: string | null, counterpartyName: string, status = 'sent') =>
  ({ id, accountId: ACCOUNT, amount, createdAt: postedAt ?? '2026-10-30T15:00:00Z', postedAt, status, kind: 'other', counterpartyName, note: null, mercuryCategory: null });
let feed = [
  txn('t-oct-in', 6000, '2026-10-14T16:00:00Z', 'HARBOR POOLS AND OUTDOOR LIVING'),
  txn('t-oct-sw', -20, '2026-10-20T16:00:00Z', 'Mercury Credit'),
  txn('t-oct-draw', -2500, '2026-10-28T16:00:00Z', 'Pat Owner'),
  txn('t-oct-pending', -99, null, 'Pending Vendor', 'pending'),
];
// The card account: what was actually bought, and the payment arriving from checking.
const cardFeed = [
  { ...txn('c-oct-claude', -20, '2026-10-19T16:00:00Z', 'Anthropic'), accountId: CARD, kind: 'creditCardTransaction' },
  { ...txn('c-oct-pay', 20, '2026-10-20T16:00:00Z', 'Mercury Checking'), accountId: CARD, kind: 'creditCardPayment' },
];
const calls: { url: string; method: string }[] = [];
const fake: MercuryFetch = async (url, init) => {
  calls.push({ url, method: init.method });
  if (!init.headers.Authorization?.startsWith('Bearer ')) return { ok: false, status: 401, json: async () => ({}) };
  if (url.includes(`/account/${CARD}/transactions`)) return { ok: false, status: 404, json: async () => ({}) }; // the card answers only on the cross-account list
  const body = url.includes('/api/v1/transactions?') ? { transactions: cardFeed, page: {} }
    : url.includes('/credit') ? { accounts: [{ id: CARD, status: 'active', currentBalance: -310.25, availableBalance: 4689.75 }] }
    : url.includes('/transactions') ? { total: feed.length, transactions: feed }
    : { accounts: [{ id: ACCOUNT, name: 'Mercury Checking', status: 'active', type: 'mercury', kind: 'checking', accountNumber: '000012345678', currentBalance: 18250.5, availableBalance: 18250.5 }] };
  return { ok: true, status: 200, json: async () => body };
};

let w: World;
let restore: () => void;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const byExt = async (ext: string) => (await rows<{ id: string; match_status: string }>(w.handle.db, sql`select "id", "match_status" from "bank_transaction" where "external_id" = ${ext}`))[0]!;

beforeAll(async () => {
  w = await world();
  await loadRetainerClient(w.owner);
  restore = setMercuryTransport(fake);
});
afterAll(() => { restore(); delete process.env.MERCURY_API_TOKEN; });

describe('Mercury is read-only', () => {
  it('can only send GET to Mercury, to an allowlist of paths', () => {
    const src = readFileSync('src/integrations/mercury.ts', 'utf8');
    expect(src.match(/\bfetch\(/g)).toHaveLength(1); // the one transport line; everything else goes through mercuryGet
    expect(src).not.toMatch(/method:\s*['"](POST|PUT|PATCH|DELETE)/i);
    expect(src).not.toMatch(/send-money|\/transfer|\/recipient|request-send/i);
    expect(src.match(/https?:\/\/[a-z0-9.-]+/gi)?.every((u) => u === 'https://api.mercury.com')).toBe(true);
    // The allowlist, exactly: list and read paths only. Adding a path means changing this line on purpose.
    expect(ALLOWED.map(String)).toEqual([
      '/^\\/accounts$/', '/^\\/credit$/', '/^\\/transactions$/', '/^\\/account\\/[0-9a-f-]{36}\\/transactions$/',
      '/^\\/ar\\/invoices$/', '/^\\/ar\\/customers$/', '/^\\/ar\\/invoices\\/[0-9a-f-]{36}\\/payments$/',
    ]);
  });

  it('says so plainly when no token is set, and when Mercury refuses the token', async () => {
    delete process.env.MERCURY_API_TOKEN;
    await expect(syncBank(w.owner)).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'Mercury is not connected.' });
    process.env.MERCURY_API_TOKEN = 'not-a-real-token';
    const undo = setMercuryTransport(async () => ({ ok: false, status: 401, json: async () => ({}) }));
    await expect(syncBank(w.owner)).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'Mercury refused the API token.' });
    undo();
  });
});

describe('sync and match', () => {
  it('mirrors accounts and transactions, and a second sync changes nothing', async () => {
    const first = await syncBank(w.owner, { from: '2026-10-01', to: '2026-11-12' });
    expect(first).toMatchObject({ accounts: 2, created: 6, updated: 0 });
    expect(await syncBank(w.owner, { from: '2026-10-01', to: '2026-11-12' })).toMatchObject({ created: 0, updated: 6 });
    expect((await syncBank(w.owner)).from).toBe('2026-09-01'); // by default, back to the oldest month that is not closed
    expect(calls.every((c) => c.method === 'GET' && c.url.startsWith('https://api.mercury.com/api/v1/'))).toBe(true);
    const oct = await listBank(w.owner, { period: '2026-10' });
    expect(oct.totals).toMatchObject({ moneyIn: 602000, moneyOut: 254000, unmatched: 1, pending: 1 }); // only the payment received needs a contract; spending belongs to Mercury Books
    expect(oct.accounts.map((a) => [a.Name, a.Kind, a.CurrentBalance])).toEqual([['Mercury Checking', 'checking', 1825050], ['Mercury Credit card', 'credit', -31025]]);
    // The vendor is on the card account; the checking row is only the card being paid off, from both sides.
    const by = (name: string) => oct.transactions.find((t) => t.Counterparty === name)!;
    expect(by('Anthropic')).toMatchObject({ AccountName: 'Mercury Credit card', Amount: -2000, suggestion: null });
    expect(by('Mercury Credit').suggestion).toMatchObject({ reason: 'Card payment' });
    expect(by('Mercury Checking').suggestion).toMatchObject({ reason: 'Card payment' });
    // The payer's name points at one contract: offered, not applied.
    expect(oct.transactions.find((t) => t.Amount === 600000)?.suggestion).toMatchObject({ label: 'Harbor Pools capacity engagement' });
  });

  it('matches only what makes sense, and only for people allowed to', async () => {
    const { ctx: contributor } = await addUser(w, 'Casey', 'Contributor');
    const income = await byExt('t-oct-in'), sw = await byExt('t-oct-sw'), draw = await byExt('t-oct-draw'), pending = await byExt('t-oct-pending');
    expect(await code(listBank(contributor))).toBe('PERMISSION_DENIED');
    expect(await code(matchTransaction(contributor, { transaction: income.id, reason: 'Refund' }))).toBe('PERMISSION_DENIED');
    expect(await code(matchTransaction(w.owner, { transaction: sw.id, contract: 'Harbor Pools capacity engagement' }))).toBe('VALIDATION'); // money out is not revenue
    // The card payment is explained once on each side, and then neither side counts as spending.
    await matchTransaction(w.owner, { transaction: sw.id, reason: 'Card payment', remember: true });
    await matchTransaction(w.owner, { transaction: (await byExt('c-oct-pay')).id, reason: 'Card payment' });
    expect((await listBank(w.owner, { period: '2026-10' })).totals).toMatchObject({ moneyIn: 600000, moneyOut: 252000, unmatched: 1 });
    expect(await code(matchTransaction(w.owner, { transaction: income.id }))).toBe('VALIDATION');
    expect(await code(matchTransaction(w.owner, { transaction: pending.id, reason: 'Other overhead' }))).toBe('VALIDATION');
    await matchTransaction(w.owner, { transaction: income.id, contract: 'Harbor Pools capacity engagement' });
    expect(await code(matchTransaction(w.owner, { transaction: income.id, reason: 'Refund' }))).toBe('CONFLICT');
    await unmatchTransaction(w.owner, income.id);
    await matchTransaction(w.owner, { transaction: income.id, contract: 'Harbor Pools capacity engagement', remember: true });
    await matchTransaction(w.owner, { transaction: draw.id, reason: 'Owner draw' });
    expect((await listBank(w.owner, { period: '2026-10' })).collectedByContract).toEqual([expect.objectContaining({ contract: 'Harbor Pools capacity engagement', amount: 600000 })]);
    // Money in never creates revenue: October still earns exactly its schedule.
    const [rev] = await rows<{ amount: string }>(w.handle.db, sql`select sum("amount") as amount from "project_revenue" where "revenue_date" between '2026-10-01' and '2026-10-31' and not "is_deleted"`);
    expect(Number(rev!.amount)).toBe(600000);
  });

  it('applies a remembered rule to the next payment from the same payer', async () => {
    feed = [...feed, txn('t-nov-in', 6000, '2026-11-10T16:00:00Z', 'HARBOR POOLS AND OUTDOOR LIVING')];
    expect(await syncBank(w.owner, { from: '2026-10-01', to: '2026-11-12' })).toMatchObject({ created: 1, matchedByRule: 1 });
    const nov = (await listBank(w.owner, { period: '2026-11' })).transactions[0]!;
    expect(nov).toMatchObject({ MatchStatus: 'Matched', MatchSource: 'Rule', ContractName: 'Harbor Pools capacity engagement' });
  });
});

describe('the close uses the bank once it is synced', () => {
  const open = async (ym: string) => (await closeStatus(w.owner, ym)).steps.flatMap((s) => s.items).filter((i) => i.Status === 'Open');
  const answerAll = async (ym: string) => { for (const i of (await open(ym)).filter((x) => x.Kind !== 'Check')) await answerCloseItem(w.owner, { id: i.Id, answer: i.Options.choices[0], note: 'Checked.' }); };

  it('asks for Mercury Books to be closed, and checks only that payments received are matched', async () => {
    await create(w.owner, 'ProjectExpense', { ProjectId: (await rows<{ id: string }>(w.handle.db, sql`select "id" from "project" where "name" = 'Harbor Pools'`))[0]!.id, UserId: w.owner.actor.userId, ExpenseDate: '2026-10-21', Amount: 1500, Vendor: 'Print shop' });
    await runCloseChecks(w.owner, '2026-09');
    await answerAll('2026-09');
    await closePeriod(w.owner, '2026-09');
    await runCloseChecks(w.owner, '2026-10');
    const keys = (await open('2026-10')).map((i) => i.Key);
    expect(keys).toContain('books.closed'); // the ledger of record is Mercury Books
    expect(keys).toContain('bank.expenses'); // the print shop project expense has no bank transaction
    expect(keys).not.toContain('bank.unmatched'); // the Anthropic charge is unmatched, and that is Books' job
    expect(keys).not.toContain('cash.bank');
    // A payment received with no contract does hold the close, and cannot be answered away.
    const income = (await byExt('t-oct-in')).id;
    await unmatchTransaction(w.owner, income);
    await runCloseChecks(w.owner, '2026-10');
    expect((await open('2026-10')).map((i) => i.Key)).toContain('bank.unmatched');
    await answerAll('2026-10');
    expect(await code(closePeriod(w.owner, '2026-10'))).toBe('VALIDATION');
    await matchTransaction(w.owner, { transaction: income, contract: 'Harbor Pools capacity engagement' });
    expect(await closePeriod(w.owner, '2026-10')).toMatchObject({ version: 1 });
    expect(await code(unmatchTransaction(w.owner, (await byExt('t-oct-sw')).id))).toBe('PERIOD_CLOSED');
  });
});
