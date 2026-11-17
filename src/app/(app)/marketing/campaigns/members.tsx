'use client';

import Link from 'next/link';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, EmptyState, StatusBadge } from '@/components/ui';
import { ConfirmDialog } from '../broadcasts/confirm-dialog';
import { addMemberAction, findPeopleAction, membersAction, removeMemberAction } from './actions';
import { AddAudience } from './add-audience';

export interface MemberRow { Id: string; ContactId: string; ContactName: string; Status: string; Source: string | null; UpdatedAt: string | null }
export interface MemberPage { members: MemberRow[]; next: string | null; counts: Record<string, number> }
interface Person { id: string; name: string; email: string }

const STATUSES = ['Targeted', 'Sent', 'Engaged', 'Responded', 'Converted'];
const day = (v: string | null) => (v ? String(v).slice(0, 10) : '—');

/** Who is in the campaign, how far they got, when and how they joined. Add one person by search or a whole list or segment; remove people added by hand. */
export function Members({ campaignId, initial, canEdit }: { campaignId: string; initial: MemberPage; canEdit: boolean }) {
  const act = useAct();
  const [page, setPage] = useState(initial);
  const [status, setStatus] = useState('');
  const [loading, load] = useTransition();
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Person[] | null>(null);
  const [searching, search] = useTransition();
  const [adding, add] = useTransition();
  const [removing, remove] = useTransition();
  const [confirm, setConfirm] = useState<MemberRow | null>(null);
  const total = Object.values(page.counts).reduce((a, b) => a + b, 0);

  const reload = async (s: string) => {
    const r = (await act(membersAction({ campaignId, ...(s ? { status: s } : {}) }))) as MemberPage | null;
    if (r) setPage(r);
  };
  const pick = (s: string) => { setStatus(s); load(() => reload(s)); };
  const more = () => load(async () => {
    const r = (await act(membersAction({ campaignId, ...(status ? { status } : {}), ...(page.next ? { cursor: page.next } : {}) }))) as MemberPage | null;
    if (r) setPage({ members: [...page.members, ...r.members], next: r.next, counts: r.counts });
  });
  const find = () => search(async () => {
    const r = (await act(findPeopleAction(q))) as Person[] | null;
    if (r) setFound(r);
  });
  const addOne = (p: Person) => add(async () => {
    const r = await act(addMemberAction(campaignId, p.id), (d) => ({ title: (d as { added: number }).added ? `${p.name} added to the campaign` : `${p.name} is already in the campaign` }));
    if (!r) return;
    setFound(null);
    setQ('');
    await reload(status);
  });
  const removeOne = (m: MemberRow) => remove(async () => {
    const r = await act(removeMemberAction(campaignId, m.ContactId), `${m.ContactName} removed from the campaign`);
    setConfirm(null);
    if (r) await reload(status);
  });

  const chips: [string, string, number][] = [['', 'All', total], ...STATUSES.map((s): [string, string, number] => [s, s, page.counts[s] ?? 0])];
  return (
    <Card className="mb-6 p-4">
      <h2 className="text-[19px] text-ink">Members</h2>
      <p className="mt-1 text-[14px] text-ink-soft">
        {total === 0 ? 'Nobody is in this campaign yet.' : `${total} ${total === 1 ? 'person' : 'people'}. Adding someone does not send them anything or give consent.`}
        {' '}Someone who fills in a form tied to this campaign joins as Responded; on a double opt-in form, they join when they confirm.
      </p>

      {canEdit && (
        <form className="mt-3" role="search" aria-label="Add a person" onSubmit={(e) => { e.preventDefault(); find(); }}>
          <label className="label" htmlFor="cm-find">Find a person to add (name or email)</label>
          <div className="flex gap-2">
            <input id="cm-find" className="field" value={q} onChange={(e) => { setQ(e.target.value); setFound(null); }} autoComplete="off" />
            <Button type="submit" disabled={searching || q.trim().length < 2}>{searching ? 'Searching…' : 'Search'}</Button>
          </div>
          {found && (found.length === 0 ? (
            <p className="mt-2 text-[14px] text-ink-soft" role="status">No one matches that. Try part of a name or an email address.</p>
          ) : (
            <ul className="mt-2 divide-y divide-rule rounded-md border border-rule" aria-label="People found">
              {found.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="min-w-0 truncate text-[15px] text-ink">{p.name}{p.email ? <span className="text-ink-soft"> · {p.email}</span> : null}</span>
                  <Button size="sm" disabled={adding} onClick={() => addOne(p)} aria-label={`Add ${p.name} to the campaign`}>Add</Button>
                </li>
              ))}
            </ul>
          ))}
        </form>
      )}
      {canEdit && <AddAudience campaignId={campaignId} onAdded={() => reload(status)} />}

      <div className="mt-4 flex flex-wrap gap-2" role="group" aria-label="Filter members by status">
        {chips.map(([s, label, n]) => (
          <button key={label} type="button" aria-pressed={status === s} onClick={() => pick(s)}
            className={`rounded-full border px-3 py-1 text-[14px] font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${status === s ? 'border-navy bg-navy text-white' : 'border-rule text-ink hover:bg-sky/10'}`}>
            {label} <span className="num">{n}</span>
          </button>
        ))}
      </div>

      <div className="mt-3 overflow-x-auto" aria-busy={loading}>
        {page.members.length === 0 ? (
          <EmptyState title={status ? `No one is ${status}` : 'No members yet'}>
            {canEdit && !status ? 'Search above to add the first person.' : 'People appear here as they are sent a broadcast, fill in a form or are added by hand.'}
          </EmptyState>
        ) : (
          <table className="w-full">
            <thead><tr><th className="th">Person</th><th className="th">Status</th><th className="th">Last change</th><th className="th">Added by</th>{canEdit && <th className="th"><span className="sr-only">Actions</span></th>}</tr></thead>
            <tbody>
              {page.members.map((m) => (
                <tr key={m.Id} className="row">
                  <td className="td"><Link href={`/crm/contacts/${m.ContactId}`} className="font-semibold text-navy hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">{m.ContactName}</Link></td>
                  <td className="td"><StatusBadge status={m.Status} /></td>
                  <td className="td num">{day(m.UpdatedAt)}</td>
                  <td className="td">{m.Source ?? 'Before tracking'}</td>
                  {canEdit && (
                    <td className="td text-right">
                      {m.Source === 'Manual' && m.Status === 'Targeted' && <Button size="sm" variant="ghost" onClick={() => setConfirm(m)} aria-label={`Remove ${m.ContactName} from the campaign`}>Remove</Button>}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {page.next && <div className="mt-3"><Button onClick={more} disabled={loading}>{loading ? 'Loading…' : 'Show more'}</Button></div>}
      </div>

      {confirm && (
        <ConfirmDialog title="Remove from campaign" confirmLabel="Remove" tone="danger" pending={removing} onConfirm={() => removeOne(confirm)} onCancel={() => setConfirm(null)}>
          <p>Remove {confirm.ContactName} from this campaign? They were added by hand, so this only takes them off the list. Nothing is sent to them.</p>
        </ConfirmDialog>
      )}
    </Card>
  );
}
