import { notFound } from 'next/navigation';
import { screenCtx } from '@/auth/session';
import { NewContactButton } from '@/components/crm/new-record';
import { PageHeader } from '@/components/ui';
import { crm, has, OpsError, records } from '@/services';
import { ListScreen, type FieldMeta } from '../list-client';
import { DEFAULT_COLUMNS, isListObject, parseListState, type ListFilter, type ListSort } from '../logic';

export const metadata = { title: 'CRM lists' };

/** Fields that are set by the system or hold structured data; they are shown but never offered for bulk edit. */
const NOT_BULK = new Set(['Id', 'Name', 'CreatedDate', 'CreatedById', 'LastModifiedDate', 'LastModifiedById', 'SystemModstamp', 'IsDeleted', 'DeletedDate', 'Custom', 'ImportKey']);
const NOT_BULK_KINDS = new Set(['Json', 'IdList', 'Lookup', 'Id']);

export default async function ListPage({ params, searchParams }: { params: Promise<{ object: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { object } = await params;
  if (!isListObject(object)) notFound();
  const ctx = await screenCtx();
  if (!has(ctx, 'crm.view')) notFound();
  const state = parseListState(await searchParams);
  const [desc, views] = await Promise.all([records.describeObject(ctx, object), crm.views.listViews(ctx, object)]);
  const meta = records.describeObjects(ctx).find((o) => o.name === object);
  const canWrite = !!meta?.writable;
  const fields: FieldMeta[] = desc.fields.map((f) => ({
    name: f.name, label: f.label ?? f.name, kind: f.type, options: f.picklistValues ? [...f.picklistValues] : undefined,
    editable: canWrite && !f.readOnly && !f.createOnly && !NOT_BULK.has(f.name) && !NOT_BULK_KINDS.has(f.type),
  }));
  const visible = new Set(fields.map((f) => f.name));

  const view = views.find((v) => v.Id === state.view) ?? null;
  const viewCols = Array.isArray(view?.Columns) ? (view.Columns as string[]) : [];
  const keep = (c: string) => visible.has(c) || c.startsWith('Custom.');
  const columns = (state.columns.length ? state.columns : viewCols.length ? viewCols : DEFAULT_COLUMNS[object]).filter(keep);
  const filters = (state.filters.length ? state.filters : Array.isArray(view?.Filters) ? view.Filters : []) as ListFilter[];
  const sort = (state.sort.length ? state.sort : Array.isArray(view?.Sort) ? view.Sort : []) as ListSort[];
  if (!columns.length) columns.push('Name');

  let rows: Record<string, unknown>[] = [];
  let next: string | null = null;
  let error: string | null = null;
  try {
    if (view && !state.edited) {
      // The saved view runs exactly as saved; its own columns win, so show what it returned.
      const r = await crm.views.runView(ctx, { view: view.Id as string, limit: 50, cursor: state.cursor ?? undefined });
      rows = r.rows; next = r.next;
    } else {
      const flat = columns.filter((c) => !c.startsWith('Custom.'));
      const r = await records.query(ctx, object, {
        fields: [...flat, ...(columns.some((c) => c.startsWith('Custom.')) && visible.has('Custom') ? ['Custom'] : [])],
        where: filters.filter((f) => f.field) as never, orderBy: sort, limit: 50, cursor: state.cursor ?? undefined,
      });
      rows = r.records; next = r.nextCursor;
    }
  } catch (e) {
    if (!(e instanceof OpsError)) throw e;
    error = `${e.message}${e.hint ? ` ${e.hint}` : ''}`;
  }

  // Lookup columns show the name of the record they point at, not its Id. A record the person may not read keeps its Id.
  const refOf = new Map(desc.fields.filter((f) => f.type === 'Lookup' && f.referenceTo).map((f) => [f.name, f.referenceTo as string]));
  const wanted = new Map<string, Set<string>>();
  for (const c of columns) {
    const ref = refOf.get(c);
    if (!ref) continue;
    for (const r of rows) if (typeof r[c] === 'string' && r[c]) (wanted.get(ref) ?? wanted.set(ref, new Set()).get(ref)!).add(r[c] as string);
  }
  const names = new Map<string, string>();
  await Promise.all([...wanted].map(async ([ref, ids]) => {
    try {
      const found = await records.query(ctx, ref, { fields: ['Name'], where: [{ field: 'Id', op: 'in', value: [...ids] }], limit: 200 });
      for (const n of found.records) if (typeof n.Name === 'string' && n.Name) names.set(n.Id as string, n.Name);
    } catch (e) {
      if (!(e instanceof OpsError)) throw e;
    }
  }));
  if (names.size) rows = rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, refOf.has(k) && typeof v === 'string' ? names.get(v) ?? v : v])));

  return (
    <>
      <PageHeader eyebrow="CRM" title={desc.plural} actions={object === 'Contact' ? <NewContactButton ctx={ctx} /> : undefined} lead={view ? `Saved view: ${String(view.Name)}` : 'Every record you can see. Filter, then save the result as a view.'} />
      <ListScreen
        object={object} plural={desc.plural} fields={fields} activeView={view ? (view.Id as string) : null}
        views={views.map((v) => ({ id: v.Id as string, name: v.Name as string, visibility: v.Visibility as string, mine: v.OwnerId === ctx.actor.userId }))}
        filters={filters} columns={columns} sort={sort} rows={rows} cursor={state.cursor} next={next}
        canExport={has(ctx, 'crm.export')} canWrite={canWrite} error={error} edited={state.edited}
      />
    </>
  );
}
