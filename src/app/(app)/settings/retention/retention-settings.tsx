'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, EmptyState } from '@/components/ui';
import type { PolicyView } from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };
const say = (e: { message: string; hint?: string }) => `${e.message}${e.hint ? ` ${e.hint}` : ''}`;

interface Props {
  policies: PolicyView[];
  save: (i: { id: string; days: number; enabled: boolean }) => Promise<Result>;
  preview: (target: string) => Promise<Result<{ wouldRemove: number; oldest: string | null }>>;
}

function Policy({ p, save, preview }: { p: PolicyView } & Pick<Props, 'save' | 'preview'>) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [days, setDays] = useState(String(p.days));
  const [enabled, setEnabled] = useState(p.enabled);
  const [problem, setProblem] = useState<string | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  const changed = days !== String(p.days) || enabled !== p.enabled;

  const doSave = () => start(async () => {
    setProblem(null);
    const r = await save({ id: p.id, days: Number(days), enabled });
    if (!r.ok) { setProblem(say(r.error)); return; }
    await act(Promise.resolve(r), `${p.target} retention saved`);
  });
  const doPreview = () => start(async () => {
    setProblem(null);
    const r = await preview(p.target);
    if (!r.ok) { setProblem(say(r.error)); setShown(null); return; }
    setShown(`${r.data.wouldRemove.toLocaleString('en-US')} rows would be removed now${r.data.oldest ? `. Oldest is from ${r.data.oldest.slice(0, 10)}.` : '.'}`);
  });

  return (
    <Card className="p-4">
      <form className="grid gap-3 sm:grid-cols-[1fr_9rem_auto] sm:items-end" onSubmit={(e) => { e.preventDefault(); doSave(); }}>
        <div>
          <h3 className="text-[17px] font-semibold text-ink">{p.target}</h3>
          <p className="text-[13px] text-ink-soft">
            {p.lastRunAt ? `Last run ${p.lastRunAt}, removed ${(p.lastRemoved ?? 0).toLocaleString('en-US')}.` : 'Never run.'}
          </p>
        </div>
        <div>
          <label className="label" htmlFor={`rt-days-${p.id}`}>Keep for (days)</label>
          <input id={`rt-days-${p.id}`} className="field num" type="number" inputMode="numeric" min={p.floor} value={days} onChange={(e) => setDays(e.target.value)} />
          <p className="mt-1 text-[13px] text-ink-soft">At least {p.floor}.</p>
        </div>
        <label className="flex items-center gap-2 pb-2 text-[15px]"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> On</label>
        <div className="flex flex-wrap gap-2 sm:col-span-3">
          <Button type="submit" variant="primary" size="sm" disabled={pending || !changed}>Save</Button>
          <Button type="button" variant="secondary" size="sm" disabled={pending} onClick={doPreview}>Preview</Button>
        </div>
      </form>
      {shown && <p className="mt-2 text-[14px] text-ink" role="status">{shown}</p>}
      {problem && <p role="alert" className="mt-2 text-[15px] text-signal">{problem}</p>}
    </Card>
  );
}

/** One row per retention policy: period with its floor, on or off, last run, and a preview of what would be removed. */
export function RetentionSettings({ policies, save, preview }: Props) {
  if (!policies.length) return <EmptyState title="No retention policies yet">They are created when the server starts. Reload in a moment.</EmptyState>;
  return <ul className="grid gap-3">{policies.map((p) => <li key={p.id}><Policy p={p} save={save} preview={preview} /></li>)}</ul>;
}
