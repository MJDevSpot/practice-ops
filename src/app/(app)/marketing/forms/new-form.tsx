'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { createFormAction } from './actions';

/** Creates a Draft form with an email field and opens it. */
export function NewForm() {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [name, setName] = useState('');
  const create = () => start(async () => {
    const r = await act(createFormAction({ name }), 'Form created');
    if (r) router.push(`/marketing/forms/${(r as { Id: string }).Id}`);
  });
  return (
    <Card className="mb-4 p-4">
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); create(); }}>
        <div className="min-w-[200px] flex-1"><label className="label" htmlFor="form-name">New form</label><input id="form-name" className="field" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} /></div>
        <Button type="submit" variant="primary" disabled={pending || !name.trim()}>Create form</Button>
      </form>
    </Card>
  );
}
