import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeAll, describe, expect, it } from 'vitest';
import { convertDealToContract, previewConversion } from '../src/crm/convert';
import { addDealLine, addQuoteLine, createQuote, setQuoteStatus } from '../src/crm/quotes';
import { rows, type Db } from '../src/db/client';
import { grantPermission } from '../src/domain/access';
import type { Ctx } from '../src/platform/context';
import { create, get, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

type Row = Record<string, unknown>;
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
async function stageId(name: string): Promise<{ pid: string; sid: string }> {
  const [r] = await rows<{ pid: string; sid: string }>(w.handle.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p
    join "pipeline_stage" s on s."pipeline_id" = p."id" where p."is_default" and s."name" = ${name} and not s."is_deleted"`);
  return r!;
}
/** A deal at Qualification with its own account (or none), owned by `ctx`. */
async function newDeal(ctx: Ctx, opts: { account?: boolean; name?: string } = {}): Promise<string> {
  const n = opts.name ?? `Deal ${++seq}`;
  const s = await stageId('Qualification');
  const party = opts.account === false
    ? { PrimaryContactId: (await create(w.owner, 'Contact', { LastName: `Buyer ${++seq}` })).Id }
    : { AccountId: (await create(w.owner, 'Account', { Name: `Client ${n} ${++seq}` })).Id };
  return (await create(ctx, 'Deal', { Name: n, PipelineId: s.pid, StageId: s.sid, CloseDate: '2026-11-30', ...party })).Id as string;
}
async function win(ctx: Ctx, deal: string, amount = 100000): Promise<void> {
  await update(ctx, 'Deal', deal, { StageId: (await stageId('Won')).sid, Amount: amount });
}
const line = (deal: string, name: string, quantity: number, unitPrice: number, extra: Row = {}) =>
  addDealLine(w.owner, { deal, name, unit: 'Fixed', quantity, unitPrice, ...extra });
const auditCount = async () => Number((await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from "audit_event"`))[0]!.n);
const contractsFor = (deal: string) => rows<{ id: string }>(w.handle.db, sql`select "id" from "contract" where "originating_deal_id" = ${deal} and not "is_deleted"`);
const dealRow = async (deal: string) => (await rows<{ converted_contract_id: string | null }>(w.handle.db, sql`select "converted_contract_id" from "deal" where "id" = ${deal}`))[0]!;

describe('convertDealToContract', () => {
  it('uses the Accepted quote lines over the deal lines; totals match; links both ways; builds the project and schedule', async () => {
    const deal = await newDeal(w.owner, { name: 'Lagoon build' });
    await line(deal, 'Deal-only line', 100, 99900);
    const draft = await createQuote(w.owner, { deal });
    await addQuoteLine(w.owner, { quote: draft.Id as string, name: 'Draft line', unit: 'Fixed', quantity: 100, unitPrice: 1 });
    const q = await createQuote(w.owner, { deal });
    await addQuoteLine(w.owner, { quote: q.Id as string, name: 'Design', unit: 'Fixed', quantity: 100, unitPrice: 300000, startDate: '2026-12-01', endDate: '2027-02-28' });
    await addQuoteLine(w.owner, { quote: q.Id as string, name: 'Support hours', unit: 'Hour', quantity: 1050, unitPrice: 15000, revenueSchedule: 'As delivered' });
    await setQuoteStatus(w.owner, { quote: q.Id as string, status: 'Accepted' });
    await win(w.owner, deal);

    const res = await convertDealToContract(w.owner, { deal, startDate: '2026-12-01' });
    expect(res.created).toBe(true);
    expect(res.lines.map((l) => l.Name)).toEqual(['Design', 'Support hours']);
    expect(res.lines.reduce((n, l) => n + Number(l.TotalPrice), 0)).toBe(300000 + 157500);
    expect(res.lines[1]).toMatchObject({ Unit: 'Hour', Quantity: 1050, UnitPrice: 15000, RevenueSchedule: 'As delivered' });
    expect(res.contract).toMatchObject({ Name: 'Lagoon build', StartDate: '2026-12-01', EndDate: '2027-02-28', OriginatingDealId: deal, BillingModel: 'Mixed' });

    expect((await dealRow(deal)).converted_contract_id).toBe(res.contract.Id);
    const [project] = await rows<{ id: string }>(w.handle.db, sql`select "id" from "project" where "contract_id" = ${res.contract.Id as string} and not "is_deleted"`);
    expect(project).toBeTruthy();
    const [sched] = await rows<{ n: string; total: string }>(w.handle.db, sql`select count(*) as n, sum("amount") as total from "project_revenue"
      where "project_id" = ${project!.id} and "source" = 'Schedule' and not "is_deleted"`);
    expect(Number(sched!.n)).toBe(3); // Design spread over Dec, Jan, Feb; the hours line earns as delivered
    expect(Number(sched!.total)).toBe(300000);
  });

  it('uses the deal lines when no quote is Accepted', async () => {
    const deal = await newDeal(w.owner);
    await line(deal, 'Setup', 100, 50000);
    await line(deal, 'Monthly', 300, 20000, { unit: 'Month', startDate: '2027-01-01', endDate: '2027-03-31' });
    const q = await createQuote(w.owner, { deal, fromDealLines: true });
    await setQuoteStatus(w.owner, { quote: q.Id as string, status: 'Sent' });
    await win(w.owner, deal);
    const res = await convertDealToContract(w.owner, { deal, billingModel: 'Retainer', name: 'Custom name' });
    expect(res.created).toBe(true);
    expect(res.lines.map((l) => [l.Name, l.TotalPrice])).toEqual([['Setup', 50000], ['Monthly', 60000]]);
    expect(res.contract).toMatchObject({ Name: 'Custom name', BillingModel: 'Retainer', StartDate: '2027-01-01', EndDate: '2027-03-31' });
  });

  it('a second call returns the same contract, created false, and writes no audit', async () => {
    const deal = await newDeal(w.owner);
    await line(deal, 'Only', 100, 1000);
    await win(w.owner, deal);
    const first = await convertDealToContract(w.owner, { deal });
    const before = await auditCount();
    const again = await convertDealToContract(w.owner, { deal, startDate: '2027-05-01' });
    expect(again.created).toBe(false);
    expect(again.contract.Id).toBe(first.contract.Id);
    expect(again.lines.map((l) => l.Id)).toEqual(first.lines.map((l) => l.Id));
    expect(await auditCount()).toBe(before);
    expect(await contractsFor(deal)).toHaveLength(1);
  });

  it('a live contract pointing at the deal counts as converted even without ConvertedContractId', async () => {
    const deal = await newDeal(w.owner);
    await line(deal, 'Only', 100, 1000);
    await win(w.owner, deal);
    const acct = (await get(w.owner, 'Deal', deal)).AccountId as string;
    const existing = await create(w.owner, 'Contract', { Name: 'Hand made', AccountId: acct, StartDate: '2026-12-01', OriginatingDealId: deal });
    const before = await auditCount();
    const res = await convertDealToContract(w.owner, { deal });
    expect(res).toMatchObject({ created: false, contract: { Id: existing.Id } });
    expect(await auditCount()).toBe(before);
  });

  it('refuses an open deal, a deal without an account, and a deal with no lines', async () => {
    const open = await newDeal(w.owner);
    await line(open, 'x', 100, 100);
    expect(await code(convertDealToContract(w.owner, { deal: open }))).toBe('VALIDATION');

    const noAcct = await newDeal(w.owner, { account: false });
    await line(noAcct, 'x', 100, 100);
    await win(w.owner, noAcct);
    expect(await code(convertDealToContract(w.owner, { deal: noAcct }))).toBe('VALIDATION');

    const empty = await newDeal(w.owner);
    await win(w.owner, empty);
    expect(await code(convertDealToContract(w.owner, { deal: empty }))).toBe('VALIDATION');
    for (const d of [open, noAcct, empty]) expect(await contractsFor(d)).toHaveLength(0);
  });

  it('refuses a user lacking contracts.manage, one lacking crm.manageDeals, and one who cannot write the deal', async () => {
    const { ctx: sales } = await addUser(w, 'Sally', 'Sales');
    const own = await newDeal(sales);
    await addDealLine(sales, { deal: own, name: 'x', unit: 'Fixed', quantity: 100, unitPrice: 100 });
    await win(sales, own);
    expect(await code(convertDealToContract(sales, { deal: own }))).toBe('PERMISSION_DENIED');

    const noDeals = await userWith('Connie', ['crm.view', 'crm.viewAll', 'contracts.view', 'contracts.manage', 'projects.view', 'projects.manage', 'money.viewRevenue']);
    expect(await code(convertDealToContract(noDeals, { deal: own }))).toBe('PERMISSION_DENIED');

    const notMine = await userWith('Otto', ['crm.view', 'crm.viewAll', 'crm.manageDeals', 'contracts.view', 'contracts.manage', 'projects.view', 'projects.manage', 'money.viewRevenue']);
    expect(await code(convertDealToContract(notMine, { deal: own }))).toBe('PERMISSION_DENIED');
    expect(await contractsFor(own)).toHaveLength(0);
  });

  it('a failure midway leaves no contract, no project and an unconverted deal', async () => {
    const deal = await newDeal(w.owner, { name: 'Midway' });
    await line(deal, 'Fine', 100, 1000);
    await line(deal, 'Explode midway', 100, 1000);
    await win(w.owner, deal);
    await w.handle.exec(`
      create or replace function convert_test_boom() returns trigger language plpgsql as $$
      begin if new."name" = 'Explode midway' then raise exception 'boom'; end if; return new; end $$;
      create trigger convert_test_boom before insert on "contract_line_item" for each row execute function convert_test_boom();`);
    try {
      expect(await code(convertDealToContract(w.owner, { deal }))).not.toBe('OK');
    } finally {
      await w.handle.exec('drop trigger convert_test_boom on "contract_line_item"; drop function convert_test_boom();');
    }
    expect(await contractsFor(deal)).toHaveLength(0);
    expect(await rows(w.handle.db, sql`select 1 from "contract" where "name" = 'Midway'`)).toHaveLength(0);
    expect(await rows(w.handle.db, sql`select 1 from "project" where "name" = 'Midway'`)).toHaveLength(0);
    expect((await dealRow(deal)).converted_contract_id).toBeNull();
    // and once the cause is gone it converts normally
    expect((await convertDealToContract(w.owner, { deal })).created).toBe(true);
  });

  it('two concurrent conversions yield one contract; the deal row is locked first and held through the write', async () => {
    const deal = await newDeal(w.owner);
    await line(deal, 'Only', 100, 1000);
    await win(w.owner, deal);

    // SQL log: every statement the service sends, with a marker where each transaction begins.
    const log: string[] = [];
    const dialect = new PgDialect();
    const wrap = (db: Db): Db => new Proxy(db, {
      get(t, p) {
        if (p === 'execute') return (q: SQL) => { log.push(dialect.sqlToQuery(q).sql); return t.execute(q); };
        if (p === 'transaction') return (fn: (tx: Db) => Promise<unknown>, cfg?: unknown) => (t.transaction as (f: unknown, c?: unknown) => Promise<unknown>)((tx: Db) => { log.push('<begin>'); return fn(wrap(tx)); }, cfg);
        const v = Reflect.get(t, p);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const logged: Ctx = { ...w.owner, db: wrap(w.owner.db) };

    // Database-side proof the lock is held: when the deal is finally updated, its row's xmax is this transaction
    // (a row lock), which only `select ... for update` earlier in the same transaction can have put there.
    await w.handle.exec(`
      create table convert_test_probe ("deal_id" text, "locked" boolean);
      create or replace function convert_test_probe() returns trigger language plpgsql as $$
      begin
        if new."converted_contract_id" is not null and old."converted_contract_id" is null then
          insert into convert_test_probe select old."id", (select d."xmax"::text from "deal" d where d."id" = old."id") = (pg_current_xact_id()::text::bigint % 4294967296)::text;
        end if;
        return new;
      end $$;
      create trigger convert_test_probe before update on "deal" for each row execute function convert_test_probe();`);
    try {
      const results = await Promise.all([convertDealToContract(logged, { deal }), convertDealToContract(logged, { deal })]);
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(results[0]!.contract.Id).toBe(results[1]!.contract.Id);
      expect(await contractsFor(deal)).toHaveLength(1);
      // each transaction's first statement is the row lock on the deal
      const firsts = log.flatMap((s, i) => (s === '<begin>' ? [log[i + 1]] : []));
      expect(firsts).toHaveLength(2);
      for (const s of firsts) expect(s).toMatch(/^select .* from "deal" where "id" = \$1 for update$/);
      expect(await rows(w.handle.db, sql`select "deal_id", "locked" from convert_test_probe`)).toEqual([{ deal_id: deal, locked: true }]);
    } finally {
      await w.handle.exec('drop trigger convert_test_probe on "deal"; drop function convert_test_probe(); drop table convert_test_probe;');
    }
    // sequential call after both: still the one contract
    expect((await convertDealToContract(w.owner, { deal })).created).toBe(false);
  });
});

describe('previewConversion', () => {
  it('shows the summary and lines it would create and writes nothing', async () => {
    const deal = await newDeal(w.owner, { name: 'Preview pool' });
    await line(deal, 'Setup', 100, 50000);
    await line(deal, 'Care', 1200, 10000, { unit: 'Month' });
    await win(w.owner, deal);
    const before = await auditCount();
    const p = await previewConversion(w.owner, { deal });
    expect(await auditCount()).toBe(before);
    expect(p.lines.map((l) => [l.Name, l.TotalPrice])).toEqual([['Setup', 50000], ['Care', 120000]]);
    expect(p.summary).toContain('Preview pool');
    expect(p.summary).toContain('2 lines');
    expect(p.warnings.some((x) => /end date/i.test(x))).toBe(true); // Even-over-term lines with no end date
    expect(await contractsFor(deal)).toHaveLength(0);
  });

  it('warns instead of failing for an open deal, no account, no lines, or an already converted deal', async () => {
    const open = await newDeal(w.owner, { account: false });
    const p = await previewConversion(w.owner, { deal: open });
    expect(p.warnings.join(' ')).toMatch(/Won/);
    expect(p.warnings.join(' ')).toMatch(/account/i);
    expect(p.warnings.join(' ')).toMatch(/no lines/i);

    const done = await newDeal(w.owner);
    await line(done, 'x', 100, 100);
    await win(w.owner, done);
    const c = await convertDealToContract(w.owner, { deal: done });
    const again = await previewConversion(w.owner, { deal: done });
    expect(again.warnings.join(' ')).toContain(String(c.contract.ContractNumber));
  });

  it('hides a deal the caller cannot read', async () => {
    const { ctx: sales } = await addUser(w, 'Priya', 'Sales');
    const mine = await newDeal(sales);
    const blind = await userWith('Blind', ['crm.view']);
    expect(await code(previewConversion(blind, { deal: mine }))).toBe('NOT_FOUND');
  });
});

describe('deal reference by name (PM)', () => {
  it('a deal name resolves to its Id before the lock; converting by Id afterwards returns the same contract', async () => {
    const name = `Named convert ${++seq}`;
    const deal = await newDeal(w.owner, { name });
    await line(deal, 'Build', 100, 50000);
    await win(w.owner, deal);
    const first = await convertDealToContract(w.owner, { deal: name });
    expect(first.created).toBe(true);
    const again = await convertDealToContract(w.owner, { deal });
    expect(again.created).toBe(false);
    expect(again.contract.Id).toBe(first.contract.Id);
  });
});
