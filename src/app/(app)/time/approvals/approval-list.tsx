'use client';

import { Dialog } from 'radix-ui';
import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { approveTimeAction } from '@/app/actions';
import { useAct } from '@/components/shell';
import { Button, Card, StatusBadge } from '@/components/ui';
import { fmtHours } from '@/platform/money';

interface Entry {
  Id: string; WorkDate: string; DurationMinutes: number; ProjectName: string | null; TaskName: string | null;
  CategoryName: string | null; Description: string | null; IsBillable: boolean; Status: string;
}
interface Group { userId: string; userName: string; weekOf: string; totalMinutes: number; entries: Entry[] }

const fmtDay = (d: string, o: Intl.DateTimeFormatOptions) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', ...o });
const short = (d: string) => fmtDay(d, { month: 'short', day: 'numeric' });

/** Approval queue grouped by person and week; a person with permission selects entries and approves them after confirming. */
export function ApprovalList({ groups }: { groups: Group[] }) {
  const act = useAct();
  const [, start] = useTransition();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const all = useMemo(() => groups.flatMap((g) => g.entries), [groups]);
  const picked = all.filter((e) => selected.has(e.Id));
  const pickedMinutes = picked.reduce((n, e) => n + e.DurationMinutes, 0);

  const toggle = (ids: string[], on: boolean) => setSelected((cur) => {
    const next = new Set(cur);
    for (const id of ids) { if (on) next.add(id); else next.delete(id); }
    return next;
  });

  function confirm() {
    const ids = picked.map((e) => e.Id);
    if (!ids.length) return;
    setBusy(true);
    start(async () => {
      const r = await act(approveTimeAction(ids), (d) => ({ title: `Approved ${d.approved.length} entries` }));
      setBusy(false);
      setOpen(false);
      if (r) setSelected(new Set());
    });
  }

  return (
    <>
      <div className="sticky top-0 z-10 mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rule bg-surface px-4 py-3 shadow-card">
        <p className="text-[15px] text-ink" aria-live="polite"><span className="num font-semibold">{picked.length}</span> entries selected, <span className="num font-semibold">{fmtHours(pickedMinutes)}</span></p>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => toggle(all.map((e) => e.Id), true)}>Select all</Button>
          <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())} disabled={!picked.length}>Clear</Button>
          <Dialog.Root open={open} onOpenChange={setOpen}>
            <Dialog.Trigger asChild><Button variant="primary" disabled={!picked.length}>Approve selected</Button></Dialog.Trigger>
            <Dialog.Portal>
              <Dialog.Overlay className="fixed inset-0 z-40 animate-fade bg-navy-deep/40 backdrop-blur-[2px]" />
              <Dialog.Content className="fixed left-1/2 top-[10vh] z-50 w-[min(480px,calc(100vw-2rem))] -translate-x-1/2 animate-rise rounded-xl border border-rule bg-surface p-6 shadow-pop">
                <Dialog.Title className="font-display text-[22px] font-extrabold text-ink">Approve {picked.length} entries totalling <span className="num">{fmtHours(pickedMinutes)}</span>?</Dialog.Title>
                <Dialog.Description className="mt-1 text-[15px] text-ink-soft">Each entry records you as the approver. Approved time counts toward project cost when its period closes.</Dialog.Description>
                <div className="mt-6 flex justify-end gap-2">
                  <Dialog.Close asChild><Button type="button" variant="ghost">Cancel</Button></Dialog.Close>
                  <Button variant="decision" onClick={confirm} disabled={busy}>{busy ? 'Approving…' : 'Approve'}</Button>
                </div>
              </Dialog.Content>
            </Dialog.Portal>
          </Dialog.Root>
        </div>
      </div>

      <div className="space-y-6">
        {groups.map((g) => <GroupSection key={`${g.userId}|${g.weekOf}`} g={g} selected={selected} toggle={toggle} />)}
      </div>
    </>
  );
}

function GroupSection({ g, selected, toggle }: { g: Group; selected: Set<string>; toggle: (ids: string[], on: boolean) => void }) {
  const ids = g.entries.map((e) => e.Id);
  const count = ids.filter((id) => selected.has(id)).length;
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = count > 0 && count < ids.length; }, [count, ids.length]);
  const week = `week of ${short(g.weekOf)}`;
  const hid = `ap-${g.userId}-${g.weekOf}`;

  return (
    <section aria-labelledby={hid}>
      <div className="mb-2 flex items-center justify-between gap-3 px-1">
        <div className="flex items-center gap-3">
          <input ref={ref} type="checkbox" checked={count === ids.length && ids.length > 0} onChange={(e) => toggle(ids, e.target.checked)}
            aria-label={`Select all for ${g.userName}, ${week}`} className="size-4 accent-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink" />
          <h2 id={hid} className="text-[16px] text-ink">{g.userName} · {week}</h2>
        </div>
        <span className="num text-[14px] font-semibold text-ink-soft">{fmtHours(g.totalMinutes)}</span>
      </div>
      <Card className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr>
              <th className="th w-10"><span className="sr-only">Select</span></th><th className="th">Date</th><th className="th">Project</th><th className="th">Task</th>
              <th className="th">Category</th><th className="th text-right">Hours</th><th className="th">Billable</th><th className="th">Status</th>
            </tr>
          </thead>
          <tbody>
            {g.entries.map((e) => (
              <tr key={e.Id} className="row">
                <td className="td">
                  <input type="checkbox" checked={selected.has(e.Id)} onChange={(ev) => toggle([e.Id], ev.target.checked)}
                    aria-label={`Select ${fmtHours(e.DurationMinutes)} on ${e.ProjectName ?? 'no project'} ${short(e.WorkDate)}`}
                    className="size-4 accent-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink" />
                </td>
                <td className="td whitespace-nowrap text-[14px]">{fmtDay(e.WorkDate, { weekday: 'short', month: 'short', day: 'numeric' })}</td>
                <td className="td text-[14px] font-semibold">{e.ProjectName}</td>
                <td className="td text-[14px] text-ink-soft">{e.TaskName ?? ''}</td>
                <td className="td text-[14px] text-ink-soft">{e.CategoryName ?? ''}</td>
                <td className="td num text-right text-[14px] font-semibold">{fmtHours(e.DurationMinutes)}</td>
                <td className="td text-[14px]">{e.IsBillable ? 'Billable' : 'Not billable'}</td>
                <td className="td"><StatusBadge status={e.Status} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}
