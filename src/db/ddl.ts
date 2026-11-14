import { col, type FieldDef, type ObjectDef } from '../platform/fields';
import { OBJECTS } from '../platform/objects';

const SQL_TYPE: Record<FieldDef['kind'], string> = {
  Id: 'text', Text: 'text', LongText: 'text', Email: 'text', Phone: 'text', Url: 'text', Picklist: 'text', Lookup: 'text',
  Boolean: 'boolean', Integer: 'integer', Currency: 'bigint', Duration: 'bigint', Quantity: 'bigint',
  Date: 'date', DateTime: 'timestamptz', Json: 'jsonb', IdList: 'jsonb',
};
const NOT_NULL_SYSTEM = new Set(['Name', 'CreatedDate', 'LastModifiedDate', 'SystemModstamp', 'IsDeleted']);

function column(name: string, fd: FieldDef): string {
  if (name === 'Id') return '"id" text primary key';
  const notNull = fd.required || NOT_NULL_SYSTEM.has(name) ? ' not null' : '';
  const dflt = name === 'IsDeleted' ? ' default false' : '';
  return `"${col(name)}" ${SQL_TYPE[fd.kind]}${notNull}${dflt}`;
}

function table(o: ObjectDef): string {
  return `create table "${o.table}" (\n${Object.entries(o.fields).map(([n, fd]) => `  ${column(n, fd)}`).join(',\n')}\n);`;
}

function lookupDdl(o: ObjectDef, name: string, fd: FieldDef): string[] {
  if (fd.kind !== 'Lookup' || !fd.ref) return [];
  const target = OBJECTS[fd.ref];
  if (!target) throw new Error(`${o.name}.${name} references unknown object ${fd.ref}`);
  const out = [`alter table "${o.table}" add constraint "fk_${o.table}_${col(name)}" foreign key ("${col(name)}") references "${target.table}" ("id");`];
  if (!fd.system) out.push(`create index "ix_${o.table}_${col(name)}" on "${o.table}" ("${col(name)}");`);
  return out;
}

/**
 * DDL for a named set of new objects: tables, sequences, foreign keys, indexes and unique keys, exactly as the
 * registry declares them. Its output is pasted into a frozen migration; it never runs at startup.
 */
export function generateDdl(objects: ObjectDef[]): string {
  const out: string[] = [];
  for (const o of objects) {
    out.push(table(o));
    if (o.autoNumber) out.push(`create sequence "seq_${o.table}" start 1;`);
  }
  for (const o of objects) {
    for (const [name, fd] of Object.entries(o.fields)) out.push(...lookupDdl(o, name, fd));
    for (const u of o.uniques ?? []) {
      // A single nullable column stays null-distinct; in a composite key a null counts as a value.
      const exprs = u.map((n) => (o.fields[n]?.required || u.length === 1 ? `"${col(n)}"` : `(coalesce("${col(n)}"::text, ''))`));
      const live = o.ledger ? '' : ' where not "is_deleted"';
      out.push(`create unique index "ux_${o.table}_${u.map(col).join('_')}" on "${o.table}" (${exprs.join(', ')})${live};`);
    }
    out.push(o.ledger
      ? `create index "ix_${o.table}_created" on "${o.table}" ("created_date");`
      : `create index "ix_${o.table}_modstamp" on "${o.table}" ("system_modstamp");`);
  }
  return out.join('\n');
}

/** DDL for fields added to an existing object (new nullable columns, plus foreign keys for lookups). */
export function addColumnsDdl(o: ObjectDef, fields: string[]): string {
  const out: string[] = [];
  for (const name of fields) {
    const fd = o.fields[name];
    if (!fd) throw new Error(`${o.name} has no field ${name}`);
    if (fd.required) throw new Error(`${o.name}.${name}: a field added to an existing table must be optional`);
    out.push(`alter table "${o.table}" add column ${column(name, fd)};`);
    out.push(...lookupDdl(o, name, fd));
  }
  return out.join('\n');
}
