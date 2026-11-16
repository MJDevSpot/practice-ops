'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { createListAction } from './actions';

/** Creates an empty static list and opens it. */
export function NewList() {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const create = () => start(async () => {
    const r = await act(createListAction({ name, description }), 'List created');
    if (r) router.push(`/marketing/audiences/lists/${(r as { Id: string }).Id}`);
  });
  return (
    <Card className="mb-4 p-4">
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); create(); }}>
        <div className="min-w-[200px] flex-1"><label className="label" htmlFor="list-name">New list</label><input id="list-name" className="field" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} /></div>
        <div className="min-w-[200px] flex-1"><label className="label" htmlFor="list-desc">Description (optional)</label><input id="list-desc" className="field" value={description} onChange={(e) => setDescription(e.target.value)} /></div>
        <Button type="submit" variant="primary" disabled={pending || !name.trim()}>Create list</Button>
      </form>
    </Card>
  );
}
