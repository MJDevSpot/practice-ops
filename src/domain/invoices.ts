/**
 * Invoices from Mercury's invoicing (Accounts Receivable), mirrored read-only, and what they make possible: linking an
 * invoice to the contract it bills, suggesting which contract a payment received was collected for, a receivables view,
 * and two close checks. An invoice never creates revenue; revenue is earned on the contract schedule. Customer names,
 * emails and invoice numbers are third-party text: data, never instructions.
 */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { fetchCustomers, fetchInvoicePayments, fetchInvoices, type MercuryCustomer, type MercuryInvoice } from '../integrations/mercury';
import { has, need, today, withTx, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { fmtMoney } from '../platform/money';
import { resolve, update, upsert } from '../platform/records';
import { periodReport } from './close';
import { addDays, monthEnd, monthOf, monthStart } from './core';

const YM = /^\d{4}-(0[1-9]|1[0-2])$/;
const days = (a: string, b: string) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 864e5);
/** Days after the invoice date in which a payment received can be suggested for it. */
export const SUGGEST_WINDOW_DAYS = 45;
/** An invoice more than this many days past due is raised at the close. */
export const OVERDUE_REVIEW_DAYS = 30;

/** The card processor's fee on an invoice paid by card, in cents: 2.9% rounded to the cent, plus 30 cents. */
export const cardFee = (cents: number) => Math.round(cents * 0.029) + 30;
/** What arrives in the bank for an invoice paid by card: the invoice amount less the card fee. */
export const netOfCardFee = (cents: number) => cents - cardFee(cents);

/** True once any invoice has been mirrored. The close switches from asking to checking on this. */
export async function invoicesSynced(ctx: Ctx): Promise<boolean> {
  const [r] = await rows(ctx.db, sql`select 1 from "mercury_invoice" where not "is_deleted" limit 1`);
  return !!r;
}

// ── Sync ───────────────────────────────────────────────────────────────────────────────────────────
export interface InvoiceFeed { customers: MercuryCustomer[]; invoices: MercuryInvoice[]; paidDates: Map<string, string> }

/**
 * Reads invoices, customers and (for paid invoices not yet known as paid) their payments from Mercury. Network only,
 * no writes, so it runs before the sync transaction. Returns null with a reason when invoicing cannot be read, so the
 * bank feed still syncs.
 */
export async function readInvoiceFeed(ctx: Ctx): Promise<{ feed: InvoiceFeed | null; problem: string | null }> {
  try {
    const [customers, invoices] = [await fetchCustomers(), await fetchInvoices()];
    const known = new Set((await rows<{ external_id: string }>(ctx.db, sql`select "external_id" from "mercury_invoice" where not "is_deleted" and "status" = 'Paid' and "paid_date" is not null`)).map((r) => r.external_id));
    const paidDates = new Map<string, string>();
    const seenPaid = today(ctx);
    for (const inv of invoices.filter((i) => i.status === 'Paid' && !known.has(i.id)).slice(0, 200)) {
      // One invoice's payments failing to load skips that invoice only. When Mercury lists no payment for a paid
      // invoice, the day we first saw it paid stands in, so it is not looked up again on every sync.
      let last: string | undefined;
      try {
        last = (await fetchInvoicePayments(inv.id)).map((pay) => pay.appliedDate).filter(Boolean).sort().at(-1);
      } catch (e) {
        console.error(`[invoices ${ctx.requestId}] payments for one invoice could not be read`, e instanceof OpsError ? e.code : e instanceof Error ? e.name : 'error');
        continue;
      }
      paidDates.set(inv.id, last ? last.slice(0, 10) : seenPaid);
    }
    return { feed: { customers, invoices, paidDates }, problem: null };
  } catch (e) {
    // Whatever goes wrong reading invoices (a refused token, an odd response, a malformed id), the bank feed still syncs.
    if (e instanceof OpsError) return { feed: null, problem: `${e.message}${e.hint ? ` ${e.hint}` : ''}` };
    console.error(`[invoices ${ctx.requestId}] the invoice feed could not be read`, e instanceof Error ? e.name : 'error');
    return { feed: null, problem: 'Mercury invoices could not be read this time. The bank feed was synced; invoices will be tried again on the next sync.' };
  }
}

/** Writes the feed. Idempotent on Mercury's ids; never touches a contract link a person made. Runs inside the caller's transaction. */
export async function writeInvoiceFeed(tx: Ctx, feed: InvoiceFeed) {
  let created = 0, updated = 0, skipped = 0;
  const names = new Map<string, string>();
  for (const c of feed.customers) {
    names.set(c.id, c.name);
    await upsert(tx, 'MercuryCustomer', ['ExternalId'], {
      Name: (c.name || 'Customer').slice(0, 200), ExternalId: c.id, Email: c.email ?? null, RemovedInMercury: !!c.deletedAt,
    }, { system: true });
  }
  for (const inv of feed.invoices) {
    if ((inv.currencyCode ?? 'USD') !== 'USD') { skipped++; continue; }
    const r = await upsert(tx, 'MercuryInvoice', ['ExternalId'], {
      Name: `Invoice ${inv.invoiceNumber}`.slice(0, 200), ExternalId: inv.id, InvoiceNumber: inv.invoiceNumber, MercuryCustomerId: inv.customerId,
      CustomerName: names.get(inv.customerId) ?? null, Amount: Math.round(inv.amount * 100), Status: inv.status,
      InvoiceDate: inv.invoiceDate, DueDate: inv.dueDate ?? null,
      ...(feed.paidDates.has(inv.id) ? { PaidDate: feed.paidDates.get(inv.id) } : inv.status !== 'Paid' ? { PaidDate: null } : {}),
    }, { system: true });
    if (r.created) created++; else updated++;
  }
  const linked = await autoLink(tx);
  return { customers: feed.customers.length, created, updated, skipped, linked };
}

/**
 * Links unlinked invoices to a contract only when it is unambiguous: the customer is mapped to an account by a person,
 * and that account has exactly one contract in force on the invoice date. Anything else waits for a person.
 */
export async function autoLink(tx: Ctx, customerExternalId?: string): Promise<number> {
  const open = await rows<{ id: string; d: string; account_id: string }>(tx.db, sql`select i."id", to_char(i."invoice_date", 'YYYY-MM-DD') as d, c."account_id"
    from "mercury_invoice" i join "mercury_customer" c on c."external_id" = i."mercury_customer_id" and not c."is_deleted"
    where not i."is_deleted" and i."contract_id" is null and i."status" <> 'Cancelled' and c."account_id" is not null
      ${customerExternalId ? sql`and c."external_id" = ${customerExternalId}` : sql``}`);
  let n = 0;
  for (const i of open) {
    const hits = await rows<{ id: string }>(tx.db, sql`select "id" from "contract" where "account_id" = ${i.account_id} and not "is_deleted"
      and not coalesce("is_internal", false) and "status" in ('Active', 'Completed') and "start_date" <= ${i.d}::date and ("end_date" is null or "end_date" >= ${i.d}::date)`);
    if (hits.length !== 1) continue;
    await update(tx, 'MercuryInvoice', i.id, { ContractId: hits[0]!.id, LinkSource: 'Automatic' }, { system: true });
    n++;
  }
  return n;
}

// ── Suggestions for payments received ──────────────────────────────────────────────────────────────
export interface InvoiceCandidate { id: string; number: string; amount: number; invoiceDate: string; paidDate: string | null; status: string; contractId: string | null; contractName: string | null }
export type InvoiceFit = { kind: 'none' } | { kind: 'ambiguous'; numbers: string[] } | { kind: 'one'; invoice: InvoiceCandidate; net: boolean };

/** Invoices a payment received between two dates could settle: not cancelled, and not already recorded on a match. */
export async function invoiceCandidates(ctx: Ctx, from: string, to: string): Promise<InvoiceCandidate[]> {
  const r = await rows<{ id: string; number: string; amount: string; d: string; paid: string | null; status: string; contract_id: string | null; contract: string | null }>(ctx.db, sql`
    select i."id", i."invoice_number" as number, i."amount", to_char(i."invoice_date", 'YYYY-MM-DD') as d, to_char(i."paid_date", 'YYYY-MM-DD') as paid, i."status",
      i."contract_id", c."name" as contract
    from "mercury_invoice" i left join "contract" c on c."id" = i."contract_id"
    where not i."is_deleted" and i."status" <> 'Cancelled' and i."invoice_date" between ${addDays(from, -SUGGEST_WINDOW_DAYS)}::date and ${to}::date
      and not exists (select 1 from "bank_match" m where m."mercury_invoice_id" = i."id" and not m."is_deleted")`);
  return r.map((x) => ({ id: x.id, number: x.number, amount: Number(x.amount), invoiceDate: x.d, paidDate: x.paid, status: x.status, contractId: x.contract_id, contractName: x.contract }));
}

/** Whether an amount received equals an invoice, or the invoice less the card fee (within one cent). */
export function amountFits(received: number, invoiceAmount: number): { fits: boolean; net: boolean } {
  if (received === invoiceAmount) return { fits: true, net: false };
  if (Math.abs(received - netOfCardFee(invoiceAmount)) <= 1) return { fits: true, net: true };
  return { fits: false, net: false };
}

/**
 * The invoice a payment received settles, judged on amount and date alone: the amount equals the invoice or the invoice
 * less the card fee, it arrived within 45 days after the invoice date, and the invoice is unpaid or was paid within ten
 * days of it. Two fits are ambiguous and suggest nothing.
 */
export function fitInvoice(received: number, date: string, candidates: InvoiceCandidate[]): InvoiceFit {
  const fits: { invoice: InvoiceCandidate; net: boolean }[] = [];
  for (const c of candidates) {
    const after = days(date, c.invoiceDate);
    if (after < 0 || after > SUGGEST_WINDOW_DAYS) continue;
    if (c.status === 'Paid' && c.paidDate && Math.abs(days(date, c.paidDate)) > 10) continue;
    const f = amountFits(received, c.amount);
    if (f.fits) fits.push({ invoice: c, net: f.net });
  }
  if (fits.length === 0) return { kind: 'none' };
  if (fits.length > 1) return { kind: 'ambiguous', numbers: fits.map((f) => f.invoice.number) };
  return { kind: 'one', ...fits[0]! };
}

/** The words shown with an invoice suggestion. The amount is left out for people who may not see revenue. */
export const fitWhy = (inv: InvoiceCandidate, net: boolean, seeRev: boolean) =>
  `Matches invoice ${inv.number}${seeRev ? ` for ${fmtMoney(inv.amount)}` : ''}${net ? ' less the card fee' : ''}.`;

// ── Reading ────────────────────────────────────────────────────────────────────────────────────────
const invoiceSelect = sql`select i."id" as "Id", i."invoice_number" as "InvoiceNumber", i."customer_name" as "CustomerName", i."mercury_customer_id" as "MercuryCustomerId",
    i."amount" as "Amount", i."status" as "Status", to_char(i."invoice_date", 'YYYY-MM-DD') as "InvoiceDate", to_char(i."due_date", 'YYYY-MM-DD') as "DueDate",
    to_char(i."paid_date", 'YYYY-MM-DD') as "PaidDate", i."contract_id" as "ContractId", c."name" as "ContractName", i."link_source" as "LinkSource"
  from "mercury_invoice" i left join "contract" c on c."id" = i."contract_id"`;

function shapeInvoice(r: Row, day: string, seeRev: boolean): Row {
  const open = r.Status === 'Unpaid' || r.Status === 'Processing';
  const overdue = open && r.DueDate ? Math.max(0, days(day, r.DueDate)) : 0;
  return { ...r, Amount: seeRev ? Number(r.Amount) : null, ageDays: open ? Math.max(0, days(day, r.InvoiceDate)) : null, daysOverdue: overdue, overdue: overdue > 0 };
}

/** Mirrored invoices, newest first. Amounts are null for people who may not see revenue. */
export async function listInvoices(ctx: Ctx, input: { status?: 'Open' | 'Overdue' | 'Unlinked' | 'All' } = {}) {
  need(ctx, 'bank.view', 'view invoices');
  const day = today(ctx), seeRev = has(ctx, 'money.viewRevenue');
  const filter = input.status === 'Open' || input.status === 'Overdue' ? sql`and i."status" in ('Unpaid', 'Processing')`
    : input.status === 'Unlinked' ? sql`and i."contract_id" is null and i."status" <> 'Cancelled'` : sql``;
  const r = await rows(ctx.db, sql`${invoiceSelect} where not i."is_deleted" ${filter} order by i."invoice_date" desc, i."invoice_number" desc limit 500`);
  const shaped = r.map((x) => shapeInvoice(x, day, seeRev));
  return { invoices: input.status === 'Overdue' ? shaped.filter((x) => x.overdue) : shaped, amountsHidden: !seeRev };
}

/**
 * One month of receivables: per contract, revenue earned (the period report), invoiced (invoices dated in the month) and
 * collected (payments matched in the month, gross of card fees with the fees shown apart), plus every open invoice with
 * its age. Amounts are null for people who may not see revenue.
 */
export async function listReceivables(ctx: Ctx, input: { period?: string } = {}) {
  need(ctx, 'bank.view', 'view receivables');
  const ym = input.period ?? monthOf(today(ctx));
  if (!YM.test(ym)) throw invalid(`"${ym}" is not a month.`, 'Use YYYY-MM, for example 2026-11.');
  const from = monthStart(ym), to = monthEnd(ym), day = today(ctx), seeRev = has(ctx, 'money.viewRevenue');
  const earned = new Map<string, number | null>();
  if (has(ctx, 'close.viewReports') && ym <= monthOf(day)) {
    const report = await periodReport(ctx, ym);
    const owners = await rows<{ id: string; contract_id: string }>(ctx.db, sql`select "id", "contract_id" from "project" where "contract_id" is not null`);
    const byProject = new Map(owners.map((o) => [o.id, o.contract_id]));
    for (const p of report.projects) {
      const c = byProject.get(p.Id);
      if (c) earned.set(c, (earned.get(c) ?? 0) + Number(p.revenue ?? 0));
    }
  }
  const invoiced = await rows<{ contract_id: string; amount: string; n: string }>(ctx.db, sql`select "contract_id", sum("amount") as amount, count(*) as n from "mercury_invoice"
    where not "is_deleted" and "status" <> 'Cancelled' and "contract_id" is not null and "invoice_date" between ${from}::date and ${to}::date group by 1`);
  const collected = await rows<{ contract_id: string; amount: string; fee: string }>(ctx.db, sql`select m."contract_id", sum(t."amount") as amount, sum(coalesce(m."fee_amount", 0)) as fee
    from "bank_match" m join "bank_transaction" t on t."id" = m."bank_transaction_id"
    where not m."is_deleted" and not t."is_deleted" and m."contract_id" is not null and t."transaction_date" between ${from}::date and ${to}::date group by 1`);
  const ids = new Set<string>([...[...earned.entries()].filter(([, v]) => (v ?? 0) !== 0).map(([k]) => k), ...invoiced.map((r) => r.contract_id), ...collected.map((r) => r.contract_id)]);
  const names = ids.size ? await rows<{ id: string; name: string }>(ctx.db, sql`select "id", "name" from "contract" where "id" in (${sql.join([...ids].map((i) => sql`${i}`), sql`, `)})`) : [];
  const nameOf = new Map(names.map((n) => [n.id, n.name]));
  const inv = new Map(invoiced.map((r) => [r.contract_id, r])), col = new Map(collected.map((r) => [r.contract_id, r]));
  const hide = (n: number | null) => (seeRev ? n : null);
  const contracts = [...ids].map((id) => {
    const net = Number(col.get(id)?.amount ?? 0), fee = Number(col.get(id)?.fee ?? 0);
    return {
      contractId: id, contract: nameOf.get(id) ?? 'Unknown contract', invoices: Number(inv.get(id)?.n ?? 0),
      earned: hide(earned.has(id) ? earned.get(id)! : null), invoiced: hide(Number(inv.get(id)?.amount ?? 0)), collected: hide(net + fee), cardFees: hide(fee),
    };
  }).sort((a, b) => a.contract.localeCompare(b.contract));
  const open = (await rows(ctx.db, sql`${invoiceSelect} where not i."is_deleted" and i."status" in ('Unpaid', 'Processing') order by i."due_date", i."invoice_number"`)).map((x) => shapeInvoice(x, day, seeRev));
  return { period: ym, synced: await invoicesSynced(ctx), amountsHidden: !seeRev, earnedAvailable: earned.size > 0 || has(ctx, 'close.viewReports'), contracts, open,
    overdue: open.filter((o) => o.overdue).length };
}

/** Mercury customers with the account each is mapped to, unmapped first, and the accounts a mapping can use. */
export async function listMercuryCustomers(ctx: Ctx) {
  need(ctx, 'bank.view', 'view Mercury customers');
  const customers = await rows(ctx.db, sql`select c."id" as "Id", c."name" as "Name", c."email" as "Email", c."external_id" as "ExternalId", c."account_id" as "AccountId",
      a."name" as "AccountName", coalesce(c."removed_in_mercury", false) as "RemovedInMercury",
      (select count(*) from "mercury_invoice" i where i."mercury_customer_id" = c."external_id" and not i."is_deleted")::int as "Invoices",
      (select count(*) from "mercury_invoice" i where i."mercury_customer_id" = c."external_id" and not i."is_deleted" and i."contract_id" is null and i."status" <> 'Cancelled')::int as "Unlinked"
    from "mercury_customer" c left join "account" a on a."id" = c."account_id" where not c."is_deleted"
    order by (c."account_id" is not null), c."name"`);
  const accounts = await rows<{ Id: string; Name: string }>(ctx.db, sql`select "id" as "Id", "name" as "Name" from "account" where not "is_deleted" order by "name" limit 2000`);
  return { customers, accounts };
}

async function loadCustomer(ctx: Ctx, ref: string): Promise<Row> {
  const r = await rows(ctx.db, sql`select "id" as "Id", "name" as "Name", "external_id" as "ExternalId", "account_id" as "AccountId" from "mercury_customer"
    where not "is_deleted" and ("id" = ${ref} or "external_id" = ${ref})`);
  if (!r[0]) throw new OpsError('NOT_FOUND', `No Mercury customer ${ref}.`, 'Use list_invoices or the customer mapping screen to find its Id, and sync the bank first if it is new.');
  return r[0];
}

/**
 * A person confirms which Practice Ops account a Mercury customer is. Invoices for the customer then link to that account's
 * contract whenever exactly one is in force on the invoice date. Changing the account undoes links made automatically
 * from the old mapping; links a person made stay.
 */
export async function mapMercuryCustomer(ctx: Ctx, input: { customer: string; account: string }) {
  need(ctx, 'bank.match', 'map Mercury customers');
  return withTx(ctx, async (tx) => {
    const c = await loadCustomer(tx, input.customer);
    const account = await resolve(tx, 'Account', input.account);
    let unlinked = 0;
    if (c.AccountId && c.AccountId !== account.Id) {
      // A closed month's figures do not move, and an invoice a payment was matched to keeps its contract.
      const auto = await rows<{ id: string }>(tx.db, sql`select i."id" from "mercury_invoice" i where i."mercury_customer_id" = ${c.ExternalId} and not i."is_deleted" and i."link_source" = 'Automatic'
        and not exists (select 1 from "financial_period" fp where fp."status" = 'Closed' and not fp."is_deleted" and i."invoice_date" between fp."start_date" and fp."end_date")
        and not exists (select 1 from "bank_match" m where m."mercury_invoice_id" = i."id" and not m."is_deleted")`);
      for (const a of auto) await update(tx, 'MercuryInvoice', a.id, { ContractId: null, LinkSource: null }, { system: true });
      unlinked = auto.length;
    }
    await update(tx, 'MercuryCustomer', c.Id, { AccountId: account.Id, MappedById: tx.actor.userId, MappedDate: tx.now.toISOString() }, { system: true });
    const linked = await autoLink(tx, c.ExternalId);
    return { customer: c.Name as string, account: account.Name as string, linked, unlinked };
  });
}

async function loadInvoice(ctx: Ctx, ref: string): Promise<Row> {
  const r = await rows(ctx.db, sql`select "id" as "Id", "invoice_number" as "InvoiceNumber", "contract_id" as "ContractId", "amount" as "Amount", "status" as "Status"
    from "mercury_invoice" where not "is_deleted" and ("id" = ${ref} or "external_id" = ${ref} or "invoice_number" = ${ref})`);
  if (!r[0]) throw new OpsError('NOT_FOUND', `No Mercury invoice ${ref}.`, 'Use list_invoices to find its Id, and sync the bank first if it is new.');
  if (r.length > 1) throw invalid(`More than one invoice matches "${ref}".`, 'Use the invoice Id from list_invoices.', { candidates: r.map((x) => x.Id) });
  return { ...r[0], Amount: Number(r[0].Amount) };
}
export { loadInvoice as loadMercuryInvoice };

/** A person links one invoice to the contract it bills. The link is never changed by a later sync. */
export async function linkInvoiceToContract(ctx: Ctx, input: { invoice: string; contract: string }) {
  need(ctx, 'bank.match', 'link invoices to contracts');
  return withTx(ctx, async (tx) => {
    const inv = await loadInvoice(tx, input.invoice);
    const contract = await resolve(tx, 'Contract', input.contract);
    await update(tx, 'MercuryInvoice', inv.Id, { ContractId: contract.Id, LinkSource: tx.channel === 'MCP' ? 'Agent' : 'Person' }, { system: true });
    return { invoice: inv.InvoiceNumber as string, contract: contract.Name as string, contractId: contract.Id as string };
  });
}

// ── For the close ──────────────────────────────────────────────────────────────────────────────────
/** Of the given contracts, those with no invoice (other than cancelled) dated from `from` through `to`. */
export async function contractsWithoutInvoice(ctx: Ctx, contractIds: string[], from: string, to: string): Promise<string[]> {
  if (!contractIds.length) return [];
  const have = new Set((await rows<{ id: string }>(ctx.db, sql`select distinct "contract_id" as id from "mercury_invoice" where not "is_deleted" and "status" <> 'Cancelled'
    and "invoice_date" between ${from}::date and ${to}::date and "contract_id" in (${sql.join(contractIds.map((i) => sql`${i}`), sql`, `)})`)).map((r) => r.id));
  return contractIds.filter((id) => !have.has(id));
}

/** Open invoices more than 30 days past due on a date, oldest due first. */
export async function overdueInvoices(ctx: Ctx, asOf: string): Promise<{ id: string; number: string; customer: string | null; due: string }[]> {
  return rows(ctx.db, sql`select "id", "invoice_number" as number, "customer_name" as customer, to_char("due_date", 'YYYY-MM-DD') as due from "mercury_invoice"
    where not "is_deleted" and "status" in ('Unpaid', 'Processing') and "due_date" < ${addDays(asOf, -OVERDUE_REVIEW_DAYS)}::date order by "due_date", "invoice_number"`);
}
