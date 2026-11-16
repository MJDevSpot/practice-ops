'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { createSequenceAction } from './actions';

/** Starts a Draft sequence. Marketing needs marketing edit access, Sales needs sales sequence access; the button list follows that. */
export function NewSequence({ canMarketing, canSales, types }: { canMarketing: boolean; canSales: boolean; types: { id: string; name: string }[] }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'Marketing' | 'Sales'>(canMarketing ? 'Marketing' : 'Sales');
  const [type, setType] = useState('');
  return (
    <Card className="mb-6 p-4">
      <h2 className="mb-3 text-[18px] text-ink">New sequence</h2>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          const r = await act(createSequenceAction({ name, kind, subscriptionTypeId: kind === 'Marketing' && type ? type : undefined }), 'Sequence created');
          if (r) router.push(`/marketing/sequences/${String((r as { Id: string }).Id)}`);
        });
      }}>
        <div className="min-w-[220px] flex-1">
          <label className="label" htmlFor="ns-name">Name</label>
          <input id="ns-name" className="field" required value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="ns-kind">Kind</label>
          <select id="ns-kind" className="field" value={kind} onChange={(e) => setKind(e.target.value as 'Marketing' | 'Sales')}>
            {canMarketing && <option value="Marketing">Marketing</option>}
            {canSales && <option value="Sales">Sales</option>}
          </select>
        </div>
        {kind === 'Marketing' && (
          <div>
            <label className="label" htmlFor="ns-type">Subscription type</label>
            <select id="ns-type" className="field" value={type} onChange={(e) => setType(e.target.value)}>
              <option value="">Choose one</option>
              {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </div>
        )}
        <Button type="submit" variant="primary" disabled={pending || !name.trim()}>{pending ? 'Creating…' : 'Create sequence'}</Button>
      </form>
    </Card>
  );
}
