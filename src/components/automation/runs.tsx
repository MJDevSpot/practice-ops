'use client';

import { useState, useTransition } from 'react';
import { useAct } from '../shell';
import { Button, Card, EmptyState, StatusBadge } from '../ui';
import { explainAction } from './actions';

export interface RunRow { id: string; subject: string; subjectType: string; status: string; step: string | null; enteredAt: string | null; exitedAt: string | null; reason: string | null; error: string | null }
interface Explained { status: string; steps: { stepId: string; outcome: string; detail: string; at: string }[] }

/** Recent runs; "Why" opens the step log in plain words. */
export function RunsTable({ runs }: { runs: RunRow[] }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [open, setOpen] = useState<{ id: string; data: Explained } | null>(null);
  if (!runs.length) return <EmptyState title="No runs yet">Runs appear here once people enter the automation.</EmptyState>;
  return (
    <div className="space-y-4">
      <Card className="overflow-x-auto">
        <table className="w-full">
          <thead><tr><th className="th">Subject</th><th className="th">Status</th><th className="th">At step</th><th className="th">Entered</th><th className="th">Left</th><th className="th"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id} className="row">
                <td className="td">{r.subjectType} <span className="text-ink-soft">{r.subject}</span></td>
                <td className="td"><StatusBadge status={r.status} />{r.reason ? <span className="ml-2 text-[13px] text-ink-soft">{r.reason}</span> : null}</td>
                <td className="td">{r.step ?? '—'}</td>
                <td className="td num">{r.enteredAt?.slice(0, 16).replace('T', ' ') ?? '—'}</td>
                <td className="td num">{r.exitedAt?.slice(0, 16).replace('T', ' ') ?? '—'}</td>
                <td className="td text-right">
                  <Button size="sm" disabled={pending} onClick={() => start(async () => { const d = await act(explainAction(r.id)); if (d) setOpen({ id: r.id, data: d as Explained }); })}>Why</Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      {open && (
        <Card className="p-4" role="region" aria-label="Run explanation">
          <div className="mb-2 flex items-center justify-between gap-3">
            <h3 className="text-[16px] text-ink">Run {open.id}: {open.data.status}</h3>
            <Button size="sm" variant="ghost" onClick={() => setOpen(null)}>Close</Button>
          </div>
          {open.data.steps.length === 0 ? <p className="text-[14px] text-ink-soft">No step has run yet.</p> : (
            <ol className="space-y-1 text-[14px]">
              {open.data.steps.map((s, i) => <li key={i}><span className="font-semibold text-ink">{s.stepId}</span> <span className="text-ink-soft">{s.at.slice(0, 16).replace('T', ' ')}</span>: {s.detail}</li>)}
            </ol>
          )}
        </Card>
      )}
    </div>
  );
}
