'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '../shell';
import { Button, Card } from '../ui';
import { enrolPeopleAction, searchPeopleAction } from './actions';
import type { Opt } from './options';

interface Hit { id: string; name: string; email: string | null }
interface Outcome { entered: number; skipped: { id: string; reason: string }[]; names: Record<string, string> }

/**
 * Adds people to a running journey by hand: search for contacts, or take a whole list or segment (up to 2,000 at a time). Entry rules and
 * suppression still apply, and every email still passes the consent checks; people left out are listed with the reason.
 */
export function EnrolPeople({ id, status, canEnrol, lists, segments }: { id: string; status: string; canEnrol: boolean; lists: Opt[]; segments: Opt[] }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);
  const [picked, setPicked] = useState<Hit[]>([]);
  const [listId, setListId] = useState('');
  const [segmentId, setSegmentId] = useState('');
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const live = status === 'Active';
  const off = !canEnrol || !live;

  const search = (text: string) => {
    setQ(text);
    if (text.trim().length < 2) { setHits([]); return; }
    start(async () => { const r = await act(searchPeopleAction(text)); if (r) setHits(r as Hit[]); });
  };
  const finish = (r: unknown, names: Record<string, string>) => {
    if (!r) return;
    const d = r as { entered: number; skipped: { id: string; reason: string }[] };
    setOutcome({ entered: d.entered, skipped: d.skipped, names });
    setPicked([]); setHits([]); setQ(''); setListId(''); setSegmentId('');
    router.refresh();
  };
  const addPicked = () => start(async () => finish(await act(enrolPeopleAction(id, { subjectIds: picked.map((p) => p.id) })), Object.fromEntries(picked.map((p) => [p.id, p.name]))));
  const addGroup = (what: 'list' | 'segment') => {
    const name = (what === 'list' ? lists.find((l) => l.id === listId) : segments.find((s) => s.id === segmentId))?.name ?? 'this group';
    if (!window.confirm(`Add everyone in "${name}" to this journey? They start now, and its emails still go through the consent checks.`)) return;
    start(async () => finish(await act(enrolPeopleAction(id, what === 'list' ? { listId } : { segmentId })), {}));
  };

  return (
    <Card className="mb-6 p-4">
      <h2 className="mb-1 text-[18px] text-ink">Add people</h2>
      {!live && <p className="mb-2 text-[14px] text-ink-soft">{status === 'Draft' ? 'Activate this journey first; people can be added once it is running.' : `This journey is ${status.toLowerCase()}, so nobody can be added.`}</p>}
      {live && !canEnrol && <p className="mb-2 text-[14px] text-ink-soft">Adding people needs permission to activate automations.</p>}
      <fieldset disabled={off || pending} className="grid gap-4 md:grid-cols-3">
        <legend className="sr-only">Add people to this journey</legend>
        <div>
          <label className="label" htmlFor="ep-search">A person</label>
          <input id="ep-search" className="field" placeholder="Type a name or email" autoComplete="off" value={q} onChange={(e) => search(e.target.value)} />
          {q.trim().length >= 2 && hits.length === 0 && !pending && <p className="mt-1 text-[13px] text-ink-soft">No contacts match.</p>}
          {hits.length > 0 && (
            <ul className="mt-1 divide-y divide-rule-soft rounded-md border border-rule">
              {hits.filter((h) => !picked.some((p) => p.id === h.id)).map((h) => (
                <li key={h.id}><button type="button" className="w-full px-3 py-2 text-left text-[14px] hover:bg-cloud/70 focus-visible:outline-2 focus-visible:outline-ink" onClick={() => setPicked([...picked, h])}>{h.name}{h.email ? ` · ${h.email}` : ''}</button></li>
              ))}
            </ul>
          )}
          {picked.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {picked.map((p) => (
                <button key={p.id} type="button" className="rounded-full bg-ink/[0.07] px-2.5 py-0.5 text-[13px] font-semibold focus-visible:outline-2 focus-visible:outline-ink" onClick={() => setPicked(picked.filter((x) => x.id !== p.id))} aria-label={`Remove ${p.name}`}>{p.name} ×</button>
              ))}
            </div>
          )}
          <Button className="mt-3" variant="primary" onClick={addPicked} disabled={picked.length === 0}>Add {picked.length || ''} {picked.length === 1 ? 'person' : 'people'}</Button>
        </div>
        <div>
          <label className="label" htmlFor="ep-list">From a list</label>
          <select id="ep-list" className="field" value={listId} onChange={(e) => setListId(e.target.value)}>
            <option value="">{lists.length ? 'Choose a list' : 'No lists yet'}</option>
            {lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
          <Button className="mt-3" variant="primary" onClick={() => addGroup('list')} disabled={!listId}>Add the list</Button>
        </div>
        <div>
          <label className="label" htmlFor="ep-seg">From a segment</label>
          <select id="ep-seg" className="field" value={segmentId} onChange={(e) => setSegmentId(e.target.value)}>
            <option value="">{segments.length ? 'Choose a segment' : 'No segments yet'}</option>
            {segments.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
          <Button className="mt-3" variant="primary" onClick={() => addGroup('segment')} disabled={!segmentId}>Add the segment</Button>
        </div>
      </fieldset>
      <p className="mt-3 text-[13px] text-ink-soft">At most 2,000 people at once. Anyone already in, or on a suppression list, is left out and listed below.</p>
      {outcome && (
        <div className="mt-3 rounded-md border border-rule p-3" role="status">
          <p className="text-[15px] font-semibold text-ink"><span className="num">{outcome.entered}</span> added, <span className="num">{outcome.skipped.length}</span> left out.</p>
          {outcome.skipped.length > 0 && (
            <ul className="mt-2 max-h-48 space-y-1 overflow-y-auto text-[14px]">
              {outcome.skipped.slice(0, 50).map((s) => <li key={s.id}><span className="font-semibold">{outcome.names[s.id] ?? s.id}</span>: {s.reason}</li>)}
              {outcome.skipped.length > 50 && <li className="text-ink-soft">and {outcome.skipped.length - 50} more.</li>}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}
