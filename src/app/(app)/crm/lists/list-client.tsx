'use client';

import { Download, Plus, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct, useToast } from '@/components/shell';
import { Button, Card, cx, EmptyState } from '@/components/ui';
import { bulkUpdateAction, saveViewAction } from './actions';
import { AddToCampaign } from './add-to-campaign';
import { cellText, FILTER_OPS, listQuery, rowHref, type ListFilter, type ListSort } from './logic';

export interface FieldMeta { name: string; label: string; kind: string; options?: string[]; editable: boolean }
export interface ViewMeta { id: string; name: string; visibility: string; mine: boolean }
type Row = Record<string, unknown>;

interface Props {
  object: string; plural: string; fields: FieldMeta[]; views: ViewMeta[]; activeView: string | null;
  filters: ListFilter[]; columns: string[]; sort: ListSort[]; rows: Row[]; cursor: string | null; next: string | null;
  canExport: boolean; canWrite: boolean; error: string | null; edited: boolean;
}

/** Filters, columns, sort and the saved-view picker. Everything is kept in the address, so a list can be shared as a link. */
function Controls(p: Props) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [filters, setFilters] = useState<ListFilter[]>(p.filters);
  const [columns, setColumns] = useState<string[]>(p.columns);
  const [sort, setSort] = useState<ListSort[]>(p.sort);
  const [name, setName] = useState('');
  const [visibility, setVisibility] = useState<'Private' | 'Shared'>('Private');
  const base = `/crm/lists/${p.object}`;
  const label = (f: string) => p.fields.find((x) => x.name === f)?.label ?? f;
  const apply = () => router.push(base + listQuery({ view: p.activeView, filters: filters.filter((f) => f.field), columns, sort }));
  const save = () => start(async () => {
    const view = await act(saveViewAction({ object: p.object, name, visibility, filters: filters.filter((f) => f.field), columns, sort }), 'View saved');
    if (view) { setName(''); router.push(`${base}?view=${(view as { Id: string }).Id}`); router.refresh(); }
  });
  const patchFilter = (i: number, patch: Partial<ListFilter>) => setFilters(filters.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  const noValue = (op?: string) => op === 'isNull' || op === 'notNull';

  return (
    <Card className="mb-4 p-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[200px] flex-1 sm:max-w-xs">
          <label className="label" htmlFor="view-picker">Saved view</label>
          <select id="view-picker" className="field" value={p.activeView ?? ''} onChange={(e) => router.push(base + listQuery({ view: e.target.value || null }))}>
            <option value="">All</option>
            {p.views.map((v) => <option key={v.id} value={v.id}>{v.name}{v.visibility === 'Shared' ? ' (shared)' : ''}{v.mine ? '' : ' · from a teammate'}</option>)}
          </select>
        </div>
        {p.canExport && (p.activeView && !p.edited
          ? <a className="inline-flex h-10 items-center gap-2 rounded-md border border-rule bg-surface px-4 text-[15px] font-semibold text-ink shadow-card hover:border-ink/40"
              href={`${base}/export?view=${p.activeView}`} download><Download className="size-4" aria-hidden /> Export CSV</a>
          : <span className="pb-2 text-[13px] text-ink-soft">Open a saved view to export it as CSV.</span>)}
      </div>

      <details className="mt-4" open={filters.length > 0}>
        <summary className="cursor-pointer text-[15px] font-semibold text-ink">Filters{filters.length ? ` (${filters.length})` : ''}</summary>
        <div className="mt-3 space-y-2">
          {filters.map((f, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <select aria-label="Filter field" className="field w-full sm:w-44" value={f.field} onChange={(e) => patchFilter(i, { field: e.target.value })}>
                <option value="">Field…</option>
                {p.fields.map((x) => <option key={x.name} value={x.name}>{x.label}</option>)}
              </select>
              <select aria-label="Filter operator" className="field w-36" value={f.op ?? 'eq'} onChange={(e) => patchFilter(i, { op: e.target.value })}>
                {FILTER_OPS.map((o) => <option key={o.op} value={o.op}>{o.label}</option>)}
              </select>
              {!noValue(f.op) && <input aria-label="Filter value" className="field min-w-0 flex-1 sm:w-48" value={String(f.value ?? '')} onChange={(e) => patchFilter(i, { value: e.target.value })} />}
              <button type="button" aria-label="Remove filter" className="rounded p-2 text-ink-soft hover:bg-ink/[0.06]" onClick={() => setFilters(filters.filter((_, j) => j !== i))}><X className="size-4" /></button>
            </div>
          ))}
          <Button size="sm" variant="ghost" onClick={() => setFilters([...filters, { field: '', op: 'eq', value: '' }])}><Plus className="size-4" aria-hidden /> Add filter</Button>
        </div>
      </details>

      <details className="mt-3">
        <summary className="cursor-pointer text-[15px] font-semibold text-ink">Columns and sort</summary>
        <div className="mt-3 grid gap-4 md:grid-cols-2">
          <fieldset>
            <legend className="label">Columns</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-1.5">
              {p.fields.map((f) => (
                <label key={f.name} className="flex items-center gap-1.5 text-[14px] text-ink">
                  <input type="checkbox" checked={columns.includes(f.name)} onChange={(e) => setColumns(e.target.checked ? [...columns, f.name] : columns.filter((c) => c !== f.name))} />
                  {f.label}
                </label>
              ))}
            </div>
          </fieldset>
          <div>
            <span className="label">Sort by</span>
            <div className="flex gap-2">
              <select aria-label="Sort field" className="field" value={sort[0]?.field ?? ''} onChange={(e) => setSort(e.target.value ? [{ field: e.target.value, dir: sort[0]?.dir ?? 'asc' }] : [])}>
                <option value="">Newest first</option>
                {p.fields.map((f) => <option key={f.name} value={f.name}>{f.label}</option>)}
              </select>
              <select aria-label="Sort direction" className="field w-32" disabled={!sort.length} value={sort[0]?.dir ?? 'asc'} onChange={(e) => sort[0] && setSort([{ field: sort[0].field, dir: e.target.value as 'asc' | 'desc' }])}>
                <option value="asc">Ascending</option><option value="desc">Descending</option>
              </select>
            </div>
          </div>
        </div>
      </details>

      <div className="mt-4 flex flex-wrap items-end gap-2 border-t border-rule-soft pt-4">
        <Button variant="primary" onClick={apply}>Apply</Button>
        <div className="ml-auto flex flex-wrap items-end gap-2">
          <div>
            <label className="label" htmlFor="view-name">Save as view</label>
            <input id="view-name" className="field w-44" placeholder="View name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <select aria-label="Who can see this view" className="field w-32" value={visibility} onChange={(e) => setVisibility(e.target.value as 'Private' | 'Shared')}>
            <option value="Private">Private</option><option value="Shared">Shared</option>
          </select>
          <Button disabled={pending || !name.trim()} onClick={save}>Save view</Button>
        </div>
      </div>
      {columns.length > 0 && <p className="sr-only">Showing {columns.map(label).join(', ')}</p>}
    </Card>
  );
}

type Preview = { changed: number; errors: { id: string; message: string }[] };

/** Bulk edit of one field on the ticked rows: preview first (nothing saved), then apply. */
function BulkBar({ p, selected, clear }: { p: Props; selected: string[]; clear: () => void }) {
  const act = useAct();
  const toast = useToast();
  const router = useRouter();
  const [pending, start] = useTransition();
  const editable = p.fields.filter((f) => f.editable);
  const [field, setField] = useState('');
  const [value, setValue] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const fd = editable.find((f) => f.name === field);
  const reset = () => setPreview(null);
  const call = (dryRun: boolean) => start(async () => {
    const r = await act(bulkUpdateAction({ object: p.object, ids: selected, field, value, dryRun }));
    if (!r) return;
    const res = r as Preview;
    if (dryRun) return setPreview(res);
    if (res.errors.length) return setPreview(res);
    toast({ title: `${res.changed} ${res.changed === 1 ? 'record' : 'records'} updated` });
    setPreview(null); clear(); router.refresh();
  });
  return (
    <Card className="mb-4 border-ink/30 p-4" role="region" aria-label="Bulk edit">
      <div className="flex flex-wrap items-end gap-2">
        <span className="pb-2 text-[15px] font-semibold text-ink">{selected.length} selected</span>
        <div>
          <label className="label" htmlFor="bulk-field">Change</label>
          <select id="bulk-field" className="field w-48" value={field} onChange={(e) => { setField(e.target.value); setValue(''); reset(); }}>
            <option value="">Field…</option>
            {editable.map((f) => <option key={f.name} value={f.name}>{f.label}</option>)}
          </select>
        </div>
        {fd && (
          <div>
            <label className="label" htmlFor="bulk-value">To{fd.kind === 'Currency' ? ' (cents)' : ''}</label>
            {fd.options ? (
              <select id="bulk-value" className="field w-48" value={value} onChange={(e) => { setValue(e.target.value); reset(); }}>
                <option value="">Empty</option>{fd.options.map((o) => <option key={o} value={o}>{o}</option>)}
              </select>
            ) : fd.kind === 'Boolean' ? (
              <select id="bulk-value" className="field w-48" value={value} onChange={(e) => { setValue(e.target.value); reset(); }}>
                <option value="">Empty</option><option value="true">Yes</option><option value="false">No</option>
              </select>
            ) : (
              <input id="bulk-value" className="field w-48" value={value} placeholder="Leave empty to clear" onChange={(e) => { setValue(e.target.value); reset(); }} />
            )}
          </div>
        )}
        <Button disabled={pending || !field} onClick={() => call(true)}>Preview</Button>
        <Button variant="decision" disabled={pending || !preview || preview.errors.length > 0} onClick={() => call(false)}>Apply to {selected.length}</Button>
        <Button variant="ghost" onClick={clear}>Clear selection</Button>
      </div>
      {preview && (
        <div className="mt-3 text-[15px]" role="status">
          {preview.errors.length === 0
            ? <p className="text-ink">Preview: {preview.changed} of {selected.length} would change. Nothing has been saved yet.</p>
            : (
              <>
                <p className="font-semibold text-signal">Nothing would be saved: {preview.errors.length} {preview.errors.length === 1 ? 'record has' : 'records have'} a problem.</p>
                <ul className="mt-1 list-disc pl-5 text-ink-soft">
                  {preview.errors.slice(0, 10).map((e) => <li key={e.id}><span className="num">{e.id}</span>: {e.message}</li>)}
                  {preview.errors.length > 10 && <li>and {preview.errors.length - 10} more.</li>}
                </ul>
              </>
            )}
        </div>
      )}
    </Card>
  );
}

/** The saved-view screen for one object: controls, the paged table, row selection and bulk edit. */
export function ListScreen(p: Props) {
  const [selected, setSelected] = useState<string[]>([]);
  const meta = (c: string) => p.fields.find((f) => f.name === c);
  const label = (c: string) => meta(c)?.label ?? c.replace(/^Custom\./, '');
  const ids = p.rows.map((r) => String(r.Id));
  const all = ids.length > 0 && ids.every((i) => selected.includes(i));
  const value = (r: Row, c: string) => (c.startsWith('Custom.') ? (r.Custom as Row | null | undefined)?.[c.slice(7)] : r[c]);
  const toggle = (id: string) => setSelected(selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id]);
  const q = (cursor: string | null) => `/crm/lists/${p.object}${listQuery({ view: p.activeView, filters: p.edited ? p.filters : [], columns: p.edited ? p.columns : [], sort: p.edited ? p.sort : [], cursor })}`;
  return (
    <>
      <Controls {...p} />
      {p.canWrite && selected.length > 0 && <BulkBar p={p} selected={selected} clear={() => setSelected([])} />}
      {p.canWrite && p.object === 'Contact' && selected.length > 0 && <AddToCampaign ids={selected} />}
      {p.error ? (
        <Card className="p-5 text-ink" role="alert">{p.error}</Card>
      ) : p.rows.length === 0 ? (
        <Card><EmptyState title={`No ${p.plural.toLowerCase()} match`}>Change the filters or pick another view.</EmptyState></Card>
      ) : (
        <Card className="overflow-x-auto">
          <table className="w-full min-w-[560px] border-collapse">
            <thead>
              <tr>
                {p.canWrite && (
                  <th className="th w-10"><input type="checkbox" aria-label="Select all on this page" checked={all} onChange={() => setSelected(all ? selected.filter((s) => !ids.includes(s)) : [...new Set([...selected, ...ids])])} /></th>
                )}
                {p.columns.map((c) => <th key={c} className="th">{label(c)}</th>)}
              </tr>
            </thead>
            <tbody>
              {p.rows.map((r) => {
                const id = String(r.Id);
                const href = rowHref(p.object, id);
                return (
                  <tr key={id} className={cx('row', selected.includes(id) && 'bg-cloud/70')}>
                    {p.canWrite && <td className="td"><input type="checkbox" aria-label={`Select ${String(r.Name ?? id)}`} checked={selected.includes(id)} onChange={() => toggle(id)} /></td>}
                    {p.columns.map((c, i) => {
                      const text = cellText(meta(c)?.kind, value(r, c));
                      return (
                        <td key={c} className={cx('td', i > 0 && 'text-ink-soft')}>
                          {i === 0 && href ? <Link href={href} className="font-semibold text-ink underline decoration-rule underline-offset-4 hover:decoration-navy">{text}</Link> : text}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
      )}
      {(p.cursor || p.next) && (
        <nav className="mt-4 flex items-center justify-between text-[15px]" aria-label="Pages">
          {p.cursor ? <Link className="font-semibold text-ink underline underline-offset-4" href={q(null)}>First page</Link> : <span />}
          {p.next && <Link className="font-semibold text-ink underline underline-offset-4" href={q(p.next)}>Next page</Link>}
        </nav>
      )}
    </>
  );
}
