import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { has, today, withTx, type Ctx } from '../platform/context';
import { invalid, OpsError } from '../platform/errors';
import { lineTotal } from '../platform/money';
import * as rec from '../platform/records';
import { childRows, loadParent, writeChild } from './scope';

/** Service catalog, deal lines, deal contacts and quotes (package 1.4). All child access goes through ./scope. */

export interface LineInput { product?: string; name?: string; unit?: string; quantity: number; unitPrice?: number; revenueSchedule?: string; startDate?: string; endDate?: string }

const NEXT: Record<string, string[]> = {
  Draft: ['Sent', 'Accepted'],
  Sent: ['Accepted', 'Declined', 'Expired'],
};

/** Allowed units: the active ContractLineItem Unit picklist, so there is one list of units. */
async function validUnit(ctx: Ctx, unit: string): Promise<string> {
  const list = (await rows<{ name: string }>(ctx.db, sql`select "name" from "picklist_value" where "object_name" = 'ContractLineItem' and "field_name" = 'Unit'
    and "is_active" and not "is_deleted" and "project_id" is null order by "sort_order"`)).map((r) => r.name);
  const hit = list.find((u) => u.toLowerCase() === unit.trim().toLowerCase());
  if (!hit) throw invalid(`"${unit}" is not a valid unit.`, `Use one of: ${list.join(', ')}.`, { allowed: list });
  return hit;
}

/** Line field values for a deal or quote line: product defaults, validated unit, price rules. LineNumber/TotalPrice added by the caller. */
async function lineValues(ctx: Ctx, input: LineInput): Promise<Row> {
  const product = input.product ? await rec.resolve(ctx, 'Product', input.product) : null;
  if (product && product.IsActive === false) throw invalid(`Product "${product.Name}" is not active.`, 'Pick an active product or fill the line by hand.');
  const name = input.name ?? (product?.Name as string | undefined);
  if (!name) throw invalid('A line needs a name or a product.', undefined, { missing: ['name'] });
  const unit = input.unit ?? (product?.Unit as string | undefined);
  if (!unit) throw invalid('A line needs a unit.', undefined, { missing: ['unit'] });
  if (!has(ctx, 'money.viewRevenue')) {
    throw new OpsError('PERMISSION_DENIED', 'You cannot set line prices.', 'It needs the "money.viewRevenue" permission.', { permission: 'money.viewRevenue' });
  }
  const unitPrice = input.unitPrice ?? (product?.DefaultUnitPrice as number | null | undefined);
  if (unitPrice == null) throw invalid('A line needs a unit price.', 'Give unitPrice or pick a product with a default price.', { missing: ['unitPrice'] });
  if (input.startDate && input.endDate && input.endDate < input.startDate) throw invalid('The end date is before the start date.');
  const values: Row = { Name: name, Unit: await validUnit(ctx, unit), Quantity: input.quantity, UnitPrice: unitPrice };
  if (product) values.ProductId = product.Id;
  const schedule = input.revenueSchedule ?? (product?.RevenueSchedule as string | null | undefined);
  if (schedule) values.RevenueSchedule = schedule;
  if (input.startDate) values.StartDate = input.startDate;
  if (input.endDate) values.EndDate = input.endDate;
  return values;
}

const nextLine = (existing: Row[]) => existing.reduce((m, r) => Math.max(m, Number(r.LineNumber ?? 0)), 0) + 1;
const totalOf = (r: Row) => lineTotal(Number(r.Quantity), Number(r.UnitPrice));

async function retotal(ctx: Ctx, quoteId: string): Promise<void> {
  const lines = await childRows(ctx, 'QuoteLineItem', quoteId);
  await writeChild(ctx, 'Quote', { op: 'update', id: quoteId, values: {}, computed: { TotalAmount: lines.reduce((n, l) => n + Number(l.TotalPrice ?? 0), 0) } });
}

/** A Draft quote on a deal, optionally copying the deal lines. */
export async function createQuote(ctx: Ctx, input: { deal: string; fromDealLines?: boolean; expiresOn?: string }): Promise<Row> {
  return withTx(ctx, async (tx) => {
    const deal = await loadParent(tx, 'Deal', input.deal, 'write');
    const dealLines = input.fromDealLines ? await childRows(tx, 'DealLineItem', deal.Id as string) : [];
    if (dealLines.length && !has(tx, 'money.viewRevenue')) {
      throw new OpsError('PERMISSION_DENIED', 'You cannot copy priced lines.', 'It needs the "money.viewRevenue" permission.', { permission: 'money.viewRevenue' });
    }
    const q = await writeChild(tx, 'Quote', {
      op: 'create', values: { Name: `Quote for ${deal.Name}`, DealId: deal.Id, Status: 'Draft', ...(input.expiresOn ? { ExpiresOn: input.expiresOn } : {}) },
      computed: { TotalAmount: 0 },
    });
    let total = 0;
    for (const l of dealLines) {
      const values: Row = { QuoteId: q.Id, Name: l.Name, Unit: l.Unit, Quantity: l.Quantity, UnitPrice: l.UnitPrice };
      for (const k of ['ProductId', 'RevenueSchedule', 'StartDate', 'EndDate']) if (l[k] != null) values[k] = l[k];
      await writeChild(tx, 'QuoteLineItem', { op: 'create', values, computed: { LineNumber: l.LineNumber, TotalPrice: totalOf(l) } });
      total += totalOf(l);
    }
    if (!dealLines.length) return q;
    return writeChild(tx, 'Quote', { op: 'update', id: q.Id as string, values: {}, computed: { TotalAmount: total } });
  });
}

/** Adds a line to a Draft quote; a product fills defaults; totals recomputed. */
export async function addQuoteLine(ctx: Ctx, input: LineInput & { quote: string }): Promise<Row> {
  return withTx(ctx, async (tx) => {
    const quote = await loadParent(tx, 'Quote', input.quote, 'write');
    if (quote.Status !== 'Draft') throw invalid(`This quote is ${quote.Status}, so its lines cannot change.`, 'Only Draft quotes can change lines. Create a new quote instead.');
    const values = await lineValues(tx, input);
    const line = await writeChild(tx, 'QuoteLineItem', {
      op: 'create', values: { ...values, QuoteId: quote.Id },
      computed: { LineNumber: nextLine(await childRows(tx, 'QuoteLineItem', quote.Id as string)), TotalPrice: totalOf(values) },
    });
    await retotal(tx, quote.Id as string);
    return line;
  });
}

/** Adds a line to a deal; a product fills defaults. */
export async function addDealLine(ctx: Ctx, input: LineInput & { deal: string }): Promise<Row> {
  return withTx(ctx, async (tx) => {
    const deal = await loadParent(tx, 'Deal', input.deal, 'write');
    const values = await lineValues(tx, input);
    return writeChild(tx, 'DealLineItem', {
      op: 'create', values: { ...values, DealId: deal.Id },
      computed: { LineNumber: nextLine(await childRows(tx, 'DealLineItem', deal.Id as string)), TotalPrice: totalOf(values) },
    });
  });
}

/** Adds a contact to a deal with a role (idempotent per contact). */
export async function addDealContact(ctx: Ctx, input: { deal: string; contact: string; role?: string }): Promise<Row> {
  return withTx(ctx, async (tx) => {
    const deal = await loadParent(tx, 'Deal', input.deal, 'write');
    const contact = await rec.resolve(tx, 'Contact', input.contact);
    const existing = (await childRows(tx, 'DealContact', deal.Id as string)).find((c) => c.ContactId === contact.Id);
    if (existing) {
      return input.role && input.role !== existing.Role ? writeChild(tx, 'DealContact', { op: 'update', id: existing.Id as string, values: { Role: input.role } }) : existing;
    }
    return writeChild(tx, 'DealContact', { op: 'create', values: { Name: contact.Name ?? 'Contact', DealId: deal.Id, ContactId: contact.Id, ...(input.role ? { Role: input.role } : {}) } });
  });
}

/** Sent, Accepted, Declined or Expired. One Accepted quote per deal. */
export async function setQuoteStatus(ctx: Ctx, input: { quote: string; status: 'Sent' | 'Accepted' | 'Declined' | 'Expired' }): Promise<Row> {
  return withTx(ctx, async (tx) => {
    const quote = await loadParent(tx, 'Quote', input.quote, 'write');
    const from = String(quote.Status);
    if (!(NEXT[from] ?? []).includes(input.status)) {
      throw invalid(`A ${from} quote cannot become ${input.status}.`, (NEXT[from] ?? []).length ? `From ${from} it can become ${NEXT[from]!.join(', ')}.` : `A ${from} quote is final.`);
    }
    const computed: Row = {};
    if (input.status === 'Accepted') {
      const siblings = await childRows(tx, 'Quote', quote.DealId as string);
      if (siblings.some((s) => s.Id !== quote.Id && s.Status === 'Accepted')) {
        throw invalid('Another quote on this deal is already Accepted.', 'Only one quote per deal can be accepted.');
      }
      computed.AcceptedDate = today(tx);
    }
    return writeChild(tx, 'Quote', { op: 'update', id: quote.Id as string, values: { Status: input.status }, computed });
  });
}

/** Contacts, lines and quotes (each with its lines) of a deal the caller can read, redacted. */
export async function dealRelated(ctx: Ctx, deal: string): Promise<{ contacts: Row[]; lines: Row[]; quotes: (Row & { lines: Row[] })[] }> {
  const [contacts, lines, quotes] = await Promise.all([
    childRows(ctx, 'DealContact', deal), childRows(ctx, 'DealLineItem', deal), childRows(ctx, 'Quote', deal),
  ]);
  return { contacts, lines, quotes: await Promise.all(quotes.map(async (q) => ({ ...q, lines: await childRows(ctx, 'QuoteLineItem', q.Id as string) }))) };
}
