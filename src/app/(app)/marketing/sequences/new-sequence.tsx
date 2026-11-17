'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { createSequenceAction } from './actions';

/** Starts a Draft sales sequence (sent from the person's own mailbox). Marketing email over time is a journey, so only Sales is offered here. */
export function NewSequence() {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [name, setName] = useState('');
  return (
    <Card className="mb-6 p-4">
      <h2 className="mb-3 text-[18px] text-ink">New sales sequence</h2>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          const r = await act(createSequenceAction({ name, kind: 'Sales' }), 'Sequence created');
          if (r) router.push(`/marketing/sequences/${String((r as { Id: string }).Id)}`);
        });
      }}>
        <div className="min-w-[220px] flex-1">
          <label className="label" htmlFor="ns-name">Name</label>
          <input id="ns-name" className="field" required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <Button type="submit" variant="primary" disabled={pending || !name.trim()}>{pending ? 'Creating…' : 'Create sales sequence'}</Button>
      </form>
    </Card>
  );
}
