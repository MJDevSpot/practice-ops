'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { Button } from '@/components/ui';
import { requestAction } from '../actions';

/** A client adds an item to the backlog. Example Co decides when it is picked up. */
export function RequestForm({ projectId }: { projectId: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [title, setTitle] = useState('');
  const [details, setDetails] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const submit = () => start(async () => {
    const r = await requestAction({ projectId, title, details });
    if (r.ok) { setTitle(''); setDetails(''); setMessage({ ok: true, text: 'Added to the backlog. Example Co will pick it up from there.' }); router.refresh(); }
    else setMessage({ ok: false, text: [r.message, r.hint].filter(Boolean).join(' ') });
  });
  return (
    <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <label className="label" htmlFor="req-title">What do you need?</label>
      <input id="req-title" className="field" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} required />
      <label className="label mt-3" htmlFor="req-details">Details</label>
      <textarea id="req-details" className="field h-28 py-2" value={details} onChange={(e) => setDetails(e.target.value)} maxLength={4000} placeholder="Optional" />
      <div className="mt-3 flex items-center gap-3">
        <Button variant="primary" type="submit" disabled={pending || title.trim().length < 3}>{pending ? 'Adding…' : 'Add to backlog'}</Button>
      </div>
      {message && <p role="status" className={`mt-3 text-[14px] ${message.ok ? 'text-ink-soft' : 'font-semibold text-signal'}`}>{message.text}</p>}
    </form>
  );
}
