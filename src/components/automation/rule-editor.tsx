'use client';

import { Plus, X } from 'lucide-react';
import { useState } from 'react';
import { Button } from '../ui';
import type { BuilderOptions } from './options';

type Rule = Record<string, unknown>;
type Cond = { field: string; op: string; value: string };
const OPS: [string, string][] = [['eq', 'is'], ['ne', 'is not'], ['gt', 'is more than'], ['gte', 'is at least'], ['lt', 'is less than'], ['lte', 'is at most'],
  ['contains', 'contains'], ['in', 'is one of (comma separated)'], ['isNull', 'is empty'], ['notNull', 'is not empty']];
const NO_VALUE = new Set(['isNull', 'notNull']);

/** Reads a rule made only of field tests (one test, or all/any of several) into rows; null when it is anything richer. */
function toRows(rule: Rule | null): { mode: 'all' | 'any'; rows: Cond[] } | null {
  if (!rule) return { mode: 'all', rows: [] };
  const leaf = (n: unknown): Cond | null => {
    const r = n as Rule;
    if (!r || typeof r.field !== 'string' || Object.keys(r).some((k) => !['field', 'op', 'value'].includes(k))) return null;
    return { field: r.field, op: String(r.op ?? 'eq'), value: Array.isArray(r.value) ? r.value.join(', ') : r.value == null ? '' : String(r.value) };
  };
  const single = leaf(rule);
  if (single) return { mode: 'all', rows: [single] };
  const mode = Array.isArray(rule.all) ? 'all' : Array.isArray(rule.any) ? 'any' : null;
  if (!mode || Object.keys(rule).length !== 1) return null;
  const rows = (rule[mode] as unknown[]).map(leaf);
  return rows.every((x) => x) ? { mode, rows: rows as Cond[] } : null;
}
function fromRows(mode: 'all' | 'any', rows: Cond[]): Rule | null {
  const nodes = rows.filter((r) => r.field).map((r) => {
    const n: Rule = { field: r.field, op: r.op };
    if (!NO_VALUE.has(r.op)) n.value = r.op === 'in' ? r.value.split(',').map((x) => x.trim()).filter(Boolean) : r.value;
    return n;
  });
  if (!nodes.length) return null;
  return nodes.length === 1 ? nodes[0]! : { [mode]: nodes };
}

/** Edits a segment rule as rows of "field, test, value". A richer rule (nested, lists, engagement) is edited as JSON so nothing is lost. */
export function RuleEditor({ id, rule, onChange, fields }: { id: string; rule: Rule | null; onChange: (r: Rule | null) => void; fields: BuilderOptions['fields']['Contact'] }) {
  const [parsed] = useState(() => toRows(rule));
  const [local, setLocal] = useState(parsed ?? { mode: 'all' as const, rows: [] as Cond[] });
  const [json, setJson] = useState(() => JSON.stringify(rule ?? {}, null, 2));
  const [jsonErr, setJsonErr] = useState('');
  if (!parsed) {
    return (
      <div>
        <label className="label" htmlFor={`${id}-json`}>Rule (JSON)</label>
        <textarea id={`${id}-json`} className="field min-h-32 font-mono text-[13px]" value={json} onChange={(e) => {
          setJson(e.target.value);
          try { onChange(JSON.parse(e.target.value) as Rule); setJsonErr(''); } catch { setJsonErr('That is not valid JSON yet.'); }
        }} />
        {jsonErr && <p className="mt-1 text-[13px] text-signal" role="alert">{jsonErr}</p>}
      </div>
    );
  }
  const rows = local.rows;
  const set = (next: Cond[], mode: 'all' | 'any' = local.mode) => { setLocal({ mode, rows: next }); onChange(fromRows(mode, next)); };
  return (
    <div className="space-y-2">
      {rows.length > 1 && (
        <div>
          <label className="label" htmlFor={`${id}-mode`}>Match</label>
          <select id={`${id}-mode`} className="field" value={local.mode} onChange={(e) => set(rows, e.target.value as 'all' | 'any')}>
            <option value="all">All of these</option><option value="any">Any of these</option>
          </select>
        </div>
      )}
      {rows.map((r, i) => (
        <div key={i} className="flex flex-wrap items-end gap-2">
          <div className="min-w-[140px] flex-1">
            <label className="label" htmlFor={`${id}-f${i}`}>Field</label>
            <select id={`${id}-f${i}`} className="field" value={r.field} onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, field: e.target.value } : x)))}>
              <option value="">Choose a field</option>
              {fields.map((f) => <option key={f.name} value={f.name}>{f.label}</option>)}
            </select>
          </div>
          <div>
            <label className="label" htmlFor={`${id}-o${i}`}>Test</label>
            <select id={`${id}-o${i}`} className="field" value={r.op} onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, op: e.target.value } : x)))}>
              {OPS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </div>
          {!NO_VALUE.has(r.op) && (
            <div className="min-w-[120px] flex-1">
              <label className="label" htmlFor={`${id}-v${i}`}>Value</label>
              <input id={`${id}-v${i}`} className="field" value={r.value} onChange={(e) => set(rows.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
            </div>
          )}
          <Button type="button" variant="ghost" size="sm" aria-label="Remove this test" onClick={() => set(rows.filter((_, j) => j !== i))}><X className="size-4" aria-hidden /></Button>
        </div>
      ))}
      <Button type="button" size="sm" onClick={() => set([...rows, { field: '', op: 'eq', value: '' }])}><Plus className="size-4" aria-hidden />Add a test</Button>
    </div>
  );
}
