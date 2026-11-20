/** Pure helpers for the CRM list screens: no server or browser imports, so tests and client components can share them. */

export const LIST_OBJECTS = ['Contact', 'Account', 'Deal', 'Activity', 'Product'] as const;
export type ListObject = (typeof LIST_OBJECTS)[number];

export interface ListFilter { field: string; op?: string; value?: unknown }
export interface ListSort { field: string; dir?: 'asc' | 'desc' }
export interface ListState { view: string | null; filters: ListFilter[]; columns: string[]; sort: ListSort[]; cursor: string | null; edited: boolean }

/** Columns shown when a list has no saved view and no column choice. */
export const DEFAULT_COLUMNS: Record<ListObject, string[]> = {
  Contact: ['Name', 'AccountId', 'Title', 'Email', 'Phone', 'MobilePhone', 'OwnerId', 'LifecycleStage', 'LastEngagedAt'],
  Account: ['Name', 'Type', 'Industry', 'Phone', 'Website', 'BillingCity', 'BillingState', 'OwnerId', 'AnnualRevenue', 'Status'],
  Deal: ['Name', 'AccountId', 'Amount', 'CloseDate', 'StageId', 'Probability', 'ForecastCategory', 'Type', 'OwnerId', 'NextStep'],
  Activity: ['Name', 'Type', 'Status', 'DueDate'],
  Product: ['Name', 'Code'],
};

export const FILTER_OPS: { op: string; label: string }[] = [
  { op: 'eq', label: 'is' }, { op: 'ne', label: 'is not' }, { op: 'contains', label: 'contains' },
  { op: 'gt', label: 'is above' }, { op: 'lt', label: 'is below' }, { op: 'isNull', label: 'is empty' }, { op: 'notNull', label: 'is filled' },
];

export const isListObject = (s: string): s is ListObject => (LIST_OBJECTS as readonly string[]).includes(s);

/** The detail page a row opens, or null where no page exists (activities, products). */
export function rowHref(object: string, id: string): string | null {
  if (object === 'Contact') return `/crm/contacts/${id}`;
  if (object === 'Account') return `/accounts/${id}`;
  if (object === 'Deal') return `/crm/deals/${id}`;
  return null;
}

type Params = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** Reads the list's working state from the address. Anything unreadable is ignored, never an error. */
export function parseListState(sp: Params): ListState {
  let filters: ListFilter[] = [];
  const rawFilters = one(sp.filters);
  if (rawFilters) {
    try {
      const j: unknown = JSON.parse(rawFilters);
      if (Array.isArray(j)) filters = j.filter((f): f is ListFilter => !!f && typeof f === 'object' && typeof (f as ListFilter).field === 'string' && !!(f as ListFilter).field);
    } catch { /* ignore */ }
  }
  const columns = (one(sp.cols) ?? '').split(',').map((c) => c.trim()).filter(Boolean);
  const sort = (one(sp.sort) ?? '').split(',').filter(Boolean).map((s): ListSort => {
    const [field, dir] = s.split(':');
    return { field: field!, dir: dir === 'desc' ? 'desc' : 'asc' };
  });
  return { view: one(sp.view) || null, filters, columns, sort, cursor: one(sp.cursor) || null, edited: !!(filters.length || columns.length || sort.length) };
}

/** Builds the address query for a list state (view, filters, columns, sort); the cursor is added by the pager. */
export function listQuery(s: { view?: string | null; filters?: ListFilter[]; columns?: string[]; sort?: ListSort[]; cursor?: string | null }): string {
  const p = new URLSearchParams();
  if (s.view) p.set('view', s.view);
  if (s.filters?.length) p.set('filters', JSON.stringify(s.filters));
  if (s.columns?.length) p.set('cols', s.columns.join(','));
  if (s.sort?.length) p.set('sort', s.sort.map((x) => `${x.field}:${x.dir ?? 'asc'}`).join(','));
  if (s.cursor) p.set('cursor', s.cursor);
  const q = p.toString();
  return q ? `?${q}` : '';
}

const NUMERIC = new Set(['Integer', 'Currency', 'Duration', 'Quantity']);

/** Turns what was typed into the value a field takes. Empty clears the field. Throws a plain sentence when it cannot be read. */
export function coerceBulkValue(kind: string, raw: string): unknown {
  const s = raw.trim();
  if (s === '') return null;
  if (NUMERIC.has(kind)) {
    if (!/^-?\d+$/.test(s)) throw new Error(`"${raw}" is not a whole number. Enter cents, minutes or hundredths as a whole number.`);
    return Number(s);
  }
  if (kind === 'Boolean') return s === 'true' || s === 'yes';
  return raw;
}

/** What a cell shows: money in dollars, empty as a dash. */
export function cellText(kind: string | undefined, v: unknown): string {
  if (v == null || v === '') return '—';
  if (kind === 'Currency' && typeof v === 'number') return (v / 100).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
  if (kind === 'Boolean') return v ? 'Yes' : 'No';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
