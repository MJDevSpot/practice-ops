'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button } from '@/components/ui';
import { activateAction, pauseAction } from '../actions';

/** Activate and pause a sales sequence. (A retired marketing sequence has no bar: it is read-only.) */
export function SequenceBar({ id, status, canEdit, canSend, stepCount }: { id: string; status: string; canEdit: boolean; canSend: boolean; stepCount: number }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const activate = () => start(async () => {
    const r = await act(activateAction(id), 'Sequence activated');
    if (r) router.refresh();
  });
  const pause = () => start(async () => {
    const r = await act(pauseAction(id), 'Sequence paused');
    if (r) router.refresh();
  });
  return (
    <div className="mb-6 flex flex-wrap items-center gap-2">
      {(status === 'Draft' || status === 'Paused') && (
        <Button variant="decision" disabled={!canSend || pending || stepCount === 0} onClick={activate}
          title={canSend ? undefined : 'You do not have access to activate this sequence'}>Activate</Button>
      )}
      {status === 'Active' && <Button disabled={!canEdit || pending} onClick={pause}>Pause</Button>}
      {stepCount === 0 && status !== 'Active' && <span className="text-[13px] text-ink-soft">Add a step before activating.</span>}
    </div>
  );
}
