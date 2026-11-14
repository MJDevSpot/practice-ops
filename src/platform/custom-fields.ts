/**
 * Custom fields (package 0.3). Definitions are CustomField rows; values live in the object's `Custom` jsonb field.
 * records.ts calls into this module to validate, read, filter and sort `Custom.<ApiName>`. records.ts loads this
 * module lazily, so the static import of records below is one-way and forms no cycle.
 */
import { sql } from 'drizzle-orm';
import { rows } from '../db/client';
import type { Ctx } from './context';
import { invalid } from './errors';
import { OBJECT_LIST, objectByName, OBJECTS, type CUSTOM_FIELD_KINDS } from './objects';
import { coerceAs, registerHooks } from './records';

export type CustomFieldKind = (typeof CUSTOM_FIELD_KINDS)[number];
export const CUSTOM_API_NAME = /^[A-Z][A-Za-z0-9]{0,39}$/;

export interface CustomFieldDef {
  apiName: string;
  label: string;
  kind: CustomFieldKind;
  /** Picklist values; null for other kinds. */
  options: string[] | null;
  helpText: string | null;
  sortOrder: number;
}

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const sorted = (v: Record<string, unknown>) => Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** Active definitions for an object, ordered by SortOrder then ApiName. Empty for objects without `customFields`. */
export async function customFieldsFor(ctx: Ctx, objectName: string): Promise<CustomFieldDef[]> {
  const o = objectByName(objectName);
  if (!o?.customFields) return [];
  const found = await rows(ctx.db, sql`select "api_name", "label", "kind", "options", "help_text", "sort_order" from "custom_field"
    where "object_name" = ${o.name} and "is_active" and not "is_deleted" order by "sort_order", "api_name"`);
  return found.map((r) => ({
    apiName: r.api_name, label: r.label, kind: r.kind, helpText: r.help_text ?? null, sortOrder: Number(r.sort_order ?? 0),
    options: r.kind === 'Picklist' && Array.isArray(r.options) ? r.options.map(String) : null,
  }));
}

/**
 * Validates a `Custom` patch against the definitions: unknown or inactive ApiName → VALIDATION; each value checked
 * as its kind (Integer/Currency safe integers, Date YYYY-MM-DD, Picklist one of options, …). null removes a key.
 * Returns the merged object to store.
 */
export function mergeCustomValues(defs: CustomFieldDef[], prev: Record<string, unknown> | null, patch: unknown): Record<string, unknown> {
  // Values of inactive definitions stay stored (reads hide them), so reactivating a field brings its data back.
  const out: Record<string, unknown> = isPlain(prev) ? { ...prev } : {};
  if (patch == null) return sorted(out);
  if (!isPlain(patch)) throw invalid('Custom must be an object of values keyed by custom field ApiName.', 'Call describe_object for the definitions.');
  const byName = new Map(defs.map((d) => [d.apiName, d]));
  for (const [k, v] of Object.entries(patch)) {
    const d = byName.get(k);
    if (!d) throw invalid(`There is no custom field "${k}".`, 'Call describe_object for the active custom fields.', { field: `Custom.${k}` });
    // Picklist with no options accepts nothing: fail closed.
    const value = coerceAs(`Custom.${k}`, k, { kind: d.kind, values: d.kind === 'Picklist' ? d.options ?? [] : undefined }, v);
    if (value == null) delete out[k];
    else out[k] = value;
  }
  return sorted(out);
}

registerHooks('CustomField', {
  async beforeSave(_ctx, next, prev) {
    if (typeof next.ApiName !== 'string' || !CUSTOM_API_NAME.test(next.ApiName)) {
      throw invalid('ApiName must start with a capital letter and use only letters and digits, at most 40 characters.', 'For example Tier or RenewalDate.');
    }
    const target = typeof next.ObjectName === 'string' && Object.hasOwn(OBJECTS, next.ObjectName) ? OBJECTS[next.ObjectName] : undefined;
    if (!target?.customFields) {
      throw invalid(`Custom fields cannot be added to "${String(next.ObjectName)}".`, `Use one of: ${OBJECT_LIST.filter((o) => o.customFields).map((o) => o.name).join(', ')}.`);
    }
    if (next.Kind === 'Picklist') {
      const opts = next.Options;
      if (!Array.isArray(opts) || opts.length === 0 || opts.length > 200 || opts.some((x) => typeof x !== 'string' || !x.trim() || x.trim().length > 200)) {
        throw invalid('A picklist custom field needs Options: a list of 1 to 200 non-empty text values.');
      }
      const clean = opts.map((x: string) => x.trim());
      if (new Set(clean).size !== clean.length) throw invalid('Picklist Options must not repeat a value.');
      next.Options = clean;
    } else if (next.Options != null && !(Array.isArray(next.Options) && next.Options.length === 0)) {
      throw invalid('Options apply only to picklist custom fields.');
    } else {
      next.Options = null;
    }
    // Name follows the Label unless someone set it to something else.
    if (!prev) next.Name ??= next.Label;
    else if (prev.Name === prev.Label && next.Name === prev.Name) next.Name = next.Label;
  },
});
