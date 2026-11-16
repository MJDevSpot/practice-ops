'use client';

import { X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, EmptyState } from '@/components/ui';
import { addContactsAction, importConfirmAction, importDryRunAction, removeContactsAction, searchContactsAction } from '../../actions';

interface Row { ContactId: string; Name: string; Email: string; AddedAt: string }
interface Found { id: string; name: string; email: string }
interface Report { matched: number; created: number; duplicates: number; optedOut: number; errors: { row: number; message: string }[]; skipped: { row: number; message: string }[] }

/** Add by search, CSV import in two steps (dry run, then a confirm with consent wording), and the member table. */
export function ListMembers(p: { listId: string; isStatic: boolean; rows: Row[]; page: number; hasMore: boolean; canEdit: boolean; canImport: boolean }) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Found[]>([]);
  const [csv, setCsv] = useState('');
  const [fileName, setFileName] = useState('');
  const [report, setReport] = useState<Report | null>(null);
  const [wording, setWording] = useState('');
  const [agreed, setAgreed] = useState(false);
  const base = `/marketing/audiences/lists/${p.listId}`;

  const search = () => start(async () => { const r = await act(searchContactsAction(q)); if (r) setFound(r); });
  const add = (id: string) => start(async () => {
    const r = await act(addContactsAction(p.listId, [id]), (d) => ({ title: d.added ? 'Added to the list' : 'Already on the list' }));
    if (r) { setFound(found.filter((f) => f.id !== id)); router.refresh(); }
  });
  const remove = (id: string) => start(async () => {
    const r = await act(removeContactsAction(p.listId, [id]), 'Removed from the list');
    if (r) router.refresh();
  });
  const onFile = async (f: File | undefined) => {
    setReport(null); setAgreed(false);
    if (!f) { setCsv(''); setFileName(''); return; }
    setCsv(await f.text()); setFileName(f.name);
  };
  const dry = () => start(async () => { const r = await act(importDryRunAction({ listId: p.listId, csv })); if (r) setReport(r as Report); });
  const confirm = () => start(async () => {
    const r = await act(importConfirmAction({ listId: p.listId, csv, consentWording: wording }), (d) => {
      const x = d as Report;
      return { title: 'Import finished', body: `${x.created} new contacts, ${x.matched} matched, ${x.optedOut} opted out.` };
    });
    if (r) { setReport(null); setCsv(''); setFileName(''); setWording(''); setAgreed(false); router.refresh(); }
  });

  return (
    <div className="space-y-6">
      {p.canEdit && p.isStatic && (
        <Card className="p-4">
          <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); search(); }}>
            <div className="min-w-[220px] flex-1"><label className="label" htmlFor="contact-search">Add contacts by name or email</label>
              <input id="contact-search" className="field" value={q} onChange={(e) => setQ(e.target.value)} /></div>
            <Button type="submit" disabled={pending || q.trim().length < 2}>Search</Button>
          </form>
          {found.length > 0 && (
            <ul className="mt-3 divide-y divide-rule">
              {found.map((f) => (
                <li key={f.id} className="flex items-center justify-between gap-3 py-2">
                  <span className="min-w-0 truncate"><span className="font-semibold text-ink">{f.name}</span> <span className="text-ink-soft">{f.email}</span></span>
                  <Button size="sm" disabled={pending} onClick={() => add(f.id)}>Add</Button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      {p.isStatic && (p.canImport || p.canEdit) && (
        <Card className="p-4">
          <h2 className="text-[19px] text-ink">Import a CSV</h2>
          {!p.canImport ? <p className="mt-1 text-[15px] text-ink-soft">Importing needs the marketing import permission. Ask someone who manages permissions to grant it.</p> : (
            <>
              <p className="mt-1 text-[15px] text-ink-soft">The first row must have an Email column. FirstName, LastName and Company are optional. Check it first; nothing is saved until you confirm.</p>
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <input aria-label="CSV file" type="file" accept=".csv,text/csv" className="text-[14px]" onChange={(e) => void onFile(e.target.files?.[0])} />
                <Button disabled={pending || !csv} onClick={dry}>Check the file</Button>
              </div>
              {report && (
                <div className="mt-4 space-y-3">
                  <p className="text-[15px] font-semibold text-ink">Check complete for {fileName}. Nothing has been saved.</p>
                  <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                    {([['Matched', report.matched], ['New contacts', report.created], ['Duplicates in file', report.duplicates], ['Opted out, kept off sends', report.optedOut], ['Rows with errors', report.errors.length]] as const).map(([k, v]) => (
                      <div key={k}><dt className="text-[12px] font-semibold uppercase tracking-wider text-ink-soft">{k}</dt><dd className="num font-display text-[24px] font-extrabold text-ink">{v}</dd></div>
                    ))}
                  </dl>
                  {report.errors.length > 0 && <ul className="text-[14px] text-signal">{report.errors.slice(0, 10).map((e) => <li key={`e${e.row}`}>Row {e.row}: {e.message}</li>)}{report.errors.length > 10 && <li>and {report.errors.length - 10} more.</li>}</ul>}
                  {report.skipped.length > 0 && <ul className="text-[14px] text-ink-soft">{report.skipped.slice(0, 10).map((e) => <li key={`s${e.row}`}>Row {e.row}: {e.message}</li>)}{report.skipped.length > 10 && <li>and {report.skipped.length - 10} more.</li>}</ul>}
                  <div className="max-w-xl">
                    <label className="label" htmlFor="consent-wording">Consent wording</label>
                    <textarea id="consent-wording" className="field" rows={3} value={wording} onChange={(e) => setWording(e.target.value)}
                      placeholder="The exact words these people agreed to, for example: I agree to receive marketing email from Example Co." />
                  </div>
                  <label className="flex max-w-xl items-start gap-2 text-[15px] text-ink">
                    <input type="checkbox" className="mt-1" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
                    <span>These people agreed to that wording. It will be recorded as their opt-in. Anyone who already opted out stays opted out.</span>
                  </label>
                  <Button variant="decision" disabled={pending || !agreed || !wording.trim()} onClick={confirm}>Import {report.created + report.matched} contacts</Button>
                </div>
              )}
            </>
          )}
        </Card>
      )}

      <Card className="overflow-x-auto">
        {p.rows.length === 0 ? <EmptyState title="No members">{p.isStatic ? 'Add contacts above or import a CSV.' : 'This snapshot had nobody in it.'}</EmptyState> : (
          <table className="w-full">
            <thead><tr><th className="th">Name</th><th className="th">Email</th><th className="th">Added</th>{p.canEdit && p.isStatic && <th className="th"><span className="sr-only">Remove</span></th>}</tr></thead>
            <tbody>
              {p.rows.map((r) => (
                <tr key={r.ContactId} className="row">
                  <td className="td"><Link className="font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4" href={`/crm/contacts/${r.ContactId}`}>{r.Name}</Link></td>
                  <td className="td">{r.Email}</td>
                  <td className="td num">{r.AddedAt.slice(0, 10)}</td>
                  {p.canEdit && p.isStatic && <td className="td text-right"><button type="button" aria-label={`Remove ${r.Name}`} disabled={pending} className="rounded p-2 text-ink-soft hover:bg-ink/[0.06]" onClick={() => remove(r.ContactId)}><X className="size-4" /></button></td>}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {(p.page > 1 || p.hasMore) && (
        <nav className="flex gap-3" aria-label="Pages">
          {p.page > 1 && <Link className="font-semibold text-ink underline" href={`${base}?page=${p.page - 1}`}>Previous</Link>}
          {p.hasMore && <Link className="font-semibold text-ink underline" href={`${base}?page=${p.page + 1}`}>Next</Link>}
        </nav>
      )}
    </div>
  );
}
