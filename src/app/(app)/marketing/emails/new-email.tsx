'use client';

import { Plus } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { Button } from '@/components/ui';
import { createEmailAction } from './actions';

/** "New email": a name, Designed or Plain, and the class. Opens the editor when it is made. */
export function NewEmailButton({ canOperational }: { canOperational: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'Designed' | 'Plain'>('Designed');
  const [cls, setCls] = useState<'Marketing' | 'Operational'>('Marketing');
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    start(async () => {
      const r = await createEmailAction({ name, kind, class: cls });
      if (r.ok) router.push(`/marketing/emails/${r.data.id}`);
      else setError(`${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}`);
    });
  }

  if (!open) return <Button variant="primary" onClick={() => setOpen(true)}><Plus className="size-4" aria-hidden />New email</Button>;
  return (
    <form onSubmit={submit} className="grid w-80 gap-3 rounded-lg border border-rule bg-surface p-4 shadow-card" aria-label="New email">
      <div><label className="label" htmlFor="ne-name">Name</label><input id="ne-name" className="field" value={name} onChange={(e) => setName(e.target.value)} required autoFocus autoComplete="off" /></div>
      <fieldset className="flex gap-1.5" aria-label="Kind">
        {(['Designed', 'Plain'] as const).map((k) => (
          <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}
            className={`h-8 rounded-md border px-3 text-[13px] font-semibold ${kind === k ? 'border-navy bg-navy text-white' : 'border-rule bg-surface hover:border-ink/40'}`}>{k}</button>
        ))}
      </fieldset>
      {canOperational && (
        <div><label className="label" htmlFor="ne-class">Class</label>
          <select id="ne-class" className="field" value={cls} onChange={(e) => setCls(e.target.value as 'Marketing' | 'Operational')}><option>Marketing</option><option>Operational</option></select></div>
      )}
      {error && <p role="alert" className="text-[13px] text-signal">{error}</p>}
      <div className="flex gap-2"><Button type="submit" variant="primary" disabled={pending}>Create</Button><Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button></div>
    </form>
  );
}
