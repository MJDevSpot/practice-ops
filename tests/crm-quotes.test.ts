import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { addDealContact, addDealLine, addQuoteLine, createQuote, dealRelated, setQuoteStatus } from '../src/crm/quotes';
import { grantPermission } from '../src/domain/access';
import type { Ctx } from '../src/platform/context';
import { create, remove } from '../src/platform/records';
import { world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let seq = 0;
beforeAll(async () => { w = await world(); });

async function userWith(name: string, perms: string[]): Promise<Ctx> {
  const email = `${name.toLowerCase()}@example.test`;
  const u = await create(w.owner, 'User', { FirstName: name, Email: email, UserType: 'Employee' });
  for (const permission of perms) await grantPermission(w.owner, { user: u.Id as string, permission });
  return w.as(email);
}
async function newDeal(ctx: Ctx, name = `Deal ${++seq}`): Promise<string> {
  const [r] = await rows<{ pid: string; sid: string }>(w.handle.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p join "pipeline_stage" s on s."pipeline_id" = p."id" where p."is_default" and s."name" = 'Qualification'`);
  const acct = await create(w.owner, 'Account', { Name: `Acct for ${name} ${seq}` });
  return (await create(ctx, 'Deal', { Name: name, AccountId: acct.Id, PipelineId: r!.pid, StageId: r!.sid, CloseDate: '2026-12-31' })).Id as string;
}
const product = (extra: Record<string, unknown> = {}) =>
  create(w.owner, 'Product', { Name: `Product ${++seq}`, Code: `P${seq}`, Unit: 'Hour', DefaultUnitPrice: 15000, RevenueSchedule: 'As delivered', ...extra });

describe('deal lines and products', () => {
  it('a product fills name, unit, price and schedule; the caller can override', async () => {
    const deal = await newDeal(w.owner);
    const p = await product({ Name: 'Pool design' });
    const line = await addDealLine(w.owner, { deal, product: p.Id as string, quantity: 250 });
    expect(line).toMatchObject({ Name: 'Pool design', Unit: 'Hour', UnitPrice: 15000, RevenueSchedule: 'As delivered', ProductId: p.Id, LineNumber: 1, TotalPrice: 37500 });
    const over = await addDealLine(w.owner, { deal, product: 'Pool design', quantity: 100, unitPrice: 20000, unit: 'Day', name: 'Custom' });
    expect(over).toMatchObject({ Name: 'Custom', Unit: 'Day', UnitPrice: 20000, TotalPrice: 20000, LineNumber: 2 });
  });

  it('TotalPrice matches ContractLineItem rounding (quantity in hundredths)', async () => {
    const deal = await newDeal(w.owner);
    const l = await addDealLine(w.owner, { deal, name: 'Odd', unit: 'Each', quantity: 333, unitPrice: 101 });
    expect(l.TotalPrice).toBe(Math.round((333 * 101) / 100));
  });

  it('refuses a unit outside the ContractLineItem picklist, listing the allowed ones', async () => {
    const deal = await newDeal(w.owner);
    const err = await addDealLine(w.owner, { deal, name: 'Bad', unit: 'Parsec', quantity: 100, unitPrice: 100 }).catch((e) => e);
    expect(err.code).toBe('VALIDATION');
    expect(String(err.message) + String(err.hint) + JSON.stringify(err.details)).toContain('Fixed');
  });

  it('refuses an inactive product and a line with no name and no product', async () => {
    const deal = await newDeal(w.owner);
    const p = await product({ IsActive: false });
    expect(await code(addDealLine(w.owner, { deal, product: p.Id as string, quantity: 100 }))).toBe('VALIDATION');
    expect(await code(addDealLine(w.owner, { deal, unit: 'Each', quantity: 100, unitPrice: 5 }))).toBe('VALIDATION');
  });

  it('numbers lines sequentially per parent', async () => {
    const d1 = await newDeal(w.owner);
    const d2 = await newDeal(w.owner);
    const a = await addDealLine(w.owner, { deal: d1, name: 'a', unit: 'Each', quantity: 100, unitPrice: 1 });
    const b = await addDealLine(w.owner, { deal: d1, name: 'b', unit: 'Each', quantity: 100, unitPrice: 1 });
    const c = await addDealLine(w.owner, { deal: d2, name: 'c', unit: 'Each', quantity: 100, unitPrice: 1 });
    expect([a.LineNumber, b.LineNumber, c.LineNumber]).toEqual([1, 2, 1]);
  });
});

describe('quotes', () => {
  it('defaults the name, copies deal lines, and totals the lines on every change', async () => {
    const deal = await newDeal(w.owner, 'Harbor Pools');
    await addDealLine(w.owner, { deal, name: 'Setup', unit: 'Fixed', quantity: 100, unitPrice: 50000 });
    await addDealLine(w.owner, { deal, name: 'Hours', unit: 'Hour', quantity: 250, unitPrice: 12000 });
    const q = await createQuote(w.owner, { deal, fromDealLines: true, expiresOn: '2026-12-15' });
    expect(q).toMatchObject({ Name: 'Quote for Harbor Pools', Status: 'Draft', TotalAmount: 80000, ExpiresOn: '2026-12-15' });
    expect(String(q.QuoteNumber)).toMatch(/^Q-\d{4}$/);
    const added = await addQuoteLine(w.owner, { quote: q.Id as string, name: 'Extra', unit: 'Each', quantity: 200, unitPrice: 1000 });
    expect(added).toMatchObject({ LineNumber: 3, TotalPrice: 2000 });
    const rel = await dealRelated(w.owner, deal);
    expect(rel.quotes[0]!.TotalAmount).toBe(82000);
    expect(rel.quotes[0]!.lines.map((l) => l.LineNumber)).toEqual([1, 2, 3]);
    expect(rel.lines).toHaveLength(2);
  });

  it('a quote without fromDealLines starts empty with a zero total', async () => {
    const q = await createQuote(w.owner, { deal: await newDeal(w.owner) });
    expect(q.TotalAmount).toBe(0);
  });

  it('lines are locked once the quote is Sent', async () => {
    const q = await createQuote(w.owner, { deal: await newDeal(w.owner) });
    await addQuoteLine(w.owner, { quote: q.Id as string, name: 'a', unit: 'Each', quantity: 100, unitPrice: 100 });
    expect((await setQuoteStatus(w.owner, { quote: q.Id as string, status: 'Sent' })).Status).toBe('Sent');
    expect(await code(addQuoteLine(w.owner, { quote: q.Id as string, name: 'b', unit: 'Each', quantity: 100, unitPrice: 100 }))).toBe('VALIDATION');
  });

  it('status moves follow Draft, Sent, then Accepted, Declined or Expired', async () => {
    const q = await createQuote(w.owner, { deal: await newDeal(w.owner) });
    expect(await code(setQuoteStatus(w.owner, { quote: q.Id as string, status: 'Declined' }))).toBe('VALIDATION');
    await setQuoteStatus(w.owner, { quote: q.Id as string, status: 'Sent' });
    expect((await setQuoteStatus(w.owner, { quote: q.Id as string, status: 'Declined' })).Status).toBe('Declined');
    expect(await code(setQuoteStatus(w.owner, { quote: q.Id as string, status: 'Accepted' }))).toBe('VALIDATION');
  });

  it('accepting sets AcceptedDate (also straight from Draft); a second Accepted quote on the deal is refused', async () => {
    const deal = await newDeal(w.owner);
    const a = await createQuote(w.owner, { deal });
    const b = await createQuote(w.owner, { deal });
    expect(await setQuoteStatus(w.owner, { quote: a.Id as string, status: 'Accepted' })).toMatchObject({ Status: 'Accepted', AcceptedDate: '2026-11-12' });
    await setQuoteStatus(w.owner, { quote: b.Id as string, status: 'Sent' });
    expect(await code(setQuoteStatus(w.owner, { quote: b.Id as string, status: 'Accepted' }))).toBe('VALIDATION');
    const other = await createQuote(w.owner, { deal: await newDeal(w.owner) });
    expect((await setQuoteStatus(w.owner, { quote: other.Id as string, status: 'Accepted' })).Status).toBe('Accepted');
  });
});

describe('deal contacts', () => {
  it('adds a contact with a role once; a repeat updates the role and adds no row', async () => {
    const deal = await newDeal(w.owner);
    const c = await create(w.owner, 'Contact', { LastName: `Buyer${++seq}` });
    const first = await addDealContact(w.owner, { deal, contact: c.Id as string, role: 'Champion' });
    const again = await addDealContact(w.owner, { deal, contact: c.Id as string, role: 'Billing' });
    expect(again.Id).toBe(first.Id);
    const rel = await dealRelated(w.owner, deal);
    expect(rel.contacts).toHaveLength(1);
    expect(rel.contacts[0]).toMatchObject({ ContactId: c.Id, Role: 'Billing' });
    expect(await code(addDealContact(w.owner, { deal, contact: c.Id as string, role: 'Nonsense' }))).toBe('VALIDATION');
  });
});

describe('scope and revenue visibility', () => {
  it("another seller's deal is NOT_FOUND on every entry point", async () => {
    const alice = await userWith('Alice', ['crm.view', 'crm.manageDeals', 'money.viewRevenue']);
    const bob = await userWith('Bob', ['crm.view', 'crm.manageDeals', 'money.viewRevenue']);
    const deal = await newDeal(alice);
    const q = await createQuote(alice, { deal });
    const c = await create(w.owner, 'Contact', { LastName: `Peer${++seq}` });
    expect(await code(dealRelated(bob, deal))).toBe('NOT_FOUND');
    expect(await code(createQuote(bob, { deal }))).toBe('NOT_FOUND');
    expect(await code(addDealLine(bob, { deal, name: 'x', unit: 'Each', quantity: 100, unitPrice: 1 }))).toBe('NOT_FOUND');
    expect(await code(addDealContact(bob, { deal, contact: c.Id as string }))).toBe('NOT_FOUND');
    expect(await code(addQuoteLine(bob, { quote: q.Id as string, name: 'x', unit: 'Each', quantity: 100, unitPrice: 1 }))).toBe('NOT_FOUND');
    expect(await code(setQuoteStatus(bob, { quote: q.Id as string, status: 'Sent' }))).toBe('NOT_FOUND');
    expect((await dealRelated(alice, deal)).quotes).toHaveLength(1);
  });

  it('amounts are hidden, and cannot be set, without money.viewRevenue', async () => {
    const sam = await userWith('Sam', ['crm.view', 'crm.manageDeals']);
    const deal = await newDeal(sam);
    await addDealLine(w.owner, { deal, name: 'Priced', unit: 'Each', quantity: 100, unitPrice: 777 });
    const q = await createQuote(w.owner, { deal, fromDealLines: true });
    const rel = await dealRelated(sam, deal);
    expect(rel.lines).toHaveLength(1);
    expect(rel.lines[0]).toMatchObject({ Name: 'Priced' });
    for (const k of ['UnitPrice', 'TotalPrice']) {
      expect(rel.lines[0]).not.toHaveProperty(k);
      expect(rel.quotes[0]!.lines[0]).not.toHaveProperty(k);
    }
    expect(rel.quotes[0]).not.toHaveProperty('TotalAmount');
    expect(rel.quotes[0]!.Id).toBe(q.Id);
    expect(await code(addDealLine(sam, { deal, name: 'Mine', unit: 'Each', quantity: 100, unitPrice: 5 }))).toBe('PERMISSION_DENIED');
    const p = await product();
    expect(await code(addDealLine(sam, { deal, product: p.Id as string, quantity: 100 }))).toBe('PERMISSION_DENIED');
    expect(await code(addQuoteLine(sam, { quote: q.Id as string, product: p.Id as string, quantity: 100 }))).toBe('PERMISSION_DENIED');
  });
});

describe('referenced records must be readable by the caller', () => {
  it('a deleted contact or product is NOT_FOUND', async () => {
    const deal = await newDeal(w.owner);
    const q = await createQuote(w.owner, { deal });
    const c = await create(w.owner, 'Contact', { LastName: `Gone${++seq}` });
    const p = await product();
    await remove(w.owner, 'Contact', c.Id as string);
    await remove(w.owner, 'Product', p.Id as string);
    expect(await code(addDealContact(w.owner, { deal, contact: c.Id as string }))).toBe('NOT_FOUND');
    expect(await code(addDealLine(w.owner, { deal, product: p.Id as string, quantity: 100 }))).toBe('NOT_FOUND');
    expect(await code(addQuoteLine(w.owner, { quote: q.Id as string, product: p.Id as string, quantity: 100 }))).toBe('NOT_FOUND');
  });
});
