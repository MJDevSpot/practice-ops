'use client';

import { useState, useTransition } from 'react';
import { ConfirmDialog } from '@/app/(app)/marketing/broadcasts/confirm-dialog';
import { useAct } from '@/components/shell';
import { Button, Card, EmptyState, StatusBadge } from '@/components/ui';
import type { RequestView } from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };
const say = (e: { message: string; hint?: string }) => `${e.message}${e.hint ? ` ${e.hint}` : ''}`;
const WORD = 'ERASE';

interface Props {
  requests: RequestView[]; canConfirm: boolean;
  search: (q: string) => Promise<Result<{ id: string; name: string }[]>>;
  open: (i: { kind: 'Erase' | 'Export'; contactId: string }) => Promise<Result<{ id: string }>>;
  confirm: (i: { id: string; word: string }) => Promise<Result>;
  cancel: (id: string) => Promise<Result>;
  build: (id: string) => Promise<Result>;
  download: (id: string) => Promise<Result<{ fileName: string; contentType: string; base64: string }>>;
}

/** Opens and tracks data requests. Shows a person's display name only while a request is open; confirming an erase needs a typed word. */
export function PrivacySettings({ requests, canConfirm, search, open, confirm, cancel, build, download }: Props) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ id: string; name: string }[] | null>(null);
  const [pick, setPick] = useState('');
  const [kind, setKind] = useState<'Erase' | 'Export'>('Export');
  const [problem, setProblem] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<RequestView | null>(null);
  const [word, setWord] = useState('');
  const [confirmProblem, setConfirmProblem] = useState<string | null>(null);

  const doSearch = () => start(async () => {
    setProblem(null);
    const r = await search(q);
    if (!r.ok) { setProblem(say(r.error)); setFound(null); return; }
    setFound(r.data);
    setPick(r.data[0]?.id ?? '');
  });
  const doOpen = () => start(async () => {
    setProblem(null);
    const r = await open({ kind, contactId: pick });
    if (!r.ok) { setProblem(say(r.error)); return; }
    setFound(null); setQ(''); setPick('');
    await act(Promise.resolve(r), `${kind} request opened`);
  });
  const doConfirm = () => start(async () => {
    if (!confirming) return;
    const r = await confirm({ id: confirming.id, word });
    if (!r.ok) { setConfirmProblem(say(r.error)); return; }
    setConfirming(null); setWord(''); setConfirmProblem(null);
    await act(Promise.resolve(r), 'Erase confirmed. It runs in the background.');
  });
  const doSimple = (fn: (id: string) => Promise<Result>, id: string, done: string) => start(async () => { await act(fn(id), done); });
  const doDownload = (id: string) => start(async () => {
    const r = await act(download(id));
    if (!r) return;
    const bytes = Uint8Array.from(atob(r.base64), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: r.contentType }));
    const a = document.createElement('a');
    a.href = url; a.download = r.fileName; a.click();
    URL.revokeObjectURL(url);
  });

  return (
    <div className="grid gap-8">
      <section aria-labelledby="pv-open">
        <h2 id="pv-open" className="text-[19px] text-ink">Open a request</h2>
        <p className="mb-3 text-[15px] text-ink-soft">Find the person by name, then choose an export (a file of everything held about them) or an erase (permanent, and confirmed separately).</p>
        <Card className="grid gap-4 p-4">
          <form className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end" onSubmit={(e) => { e.preventDefault(); doSearch(); }}>
            <div>
              <label className="label" htmlFor="pv-q">Person&apos;s name</label>
              <input id="pv-q" className="field" value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" />
            </div>
            <Button type="submit" variant="secondary" disabled={pending || q.trim().length < 2}>Search</Button>
          </form>
          {found && found.length === 0 && <p className="text-[15px] text-ink-soft">No one matches that name.</p>}
          {found && found.length > 0 && (
            <form className="grid gap-3 sm:grid-cols-3 sm:items-end" onSubmit={(e) => { e.preventDefault(); doOpen(); }}>
              <div>
                <label className="label" htmlFor="pv-pick">Person</label>
                <select id="pv-pick" className="field" value={pick} onChange={(e) => setPick(e.target.value)}>
                  {found.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="pv-kind">Request</label>
                <select id="pv-kind" className="field" value={kind} onChange={(e) => setKind(e.target.value as 'Erase' | 'Export')}>
                  <option value="Export">Export their data</option>
                  <option value="Erase">Erase their data</option>
                </select>
              </div>
              <div><Button type="submit" variant="primary" disabled={pending || !pick}>Open request</Button></div>
            </form>
          )}
          {problem && <p role="alert" className="text-[15px] text-signal">{problem}</p>}
        </Card>
      </section>

      <section aria-labelledby="pv-list">
        <h2 id="pv-list" className="mb-3 text-[19px] text-ink">Requests</h2>
        {requests.length === 0 ? (
          <EmptyState title="No data requests yet">Open one above when someone asks for their data or to be forgotten.</EmptyState>
        ) : (
          <ul className="grid gap-3">
            {requests.map((r) => {
              const counts = Object.entries(r.counts).filter(([, n]) => n > 0);
              const eraseOpen = r.kind === 'Erase' && (r.status === 'Pending' || r.status === 'Failed');
              return (
                <li key={r.id}>
                  <Card className="grid gap-2 p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[16px] font-semibold text-ink">{r.kind}</span>
                      <StatusBadge status={r.status} />
                      {r.contactName && <span className="text-[15px] text-ink">{r.contactName}</span>}
                    </div>
                    <p className="text-[13px] text-ink-soft">
                      Opened {r.createdAt}{r.completedAt ? `. Completed ${r.completedAt}` : ''}{r.expiresAt && r.kind === 'Export' ? `. Export expires ${r.expiresAt}` : ''}
                    </p>
                    {counts.length > 0
                      ? <p className="text-[14px] text-ink-soft">{r.status === 'Done' ? 'Rows handled' : 'Rows found'}: {counts.map(([k, n]) => `${k} ${n}`).join(', ')}</p>
                      : <p className="text-[14px] text-ink-soft">No rows found.</p>}
                    {r.error && <p role="alert" className="text-[14px] text-signal">{r.error}</p>}
                    <div className="flex flex-wrap gap-2">
                      {eraseOpen && canConfirm && <Button variant="danger" size="sm" disabled={pending} onClick={() => { setConfirming(r); setWord(''); setConfirmProblem(null); }}>Confirm erase</Button>}
                      {eraseOpen && !canConfirm && <span className="text-[13px] text-ink-soft">An owner with the confirm permission must confirm this erase.</span>}
                      {r.kind === 'Export' && r.status === 'Pending' && <Button variant="secondary" size="sm" disabled={pending} onClick={() => doSimple(build, r.id, 'Export built')}>Build export</Button>}
                      {r.kind === 'Export' && r.status === 'Done' && <Button variant="secondary" size="sm" disabled={pending} onClick={() => doDownload(r.id)}>Download export</Button>}
                      {(r.status === 'Pending' || r.status === 'Confirmed') && <Button variant="ghost" size="sm" disabled={pending} onClick={() => doSimple(cancel, r.id, 'Request cancelled')}>Cancel request</Button>}
                    </div>
                  </Card>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {confirming && (
        <ConfirmDialog
          title="Erase this person's data" tone="danger" confirmLabel="Erase permanently" pending={pending} disabled={word !== WORD}
          onConfirm={doConfirm} onCancel={() => { setConfirming(null); setWord(''); }}
        >
          <p><strong>This is permanent and cannot be undone.</strong> {confirming.contactName ?? 'The person'} is replaced by &ldquo;Deleted person&rdquo; and their activities, bookings, texts, form answers and web history are deleted. Addresses that opted out stay blocked.</p>
          <div className="mt-3">
            <label className="label" htmlFor="pv-word">Type {WORD} to confirm</label>
            <input id="pv-word" className="field" value={word} onChange={(e) => setWord(e.target.value)} autoComplete="off" />
          </div>
          {confirmProblem && <p role="alert" className="mt-2 text-[15px] text-signal">{confirmProblem}</p>}
        </ConfirmDialog>
      )}
    </div>
  );
}
