'use client';

import Link from 'next/link';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, EmptyState, StatusBadge } from '@/components/ui';

export interface SubmissionView {
  Id: string; SubmittedAt: string; ContactId: string | null; Status: string; SpamReason: string | null;
  UtmSource: string | null; UtmMedium: string | null; UtmCampaign: string | null; ConsentGiven: boolean;
}
type Page = { rows: SubmissionView[]; hasMore: boolean };
type Load = (page: number, includeSpam: boolean) => Promise<{ ok: true; data: Page } | { ok: false; error: { code: string; message: string; hint?: string } }>;

const when = (v: string) => `${v.slice(0, 16).replace('T', ' ')} UTC`;

/** A form's submissions, newest first. Spam is hidden until asked for. Visitor text is shown as plain text only. */
export function SubmissionsTable({ initial, load }: { initial: Page; load: Load }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [data, setData] = useState<Page>(initial);
  const [page, setPage] = useState(0);
  const [spam, setSpam] = useState(false);
  const fetchPage = (p: number, s: boolean) => start(async () => {
    const r = await act(load(p, s));
    if (r) { setData(r); setPage(p); setSpam(s); }
  });
  return (
    <section aria-labelledby="subs-h" className="mb-10">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 id="subs-h" className="text-[22px] text-ink">Submissions</h2>
        <label className="flex items-center gap-2 text-[15px]"><input type="checkbox" checked={spam} onChange={(e) => fetchPage(0, e.target.checked)} /> Show spam and rejected</label>
      </div>
      <Card className="overflow-x-auto">
        {data.rows.length === 0 ? (
          <EmptyState title="No submissions yet">Submissions appear here as people fill the form in.</EmptyState>
        ) : (
          <table className="w-full">
            <thead><tr><th className="th">Time</th><th className="th">Contact</th><th className="th">Status</th><th className="th">Source</th><th className="th">Medium</th><th className="th">Campaign</th><th className="th">Consent</th></tr></thead>
            <tbody>
              {data.rows.map((s) => (
                <tr key={s.Id} className="row">
                  <td className="td num">{when(s.SubmittedAt)}</td>
                  <td className="td">{s.ContactId ? <Link className="font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4" href={`/crm/contacts/${s.ContactId}`}>Open contact</Link> : '—'}</td>
                  <td className="td"><StatusBadge status={s.Status} />{s.SpamReason ? <span className="ml-2 text-[13px] text-ink-soft">{s.SpamReason}</span> : null}</td>
                  <td className="td">{s.UtmSource ?? '—'}</td><td className="td">{s.UtmMedium ?? '—'}</td><td className="td">{s.UtmCampaign ?? '—'}</td>
                  <td className="td">{s.ConsentGiven ? 'Yes' : 'No'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {(page > 0 || data.hasMore) && (
        <div className="mt-3 flex gap-2">
          <Button size="sm" disabled={pending || page === 0} onClick={() => fetchPage(page - 1, spam)}>Newer</Button>
          <Button size="sm" disabled={pending || !data.hasMore} onClick={() => fetchPage(page + 1, spam)}>Older</Button>
        </div>
      )}
    </section>
  );
}
