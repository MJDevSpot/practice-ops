'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, StatusBadge } from '@/components/ui';
import { ConfirmDialog } from '../../broadcasts/confirm-dialog';
import { exitAction, pauseEnrollmentAction, restartAction } from '../actions';

export interface EnrolmentRow { id: string; contactId: string; name: string; status: string; stepNumber: number; nextStepAt: string | null; exitReason: string | null }
type Dialog = null | { kind: 'restart' | 'exit'; row: EnrolmentRow };

const when = (v: string | null) => (v ? `${new Date(v).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '—');

/** Pause, restart from a step, or exit one enrolment. Restarting and exiting ask first. */
export function EnrolmentsTable({ rows, stepNumbers, canEdit, canSend }: { rows: EnrolmentRow[]; stepNumbers: number[]; canEdit: boolean; canSend: boolean }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [step, setStep] = useState(stepNumbers[0] ?? 1);
  const [reason, setReason] = useState('');
  const close = () => { setDialog(null); setReason(''); };
  const after = (ok: boolean) => { if (ok) { close(); router.refresh(); } };

  const pause = (row: EnrolmentRow) => start(async () => after((await act(pauseEnrollmentAction([row.id]), (n) => ({ title: n ? 'Enrolment paused' : 'Nothing to pause' }))) !== null));
  const restart = (row: EnrolmentRow) => start(async () => after((await act(restartAction([row.id], step), (n) => ({ title: n ? `Restarted from step ${step}` : 'Nothing changed' }))) !== null));
  const exit = (row: EnrolmentRow) => start(async () => after((await act(exitAction(row.id, reason), 'Contact removed from the sequence')) !== null));

  return (
    <Card className="mb-6 overflow-x-auto">
      <h2 className="px-4 pt-4 text-[18px] text-ink">Enrolments</h2>
      <table className="mt-2 w-full">
        <thead><tr><th className="th">Contact</th><th className="th">Status</th><th className="th">Step</th><th className="th">Next step</th><th className="th">Left because</th><th className="th"><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>
          {rows.length === 0 ? <tr><td className="td text-ink-soft" colSpan={6}>Nobody is enrolled yet.</td></tr> : rows.map((r) => {
            const live = r.status === 'Active' || r.status === 'Paused';
            return (
              <tr key={r.id} className="row">
                <td className="td"><Link className="font-semibold underline decoration-rule decoration-2 underline-offset-4" href={`/crm/contacts/${r.contactId}`}>{r.name}</Link></td>
                <td className="td"><StatusBadge status={r.status} /></td>
                <td className="td num">{r.stepNumber}</td>
                <td className="td num">{live ? when(r.nextStepAt) : '—'}</td>
                <td className="td">{r.exitReason ?? '—'}</td>
                <td className="td">
                  <div className="flex justify-end gap-2">
                    {r.status === 'Active' && <Button size="sm" disabled={!canEdit || pending} onClick={() => pause(r)}>Pause</Button>}
                    <Button size="sm" disabled={!canSend || pending || stepNumbers.length === 0} onClick={() => { setStep(stepNumbers[0] ?? 1); setDialog({ kind: 'restart', row: r }); }}>Restart from step</Button>
                    {live && <Button size="sm" variant="danger" disabled={!canEdit || pending} onClick={() => setDialog({ kind: 'exit', row: r })}>Exit</Button>}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {dialog?.kind === 'restart' && (
        <ConfirmDialog title={`Restart ${dialog.row.name}`} confirmLabel="Restart" pending={pending} onCancel={close} onConfirm={() => restart(dialog.row)}>
          <p>They go back into the sequence at the step you choose and it is due right away. Steps they already received may be sent again.</p>
          <label className="label" htmlFor="rs-step">Start again at step</label>
          <select id="rs-step" className="field w-32" value={step} onChange={(e) => setStep(Number(e.target.value))}>
            {stepNumbers.map((n) => <option key={n} value={n}>Step {n}</option>)}
          </select>
        </ConfirmDialog>
      )}
      {dialog?.kind === 'exit' && (
        <ConfirmDialog title={`Remove ${dialog.row.name} from the sequence`} confirmLabel="Remove" tone="danger" pending={pending} disabled={!reason.trim()} onCancel={close} onConfirm={() => exit(dialog.row)}>
          <p>They stop receiving this sequence. The reason is kept in the audit log.</p>
          <label className="label" htmlFor="ex-reason">Reason (required)</label>
          <input id="ex-reason" className="field" value={reason} onChange={(e) => setReason(e.target.value)} />
        </ConfirmDialog>
      )}
    </Card>
  );
}
