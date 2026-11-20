import type { PermissionKey } from './permissions';

export type FieldKind =
  | 'Id' | 'Text' | 'LongText' | 'Email' | 'Phone' | 'Url' | 'Boolean' | 'Integer'
  | 'Currency' | 'Duration' | 'Quantity' | 'Date' | 'DateTime' | 'Picklist' | 'Lookup' | 'Json' | 'IdList';

export interface FieldDef {
  kind: FieldKind;
  label?: string;
  help?: string;
  required?: boolean;
  /** Target object for a Lookup. */
  ref?: string;
  /** Fixed picklist values. Omit on a Picklist for values held as PicklistValue rows (editable in Settings). */
  values?: readonly string[];
  /** Permission needed to see this field anywhere: screens, exports, MCP results and audit detail alike. */
  readPerm?: PermissionKey;
  /** Set by the service layer or a roll-up; never accepted from a caller. */
  computed?: boolean;
  /** Settable on create only. */
  immutable?: boolean;
  /** Never returned by any screen, export or tool. */
  secret?: boolean;
  default?: unknown;
  system?: boolean;
  /** Text and LongText only: maximum characters (defaults 500 and 20,000). */
  maxLength?: number;
}

type Opts = Omit<FieldDef, 'kind'>;
const mk = (kind: FieldKind) => (o: Opts = {}): FieldDef => ({ kind, ...o });

export const f = {
  id: mk('Id'), text: mk('Text'), long: mk('LongText'), email: mk('Email'), phone: mk('Phone'), url: mk('Url'),
  bool: mk('Boolean'), int: mk('Integer'), money: mk('Currency'), minutes: mk('Duration'), qty: mk('Quantity'),
  date: mk('Date'), datetime: mk('DateTime'), json: mk('Json'), idList: mk('IdList'),
  pick: (values?: readonly string[], o: Opts = {}): FieldDef => ({ kind: 'Picklist', values, ...o }),
  ref: (ref: string, o: Opts = {}): FieldDef => ({ kind: 'Lookup', ref, ...o }),
};

export const SYSTEM_FIELDS: Record<string, FieldDef> = {
  Id: f.id({ system: true, computed: true }),
  Name: f.text({ system: true, label: 'Name' }),
  OwnerId: f.ref('User', { system: true, label: 'Owner' }),
  CreatedDate: f.datetime({ system: true, computed: true, label: 'Created' }),
  CreatedById: f.ref('User', { system: true, computed: true, label: 'Created by' }),
  LastModifiedDate: f.datetime({ system: true, computed: true, label: 'Last modified' }),
  LastModifiedById: f.ref('User', { system: true, computed: true, label: 'Last modified by' }),
  SystemModstamp: f.datetime({ system: true, computed: true }),
  IsDeleted: f.bool({ system: true, computed: true }),
  DeletedDate: f.datetime({ system: true, computed: true }),
};

export interface ObjectDef {
  name: string;
  prefix: string;
  table: string;
  label: string;
  plural: string;
  group: 'Core' | 'Commercial' | 'Delivery' | 'Financial' | 'Board' | 'Integration' | 'Collaboration' | 'Platform' | 'CRM' | 'Marketing' | 'Automation'
    | 'Reports';
  fields: Record<string, FieldDef>;
  /** Permission to read rows; null means any signed-in user. */
  read: PermissionKey | null;
  /** Permission to write rows through the record verbs. */
  write: PermissionKey | null;
  /** Extra permission per record verb, on top of `write`: create, or edit (which also covers delete and undelete). */
  verbs?: { create: PermissionKey; edit: PermissionKey };
  /** False: only a task-shaped service may write (close snapshots, grants, cost rates, audit). */
  genericWrite?: boolean;
  /** Hidden from describe and the record verbs entirely. */
  internal?: boolean;
  /** Field holding the ProjectId, used to apply the "Assigned projects" scope. */
  projectField?: string;
  /**
   * Rows are visible only to their user unless the caller holds `viewAll` (omitted: nobody sees others' rows).
   * Update and delete of another user's row also need `editAll` (omitted: nobody may).
   */
  ownerScope?: { field: string; viewAll?: PermissionKey; editAll?: PermissionKey; sharedField?: string };
  /**
   * Rows hang off other records through Id fields (ledger facts about a deal or contact). A caller sees a row only when,
   * for each entry, they can read `object` and the row `field` points at is inside their row scope of it. Omitted: no effect.
   * `ownerScope.sharedField` (above): a row whose boolean field is true is visible to every reader, not only its owner.
   */
  scopeVia?: { field: string; object: string }[];
  /**
   * Rows hang off another record through `TargetType` + `TargetId` (comments, attachments). A caller sees a row only
   * when they can read the target object and the target row is inside their row scope.
   */
  targetScope?: true;
  /**
   * High-volume, append-only facts. System fields are only Id and CreatedDate; no record-verb writes, no per-row
   * audit, no write listeners. Written only by `ledger.append`. Readable through query/get with normal permissions.
   */
  ledger?: true;
  /** Adds a `Custom` jsonb field holding values for this object's CustomField definitions. */
  customFields?: true;
  /** Fields indexed for full-text search, in weight order. See src/platform/search.ts. */
  searchable?: string[];
  autoNumber?: { field: string; prefix: string; pad: number };
  /** Unique among rows that are not deleted. */
  uniques?: string[][];
  appendOnly?: boolean;
  /**
   * Fields whose values must never reach the append-only audit log for this row (mailbox-derived content). Returning
   * 'Name' also blanks the audit row's RecordName. Evaluated on the full row before and after the change.
   */
  auditOmit?: (row: Record<string, unknown>) => string[] | null;
}

export const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
export const col = (field: string) => snake(field);

const LEDGER_FIELDS: Record<string, FieldDef> = { Id: SYSTEM_FIELDS.Id!, CreatedDate: SYSTEM_FIELDS.CreatedDate! };

export function defineObject(def: Omit<ObjectDef, 'table'> & { table?: string }): ObjectDef {
  const system = def.ledger ? LEDGER_FIELDS : SYSTEM_FIELDS;
  const custom: Record<string, FieldDef> = def.customFields ? { Custom: f.json({ label: 'Custom fields', help: 'Values keyed by CustomField ApiName. Call describe_object for the definitions.' }) } : {};
  return {
    genericWrite: !def.ledger, ...def, table: def.table ?? snake(def.name), fields: { ...system, ...def.fields, ...custom },
  };
}
