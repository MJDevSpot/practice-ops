'use client';

import { Download } from 'lucide-react';
import { useState, useTransition } from 'react';
import type { FilterOp, ReportSpec } from '@/marketing/reports-types';
import { useAct } from '@/components/shell';
import { Button, Card, EmptyState, cx } from '@/components/ui';
import type { Result } from './format';
import { VIS, Viz, type Result1, type Vis } from './viz';

type Row = Record<string, unknown>;
export interface BuilderField { name: string; label: string; type: string; ref?: string }
export interface BuilderObject { object: string; label: string; fields: BuilderField[]; dateFields: string[]; picks: Record<string, string[]> }
type Tiles = { reportId: string; width: 1 | 2 | 3 }[];

const FNS = ['count', 'sum', 'avg', 'min', 'max'] as const;
const OPS: { value: FilterOp; label: string }[] = [
  { value: 'eq', label: 'is' }, { value: 'ne', label: 'is not' }, { value: 'gt', label: 'greater than' }, { value: 'gte', label: 'at least' },
  { value: 'lt', label: 'less than' }, { value: 'lte', label: 'at most' }, { value: 'contains', label: 'contains' }, { value: 'in', label: 'is one of (commas)' },
  { value: 'isNull', label: 'is empty' }, { value: 'notNull', label: 'is not empty' },
];
const PRESETS = [
  ['', 'Any time'], ['last_7_days', 'Last 7 days'], ['last_30_days', 'Last 30 days'], ['last_90_days', 'Last 90 days'],
  ['this_quarter', 'This quarter'], ['last_quarter', 'Last quarter'], ['this_year', 'This year'],
] as const;
const NUMERIC = new Set(['Integer', 'Currency', 'Duration', 'Quantity']);
const TABS = [{ key: 'build', label: 'Build' }, { key: 'saved', label: 'Saved reports' }, { key: 'dash', label: 'Dashboards' }] as const;
type Tab = (typeof TABS)[number]['key'];
const text = (v: unknown) => (v === null || v === undefined ? '' : String(v));

interface Filter { field: string; op: FilterOp; value: string }
interface Actions {
  run: (spec: ReportSpec) => Result<Result1>;
  save: (input: { id?: string; name: string; spec: ReportSpec; visualization?: string; shared?: boolean }) => Result<Row>;
  runSaved: (id: string) => Result<Result1>;
  remove: (id: string) => Result<{ deleted: true }>;
  saveDashboard: (input: { id?: string; name: string; tiles: Tiles; shared?: boolean }) => Result<Row>;
  runDashboard: (id: string) => Result<{ tiles: (Result1 & { reportId: string; name: string })[] }>;
  removeDashboard: (id: string) => Result<{ deleted: true }>;
}

/**
 * The Analytics screen: a report builder over the allowed objects and fields, saved reports, and dashboards whose tiles run
 * as the viewer. Report names, field labels and cell values are rendered as text only.
 */
export function AnalyticsView({ objects, reports: r0, dashboards: d0, canEdit, canExport, actions }: {
  objects: BuilderObject[]; reports: Row[]; dashboards: Row[]; canEdit: boolean; canExport: boolean; actions: Actions;
}) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [tab, setTab] = useState<Tab>('build');
  const [reports, setReports] = useState(r0);
  const [dashboards, setDashboards] = useState(d0);

  // Builder state
  const [object, setObject] = useState(objects[0]?.object ?? '');
  const o = objects.find((x) => x.object === object);
  const [mode, setMode] = useState<'list' | 'summary'>('list');
  const [columns, setColumns] = useState<string[]>([]);
  const [groups, setGroups] = useState<{ field: string; bucket: string }[]>([]);
  const [measures, setMeasures] = useState<{ fn: (typeof FNS)[number]; field: string }[]>([{ fn: 'count', field: '' }]);
  const [filters, setFilters] = useState<Filter[]>([]);
  const [dateField, setDateField] = useState('');
  const [preset, setPreset] = useState('');
  const [sortField, setSortField] = useState('');
  const [dir, setDir] = useState<'asc' | 'desc'>('desc');
  const [vis, setVis] = useState<Vis>('Table');
  const [result, setResult] = useState<Result1 | null>(null);
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  const [editing, setEditing] = useState<string | undefined>();
  // Saved / dashboards state
  const [opened, setOpened] = useState<{ title: string; vis: Vis; result: Result1 } | null>(null);
  const [board, setBoard] = useState<{ title: string; tiles: (Result1 & { reportId: string; name: string })[] } | null>(null);
  const [dName, setDName] = useState('');
  const [dShared, setDShared] = useState(false);
  const [picked, setPicked] = useState<Record<string, 1 | 2 | 3>>({});

  const typeOf = (f: string) => o?.fields.find((x) => x.name === f)?.type ?? 'Text';
  const spec = (): ReportSpec => {
    const s: ReportSpec = { v: 1, object: object as ReportSpec['object'] };
    if (mode === 'list') s.columns = columns.length ? columns : (o?.fields.slice(0, 5).map((f) => f.name) ?? []);
    else {
      s.groupBy = groups.filter((g) => g.field).map((g) => ({ field: g.field, ...(g.bucket ? { bucket: g.bucket as 'day' } : {}) }));
      s.measures = (measures.length ? measures : [{ fn: 'count' as const, field: '' }]).map((m) => ({ fn: m.fn, ...(m.field ? { field: m.field } : {}) }));
    }
    const fs = filters.filter((f) => f.field).map((f) => ({
      field: f.field, op: f.op,
      ...(f.op === 'isNull' || f.op === 'notNull' ? {} : { value: f.op === 'in' ? f.value.split(',').map((x) => x.trim()).filter(Boolean) : NUMERIC.has(typeOf(f.field)) && f.op !== 'contains' ? Number(f.value) : f.value }),
    }));
    if (fs.length) s.filters = fs;
    if (dateField && preset) s.dateRange = { field: dateField, preset: preset as 'last_7_days' };
    if (sortField) s.sort = [{ field: sortField, dir }];
    return s;
  };
  const run = () => start(async () => { const r = await act(actions.run(spec())); if (r) setResult(r); });
  const save = () => start(async () => {
    const r = await act(actions.save({ id: editing, name, spec: spec(), visualization: vis, shared }), 'Report saved.');
    if (r) { setReports((p) => [r, ...p.filter((x) => x.Id !== r.Id)]); setEditing(text(r.Id)); }
  });
  const toggle = <T,>(list: T[], v: T) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const exportHref = `/marketing/analytics/export?spec=${encodeURIComponent(JSON.stringify(spec()))}`;
  const sel = (id: string, label: string, value: string, set: (v: string) => void, options: { value: string; label: string }[], blank?: string) => (
    <div><label className="label" htmlFor={id}>{label}</label>
      <select id={id} className="field" value={value} onChange={(e) => set(e.target.value)}>{blank !== undefined && <option value="">{blank}</option>}{options.map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}</select></div>
  );
  const fieldOpts = (o?.fields ?? []).map((f) => ({ value: f.name, label: f.label }));

  const loadReport = (row: Row) => {
    const s = row.Spec as ReportSpec;
    setObject(s.object); setMode(s.columns ? 'list' : 'summary'); setColumns(s.columns ?? []);
    setGroups((s.groupBy ?? []).map((g) => ({ field: g.field, bucket: g.bucket ?? '' })));
    setMeasures((s.measures ?? []).map((m) => ({ fn: m.fn, field: m.field ?? '' })));
    setFilters((s.filters ?? []).map((f) => ({ field: f.field, op: f.op, value: Array.isArray(f.value) ? f.value.join(', ') : text(f.value) })));
    setDateField(s.dateRange?.field ?? ''); setPreset(s.dateRange?.preset ?? ''); setSortField(s.sort?.[0]?.field ?? ''); setDir(s.sort?.[0]?.dir ?? 'desc');
    setVis(VIS.includes(row.Visualization as Vis) ? (row.Visualization as Vis) : 'Table'); setName(text(row.Name)); setShared(row.Shared === true); setEditing(text(row.Id)); setResult(null); setTab('build');
  };

  return (
    <>
      <nav aria-label="Analytics sections" className="mb-4 flex flex-wrap gap-1 border-b border-rule">
        {TABS.map((t) => (
          <button key={t.key} type="button" onClick={() => setTab(t.key)} aria-current={t.key === tab ? 'page' : undefined}
            className={cx('-mb-px border-b-2 px-4 py-2 text-[15px] font-semibold', t.key === tab ? 'border-navy text-ink' : 'border-transparent text-ink-soft hover:text-ink')}>{t.label}</button>
        ))}
      </nav>

      {tab === 'build' && (
        <>
          <Card className="mb-4 space-y-4 p-4">
            <div className="flex flex-wrap items-end gap-3">
              {sel('rb-object', 'Report on', object, (v) => { setObject(v); setColumns([]); setGroups([]); setMeasures([{ fn: 'count', field: '' }]); setFilters([]); setDateField(''); setSortField(''); setResult(null); },
                objects.map((x) => ({ value: x.object, label: x.label })))}
              {sel('rb-mode', 'Show', mode, (v) => setMode(v as 'list' | 'summary'), [{ value: 'list', label: 'A list of records' }, { value: 'summary', label: 'A summary (groups and totals)' }])}
              {sel('rb-vis', 'As', vis, (v) => setVis(v as Vis), VIS.map((v) => ({ value: v, label: v })))}
            </div>

            {mode === 'list' ? (
              <fieldset>
                <legend className="label">Columns (none picked shows the first five)</legend>
                <div className="flex max-h-40 flex-wrap gap-x-4 gap-y-1 overflow-y-auto">
                  {(o?.fields ?? []).map((f) => (
                    <label key={f.name} className="flex items-center gap-1.5 text-[14px] text-ink"><input type="checkbox" checked={columns.includes(f.name)} onChange={() => setColumns(toggle(columns, f.name))} />{f.label}</label>
                  ))}
                </div>
              </fieldset>
            ) : (
              <>
                <div>
                  <div className="label">Group by</div>
                  {groups.map((g, i) => (
                    <div key={i} className="mb-2 flex flex-wrap items-end gap-2">
                      {sel(`rb-g${i}`, 'Field', g.field, (v) => setGroups(groups.map((x, j) => (j === i ? { ...x, field: v } : x))), fieldOpts, 'Choose')}
                      {o?.dateFields.includes(g.field) && sel(`rb-b${i}`, 'By', g.bucket, (v) => setGroups(groups.map((x, j) => (j === i ? { ...x, bucket: v } : x))),
                        ['day', 'week', 'month', 'quarter'].map((b) => ({ value: b, label: b })), 'Exact')}
                      <Button size="sm" aria-label={`Remove group ${i + 1}`} onClick={() => setGroups(groups.filter((_, j) => j !== i))}>Remove</Button>
                    </div>
                  ))}
                  <Button size="sm" onClick={() => setGroups([...groups, { field: '', bucket: '' }])}>Add group</Button>
                </div>
                <div>
                  <div className="label">Measures</div>
                  {measures.map((m, i) => (
                    <div key={i} className="mb-2 flex flex-wrap items-end gap-2">
                      {sel(`rb-m${i}`, 'Function', m.fn, (v) => setMeasures(measures.map((x, j) => (j === i ? { ...x, fn: v as 'sum' } : x))), FNS.map((x) => ({ value: x, label: x })))}
                      {sel(`rb-mf${i}`, 'Of', m.field, (v) => setMeasures(measures.map((x, j) => (j === i ? { ...x, field: v } : x))), fieldOpts, m.fn === 'count' ? 'Records' : 'Choose')}
                      <Button size="sm" aria-label={`Remove measure ${i + 1}`} onClick={() => setMeasures(measures.filter((_, j) => j !== i))}>Remove</Button>
                    </div>
                  ))}
                  <Button size="sm" onClick={() => setMeasures([...measures, { fn: 'count', field: '' }])}>Add measure</Button>
                </div>
              </>
            )}

            <div>
              <div className="label">Filters</div>
              {filters.map((f, i) => (
                <div key={i} className="mb-2 flex flex-wrap items-end gap-2">
                  {sel(`rb-f${i}`, 'Field', f.field, (v) => setFilters(filters.map((x, j) => (j === i ? { ...x, field: v } : x))), fieldOpts, 'Choose')}
                  {sel(`rb-fo${i}`, 'Is', f.op, (v) => setFilters(filters.map((x, j) => (j === i ? { ...x, op: v as FilterOp } : x))), OPS.map((x) => ({ value: x.value, label: x.label })))}
                  {f.op !== 'isNull' && f.op !== 'notNull' && (
                    <div><label className="label" htmlFor={`rb-fv${i}`}>Value</label>
                      <input id={`rb-fv${i}`} className="field" value={f.value} maxLength={200} onChange={(e) => setFilters(filters.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} /></div>
                  )}
                  <Button size="sm" aria-label={`Remove filter ${i + 1}`} onClick={() => setFilters(filters.filter((_, j) => j !== i))}>Remove</Button>
                </div>
              ))}
              <Button size="sm" onClick={() => setFilters([...filters, { field: '', op: 'eq', value: '' }])}>Add filter</Button>
            </div>

            <div className="flex flex-wrap items-end gap-3">
              {sel('rb-df', 'Date field', dateField, setDateField, (o?.dateFields ?? []).map((d) => ({ value: d, label: o?.fields.find((x) => x.name === d)?.label ?? d })), 'None')}
              {sel('rb-dp', 'Date range', preset, setPreset, PRESETS.map(([v, l]) => ({ value: v, label: l })))}
              {sel('rb-sf', 'Sort by', sortField, setSortField, fieldOpts, 'Default')}
              {sel('rb-sd', 'Order', dir, (v) => setDir(v as 'asc'), [{ value: 'desc', label: 'High to low' }, { value: 'asc', label: 'Low to high' }])}
            </div>

            <div className="flex flex-wrap items-end gap-3 border-t border-rule-soft pt-4">
              <Button variant="primary" disabled={pending || !object} onClick={run}>Run</Button>
              {canExport && <a className="inline-flex h-9 items-center gap-2 rounded-md border border-rule bg-surface px-3 text-[14px] font-semibold text-ink" download href={exportHref}><Download aria-hidden className="size-4" />Download CSV</a>}
              {canEdit && (
                <>
                  <div><label className="label" htmlFor="rb-name">Report name</label><input id="rb-name" className="field" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} /></div>
                  <label className="flex items-center gap-1.5 pb-2 text-[14px] text-ink"><input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />Share with everyone who views reports</label>
                  <Button disabled={pending || !name.trim()} onClick={save}>{editing ? 'Save changes' : 'Save report'}</Button>
                  {editing && <Button disabled={pending} onClick={() => { setEditing(undefined); setName(''); }}>Save as new</Button>}
                </>
              )}
            </div>
          </Card>
          {result && <Viz vis={vis} result={result} />}
        </>
      )}

      {tab === 'saved' && (
        <>
          {reports.length === 0 ? <Card><EmptyState title="No saved reports">Build a report, then save it to find it here.</EmptyState></Card> : (
            <Card className="mb-4 overflow-x-auto">
              <table className="w-full">
                <thead><tr><th className="th">Name</th><th className="th">On</th><th className="th">Shared</th><th className="th"><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>{reports.map((rep) => (
                  <tr key={text(rep.Id)} className="row">
                    <td className="td">{text(rep.Name)}</td><td className="td">{text((rep.Spec as ReportSpec | undefined)?.object)}</td><td className="td">{rep.Shared === true ? 'Yes' : 'No'}</td>
                    <td className="td text-right">
                      <span className="inline-flex gap-1">
                        <Button size="sm" aria-label={`Run ${text(rep.Name)}`} disabled={pending} onClick={() => start(async () => {
                          const x = await act(actions.runSaved(text(rep.Id)));
                          if (x) setOpened({ title: text(rep.Name), vis: VIS.includes(rep.Visualization as Vis) ? (rep.Visualization as Vis) : 'Table', result: x });
                        })}>Run</Button>
                        {canEdit && <Button size="sm" aria-label={`Edit ${text(rep.Name)}`} disabled={pending} onClick={() => loadReport(rep)}>Edit</Button>}
                        {canExport && <a className="inline-flex h-8 items-center rounded-md border border-rule bg-surface px-3 text-[13px] font-semibold text-ink" download aria-label={`Download CSV of ${text(rep.Name)}`} href={`/marketing/analytics/export?reportId=${encodeURIComponent(text(rep.Id))}`}>CSV</a>}
                        {canEdit && <Button size="sm" aria-label={`Delete ${text(rep.Name)}`} disabled={pending} onClick={() => start(async () => {
                          if (await act(actions.remove(text(rep.Id)), 'Report deleted.')) setReports((p) => p.filter((x) => x.Id !== rep.Id));
                        })}>Delete</Button>}
                      </span>
                    </td>
                  </tr>
                ))}</tbody>
              </table>
            </Card>
          )}
          {opened && <><h2 className="mb-2 text-[15px] font-semibold text-ink">{opened.title}</h2><Viz vis={opened.vis} result={opened.result} /></>}
        </>
      )}

      {tab === 'dash' && (
        <>
          {dashboards.length === 0 ? <Card className="mb-4"><EmptyState title="No dashboards">Pick saved reports below to make one.</EmptyState></Card> : (
            <Card className="mb-4 overflow-x-auto">
              <table className="w-full">
                <thead><tr><th className="th">Name</th><th className="th">Tiles</th><th className="th">Shared</th><th className="th"><span className="sr-only">Actions</span></th></tr></thead>
                <tbody>{dashboards.map((d) => (
                  <tr key={text(d.Id)} className="row">
                    <td className="td">{text(d.Name)}</td><td className="td num">{Array.isArray(d.Tiles) ? d.Tiles.length : 0}</td><td className="td">{d.Shared === true ? 'Yes' : 'No'}</td>
                    <td className="td text-right"><span className="inline-flex gap-1">
                      <Button size="sm" aria-label={`Open ${text(d.Name)}`} disabled={pending} onClick={() => start(async () => { const x = await act(actions.runDashboard(text(d.Id))); if (x) setBoard({ title: text(d.Name), tiles: x.tiles }); })}>Open</Button>
                      {canEdit && <Button size="sm" aria-label={`Delete ${text(d.Name)}`} disabled={pending} onClick={() => start(async () => {
                        if (await act(actions.removeDashboard(text(d.Id)), 'Dashboard deleted.')) setDashboards((p) => p.filter((x) => x.Id !== d.Id));
                      })}>Delete</Button>}
                    </span></td>
                  </tr>
                ))}</tbody>
              </table>
            </Card>
          )}
          {board && (
            <section aria-label={board.title} className="mb-6">
              <h2 className="mb-2 text-[15px] font-semibold text-ink">{board.title}</h2>
              {board.tiles.length === 0 ? <p className="text-[15px] text-ink-soft">None of this dashboard&apos;s reports can be shown to you.</p> : (
                <div className="grid gap-4 md:grid-cols-3">
                  {board.tiles.map((t) => {
                    const w = (dashboards.find((d) => text(d.Name) === board.title)?.Tiles as Tiles | undefined)?.find((x) => x.reportId === t.reportId)?.width ?? 1;
                    const rep = reports.find((x) => x.Id === t.reportId);
                    return (
                      <Card key={t.reportId} className={cx('p-4', w === 3 ? 'md:col-span-3' : w === 2 ? 'md:col-span-2' : '')}>
                        <h3 className="mb-2 text-[15px] font-semibold text-ink">{t.name}</h3>
                        <Viz vis={VIS.includes(rep?.Visualization as Vis) ? (rep?.Visualization as Vis) : 'Table'} result={t} />
                      </Card>
                    );
                  })}
                </div>
              )}
            </section>
          )}
          {canEdit && (
            <Card className="max-w-2xl space-y-3 p-4">
              <h2 className="text-[15px] font-semibold text-ink">New dashboard</h2>
              <div><label className="label" htmlFor="db-name">Name</label><input id="db-name" className="field" value={dName} maxLength={200} onChange={(e) => setDName(e.target.value)} /></div>
              <fieldset>
                <legend className="label">Reports (up to 12)</legend>
                {reports.length === 0 && <p className="text-[15px] text-ink-soft">Save a report first.</p>}
                {reports.map((rep) => {
                  const id = text(rep.Id);
                  return (
                    <div key={id} className="mb-1 flex items-center gap-3">
                      <label className="flex items-center gap-1.5 text-[14px] text-ink"><input type="checkbox" checked={id in picked} onChange={() => setPicked(id in picked ? Object.fromEntries(Object.entries(picked).filter(([k]) => k !== id)) : { ...picked, [id]: 1 })} />{text(rep.Name)}</label>
                      {id in picked && (
                        <select aria-label={`Width of ${text(rep.Name)}`} className="field w-28" value={picked[id]} onChange={(e) => setPicked({ ...picked, [id]: Number(e.target.value) as 1 | 2 | 3 })}>
                          <option value={1}>Narrow</option><option value={2}>Wide</option><option value={3}>Full</option>
                        </select>
                      )}
                    </div>
                  );
                })}
              </fieldset>
              <label className="flex items-center gap-1.5 text-[14px] text-ink"><input type="checkbox" checked={dShared} onChange={(e) => setDShared(e.target.checked)} />Share with everyone who views reports</label>
              <Button variant="primary" disabled={pending || !dName.trim() || Object.keys(picked).length === 0} onClick={() => start(async () => {
                const r = await act(actions.saveDashboard({ name: dName, tiles: Object.entries(picked).map(([reportId, width]) => ({ reportId, width })), shared: dShared }), 'Dashboard saved.');
                if (r) { setDashboards((p) => [r, ...p]); setDName(''); setPicked({}); }
              })}>Save dashboard</Button>
            </Card>
          )}
        </>
      )}
    </>
  );
}
