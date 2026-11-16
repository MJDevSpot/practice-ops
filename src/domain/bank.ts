/**
 * The cash side of the books: a mirror of Mercury, and the matches that tie each transaction to a contract, a
 * project expense, or a named reason. Revenue is still earned on the contract schedule; a payment arriving never
 * creates revenue, it only shows that revenue was collected. Nothing here can move money.
 */
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { fetchAccounts, fetchCreditAccounts, fetchTransactions, mercuryConfigured, type MercuryTransaction } from '../integrations/mercury';
import { has, need, today, withTx, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { register, schedule } from '../platform/jobs';
import { BANK_REASONS, OBJECTS } from '../platform/objects';
import { create, loadRaw, remove, resolve, update, upsert } from '../platform/records';
import { addDays, monthEnd, monthOf, monthStart, openPeriodFor } from './core';
import { amountFits, fitInvoice, fitWhy, invoiceCandidates, loadMercuryInvoice, readInvoiceFeed, writeInvoiceFeed } from './invoices';

const STATUS: Record<string, string> = { pending: 'Pending', sent: 'Posted', cancelled: 'Cancelled', failed: 'Failed', reversed: 'Reversed', blocked: 'Blocked' };
const YM = /^\d{4}-(0[1-9]|1[0-2])$/;
const localDate = (iso: string, timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));

/** True once at least one bank account has been synced. The close uses this to switch from attestation to checks. */
export async function bankConnected(ctx: Ctx): Promise<boolean> {
  const [r] = await rows(ctx.db, sql`select 1 from "bank_account" where not "is_deleted" and "last_sync_date" is not null limit 1`);
  return !!r;
}

/** Applies active rules to posted, unmatched transactions. A rule is a match the person approved once, in advance. */
async function applyRules(ctx: Ctx): Promise<number> {
  const rules = await rows<{ id: string; needle: string; direction: string; contract_id: string | null; reason: string | null }>(ctx.db, sql`select "id", "counterparty_contains" as needle, "direction", "contract_id", "reason"
    from "match_rule" where not "is_deleted" and "is_active" order by "created_date"`);
  if (!rules.length) return 0;
  const open = await rows<{ id: string; amount: string; counterparty: string | null; d: string }>(ctx.db, sql`select t."id", t."amount", t."counterparty", to_char(t."transaction_date", 'YYYY-MM-DD') as d
    from "bank_transaction" t join "financial_period" p on t."transaction_date" between p."start_date" and p."end_date" and not p."is_deleted"
    where not t."is_deleted" and t."status" = 'Posted' and t."match_status" = 'Unmatched' and p."status" <> 'Closed'`);
  let n = 0;
  for (const t of open) {
    const dir = Number(t.amount) >= 0 ? 'In' : 'Out';
    const rule = rules.find((r) => r.direction === dir && (t.counterparty ?? '').toLowerCase().includes(r.needle.toLowerCase()));
    if (!rule) continue;
    await create(ctx, 'BankMatch', { Name: `Rule match ${t.d}`, BankTransactionId: t.id, ContractId: rule.contract_id, Reason: rule.reason, Source: 'Rule', MatchRuleId: rule.id }, { system: true });
    await ctx.db.execute(sql`update "bank_transaction" set "match_status" = ${rule.contract_id ? 'Matched' : 'Explained'}, "system_modstamp" = now() where "id" = ${t.id}`);
    n++;
  }
  return n;
}

/**
 * Pulls accounts and transactions from Mercury and stores them. Safe to repeat: rows are matched on Mercury's Ids,
 * and a match already made is never touched. By default it covers from the oldest month that is not closed (at least
 * the start of last month) through today.
 */
export async function syncBank(ctx: Ctx, input: { from?: string; to?: string } = {}) {
  need(ctx, 'integrations.manageMercury', 'sync the bank feed');
  const to = input.to ?? today(ctx);
  // Reach back to the oldest month that is not closed, so a month is never checked against a feed that does not cover it.
  const [oldest] = await rows<{ d: string | null }>(ctx.db, sql`select to_char(min("start_date"), 'YYYY-MM-DD') as d from "financial_period" where not "is_deleted" and "status" <> 'Closed'`);
  const lastMonth = monthStart(monthOf(addDays(monthStart(monthOf(to)), -1)));
  const from = input.from ?? (oldest?.d && oldest.d < lastMonth ? oldest.d : lastMonth);
  if (from > to) throw invalid('The start date is after the end date.');
  // Network first, outside any transaction; then one transaction for the writes.
  // The checking account pays the card off; what was bought is on the card account. Both are mirrored.
  const accounts: { id: string; name: string; nickname?: string | null; kind: string; status: string; accountNumber?: string; currentBalance: number; availableBalance: number }[] = [
    ...(await fetchAccounts()).filter((a) => a.type === 'mercury' && a.status !== 'deleted'),
    ...(await fetchCreditAccounts()).filter((a) => a.status !== 'deleted').map((a) => ({ ...a, name: 'Mercury Credit card', kind: 'credit' })),
  ];
  const batches: [typeof accounts[number], MercuryTransaction[]][] = [];
  for (const a of accounts) batches.push([a, await fetchTransactions(a.id, from, to)]);
  // Invoicing is read too. If Mercury will not show it, the bank feed still syncs and the reason is reported.
  const ar = await readInvoiceFeed(ctx);
  return withTx(ctx, async (tx) => {
    let created = 0, updated = 0;
    for (const [a, list] of batches) {
      const acct = await upsert(tx, 'BankAccount', ['Provider', 'ExternalId'], {
        Name: a.nickname || a.name, Provider: 'Mercury', ExternalId: a.id, Kind: a.kind, Status: a.status, Last4: (a.accountNumber ?? '').slice(-4) || null,
        CurrentBalance: Math.round(a.currentBalance * 100), AvailableBalance: Math.round(a.availableBalance * 100), LastSyncDate: tx.now.toISOString(),
      }, { system: true });
      const accountId = acct.record.Id as string;
      for (const t of list) {
        const r = await upsert(tx, 'BankTransaction', ['BankAccountId', 'ExternalId'], {
          Name: (t.counterpartyNickname || t.counterpartyName || t.bankDescription || t.kind || 'Transaction').slice(0, 200),
          BankAccountId: accountId, ExternalId: t.id, Amount: Math.round(t.amount * 100),
          TransactionDate: localDate(t.postedAt ?? t.createdAt, tx.actor.timeZone === 'UTC' ? 'America/Chicago' : tx.actor.timeZone), PostedAt: t.postedAt ?? null,
          Status: STATUS[t.status] ?? 'Pending', Kind: t.kind, Counterparty: t.counterpartyName ?? null, BankDescription: t.bankDescription ?? null,
          Note: t.note ?? t.externalMemo ?? null, BankCategory: t.mercuryCategory ?? null, ExternalUrl: t.dashboardLink ?? null,
        }, { system: true });
        if (r.created) created++; else updated++;
      }
    }
    const ruled = await applyRules(tx);
    const invoices = ar.feed ? await writeInvoiceFeed(tx, ar.feed) : { problem: ar.problem };
    return { from, to, accounts: accounts.length, created, updated, matchedByRule: ruled, invoices };
  });
}

/** A month of bank activity with what each transaction is matched to, and a suggestion where one is obvious. */
export async function listBank(ctx: Ctx, input: { period?: string } = {}) {
  need(ctx, 'bank.view', 'view bank transactions');
  const ym = input.period ?? monthOf(today(ctx));
  if (!YM.test(ym)) throw invalid(`"${ym}" is not a month.`, 'Use YYYY-MM, for example 2026-11.');
  const from = monthStart(ym), to = monthEnd(ym);
  const accounts = await rows<{ Id: string; Name: string; Kind: string | null; Last4: string | null; CurrentBalance: string; LastSyncDate: string | null }>(ctx.db, sql`select "id" as "Id", "name" as "Name", "kind" as "Kind", "last4" as "Last4", "current_balance" as "CurrentBalance",
    to_char("last_sync_date" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "LastSyncDate" from "bank_account" where not "is_deleted" order by "name"`);
  const txns = await rows(ctx.db, sql`select t."id" as "Id", to_char(t."transaction_date", 'YYYY-MM-DD') as "TransactionDate", t."amount" as "Amount", t."status" as "Status",
      t."counterparty" as "Counterparty", t."bank_description" as "BankDescription", t."note" as "Note", t."bank_category" as "BankCategory", t."match_status" as "MatchStatus", t."kind" as "Kind",
      a."name" as "AccountName", a."kind" as "AccountKind", m."id" as "MatchId", m."reason" as "Reason", m."note" as "MatchNote", m."source" as "MatchSource",
      c."id" as "ContractId", c."name" as "ContractName", e."id" as "ExpenseId", e."name" as "ExpenseName",
      m."fee_amount" as "FeeAmount", i."id" as "InvoiceId", i."invoice_number" as "InvoiceNumber"
    from "bank_transaction" t join "bank_account" a on a."id" = t."bank_account_id"
    left join "bank_match" m on m."bank_transaction_id" = t."id" and not m."is_deleted"
    left join "mercury_invoice" i on i."id" = m."mercury_invoice_id"
    left join "contract" c on c."id" = m."contract_id" left join "project_expense" e on e."id" = m."project_expense_id"
    where not t."is_deleted" and t."transaction_date" between ${from}::date and ${to}::date order by t."transaction_date" desc, t."id"`);
  const contracts = await rows<{ id: string; name: string; account: string }>(ctx.db, sql`select c."id", c."name", a."name" as account from "contract" c join "account" a on a."id" = c."account_id"
    where not c."is_deleted" and not coalesce(c."is_internal", false) and c."status" in ('Active', 'Completed') order by c."name"`);
  const expenses = await rows<{ id: string; name: string; amount: string; d: string }>(ctx.db, sql`select e."id", e."name", e."amount", to_char(e."expense_date", 'YYYY-MM-DD') as d from "project_expense" e
    where not e."is_deleted" and e."expense_date" between ${addDays(from, -7)}::date and ${addDays(to, 7)}::date
      and not exists (select 1 from "bank_match" m where m."project_expense_id" = e."id" and not m."is_deleted")`);
  const invoices = await invoiceCandidates(ctx, from, to);
  const seeRev = has(ctx, 'money.viewRevenue');
  const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(' ').filter((w) => w.length > 3 && !['pools', 'llc', 'inc', 'company', 'holdings', 'group'].includes(w));
  const transactions = txns.map((t): Row => {
    const amount = Number(t.Amount);
    let suggestion: Row | null = null;
    if (t.MatchStatus === 'Unmatched' && t.Status === 'Posted') {
      const who = words(`${t.Counterparty ?? ''} ${t.BankDescription ?? ''}`);
      const name = (t.Counterparty ?? '').toLowerCase();
      const card = t.AccountKind === 'credit';
      // Paying the card from checking, and the card receiving that payment, are one transfer seen from both sides.
      if ((!card && amount < 0 && name.includes('mercury credit')) || (card && amount > 0 && !name.includes('cashback') && /payment|mercury/.test(`${name} ${String(t.Kind ?? '').toLowerCase()}`))) {
        suggestion = { reason: 'Card payment', label: 'Card payment', why: 'The checking account paying off the Mercury card. The purchases themselves are on the card account.' };
      } else if (name.includes('cashback')) {
        suggestion = { reason: 'Cashback and rewards', label: 'Cashback', why: 'Card cashback credited by Mercury.' };
      } else if (amount > 0) {
        // An invoice that fits on amount (gross, or net of the card fee) and date says more than the payer's name, which
        // for card payments is the processor's. Two invoices fitting is a question for a person, so nothing is offered.
        const fit = card ? { kind: 'none' as const } : fitInvoice(amount, t.TransactionDate, invoices);
        if (fit.kind === 'one') {
          if (fit.invoice.contractId) suggestion = { contractId: fit.invoice.contractId, invoiceId: fit.invoice.id, label: fit.invoice.contractName, why: fitWhy(fit.invoice, fit.net, seeRev) };
        } else if (fit.kind === 'none') {
          const hits = contracts.filter((c) => words(c.account).some((w) => who.includes(w)));
          if (hits.length === 1) suggestion = { contractId: hits[0]!.id, label: hits[0]!.name, why: `The payer looks like ${hits[0]!.account}.` };
        }
      } else {
        const hits = expenses.filter((e) => Number(e.amount) === -amount && Math.abs(Date.parse(e.d) - Date.parse(t.TransactionDate)) <= 5 * 864e5);
        if (hits.length === 1) suggestion = { expenseId: hits[0]!.id, label: hits[0]!.name, why: 'Same amount, within five days.' };
      }
    }
    // Mercury Books categorizes spending. Only money received on a bank account has to be tied to a contract (or a reason) here.
    const needsMatch = t.Status === 'Posted' && t.MatchStatus === 'Unmatched' && amount > 0 && t.AccountKind !== 'credit';
    return { ...t, Amount: amount, FeeAmount: seeRev && t.FeeAmount != null ? Number(t.FeeAmount) : null, suggestion, needsMatch };
  });
  const posted = transactions.filter((t) => t.Status === 'Posted');
  // A card payment moves money between your own accounts; counting it would show the same spending twice.
  const flow = posted.filter((t) => t.Reason !== 'Card payment' && t.Reason !== 'Transfer between accounts');
  // Received is what reached the bank; a card payment matched from its invoice also carries the fee withheld, so the
  // amount collected is reported gross with the fee beside it.
  const collected = new Map<string, { name: string; amount: number; fee: number }>();
  for (const t of posted) {
    if (!t.ContractId) continue;
    const was = collected.get(t.ContractId) ?? { name: t.ContractName, amount: 0, fee: 0 };
    collected.set(t.ContractId, { name: t.ContractName, amount: was.amount + t.Amount, fee: was.fee + (t.FeeAmount ?? 0) });
  }
  return {
    period: ym, connected: accounts.length > 0, configured: mercuryConfigured(), accounts: accounts.map((a) => ({ ...a, CurrentBalance: Number(a.CurrentBalance) })), transactions,
    totals: {
      moneyIn: flow.filter((t) => t.Amount > 0).reduce((n, t) => n + t.Amount, 0), moneyOut: flow.filter((t) => t.Amount < 0).reduce((n, t) => n - t.Amount, 0),
      unmatched: posted.filter((t) => t.needsMatch).length, pending: transactions.filter((t) => t.Status === 'Pending').length,
    },
    collectedByContract: [...collected.entries()].map(([id, v]) => ({ contractId: id, contract: v.name, amount: v.amount, fee: v.fee, gross: v.amount + v.fee })),
    options: { contracts: contracts.map((c) => ({ Id: c.id, Name: c.name })), reasons: [...BANK_REASONS] },
  };
}

export interface MatchInput { transaction: string; contract?: string; expense?: string; reason?: string; note?: string; remember?: boolean; invoice?: string }

/**
 * Ties one transaction to a contract (money in), a project expense (money out) or a named reason. With `remember`,
 * the same counterparty is matched the same way from now on, including transactions already waiting. With `invoice`
 * (a Mercury invoice the payment settles), the contract is the invoice's, and the invoice and any card fee withheld are
 * kept on the match. A match never creates revenue.
 */
export async function matchTransaction(ctx: Ctx, input: MatchInput) {
  need(ctx, 'bank.match', 'match bank transactions');
  if (input.invoice && (input.expense || input.reason)) throw invalid('An invoice can only be used with a contract.', 'Leave out the expense or reason, or leave out the invoice.');
  if (input.invoice && input.remember) throw invalid('A match made from an invoice cannot become a rule.', 'One payer, such as a card processor, can pay for many clients. Match each payment on its own.');
  if ([input.contract ?? input.invoice, input.expense, input.reason].filter(Boolean).length !== 1) throw invalid('Choose exactly one: a contract, an expense, or a reason.');
  return withTx(ctx, async (tx) => {
    const t = await loadRaw(tx, OBJECTS.BankTransaction!, input.transaction, { unscoped: true });
    if (!t) throw new OpsError('NOT_FOUND', `No bank transaction ${input.transaction}.`, 'Use list_bank_transactions to find its Id.');
    if (t.Status !== 'Posted') throw invalid(`This transaction is ${String(t.Status).toLowerCase()}, so it cannot be matched yet.`, 'Pending transactions are matched once they post.');
    if (t.MatchStatus !== 'Unmatched') throw new OpsError('CONFLICT', 'This transaction is already matched.', 'Remove the existing match first.');
    await openPeriodFor(tx, t.TransactionDate, 'a bank match');
    const fields: Row = { Note: input.note?.trim() || null };
    if (input.contract || input.invoice) {
      if (t.Amount < 0) throw invalid('Money going out cannot be matched to a contract.', 'Match it to a project expense, or give it a reason.');
      if (input.contract) fields.ContractId = (await resolve(tx, 'Contract', input.contract)).Id;
      if (input.invoice) {
        const inv = await loadMercuryInvoice(tx, input.invoice);
        if (!inv.ContractId) throw invalid(`Invoice ${inv.InvoiceNumber} is not linked to a contract yet.`, 'Link the invoice to its contract first, or match the payment to a contract directly.');
        if (fields.ContractId && fields.ContractId !== inv.ContractId) throw invalid(`Invoice ${inv.InvoiceNumber} bills a different contract.`, 'Match to the invoice\'s contract, or leave out the invoice.');
        const fit = amountFits(t.Amount, inv.Amount);
        if (!fit.fits) throw invalid(`The amount received does not equal invoice ${inv.InvoiceNumber}, or the invoice less the card fee.`, 'Match the payment to the contract without the invoice.');
        const [used] = await rows(tx.db, sql`select 1 from "bank_match" where "mercury_invoice_id" = ${inv.Id} and not "is_deleted" limit 1`);
        if (used) throw new OpsError('CONFLICT', `Invoice ${inv.InvoiceNumber} is already recorded on another payment.`, 'Remove that match first if it was wrong.');
        fields.ContractId = inv.ContractId;
        fields.MercuryInvoiceId = inv.Id;
        fields.FeeAmount = inv.Amount - t.Amount;
      }
    } else if (input.expense) {
      if (t.Amount > 0) throw invalid('Money coming in cannot be matched to an expense.', 'Match it to a contract, or give it a reason.');
      const e = await loadRaw(tx, OBJECTS.ProjectExpense!, input.expense, { unscoped: true });
      if (!e) throw new OpsError('NOT_FOUND', `No expense ${input.expense}.`);
      if (e.Amount !== -t.Amount) throw invalid('The expense amount does not equal the transaction amount.', 'Correct the expense, or give the transaction a reason instead.');
      fields.ProjectExpenseId = e.Id;
    } else {
      if (!(BANK_REASONS as readonly string[]).includes(input.reason!)) throw invalid('That is not one of the reasons offered.', `Choose one of: ${BANK_REASONS.join(' | ')}`);
      fields.Reason = input.reason;
    }
    const match = await create(tx, 'BankMatch', { Name: `${t.Name} ${t.TransactionDate}`, BankTransactionId: t.Id, ...fields, Source: tx.channel === 'MCP' ? 'Agent' : 'Person' }, { system: true });
    await tx.db.execute(sql`update "bank_transaction" set "match_status" = ${fields.Reason ? 'Explained' : 'Matched'}, "system_modstamp" = now() where "id" = ${t.Id}`);
    let rule: Row | null = null, alsoMatched = 0;
    if (input.remember) {
      if (input.expense) throw invalid('A rule cannot point at one expense.', 'Rules work for a contract or a reason.');
      if (!t.Counterparty) throw invalid('This transaction has no counterparty name to build a rule from.');
      rule = await create(tx, 'MatchRule', { Name: `${t.Counterparty} to ${fields.Reason ?? 'contract'}`, CounterpartyContains: t.Counterparty, Direction: t.Amount >= 0 ? 'In' : 'Out', ContractId: fields.ContractId, Reason: fields.Reason }, { system: true });
      alsoMatched = await applyRules(tx);
    }
    return { match, rule, alsoMatched };
  });
}

/** Removes a match so the transaction can be matched again. */
export async function unmatchTransaction(ctx: Ctx, transactionId: string) {
  need(ctx, 'bank.match', 'change bank matches');
  return withTx(ctx, async (tx) => {
    const t = await loadRaw(tx, OBJECTS.BankTransaction!, transactionId, { unscoped: true });
    if (!t) throw new OpsError('NOT_FOUND', `No bank transaction ${transactionId}.`);
    await openPeriodFor(tx, t.TransactionDate, 'a bank match');
    const [m] = await rows<{ id: string }>(tx.db, sql`select "id" from "bank_match" where "bank_transaction_id" = ${t.Id} and not "is_deleted"`);
    if (!m) throw new OpsError('CONFLICT', 'This transaction has no match to remove.');
    await remove(tx, 'BankMatch', m.id, { system: true });
    await tx.db.execute(sql`update "bank_transaction" set "match_status" = 'Unmatched', "system_modstamp" = now() where "id" = ${t.Id}`);
    return { transaction: t.Id };
  });
}

export async function listMatchRules(ctx: Ctx) {
  need(ctx, 'bank.view');
  return rows(ctx.db, sql`select r."id" as "Id", r."counterparty_contains" as "CounterpartyContains", r."direction" as "Direction", r."reason" as "Reason", c."name" as "ContractName", r."is_active" as "IsActive"
    from "match_rule" r left join "contract" c on c."id" = r."contract_id" where not r."is_deleted" order by r."created_date"`);
}

/** Turns a rule off. Matches it already made stay. */
export async function retireMatchRule(ctx: Ctx, id: string) {
  need(ctx, 'bank.match', 'change match rules');
  return update(ctx, 'MatchRule', id, { IsActive: false }, { system: true });
}

// Twice a day the queue pulls the feed, so the close finds the bank current without anyone pressing Sync.
register('mercury.sync', async (ctx) => {
  if (!mercuryConfigured()) return;
  await syncBank(ctx);
});
// Scheduled only where a token exists, so an unconnected install (and the test suite) queues nothing.
if (mercuryConfigured()) schedule('mercury-sync', 720, 'mercury.sync');
