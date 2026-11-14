import { fmtHours, fmtMoney, fmtQty } from '../../platform/money';
import { crm, has, records, type Ctx } from '../../services';

/** Server-side helpers shared by the Contact, Deal and Account pages and their actions. Services only; no React. */

type Row = Record<string, unknown>;
export type RecordType = 'Contact' | 'Account' | 'Deal';
export interface Target { type: RecordType; id: string }
export interface LogForm { type: 'Call' | 'Meeting' | 'Email' | 'Note' | 'Task'; subject: string; body?: string; dueDate?: string }
export type LogInput = Parameters<typeof crm.activity.logActivity>[1];

/** The page that shows a record, so an action can refresh it. */
export const pathFor = (t: Target): string => (t.type === 'Contact' ? `/crm/contacts/${t.id}` : t.type === 'Deal' ? `/crm/deals/${t.id}` : `/accounts/${t.id}`);

/** The `logActivity` input for a form filled in on a record page. A blank subject is refused with a plain sentence. */
export function logInput(target: Target, f: LogForm): LogInput {
  const subject = f.subject.trim();
  if (!subject) throw new Error('Give the activity a subject.');
  return {
    type: f.type, subject, links: [{ type: target.type, ref: target.id }],
    ...(f.body?.trim() ? { body: f.body.trim() } : {}), ...(f.type === 'Task' && f.dueDate ? { dueDate: f.dueDate } : {}),
  };
}

/**
 * Deals that name a contact, either as primary contact or through a DealContact row, each once, newest close date
 * last. Only deals the caller can read appear; a deal outside the caller's scope is skipped, never an error.
 */
export async function contactDeals(ctx: Ctx, contactId: string): Promise<Row[]> {
  const ids = new Set<string>();
  if (!has(ctx, 'crm.view')) return [];
  const primary = await records.query(ctx, 'Deal', { where: [{ field: 'PrimaryContactId', value: contactId }], limit: 200 });
  for (const d of primary.records) ids.add(d.Id as string);
  if (has(ctx, 'crm.viewAll')) {
    const links = await records.query(ctx, 'DealContact', { where: [{ field: 'ContactId', value: contactId }], limit: 200 });
    for (const l of links.records) ids.add(l.DealId as string);
  } else {
    // Sellers cannot read DealContact directly; look through the deals they can see.
    const mine = await records.query(ctx, 'Deal', { fields: ['Name'], limit: 200 });
    for (const d of mine.records) {
      if (ids.has(d.Id as string)) continue;
      const links = await crm.scope.childRows(ctx, 'DealContact', d.Id as string).catch(() => []);
      if (links.some((l) => l.ContactId === contactId)) ids.add(d.Id as string);
    }
  }
  const out: Row[] = [];
  for (const id of ids) {
    const d = await records.get(ctx, 'Deal', id).catch(() => null);
    if (d) out.push(d);
  }
  return out.sort((a, b) => String(a.CloseDate ?? '').localeCompare(String(b.CloseDate ?? '')));
}

/** User Id to display name for the Ids given; Ids the caller cannot resolve are left out. */
export async function userNames(ctx: Ctx, ids: unknown[]): Promise<Map<string, string>> {
  const want = [...new Set(ids.filter((i): i is string => typeof i === 'string' && i !== ''))];
  const out = new Map<string, string>();
  if (!want.length) return out;
  try {
    const r = await records.query(ctx, 'User', { where: [{ field: 'Id', op: 'in', value: want }], fields: ['Name'], limit: 200 });
    for (const u of r.records) out.set(u.Id as string, String(u.Name ?? ''));
  } catch { /* names are a nicety */ }
  return out;
}

/** Stage Id to stage name, for stage changes on a deal timeline. */
export async function stageNames(ctx: Ctx): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    for (const s of (await records.query(ctx, 'PipelineStage', { fields: ['Name'], limit: 500 })).records) out.set(s.Id as string, String(s.Name ?? ''));
  } catch { /* shown as "a stage" */ }
  return out;
}

export interface Prop { label: string; value: string }

const HIDDEN = new Set(['Id', 'Name', 'CreatedById', 'LastModifiedDate', 'LastModifiedById', 'SystemModstamp', 'IsDeleted', 'DeletedDate', 'ImportKey', 'MergedIntoId', 'Custom']);

function show(kind: string, v: unknown): string | null {
  if (v == null || v === '') return null;
  switch (kind) {
    case 'Currency': return fmtMoney(Number(v));
    case 'Duration': return fmtHours(Number(v));
    case 'Quantity': return fmtQty(Number(v));
    case 'Boolean': return v ? 'Yes' : 'No';
    case 'DateTime': return String(v).slice(0, 16).replace('T', ' ');
    case 'Json': case 'IdList': return null;
    default: return String(v);
  }
}

/**
 * The visible properties of a record, custom fields last. Lookups show the name of what they point at when the caller
 * can read it; `omit` drops fields the page shows elsewhere. Fields the caller cannot see are not in the row, so
 * they are not here either.
 */
export async function propertyList(ctx: Ctx, object: string, row: Row, omit: string[] = []): Promise<Prop[]> {
  const d = await records.describeObject(ctx, object);
  const names = await userNames(ctx, [row.OwnerId]);
  const out: Prop[] = [];
  for (const fd of d.fields) {
    if (HIDDEN.has(fd.name) || omit.includes(fd.name)) continue;
    let value: string | null;
    if (fd.type === 'Lookup') {
      const id = row[fd.name];
      if (typeof id !== 'string') continue;
      if (fd.name === 'OwnerId') value = names.get(id) ?? null;
      else value = fd.referenceTo ? String((await records.get(ctx, fd.referenceTo, id).catch(() => null))?.Name ?? '') || null : null;
    } else value = show(fd.type, row[fd.name]);
    if (value) out.push({ label: fd.label ?? String(fd.name).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/ Id$/, ''), value });
  }
  const custom = row.Custom && typeof row.Custom === 'object' ? (row.Custom as Row) : {};
  for (const c of d.customFields) {
    const v = show(c.kind === 'Boolean' ? 'Boolean' : c.kind === 'Currency' ? 'Currency' : 'Text', custom[c.apiName]);
    if (v) out.push({ label: c.label, value: v });
  }
  return out;
}
