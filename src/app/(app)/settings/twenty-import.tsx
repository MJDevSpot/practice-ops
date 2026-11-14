'use client';

import Link from 'next/link';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import type { Result } from '@/app/actions';

const EXPECTED = ['company.csv', 'person.csv', 'opportunity.csv', 'opportunity-stages.csv', 'note.csv', 'note-targets.csv', 'task.csv', 'task-targets.csv'];
const REQUIRED = ['company.csv', 'person.csv'];
const OBJECTS: [string, string][] = [['companies', 'Companies'], ['people', 'People'], ['opportunities', 'Opportunities'], ['notes', 'Notes'], ['tasks', 'Tasks']];

interface Counts { source: number; created: number; updated: number; matchedExisting: number; skipped: number; errors: { id: string; message: string }[] }
interface Report {
  dryRun: boolean;
  objects: Record<string, Counts>;
  unresolved: unknown[]; system: unknown[]; lostReasonDefaulted: unknown[]; lastNameFromFirst: unknown[]; truncated: unknown[];
}
interface Outcome { report: Report; digest: string; files: { present: string[]; missing: string[] } }

const signature = (files: File[]) => files.map((f) => `${f.name}:${f.size}:${f.lastModified}`).sort().join('|');

/** The route reads multipart form data, so this is a fetch rather than a server action. */
async function send(files: File[], mode: 'check' | 'apply', extra: { digest?: string; acceptErrors?: boolean } = {}): Promise<Result<Outcome>> {
  const body = new FormData();
  body.set('mode', mode);
  if (extra.digest) body.set('digest', extra.digest);
  if (extra.acceptErrors) body.set('acceptErrors', 'true');
  for (const f of files) body.append('files', f, f.name);
  try {
    const res = await fetch('/api/crm/import-twenty', { method: 'POST', body });
    return (await res.json()) as Result<Outcome>;
  } catch {
    return { ok: false, error: { code: 'INTERNAL', message: 'The import could not reach the server. Nothing was changed.', hint: 'Try again.' } };
  }
}

/** Pick the Twenty export files, check them (nothing is saved), then import the same files. */
export function TwentyImportSection() {
  const act = useAct();
  const [pending, start] = useTransition();
  const [files, setFiles] = useState<File[]>([]);
  const [checked, setChecked] = useState<{ sig: string; out: Outcome } | null>(null);
  const [applied, setApplied] = useState<Outcome | null>(null);
  const [accept, setAccept] = useState(false);

  const names = new Set(files.map((f) => f.name));
  const unknown = files.filter((f) => !EXPECTED.includes(f.name));
  const ready = REQUIRED.every((n) => names.has(n)) && unknown.length === 0;
  const sig = signature(files);
  const current = checked && checked.sig === sig ? checked.out : null;
  const errors = current ? OBJECTS.reduce((n, [k]) => n + (current.report.objects[k]?.errors.length ?? 0), 0) : 0;

  const check = () => start(async () => {
    setApplied(null); setAccept(false);
    const out = await act(send(files, 'check'));
    if (out) setChecked({ sig, out }); else setChecked(null);
  });
  const run = () => start(async () => {
    if (!current) return;
    const out = await act(send(files, 'apply', { digest: current.digest, acceptErrors: accept }), (d) => ({ title: `Imported from Twenty: ${OBJECTS.reduce((n, [k]) => n + (d.report.objects[k]?.created ?? 0), 0)} records created` }));
    if (out) { setApplied(out); setChecked(null); }
  });

  return (
    <section>
      <h2 className="text-[19px] text-ink">Import from Twenty</h2>
      <p className="mb-3 text-[15px] text-ink-soft">Load a Twenty export into the CRM. Pick the CSV files, check them (nothing is saved), then import the same files. Up to 5 MB in total.</p>
      <Card className="p-5">
        <label className="label" htmlFor="twenty-files">Export files</label>
        <input id="twenty-files" type="file" multiple accept=".csv,text/csv" className="field h-auto py-2" onChange={(e) => {
          setFiles(Array.from(e.target.files ?? [])); setChecked(null); setApplied(null); setAccept(false);
        }} />
        <ul className="mt-3 grid gap-1 text-[14px] sm:grid-cols-2" aria-label="Expected files">
          {EXPECTED.map((n) => (
            <li key={n} className={names.has(n) ? 'text-ink' : 'text-ink-soft'}>
              <span aria-hidden>{names.has(n) ? '✓ ' : '– '}</span>{n}
              <span className="sr-only">{names.has(n) ? ' (picked)' : ' (not picked)'}</span>
              {!names.has(n) && REQUIRED.includes(n) ? <span className="text-signal"> (required)</span> : null}
            </li>
          ))}
        </ul>
        {unknown.length > 0 && <p className="mt-2 text-[14px] text-signal" role="alert">{unknown.length} picked file{unknown.length === 1 ? ' is' : 's are'} not part of a Twenty export and will be refused: {unknown.map((f) => f.name).join(', ')}.</p>}
        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="secondary" disabled={pending || !ready} onClick={check}>Check</Button>
          <Button variant="decision" disabled={pending || !current || (errors > 0 && !accept)} onClick={run}>Import</Button>
        </div>
        {current && errors > 0 && (
          <label className="mt-3 flex items-start gap-2 text-[14px] text-ink">
            <input type="checkbox" className="mt-1" checked={accept} onChange={(e) => setAccept(e.target.checked)} />
            <span>The check found {errors} row error{errors === 1 ? '' : 's'}. Import everything else anyway; those rows are left out.</span>
          </label>
        )}
        {current && <ReportView out={current} />}
        {applied && (
          <div className="mt-5 border-t border-rule-soft pt-4">
            <ReportView out={applied} />
            <p className="mt-3 text-[15px]"><Link className="font-semibold text-ink underline" href="/crm/pipeline">Open the pipeline</Link></p>
          </div>
        )}
      </Card>
    </section>
  );
}

function ReportView({ out }: { out: Outcome }) {
  const r = out.report;
  const all = OBJECTS.flatMap(([k, label]) => (r.objects[k]?.errors ?? []).map((e) => ({ ...e, label })));
  const notes: [string, number][] = [
    ['Sample rows skipped', r.system.length], ['Lost reasons defaulted to Other', r.lostReasonDefaulted.length], ['Last names taken from first names', r.lastNameFromFirst.length],
    ['Values cut to the field limit', r.truncated.length], ['References that point at nothing', r.unresolved.length],
  ];
  return (
    <div className="mt-5" role="status">
      <div className="font-semibold">{r.dryRun ? 'Check done: nothing has been saved' : 'Import finished'}</div>
      {out.files.missing.length > 0 && <p className="text-[14px] text-ink-soft">Not in this upload: {out.files.missing.join(', ')}.</p>}
      <div className="mt-2 overflow-x-auto">
        <table className="w-full min-w-[480px] text-left text-[14px]">
          <thead><tr className="border-b border-rule text-ink-soft">
            <th className="py-1 pr-3 font-semibold">Object</th><th className="py-1 pr-3 text-right font-semibold">Created</th><th className="py-1 pr-3 text-right font-semibold">Updated</th>
            <th className="py-1 pr-3 text-right font-semibold">Matched</th><th className="py-1 pr-3 text-right font-semibold">Skipped</th><th className="py-1 pr-3 text-right font-semibold">Errors</th><th className="py-1 text-right font-semibold">Of</th>
          </tr></thead>
          <tbody>
            {OBJECTS.map(([k, label]) => { const c = r.objects[k]; return c && (
              <tr key={k} className="border-b border-rule-soft">
                <th scope="row" className="py-1 pr-3 font-normal text-ink">{label}</th>
                <td className="num py-1 pr-3 text-right">{c.created}</td><td className="num py-1 pr-3 text-right">{c.updated}</td><td className="num py-1 pr-3 text-right">{c.matchedExisting}</td>
                <td className="num py-1 pr-3 text-right">{c.skipped}</td><td className={`num py-1 pr-3 text-right ${c.errors.length ? 'font-semibold text-signal' : ''}`}>{c.errors.length}</td><td className="num py-1 text-right">{c.source}</td>
              </tr>
            ); })}
          </tbody>
        </table>
      </div>
      <ul className="mt-3 grid gap-1 text-[14px] text-ink-soft sm:grid-cols-2">
        {notes.map(([label, n]) => <li key={label}><span className="num font-semibold text-ink">{n}</span> {label.toLowerCase()}</li>)}
      </ul>
      {all.length > 0 && (
        <div className="mt-3">
          <div className="text-[14px] font-semibold text-signal">{all.length} row problem{all.length === 1 ? '' : 's'}</div>
          <ul className="mt-1 max-h-48 overflow-y-auto text-[14px]">{all.slice(0, 100).map((e, i) => <li key={i}>{e.label}, {e.id}: {e.message}</li>)}</ul>
          {all.length > 100 && <p className="text-[14px] text-ink-soft">And {all.length - 100} more.</p>}
        </div>
      )}
    </div>
  );
}
