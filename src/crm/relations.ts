/**
 * Who and what a company or a contact is connected to: the people who work at a company, people related to it in
 * another way (a Salesforce AccountContactRelation, a HubSpot association label), referrals in both directions, and the
 * company's place in a parent and child tree. Everything is read through the record service as the caller, so a record
 * the caller cannot read is left out rather than reported.
 */
import { withTx, type Ctx } from '../platform/context';
import { invalid } from '../platform/errors';
import * as rec from '../platform/records';
import type { Row } from '../db/client';
import { ACCOUNT_CONTACT_ROLES } from './objects';

const CONTACT_FIELDS = ['Name', 'Title', 'Email', 'Phone', 'MobilePhone', 'AccountId', 'LifecycleStage'];
const ACCOUNT_FIELDS = ['Name', 'Type', 'Status', 'Industry', 'BillingCity', 'BillingState'];

export interface RelatedContact { relationId: string | null; role: string; isActive: boolean; notes: string | null; contact: Row }
export interface RelatedAccount { relationId: string | null; role: string; isActive: boolean; notes: string | null; account: Row }

const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const can = (ctx: Ctx, object: string) => rec.canRead(ctx, rec.obj(object));

async function byIds(ctx: Ctx, object: string, ids: unknown[], fields: string[]): Promise<Map<string, Row>> {
  const want = [...new Set(ids.filter((i): i is string => typeof i === 'string' && i !== ''))];
  const out = new Map<string, Row>();
  for (let i = 0; i < want.length; i += 200) {
    const r = await rec.query(ctx, object, { fields, where: [{ field: 'Id', op: 'in', value: want.slice(i, i + 200) }], limit: 200 });
    for (const row of r.records) out.set(row.Id as string, row);
  }
  return out;
}

/** One line for where a company is: "Springfield, MO". */
export function placeOf(a: Row): string {
  return [a.BillingCity, a.BillingState].filter(Boolean).join(', ') || String(a.BillingCountry ?? '');
}

/** The billing address as lines, empty when nothing is filled in. */
export function billingLines(a: Row): string[] {
  const cityLine = [[a.BillingCity, a.BillingState].filter(Boolean).join(', '), a.BillingPostalCode].filter(Boolean).join(' ');
  return [a.BillingStreet, cityLine, a.BillingCountry].map((l) => String(l ?? '').trim()).filter(Boolean);
}

export interface AccountSummary {
  /** Null when the caller may not see projects. */
  projects: { total: number; active: number; first: { Id: string; Name: string; startDate: string | null } | null } | null;
  /** Null when the caller may not see contracts. */
  contracts: { total: number; active: number; firstStartDate: string | null } | null;
  /** The earliest known start of work: the first project's start, else the first contract's. */
  clientSince: string | null;
  openDeals: number;
  wonDeals: number;
}

/**
 * The facts at the top of a company page: how many projects, which came first and when it started, contract counts and
 * deal counts. A project's start is its actual start, else its planned start, else its contract's start date.
 */
export async function accountSummary(ctx: Ctx, accountId: string): Promise<AccountSummary> {
  const a = await rec.get(ctx, 'Account', accountId);
  const where = [{ field: 'AccountId', value: a.Id }];
  const [projects, contracts, deals] = await Promise.all([
    can(ctx, 'Project') ? rec.query(ctx, 'Project', { fields: ['Name', 'Status', 'ContractId', 'ActualStartDate', 'PlannedStartDate'], where, limit: 500 }).then((r) => r.records) : null,
    can(ctx, 'Contract') ? rec.query(ctx, 'Contract', { fields: ['Name', 'Status', 'StartDate'], where, limit: 500 }).then((r) => r.records) : null,
    can(ctx, 'Deal') ? rec.query(ctx, 'Deal', { fields: ['Name', 'Status'], where, limit: 500 }).then((r) => r.records) : [],
  ]);
  const contractStart = new Map((contracts ?? []).map((c) => [c.Id as string, text(c.StartDate)]));
  const dated = (projects ?? []).map((p) => ({ p, start: text(p.ActualStartDate) ?? text(p.PlannedStartDate) ?? contractStart.get(p.ContractId as string) ?? null }));
  const first = dated.filter((d) => d.start).sort((x, y) => (x.start! < y.start! ? -1 : x.start! > y.start! ? 1 : 0))[0] ?? dated[0] ?? null;
  const firstContract = [...contractStart.values()].filter((s): s is string => !!s).sort()[0] ?? null;
  return {
    projects: projects ? {
      total: projects.length, active: projects.filter((p) => p.Status === 'Active').length,
      first: first ? { Id: first.p.Id as string, Name: String(first.p.Name ?? ''), startDate: first.start } : null,
    } : null,
    contracts: contracts ? { total: contracts.length, active: contracts.filter((c) => c.Status === 'Active').length, firstStartDate: firstContract } : null,
    clientSince: first?.start ?? firstContract,
    openDeals: deals.filter((d) => d.Status === 'Open').length,
    wonDeals: deals.filter((d) => d.Status === 'Won').length,
  };
}

export interface AccountPeople {
  /** Contacts whose company this is. */
  staff: Row[];
  /** Contacts related in another way, with the role. */
  related: RelatedContact[];
  /** The contact who referred this company. */
  referredBy: Row | null;
  parent: Row | null;
  children: Row[];
}

/** The people around a company and its parent and child companies. Needs crm.view through the record service. */
export async function accountPeople(ctx: Ctx, accountId: string): Promise<AccountPeople> {
  const a = await rec.get(ctx, 'Account', accountId);
  const [staff, relations, children] = await Promise.all([
    rec.query(ctx, 'Contact', { fields: CONTACT_FIELDS, where: [{ field: 'AccountId', value: a.Id }], orderBy: [{ field: 'Name' }], limit: 500 }).then((r) => r.records),
    rec.query(ctx, 'AccountContactRelation', { where: [{ field: 'AccountId', value: a.Id }], limit: 500 }).then((r) => r.records),
    rec.query(ctx, 'Account', { fields: ACCOUNT_FIELDS, where: [{ field: 'ParentId', value: a.Id }], orderBy: [{ field: 'Name' }], limit: 200 }).then((r) => r.records),
  ]);
  const contacts = await byIds(ctx, 'Contact', [...relations.map((r) => r.ContactId), a.ReferredByContactId], CONTACT_FIELDS);
  const staffIds = new Set(staff.map((s) => s.Id as string));
  const related: RelatedContact[] = [];
  for (const r of relations) {
    const contact = contacts.get(r.ContactId as string);
    if (!contact || staffIds.has(contact.Id as string)) continue; // someone who works here is listed once, under staff
    related.push({ relationId: r.Id as string, role: String(r.Role ?? 'Other'), isActive: r.IsActive !== false, notes: text(r.Notes), contact });
  }
  related.sort((x, y) => String(x.contact.Name).localeCompare(String(y.contact.Name)));
  return {
    staff, related,
    referredBy: contacts.get(a.ReferredByContactId as string) ?? null,
    parent: typeof a.ParentId === 'string' ? await rec.get(ctx, 'Account', a.ParentId).catch(() => null) : null,
    children,
  };
}

export interface ContactRelations {
  /** The company the contact works at. */
  account: Row | null;
  /** Other companies the contact is related to, with the role. */
  companies: RelatedAccount[];
  /** The contact who referred this one. */
  referredBy: Row | null;
  /** Companies and contacts this contact referred. */
  referredAccounts: Row[];
  referredContacts: Row[];
}

/** The companies and referrals around a contact. */
export async function contactRelations(ctx: Ctx, contactId: string): Promise<ContactRelations> {
  const c = await rec.get(ctx, 'Contact', contactId);
  const [relations, referredAccounts, referredContacts] = await Promise.all([
    rec.query(ctx, 'AccountContactRelation', { where: [{ field: 'ContactId', value: c.Id }], limit: 500 }).then((r) => r.records),
    rec.query(ctx, 'Account', { fields: ACCOUNT_FIELDS, where: [{ field: 'ReferredByContactId', value: c.Id }], orderBy: [{ field: 'Name' }], limit: 200 }).then((r) => r.records),
    rec.query(ctx, 'Contact', { fields: CONTACT_FIELDS, where: [{ field: 'ReferredByContactId', value: c.Id }], orderBy: [{ field: 'Name' }], limit: 200 }).then((r) => r.records),
  ]);
  const accounts = await byIds(ctx, 'Account', [c.AccountId, ...relations.map((r) => r.AccountId)], ACCOUNT_FIELDS);
  const companies: RelatedAccount[] = [];
  for (const r of relations) {
    const account = accounts.get(r.AccountId as string);
    if (!account || account.Id === c.AccountId) continue;
    companies.push({ relationId: r.Id as string, role: String(r.Role ?? 'Other'), isActive: r.IsActive !== false, notes: text(r.Notes), account });
  }
  companies.sort((x, y) => String(x.account.Name).localeCompare(String(y.account.Name)));
  return {
    account: accounts.get(c.AccountId as string) ?? null, companies,
    referredBy: typeof c.ReferredByContactId === 'string' ? await rec.get(ctx, 'Contact', c.ReferredByContactId).catch(() => null) : null,
    referredAccounts, referredContacts,
  };
}

/**
 * Relates a contact to a company with a role (crm.manage). One relationship per pair: naming the pair again changes the
 * role and notes. A contact who already works at the company needs no relationship and is refused.
 */
export async function relate(ctx: Ctx, input: { account: string; contact: string; role?: string; notes?: string }): Promise<Row> {
  const role = input.role ?? 'Other';
  if (!(ACCOUNT_CONTACT_ROLES as readonly string[]).includes(role)) throw invalid(`"${role}" is not a relationship role.`, `Use one of ${ACCOUNT_CONTACT_ROLES.join(', ')}.`);
  return withTx(ctx, async (tx) => {
    const account = await rec.resolve(tx, 'Account', input.account);
    const contact = await rec.resolve(tx, 'Contact', input.contact);
    if (contact.AccountId === account.Id) throw invalid(`${contact.Name} already works at ${account.Name}.`, 'Relationships are for people connected to a company they do not work at.');
    const notes = input.notes?.trim() || null;
    const existing = (await rec.query(tx, 'AccountContactRelation', { where: [{ field: 'AccountId', value: account.Id }, { field: 'ContactId', value: contact.Id }], limit: 1 })).records[0];
    if (existing) return rec.update(tx, 'AccountContactRelation', existing.Id as string, { Role: role, IsActive: true, ...(input.notes !== undefined ? { Notes: notes } : {}) });
    return rec.create(tx, 'AccountContactRelation', { Name: `${contact.Name} · ${account.Name}`, AccountId: account.Id, ContactId: contact.Id, Role: role, IsActive: true, Notes: notes });
  });
}

/** Removes a relationship between a contact and a company (crm.manage). */
export async function unrelate(ctx: Ctx, relation: string): Promise<void> {
  await rec.remove(ctx, 'AccountContactRelation', relation);
}

/** Sets or clears who referred a company or a contact (crm.manage). A contact cannot refer themselves. */
export async function setReferrer(ctx: Ctx, input: { type: 'Account' | 'Contact'; id: string; referrer: string | null }): Promise<Row> {
  return withTx(ctx, async (tx) => {
    const referrer = input.referrer ? await rec.resolve(tx, 'Contact', input.referrer) : null;
    if (referrer && input.type === 'Contact' && referrer.Id === input.id) throw invalid('A contact cannot be their own referrer.', 'Pick the person who made the introduction.');
    return rec.update(tx, input.type, input.id, { ReferredByContactId: referrer ? referrer.Id : null });
  });
}
