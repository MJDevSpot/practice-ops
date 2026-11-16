import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { grantPermission } from '../src/domain/access';
import { listBank, matchTransaction, syncBank } from '../src/domain/bank';
import { closeStatus, runCloseChecks } from '../src/domain/close';
import { createContract } from '../src/domain/contracts';
import {
  amountFits, cardFee, fitInvoice, linkInvoiceToContract, listInvoices, listMercuryCustomers, listReceivables, mapMercuryCustomer, netOfCardFee,
} from '../src/domain/invoices';
import { ALLOWED, setMercuryTransport, type MercuryFetch } from '../src/integrations/mercury';
import { TOOLS } from '../src/mcp/tools';
import { create } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

// Fictional firms only.
const CHECKING = '33333333-3333-4333-8333-333333333333';
const CUST = { cedar: 'c0000000-0000-4000-8000-00000000000c', bluefin: 'c0000000-0000-4000-8000-00000000000b', quarry: 'c0000000-0000-4000-8000-00000000000a' };
const INV = (n: number) => `a0000000-0000-4000-8000-00000000${String(n).padStart(4, '0')}`;
const invoice = (n: number, customerId: string, amount: number, invoiceDate: string, dueDate: string, status: string) =>
  ({ id: INV(n), invoiceNumber: String(n), customerId, amount, currencyCode: 'USD', invoiceDate, dueDate, status, slug: 'x', ccEmails: [], createdAt: `${invoiceDate}T12:00:00Z` });
const invoicesFeed = [
  invoice(1042, CUST.cedar, 6000, '2026-10-01', '2026-10-31', 'Paid'),
  invoice(1043, CUST.bluefin, 2500, '2026-09-28', '2026-10-28', 'Unpaid'), // billed in advance, the month before
  invoice(1044, CUST.bluefin, 2500, '2026-10-05', '2026-11-04', 'Unpaid'),
  invoice(1040, CUST.cedar, 900, '2026-08-01', '2026-08-31', 'Unpaid'), // before the contract began, and long overdue
  invoice(1039, CUST.cedar, 6000, '2026-10-01', '2026-10-31', 'Cancelled'),
];
const customersFeed = [
  { id: CUST.cedar, name: 'Cedar Hollow Farms', email: 'billing@cedar.test', deletedAt: null },
  { id: CUST.bluefin, name: 'Bluefin Analytics', email: 'ap@bluefin.test', deletedAt: null },
  { id: CUST.quarry, name: 'Quarry Lane Dental', email: 'office@quarry.test', deletedAt: null },
];
const bankTxn = (id: string, amount: number, postedAt: string, counterpartyName: string) =>
  ({ id, accountId: CHECKING, amount, createdAt: postedAt, postedAt, status: 'sent', kind: 'other', counterpartyName, note: null, mercuryCategory: null });
// Card payments arrive from the processor, net of its fee. The same processor pays for several clients.
const bankFeed = [bankTxn('s-1042', 5825.7, '2026-10-07T16:00:00Z', 'Cardline Payments'), bankTxn('s-2500', 2500, '2026-10-09T16:00:00Z', 'Cardline Payments')];

const calls: { url: string; method: string }[] = [];
const fake: MercuryFetch = async (url, init) => {
  calls.push({ url, method: init.method });
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  const path = new URL(url).pathname.replace('/api/v1', '');
  if (path === '/accounts') return ok({ accounts: [{ id: CHECKING, name: 'Checking', status: 'active', type: 'mercury', kind: 'checking', accountNumber: '000099990000', currentBalance: 1000, availableBalance: 1000 }] });
  if (path === '/credit') return { ok: false, status: 404, json: async () => ({}) };
  if (path === `/account/${CHECKING}/transactions`) return ok({ total: bankFeed.length, transactions: bankFeed });
  if (path === '/ar/customers') return ok({ customers: customersFeed, page: {} });
  if (path === `/ar/invoices/${INV(1042)}/payments`) return ok({ payments: [{ id: 'p1', amount: 6000, currencyCode: 'USD', appliedDate: '2026-10-06', createdAt: '2026-10-06T10:00:00Z', type: 'cardCharge', cardCharge: { brand: 'visa', last4: '4242' } }] });
  if (path === '/ar/invoices') {
    // Two pages, joined by Mercury's start_after cursor.
    const after = new URL(url).searchParams.get('start_after');
    return ok(after ? { invoices: invoicesFeed.slice(3), page: {} } : { invoices: invoicesFeed.slice(0, 3), page: { nextPage: INV(1044) } });
  }
  return { ok: false, status: 404, json: async () => ({}) };
};

let w: World;
let restore: () => void;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const ids: Record<string, string> = {};
const inv = async (n: number) => (await rows<{ id: string; contract_id: string | null; link_source: string | null; paid_date: string | null }>(w.handle.db,
  sql`select "id", "contract_id", "link_source", to_char("paid_date", 'YYYY-MM-DD') as paid_date from "mercury_invoice" where "invoice_number" = ${String(n)}`))[0]!;
const txnId = async (ext: string) => (await rows<{ id: string }>(w.handle.db, sql`select "id" from "bank_transaction" where "external_id" = ${ext}`))[0]!.id;
const revenueTotal = async () => Number((await rows<{ n: string }>(w.handle.db, sql`select coalesce(sum("amount"), 0) as n from "project_revenue" where not "is_deleted"`))[0]!.n);
const sync = () => syncBank(w.owner, { from: '2026-10-01', to: '2026-11-12' });

beforeAll(async () => {
  w = await world();
  process.env.MERCURY_API_TOKEN = 'not-a-real-token';
  restore = setMercuryTransport(fake);
  const contract = async (account: string, name: string, startDate: string, endDate: string) => {
    if (!ids[account]) ids[account] = (await create(w.owner, 'Account', { Name: account })).Id;
    const r = await createContract(w.owner, { account, name, startDate, endDate, lines: [{ name: 'Monthly retainer', quantity: 100, unitPrice: 600000, revenueSchedule: 'Even over term' }] });
    ids[name] = r.contract.Id;
  };
  await contract('Cedar Hollow Farms', 'Cedar retainer', '2026-09-01', '2027-02-28');
  await contract('Bluefin Analytics', 'Bluefin phase one', '2026-08-01', '2026-12-31');
  await contract('Bluefin Analytics', 'Bluefin phase two', '2026-10-01', '2027-03-31');
  await contract('Quarry Lane Dental', 'Quarry retainer', '2026-09-01', '2027-01-31');
});
afterAll(() => { restore(); delete process.env.MERCURY_API_TOKEN; });

describe('before any invoice is synced', () => {
  it('keeps the invoices attestation in the close', async () => {
    await runCloseChecks(w.owner, '2026-10');
    const item = (await closeStatus(w.owner, '2026-10')).steps.flatMap((s) => s.items).find((i) => i.Key === 'cash.invoices');
    expect(item).toMatchObject({ Kind: 'Attestation', Status: 'Open' });
  });
});

describe('Mercury invoicing is read-only', () => {
  it('allows only the exact list and read paths, and sends only GET', async () => {
    expect(ALLOWED.filter((r) => r.source.includes('ar'))).toHaveLength(3);
    for (const p of ['/ar/invoices', '/ar/customers', `/ar/invoices/${INV(1)}/payments`]) expect(ALLOWED.some((r) => r.test(p))).toBe(true);
    for (const p of ['/ar/invoices/abc', `/ar/invoices/${INV(1)}`, '/ar/invoices/send', '/ar/customers/new', '/ar/invoices?x', `/ar/invoices/${INV(1)}/payments/x`]) expect(ALLOWED.some((r) => r.test(p))).toBe(false);
    const src = readFileSync('src/integrations/mercury.ts', 'utf8');
    expect(src).not.toMatch(/method:\s*['"](POST|PUT|PATCH|DELETE)/i);
    await sync();
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.method).toBe('GET');
      const u = new URL(c.url);
      expect(u.origin).toBe('https://api.mercury.com');
      expect(ALLOWED.some((r) => r.test(u.pathname.replace('/api/v1', '')))).toBe(true);
    }
  });
});

describe('sync and linking', () => {
  it('mirrors invoices and customers once, following pages, and a second sync adds nothing', async () => {
    const count = async () => Number((await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from "mercury_invoice" where not "is_deleted"`))[0]!.n);
    expect(await count()).toBe(5);
    expect((await inv(1042)).paid_date).toBe('2026-10-06'); // from the payment's applied date; the invoice itself has no paid date
    const paymentCalls = calls.filter((c) => c.url.includes('/payments')).length;
    expect(await sync()).toMatchObject({ invoices: { customers: 3, created: 0, updated: 5 } });
    expect(await count()).toBe(5);
    expect(calls.filter((c) => c.url.includes('/payments')).length).toBe(paymentCalls); // a known paid date is not fetched again
    expect((await listMercuryCustomers(w.owner)).customers).toHaveLength(3);
  });

  it('links an invoice automatically only when the customer is mapped and one contract is in force on the invoice date', async () => {
    expect((await inv(1042)).contract_id).toBeNull(); // nothing is linked until a person maps the customer
    expect(await mapMercuryCustomer(w.owner, { customer: CUST.cedar, account: 'Cedar Hollow Farms' })).toMatchObject({ linked: 1 });
    expect(await inv(1042)).toMatchObject({ contract_id: ids['Cedar retainer'], link_source: 'Automatic' });
    expect((await inv(1040)).contract_id).toBeNull(); // dated before the contract began
    expect((await inv(1039)).contract_id).toBeNull(); // cancelled
    // 1043 is dated when only phase one was in force; 1044 falls when both were, so it is left for a person.
    expect(await mapMercuryCustomer(w.owner, { customer: CUST.bluefin, account: 'Bluefin Analytics' })).toMatchObject({ linked: 1 });
    expect(await inv(1043)).toMatchObject({ contract_id: ids['Bluefin phase one'], link_source: 'Automatic' });
    expect((await listInvoices(w.owner, { status: 'Unlinked' })).invoices.map((i) => i.InvoiceNumber).sort()).toEqual(['1040', '1044']);
    await linkInvoiceToContract(w.owner, { invoice: '1040', contract: 'Cedar retainer' });
    await sync();
    expect(await inv(1040)).toMatchObject({ contract_id: ids['Cedar retainer'], link_source: 'Person' }); // a sync never changes a person's link
    expect((await inv(1044)).contract_id).toBeNull();
  });
});

describe('suggestions for money received', () => {
  it('does the card fee arithmetic exactly', () => {
    expect(cardFee(600000)).toBe(17430);
    expect(netOfCardFee(600000)).toBe(582570); // $6,000.00 arrives as $5,825.70
    expect(amountFits(582570, 600000)).toEqual({ fits: true, net: true });
    expect(amountFits(582571, 600000)).toEqual({ fits: true, net: true }); // one cent of tolerance
    expect(amountFits(582572, 600000).fits).toBe(false);
    expect(amountFits(600000, 600000)).toEqual({ fits: true, net: false });
    const c = { id: 'i', number: '1', amount: 600000, invoiceDate: '2026-10-01', paidDate: null, status: 'Unpaid', contractId: 'k', contractName: 'K' };
    expect(fitInvoice(582570, '2026-11-15', [c]).kind).toBe('one'); // 45 days after
    expect(fitInvoice(582570, '2026-11-16', [c]).kind).toBe('none'); // 46 days after
    expect(fitInvoice(582570, '2026-09-30', [c]).kind).toBe('none'); // before the invoice
    expect(fitInvoice(600000, '2026-10-10', [c, { ...c, id: 'j', number: '2' }]).kind).toBe('ambiguous');
  });

  it('suggests the invoice\'s contract and says why, and suggests nothing when two invoices fit', async () => {
    const oct = await listBank(w.owner, { period: '2026-10' });
    const net = oct.transactions.find((t) => t.Amount === 582570)!;
    expect(net.suggestion).toMatchObject({ contractId: ids['Cedar retainer'], why: 'Matches invoice 1042 for $6,000.00 less the card fee.' });
    expect(net.MatchStatus).toBe('Unmatched'); // offered, never applied
    expect(oct.transactions.find((t) => t.Amount === 250000)!.suggestion).toBeNull(); // 1043 and 1044 both fit
  });

  it('keeps matching a person\'s two-step decision', () => {
    const kind = (n: string) => TOOLS.find((t) => t.name === n)?.kind;
    expect([kind('match_bank_transaction'), kind('map_mercury_customer'), kind('link_invoice_to_contract')]).toEqual(['human', 'human', 'human']);
    expect([kind('list_invoices'), kind('list_receivables')]).toEqual(['read', 'read']);
  });

  it('records the invoice and the fee on the match, reports collected gross, and never creates revenue', async () => {
    const before = await revenueTotal();
    const t = await txnId('s-1042');
    expect(await code(matchTransaction(w.owner, { transaction: t, invoice: INV(1042), remember: true }))).toBe('VALIDATION'); // one processor pays many clients
    expect(await code(matchTransaction(w.owner, { transaction: await txnId('s-2500'), invoice: (await inv(1042)).id }))).toBe('VALIDATION'); // amount does not fit
    expect(await code(matchTransaction(w.owner, { transaction: t, invoice: (await inv(1042)).id, contract: 'Bluefin phase one' }))).toBe('VALIDATION');
    const { match } = await matchTransaction(w.owner, { transaction: t, invoice: (await inv(1042)).id });
    expect(match).toMatchObject({ ContractId: ids['Cedar retainer'], MercuryInvoiceId: (await inv(1042)).id, FeeAmount: 17430 });
    const oct = await listBank(w.owner, { period: '2026-10' });
    expect(oct.collectedByContract).toEqual([expect.objectContaining({ contractId: ids['Cedar retainer'], amount: 582570, fee: 17430, gross: 600000 })]);
    expect(await revenueTotal()).toBe(before);
    const r = await listReceivables(w.owner, { period: '2026-10' });
    expect(r.contracts.find((c) => c.contractId === ids['Cedar retainer'])).toMatchObject({ invoiced: 600000, collected: 600000, cardFees: 17430 });
    expect(r.contracts.find((c) => c.contractId === ids['Cedar retainer'])!.earned).toBeGreaterThan(0);
  });
});

describe('permissions', () => {
  it('hides invoice amounts from people who may not see revenue, and keeps decisions with bank.match', async () => {
    const { user, ctx: contributor } = await addUser(w, 'Rowan', 'Contributor');
    expect(await code(listInvoices(contributor))).toBe('PERMISSION_DENIED');
    expect(await code(listReceivables(contributor))).toBe('PERMISSION_DENIED');
    await grantPermission(w.owner, { user: user.Id, permission: 'bank.view' });
    const viewer = await w.as('rowan@example.test');
    const r = await listReceivables(viewer, { period: '2026-10' });
    expect(r.amountsHidden).toBe(true);
    expect(r.open.length).toBeGreaterThan(0);
    expect(r.open.every((o) => o.Amount === null)).toBe(true);
    expect(r.contracts.every((c) => c.invoiced === null && c.collected === null && c.earned === null && c.cardFees === null)).toBe(true);
    expect((await listInvoices(viewer)).invoices.every((i) => i.Amount === null)).toBe(true);
    expect(await code(mapMercuryCustomer(viewer, { customer: CUST.quarry, account: 'Quarry Lane Dental' }))).toBe('PERMISSION_DENIED');
    expect(await code(linkInvoiceToContract(viewer, { invoice: '1044', contract: 'Bluefin phase two' }))).toBe('PERMISSION_DENIED');
    expect(await code(matchTransaction(viewer, { transaction: await txnId('s-2500'), contract: 'Bluefin phase two' }))).toBe('PERMISSION_DENIED');
  });
});

describe('the close checks invoices once they are synced', () => {
  it('lists contracts earning revenue with no invoice this month or last, and asks about invoices long overdue', async () => {
    await runCloseChecks(w.owner, '2026-10');
    const items = (await closeStatus(w.owner, '2026-10')).steps.flatMap((s) => s.items);
    const invoices = items.find((i) => i.Key === 'cash.invoices.missing')!;
    expect(invoices).toMatchObject({ Kind: 'Check', Status: 'Open' });
    expect(invoices.Detail).toContain('Quarry retainer');
    expect(invoices.Detail).toContain('Bluefin phase two');
    expect(invoices.Detail).not.toContain('Cedar retainer'); // invoiced in October
    expect(invoices.Detail).not.toContain('Bluefin phase one'); // invoiced in advance, in September
    // The check only adds a blocker. A person still confirms the month's invoices went out, and is told which
    // contract has nothing dated in the month itself, so a month cannot close on last month's invoice alone.
    const confirm = items.find((i) => i.Key === 'cash.invoices')!;
    expect(confirm).toMatchObject({ Kind: 'Attestation', Status: 'Open' });
    expect(confirm.Detail).toMatch(/no invoice dated in October for: .*Bluefin phase one/);
    const overdue = items.find((i) => i.Key === 'review.overdue')!;
    expect(overdue).toMatchObject({ Kind: 'Question', Severity: 'Review', Status: 'Open' });
    expect(overdue.Detail).toContain('Invoice 1040');
    expect(overdue.Detail).not.toContain('1043'); // due October 28: not yet 30 days late at month end
  });
});

describe('guards found in review', () => {
  it('still syncs the bank feed when invoicing answers with something unreadable', async () => {
    const undo = setMercuryTransport(async (url, init) => {
      const path = new URL(url).pathname.replace('/api/v1', '');
      if (path.startsWith('/ar/')) return { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token < in JSON'); } };
      return fake(url, init);
    });
    try {
      const result = await syncBank(w.owner, { from: '2026-10-01', to: '2026-11-12' });
      expect(result).toMatchObject({ accounts: 1 });
      expect(JSON.stringify(result)).toMatch(/could not be read/);
    } finally { undo(); }
  });

  it('re-mapping a customer leaves an invoice in a closed month on its contract', async () => {
    const before = await inv(1042);
    expect(before.link_source).toBe('Automatic');
    await w.handle.db.execute(sql`update "financial_period" set "status" = 'Closed' where "name" = '2026-10'`);
    try {
      await mapMercuryCustomer(w.owner, { customer: CUST.cedar, account: 'Quarry Lane Dental' });
      expect((await inv(1042)).contract_id).toBe(before.contract_id);
    } finally {
      await w.handle.db.execute(sql`update "financial_period" set "status" = 'In review' where "name" = '2026-10'`);
      await mapMercuryCustomer(w.owner, { customer: CUST.cedar, account: 'Cedar Hollow Farms' });
    }
  });
});
