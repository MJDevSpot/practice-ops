import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { addContractLine, createContract } from '../domain/contracts';
import { has, need, withTx, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { looksLikeId } from '../platform/ids';
import { fmtMoney } from '../platform/money';
import * as rec from '../platform/records';
import { childRows, loadParent } from './scope';

/** Deal to contract conversion (package 1.12). Child rows are read only through ./scope. */

const LINE_FIELDS = ['Name', 'Unit', 'Quantity', 'UnitPrice', 'TotalPrice', 'RevenueSchedule', 'StartDate', 'EndDate', 'ProductId'] as const;

/** The lines a conversion copies: the Accepted quote's, else the deal's. Redacted for the caller. */
async function sourceLines(ctx: Ctx, dealId: string): Promise<{ quote: Row | null; lines: Row[] }> {
  const quote = (await childRows(ctx, 'Quote', dealId)).find((q) => q.Status === 'Accepted') ?? null;
  const lines = quote ? await childRows(ctx, 'QuoteLineItem', quote.Id as string) : await childRows(ctx, 'DealLineItem', dealId);
  return { quote, lines: lines.map((l) => Object.fromEntries([['Id', l.Id], ...LINE_FIELDS.filter((k) => k in l).map((k) => [k, l[k] ?? null])])) };
}

/** A live contract already made from this deal (via ConvertedContractId or Contract.OriginatingDealId), else null. */
async function existingContract(ctx: Ctx, deal: Row): Promise<string | null> {
  const [hit] = await rows<{ id: string }>(ctx.db, sql`select "id" from "contract" where not "is_deleted"
    and ("id" = ${(deal.ConvertedContractId as string | null) ?? ''} or "originating_deal_id" = ${deal.Id as string})
    order by ("id" = ${(deal.ConvertedContractId as string | null) ?? ''}) desc, "created_date" asc limit 1`);
  return hit?.id ?? null;
}

const minOf = (xs: unknown[]) => xs.filter((x): x is string => typeof x === 'string' && !!x).sort()[0];
const maxOf = (xs: unknown[]) => xs.filter((x): x is string => typeof x === 'string' && !!x).sort().at(-1);

/** Billing model implied by the line units: all hours or days is time and materials, all fixed is fixed fee. */
function billingModelOf(lines: Row[]): string {
  const units = new Set(lines.map((l) => String(l.Unit)));
  if ([...units].every((u) => u === 'Hour' || u === 'Day')) return 'Time and materials';
  if ([...units].every((u) => u === 'Fixed')) return 'Fixed fee';
  if ([...units].every((u) => u === 'Month')) return 'Retainer';
  return 'Mixed';
}

/** Dates and model the contract gets: explicit input, else the lines' earliest start and latest end, else the close date. */
function plan(deal: Row, lines: Row[], input: { startDate?: string; billingModel?: string; name?: string }) {
  return {
    name: input.name?.trim() || String(deal.Name),
    startDate: input.startDate || minOf(lines.map((l) => l.StartDate)) || (deal.CloseDate as string),
    endDate: maxOf(lines.map((l) => l.EndDate)),
    billingModel: input.billingModel || billingModelOf(lines),
  };
}

/** What conversion would create, without writing. Problems that would block conversion come back as warnings. */
export async function previewConversion(ctx: Ctx, input: { deal: string }): Promise<{ summary: string; lines: Row[]; warnings: string[] }> {
  const deal = await loadParent(ctx, 'Deal', input.deal, 'read');
  const { quote, lines } = await sourceLines(ctx, deal.Id as string);
  const warnings: string[] = [];
  const existing = await existingContract(ctx, deal);
  if (existing) {
    const c = (await rows<{ n: string }>(ctx.db, sql`select "contract_number" as n from "contract" where "id" = ${existing}`))[0];
    warnings.push(`This deal is already converted to contract ${c?.n ?? existing}. Converting again returns that contract.`);
  }
  if (deal.Status !== 'Won') warnings.push('The deal is not Won. Move it to a Won stage first.');
  if (!deal.AccountId) warnings.push('The deal has no account. A contract needs one: set the deal\'s account first.');
  if (!lines.length) warnings.push('The deal has no lines and no Accepted quote with lines. Add lines first.');
  if (lines.length && lines.some((l) => l.UnitPrice === undefined)) warnings.push('You cannot see line prices, so you cannot convert this deal.');
  for (const [k, label] of [['crm.manageDeals', 'manage deals'], ['contracts.manage', 'manage contracts'], ['projects.manage', 'manage projects']] as const) {
    if (!has(ctx, k)) warnings.push(`Converting needs permission to ${label} ("${k}").`);
  }
  const noEnd = lines.filter((l) => !l.EndDate && l.RevenueSchedule === 'Even over term');
  if (noEnd.length) warnings.push(`${noEnd.length} ${noEnd.length === 1 ? 'line has' : 'lines have'} no end date, so ${noEnd.length === 1 ? 'its' : 'their'} revenue falls in the contract's start month unless the contract gets an end date.`);
  const p = plan(deal, lines, {});
  const total = lines.every((l) => typeof l.TotalPrice === 'number') ? lines.reduce((n, l) => n + Number(l.TotalPrice), 0) : null;
  const account = deal.AccountId ? (await rows<{ name: string }>(ctx.db, sql`select "name" from "account" where "id" = ${deal.AccountId as string}`))[0]?.name : null;
  const summary = `Creates contract "${p.name}"${account ? ` for ${account}` : ''}, starting ${p.startDate}${p.endDate ? ` and ending ${p.endDate}` : ''}, billing ${p.billingModel}, `
    + `with ${lines.length} ${lines.length === 1 ? 'line' : 'lines'}${total != null ? ` totalling ${fmtMoney(total)}` : ''} from ${quote ? `accepted quote ${String(quote.QuoteNumber)}` : 'the deal lines'}, and its project.`;
  return { summary, lines, warnings };
}

/**
 * Creates the Contract from a Won deal (accepted quote lines, else deal lines) and links both ways, in one
 * transaction holding a row lock on the deal. Idempotent: an already converted deal returns its contract, created false.
 */
export async function convertDealToContract(ctx: Ctx, input: { deal: string; startDate?: string; billingModel?: string; name?: string }): Promise<{ contract: Row; lines: Row[]; created: boolean }> {
  need(ctx, 'crm.manageDeals');
  need(ctx, 'contracts.manage');
  // A name resolves to an Id before the lock, so the lock always covers the deal's row (resolve never guesses).
  const dealId = looksLikeId(input.deal) ? input.deal : ((await rec.resolve(ctx, 'Deal', input.deal)).Id as string);
  return withTx(ctx, async (tx) => {
    // First statement of the transaction: a second conversion of this deal waits here until the first commits.
    await tx.db.execute(sql`select "id" from "deal" where "id" = ${dealId} for update`);
    const deal = await loadParent(tx, 'Deal', dealId, 'write');
    const existing = await existingContract(tx, deal);
    if (existing) {
      const { records: lines } = await rec.query(tx, 'ContractLineItem', { where: [{ field: 'ContractId', value: existing }], orderBy: [{ field: 'LineNumber' }], limit: 500 });
      return { contract: await rec.get(tx, 'Contract', existing), lines, created: false };
    }
    if (deal.Status !== 'Won') throw invalid(`This deal is ${String(deal.Status ?? 'Open')}, not Won.`, 'Move the deal to a Won stage, then convert it.');
    if (!deal.AccountId) throw invalid('This deal has no account, and a contract needs one.', 'Set the deal\'s account, then convert it.', { missing: ['AccountId'] });
    const { lines } = await sourceLines(tx, deal.Id as string);
    if (!lines.length) throw invalid('This deal has no lines to put on a contract.', 'Add deal lines, or accept a quote with lines, then convert it.', { missing: ['lines'] });
    if (lines.some((l) => l.UnitPrice === undefined)) {
      throw new OpsError('PERMISSION_DENIED', 'You cannot copy priced lines.', 'It needs the "money.viewRevenue" permission.', { permission: 'money.viewRevenue' });
    }
    const p = plan(deal, lines, input);
    const made = await createContract(tx, { account: deal.AccountId as string, name: p.name, startDate: p.startDate, endDate: p.endDate, billingModel: p.billingModel });
    const contractLines: Row[] = [];
    for (const l of lines) {
      contractLines.push(await addContractLine(tx, {
        contract: made.contract.Id as string, name: String(l.Name), unit: l.Unit as string, quantity: Number(l.Quantity), unitPrice: Number(l.UnitPrice),
        revenueSchedule: (l.RevenueSchedule as string | null) ?? undefined, startDate: (l.StartDate as string | null) ?? undefined, endDate: (l.EndDate as string | null) ?? undefined,
      }));
    }
    const contract = await rec.update(tx, 'Contract', made.contract.Id as string, { OriginatingDealId: deal.Id }, { system: true });
    await rec.update(tx, 'Deal', deal.Id as string, { ConvertedContractId: contract.Id }, { system: true });
    return { contract, lines: contractLines, created: true };
  });
}
