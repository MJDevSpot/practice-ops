'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import type { Result } from '@/app/actions';
import { importFieldsAction, parseCsvAction, type ImportObject } from './crm-actions';

/** The import itself goes through a route handler with its own maxDuration (300 s), not a server action. */
async function importCsvRequest(input: { object: ImportObject; csv: string; mapping: Record<string, string>; onDuplicate: 'skip' | 'update' | 'create'; dryRun: boolean }): Promise<Result<unknown>> {
  try {
    const res = await fetch('/api/crm/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
    return (await res.json()) as Result<unknown>;
  } catch {
    return { ok: false, error: { code: 'INTERNAL', message: 'The import could not reach the server. Nothing was changed.', hint: 'Try again.' } };
  }
}

interface Field { name: string; label: string; required: boolean }
interface Report {
  dryRun: boolean; rows: number; created: number; updated: number; skipped: number; matchedExisting: number;
  errors: { row: number; field?: string; message: string }[];
  duplicates: { row: number; matchId: string; reason: string }[];
}
type Policy = 'skip' | 'update' | 'create';

const OBJECTS: ImportObject[] = ['Contact', 'Account', 'Deal'];
const POLICIES: [Policy, string][] = [['skip', 'Skip them'], ['update', 'Update the existing record'], ['create', 'Create anyway']];
const MAX_BYTES = 2 * 1024 * 1024;

/** Upload or paste, map columns, dry run, run. Nothing is written until the dry-run report has been shown. */
export function ImportSection() {
  const act = useAct();
  const [pending, start] = useTransition();
  const [object, setObject] = useState<ImportObject>('Contact');
  const [csv, setCsv] = useState('');
  const [parsed, setParsed] = useState<{ header: string[]; rows: number; preview: string[][] } | null>(null);
  const [fields, setFields] = useState<Field[]>([]);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [policy, setPolicy] = useState<Policy>('skip');
  const [report, setReport] = useState<Report | null>(null);
  const reset = () => { setParsed(null); setReport(null); setMapping({}); };

  const load = (text: string, obj: ImportObject) => start(async () => {
    setReport(null);
    const p = await act(parseCsvAction(text));
    const f = await act(importFieldsAction(obj));
    if (!p || !f) return;
    setParsed(p); setFields(f.fields);
    // Pre-map columns whose header matches a field name or label.
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const m: Record<string, string> = {};
    for (const h of p.header) { const hit = f.fields.find((x: Field) => norm(x.name) === norm(h) || norm(x.label) === norm(h)); if (hit) m[h] = hit.name; }
    setMapping(m);
  });
  const run = (dryRun: boolean) => start(async () => {
    const r = await act(importCsvRequest({ object, csv, mapping, onDuplicate: policy, dryRun }), dryRun ? undefined : (d) => ({ title: `Imported: ${(d as Report).created} created, ${(d as Report).updated} updated` }));
    if (r) setReport(r as Report);
  });
  const mapped = Object.values(mapping).filter(Boolean).length;

  return (
    <section>
      <h2 className="text-[19px] text-ink">CSV import</h2>
      <p className="mb-3 text-[15px] text-ink-soft">Bring in contacts, accounts or deals. You see a dry run first; nothing is saved until you run it for real. Up to 2,000 rows and 2 MB.</p>
      <Card className="p-5">
        <div className="grid gap-3 sm:grid-cols-[200px_1fr]">
          <div><label className="label" htmlFor="imp-obj">Import</label>
            <select id="imp-obj" className="field" value={object} onChange={(e) => { setObject(e.target.value as ImportObject); reset(); }}>{OBJECTS.map((o) => <option key={o} value={o}>{o}s</option>)}</select></div>
          <div><label className="label" htmlFor="imp-file">CSV file</label>
            <input id="imp-file" type="file" accept=".csv,text/csv" className="field h-auto py-2" onChange={async (e) => {
              const file = e.target.files?.[0]; if (!file) return;
              if (file.size > MAX_BYTES) { await act(Promise.resolve({ ok: false as const, error: { code: 'VALIDATION', message: 'The file is larger than 2 MB.', hint: 'Split it into smaller files.' } })); return; }
              const text = await file.text(); setCsv(text); load(text, object);
            }} /></div>
        </div>
        <label className="label mt-3" htmlFor="imp-paste">Or paste CSV</label>
        <textarea id="imp-paste" className="field num h-28 py-2" value={csv} onChange={(e) => { setCsv(e.target.value); reset(); }} placeholder={'First Name,Last Name,Email\nAda,Lovelace,ada@example.com'} />
        <Button className="mt-3" variant="secondary" disabled={pending || !csv.trim()} onClick={() => load(csv, object)}>Read columns</Button>

        {parsed && (
          <div className="mt-5 border-t border-rule-soft pt-4">
            <div className="mb-2 font-semibold">Map columns <span className="font-normal text-ink-soft">({parsed.rows} data rows)</span></div>
            <div className="grid gap-2 sm:grid-cols-2">
              {parsed.header.map((h) => (
                <div key={h}>
                  <label className="label" htmlFor={`map-${h}`}>{h || '(blank)'} <span className="font-normal">e.g. {parsed.preview[0]?.[parsed.header.indexOf(h)] ?? ''}</span></label>
                  <select id={`map-${h}`} className="field" value={mapping[h] ?? ''} onChange={(e) => { setMapping({ ...mapping, [h]: e.target.value }); setReport(null); }}>
                    <option value="">Do not import</option>
                    {fields.map((f) => <option key={f.name} value={f.name}>{f.label}{f.required ? ' (required)' : ''}</option>)}
                  </select>
                </div>
              ))}
            </div>
            <div className="mt-3 sm:max-w-xs"><label className="label" htmlFor="imp-dup">When a row matches an existing record</label>
              <select id="imp-dup" className="field" value={policy} onChange={(e) => { setPolicy(e.target.value as Policy); setReport(null); }}>{POLICIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button variant="secondary" disabled={pending || mapped === 0} onClick={() => run(true)}>Dry run</Button>
              <Button variant="decision" disabled={pending || !report || !report.dryRun || report.errors.length > 0} onClick={() => run(false)}>Run the import</Button>
            </div>
            {report && <ReportView r={report} />}
          </div>
        )}
      </Card>
    </section>
  );
}

function ReportView({ r }: { r: Report }) {
  return (
    <div className="mt-4" role="status">
      <div className="font-semibold">{r.dryRun ? 'Dry run: nothing has been saved' : 'Import finished'}</div>
      <p className="text-[15px] text-ink-soft">{r.rows} rows: {r.created} to create, {r.updated} to update, {r.skipped} skipped, {r.matchedExisting} matched an existing record.</p>
      {r.errors.length > 0 && (
        <div className="mt-2"><div className="text-[14px] font-semibold text-signal">{r.errors.length} row problem{r.errors.length === 1 ? '' : 's'}. Fix the file, then dry run again.</div>
          <ul className="mt-1 max-h-48 overflow-y-auto text-[14px]">{r.errors.slice(0, 50).map((e, i) => <li key={i}>Row {e.row}{e.field ? `, ${e.field}` : ''}: {e.message}</li>)}</ul></div>
      )}
      {r.duplicates.length > 0 && (
        <div className="mt-2"><div className="text-[14px] font-semibold text-ink">{r.duplicates.length} possible duplicate{r.duplicates.length === 1 ? '' : 's'}</div>
          <ul className="mt-1 max-h-48 overflow-y-auto text-[14px] text-ink-soft">{r.duplicates.slice(0, 50).map((d, i) => <li key={i}>Row {d.row} matches an existing record ({d.reason}).</li>)}</ul></div>
      )}
    </div>
  );
}
