'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button } from '@/components/ui';
import { ConfirmDialog } from '../../broadcasts/confirm-dialog';
import { activateAction, pauseAction } from '../actions';

/** Activate and pause. A marketing sequence asks first, because activating starts real email to real people. */
export function SequenceBar({ id, kind, status, canEdit, canSend, stepCount }: { id: string; kind: string; status: string; canEdit: boolean; canSend: boolean; stepCount: number }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [confirm, setConfirm] = useState(false);
  const activate = () => start(async () => {
    const r = await act(activateAction(id), 'Sequence activated');
    if (r) { setConfirm(false); router.refresh(); }
  });
  const pause = () => start(async () => {
    const r = await act(pauseAction(id), 'Sequence paused');
    if (r) router.refresh();
  });
  return (
    <div className="mb-6 flex flex-wrap items-center gap-2">
      {(status === 'Draft' || status === 'Paused') && (
        <Button variant="decision" disabled={!canSend || pending || stepCount === 0} onClick={() => (kind === 'Marketing' ? setConfirm(true) : activate())}
          title={canSend ? undefined : 'You do not have access to activate this sequence'}>Activate</Button>
      )}
      {status === 'Active' && <Button disabled={!canEdit || pending} onClick={pause}>Pause</Button>}
      {stepCount === 0 && status !== 'Active' && <span className="text-[13px] text-ink-soft">Add a step before activating.</span>}
      {confirm && (
        <ConfirmDialog title="Activate this sequence" confirmLabel="Activate" pending={pending} onCancel={() => setConfirm(false)} onConfirm={activate}>
          <p>Contacts already enrolled start receiving this sequence&apos;s emails, and new enrolments begin right away.</p>
          <p className="text-ink-soft">You can pause it at any time. Pausing keeps everyone in their place.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
