'use client';

import { Eye, EyeOff } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { shareTaskAction, unshareTaskAction, updateRecordAction } from '@/app/actions';
import { useAct } from '@/components/shell';
import { Button } from '@/components/ui';

export interface ShareableTask { Id: string; Name: string; Visibility: string | null; ClientTitle: string | null; ClientDescription: string | null; WaitingOnClient: boolean | null }

/**
 * Sharing a task changes what someone outside Example Co can read, so it is a decision: the person sees exactly what the
 * client will see, and confirms with the Gold button. Nothing is shared by opening the panel.
 */
export function TaskShare({ task }: { task: ShareableTask }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(task.ClientTitle ?? '');
  const [description, setDescription] = useState(task.ClientDescription ?? '');
  const shared = task.Visibility === 'Client';
  const run = (p: Promise<unknown>) => start(async () => { await p; setOpen(false); router.refresh(); });

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} title={shared ? 'Shared with the client' : 'Internal: the client cannot see this'}
        className={`flex h-8 items-center gap-1.5 rounded-full px-2.5 text-[13px] font-semibold transition-colors ${shared ? 'bg-gold-wash text-ink' : 'text-ink-soft hover:bg-ink/[0.06] hover:text-ink'}`}>
        {shared ? <Eye className="size-3.5" aria-hidden /> : <EyeOff className="size-3.5" aria-hidden />}
        {shared ? 'Client' : 'Internal'}
      </button>
    );
  }
  return (
    <div className="w-full rounded-lg bg-gold-wash p-3">
      <div className="text-[14px] font-semibold">{shared ? 'What the client sees' : 'Share this task with the client?'}</div>
      <p className="mt-0.5 text-[13px] text-ink-soft">The client sees the title and description below, the status and the due date. They never see hours, cost, the assignee or your internal description.</p>
      <label className="label mt-2.5" htmlFor={`ct-${task.Id}`}>Title for the client</label>
      <input id={`ct-${task.Id}`} className="field h-9" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={task.Name} />
      <label className="label mt-2.5" htmlFor={`cd-${task.Id}`}>Description for the client</label>
      <textarea id={`cd-${task.Id}`} className="field h-20 py-2" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional. Leave empty to show no description." />
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="decision" disabled={pending} onClick={() => run(act(shareTaskAction({ task: task.Id, clientTitle: title, clientDescription: description }), shared ? 'Client wording saved' : 'Shared with the client'))}>
          {shared ? 'Save wording' : 'Yes, share it'}
        </Button>
        {shared && (
          <>
            <Button size="sm" disabled={pending} onClick={() => run(act(updateRecordAction('ProjectTask', task.Id, { WaitingOnClient: !task.WaitingOnClient }), task.WaitingOnClient ? 'No longer waiting on the client' : 'Marked as waiting on the client'))}>
              {task.WaitingOnClient ? 'Stop waiting on client' : 'Waiting on client'}
            </Button>
            <Button size="sm" variant="danger" disabled={pending} onClick={() => run(act(unshareTaskAction(task.Id), 'Task is internal again'))}>Make internal</Button>
          </>
        )}
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
      </div>
    </div>
  );
}
