'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { enrolAction, enrolListAction, searchContactsAction } from '../actions';
import type { EnrolResult } from '../ops';

interface Opt { id: string; name: string }
interface Hit { id: string; name: string; email: string | null }

/** Enrol by searching for contacts or from a list. A sales sequence sends from the signed-in user's own mailbox. Skipped contacts are listed with reasons. */
export function EnrolPanel({ id, kind, status, canSend, lists, mailboxes }: { id: string; kind: string; status: string; canSend: boolean; lists: Opt[]; mailboxes: Opt[] }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);
  const [picked, setPicked] = useState<Hit[]>([]);
  const [listId, setListId] = useState('');
  const [mailbox, setMailbox] = useState('');
  const [result, setResult] = useState<(EnrolResult & { names: Record<string, string> }) | null>(null);
  const sales = kind === 'Sales';
  const blocked = status === 'Archived';
  const names = Object.fromEntries(picked.map((p) => [p.id, p.name]));
  const mb = sales && mailbox ? { mailboxConnectionId: mailbox } : {};

  const search = (text: string) => {
    setQ(text);
    if (text.trim().length < 2) { setHits([]); return; }
    start(async () => { const r = await act(searchContactsAction(text)); if (r) setHits(r); });
  };
  const finish = (r: EnrolResult | null, known: Record<string, string>) => {
    if (!r) return;
    setResult({ ...r, names: known });
    setPicked([]); setHits([]); setQ('');
    router.refresh();
  };
  const enrolPicked = () => start(async () => finish(await act(enrolAction({ sequenceId: id, contactIds: picked.map((p) => p.id), ...mb })), names));
  const enrolList = () => start(async () => finish(await act(enrolListAction({ sequenceId: id, listId, ...mb })), {}));

  return (
    <Card className="mb-6 p-4">
      <h2 className="mb-1 text-[18px] text-ink">Enrol contacts</h2>
      {!canSend && <p className="mb-2 text-[14px] text-ink-soft">{sales ? 'Enrolling in a sales sequence needs sales sequence access.' : 'Enrolling needs marketing send access.'}</p>}
      {status !== 'Active' && !blocked && <p className="mb-2 text-[14px] text-ink-soft">This sequence is {status.toLowerCase()}. People enrolled now start when it is active.</p>}
      <fieldset disabled={!canSend || blocked || pending} className="grid gap-4 md:grid-cols-2">
        {sales && (
          <div className="md:col-span-2">
            <label className="label" htmlFor="en-mailbox">Send from your mailbox</label>
            <select id="en-mailbox" className="field max-w-md" value={mailbox} onChange={(e) => setMailbox(e.target.value)}>
              <option value="">My first connected mailbox</option>
              {mailboxes.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
            {mailboxes.length === 0 && <p className="mt-1 text-[13px] text-signal">You have no connected mailbox. Connect one in Settings before enrolling.</p>}
          </div>
        )}
        <div>
          <label className="label" htmlFor="en-search">Find contacts</label>
          <input id="en-search" className="field" placeholder="Type a name or email" value={q} onChange={(e) => search(e.target.value)} />
          {hits.length > 0 && (
            <ul className="mt-1 divide-y divide-rule-soft rounded-md border border-rule">
              {hits.filter((h) => !picked.some((p) => p.id === h.id)).map((h) => (
                <li key={h.id}><button type="button" className="w-full px-3 py-2 text-left text-[14px] hover:bg-cloud/70" onClick={() => setPicked([...picked, h])}>{h.name}{h.email ? ` · ${h.email}` : ''}</button></li>
              ))}
            </ul>
          )}
          {picked.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {picked.map((p) => (
                <button key={p.id} type="button" className="rounded-full bg-ink/[0.07] px-2.5 py-0.5 text-[13px] font-semibold" onClick={() => setPicked(picked.filter((x) => x.id !== p.id))} aria-label={`Remove ${p.name}`}>{p.name} ×</button>
              ))}
            </div>
          )}
          <Button className="mt-3" variant="primary" onClick={enrolPicked} disabled={picked.length === 0}>Enrol {picked.length || ''} {picked.length === 1 ? 'contact' : 'contacts'}</Button>
        </div>
        <div>
          <label className="label" htmlFor="en-list">Or enrol a whole list</label>
          <select id="en-list" className="field" value={listId} onChange={(e) => setListId(e.target.value)}>
            <option value="">Choose a list</option>
            {lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
          <Button className="mt-3" variant="primary" onClick={enrolList} disabled={!listId}>Enrol the list</Button>
        </div>
      </fieldset>

      {result && (
        <div className="mt-4 rounded-md border border-rule p-3" role="status">
          <p className="text-[15px] font-semibold text-ink"><span className="num">{result.enrolled}</span> enrolled, <span className="num">{result.skipped.length}</span> skipped.</p>
          {result.skipped.length > 0 && (
            <ul className="mt-2 space-y-1 text-[14px]">
              {result.skipped.map((s) => <li key={s.contactId}><span className="font-semibold">{result.names[s.contactId] ?? s.contactId}</span>: {s.message}</li>)}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}
