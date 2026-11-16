'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { TextComposer, type ContactChoice, type PreviewCall } from './text-composer';

type Result = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string; hint?: string } };

/** Starts a Draft text template with the composer and opens it. */
export function NewTextTemplate({ maxSegments, contacts, preview, create }: {
  maxSegments: number; contacts: ContactChoice[]; preview: PreviewCall; create: (input: { name: string; body: string }) => Promise<Result>;
}) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [name, setName] = useState('');
  const [body, setBody] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const go = () => start(async () => {
    setProblem(null);
    const r = await create({ name, body });
    if (!r.ok) { setProblem(`${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}`); return; }
    await act(Promise.resolve(r), 'Text template created');
    router.push(`/marketing/texts/templates/${(r.data as { Id: string }).Id}`);
  });
  return (
    <Card className="mb-4 p-4">
      <form onSubmit={(e) => { e.preventDefault(); go(); }}>
        <div className="mb-3 max-w-md"><label className="label" htmlFor="tt-new-name">New text template</label><input id="tt-new-name" className="field" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} /></div>
        <TextComposer value={body} onChange={setBody} maxSegments={maxSegments} contacts={contacts} preview={preview} />
        {problem && <p role="alert" className="mt-3 text-[15px] text-signal">{problem}</p>}
        <div className="mt-3"><Button type="submit" variant="primary" disabled={pending || !name.trim() || !body.trim()}>Create draft</Button></div>
      </form>
    </Card>
  );
}
