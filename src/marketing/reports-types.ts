/**
 * Report spec and result types and the field allow-list the report compiler checks every spec against (PM-owned,
 * contract `docs/build/contract/crm-phase-5.md`). Identifiers in a compiled query come only from the registry.
 */
import type { FieldDef } from '../platform/fields';
import { OBJECTS } from '../platform/objects';

export type ReportObject = 'Contact' | 'Account' | 'Deal' | 'Campaign' | 'Activity' | 'FormSubmission' | 'Touchpoint'
  | 'AttributionResult' | 'AdSpendDaily' | 'Contract';
export const REPORT_OBJECTS: readonly ReportObject[] = [
  'Contact', 'Account', 'Deal', 'Campaign', 'Activity', 'FormSubmission', 'Touchpoint', 'AttributionResult', 'AdSpendDaily', 'Contract',
];
export type FilterOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in' | 'contains' | 'isNull' | 'notNull';
export type DatePreset = 'last_7_days' | 'last_30_days' | 'last_90_days' | 'this_quarter' | 'last_quarter' | 'this_year';

/** limit ≤ 10,000; groups ≤ 500. Fields are names from REPORT_ALLOW, or one-hop refs written `AccountId.Name`. */
export interface ReportSpec { v: 1; object: ReportObject; columns?: string[]; groupBy?: { field: string; bucket?: 'day' | 'week' | 'month' | 'quarter' }[];
  measures?: { fn: 'count' | 'sum' | 'avg' | 'min' | 'max'; field?: string }[]; filters?: { field: string; op: FilterOp; value?: unknown }[];
  dateRange?: { field: string; from?: string; to?: string; preset?: DatePreset };
  sort?: { field: string; dir: 'asc' | 'desc' }[]; limit?: number }
/** `hidden` names fields the viewer cannot see (dropped, not zeroed). */
export interface ReportResult { columns: { key: string; label: string; type: string }[]; rows: unknown[][]; hidden: string[]; truncated: boolean }

const NEVER: ReadonlySet<FieldDef['kind']> = new Set(['Json', 'LongText', 'IdList']);
const BOOKKEEPING = new Set(['IsDeleted', 'DeletedDate', 'SystemModstamp']);

/** A field a report may use: a plain scalar, never json, long text, id lists, secret or soft-delete bookkeeping. */
export function reportable(name: string, fd: FieldDef): boolean {
  return !NEVER.has(fd.kind) && !fd.secret && !BOOKKEEPING.has(name);
}

/** The allowed object a field points at: a Lookup's target, or for ledger `XId` fields the object named X. */
function refTarget(name: string, fd: FieldDef): ReportObject | null {
  const target = fd.kind === 'Lookup' ? fd.ref : fd.kind === 'Id' && name !== 'Id' && name.endsWith('Id') ? name.slice(0, -2) : undefined;
  return target && (REPORT_OBJECTS as readonly string[]).includes(target) ? (target as ReportObject) : null;
}

function allowFor(object: ReportObject): { fields: string[]; refs: Record<string, ReportObject>; dateFields: string[] } {
  const o = OBJECTS[object];
  if (!o) throw new Error(`REPORT_ALLOW: ${object} is not in the registry`);
  const entries = Object.entries(o.fields).filter(([n, fd]) => reportable(n, fd));
  const refs: Record<string, ReportObject> = {};
  for (const [n, fd] of entries) { const t = refTarget(n, fd); if (t) refs[n] = t; }
  return {
    fields: entries.map(([n]) => n),
    refs,
    dateFields: entries.filter(([, fd]) => fd.kind === 'Date' || fd.kind === 'DateTime').map(([n]) => n),
  };
}

/** Fields allowed per object: plain scalars and one-hop refs (`AccountId.Name`). json, long and secret fields never. */
export const REPORT_ALLOW: Record<ReportObject, { fields: string[]; refs: Record<string, ReportObject>; dateFields: string[] }> =
  Object.fromEntries(REPORT_OBJECTS.map((o) => [o, allowFor(o)])) as Record<ReportObject, { fields: string[]; refs: Record<string, ReportObject>; dateFields: string[] }>;
