'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, EmptyState } from '@/components/ui';
import type { AlertView, ThresholdView } from './ops';

type Result<T = unknown> = { ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } };
const say = (e: { message: string; hint?: string }) => `${e.message}${e.hint ? ` ${e.hint}` : ''}`;
const LABELS: Record<string, string> = { BounceRate: 'Bounce rate', ComplaintRate: 'Complaint rate', BlockRate: 'Block rate', TextFailRate: 'Text failure rate' };

type Save = (i: { id: string; warnPercent: number; pausePercent: number; minVolume: number; enabled: boolean }) => Promise<Result>;

function Threshold({ t, canEdit, save }: { t: ThresholdView; canEdit: boolean; save: Save }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [f, setF] = useState({ warn: String(t.warnPercent), pause: String(t.pausePercent), min: String(t.minVolume), on: t.enabled });
  const [problem, setProblem] = useState<string | null>(null);
  const changed = f.warn !== String(t.warnPercent) || f.pause !== String(t.pausePercent) || f.min !== String(t.minVolume) || f.on !== t.enabled;
  const name = `${LABELS[t.metric] ?? t.metric} per ${t.scope === 'Domain' ? 'sending domain' : 'text number'}`;
  const submit = () => start(async () => {
    setProblem(null);
    const r = await save({ id: t.id, warnPercent: Number(f.warn), pausePercent: Number(f.pause), minVolume: Number(f.min), enabled: f.on });
    if (!r.ok) { setProblem(say(r.error)); return; }
    await act(Promise.resolve(r), 'Threshold saved');
  });
  return (
    <Card className="p-4">
      <form className="grid gap-3 sm:grid-cols-4 sm:items-end" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <h3 className="text-[17px] font-semibold text-ink sm:col-span-4">{name}</h3>
        <div>
          <label className="label" htmlFor={`al-w-${t.id}`}>Warn at (%)</label>
          <input id={`al-w-${t.id}`} className="field num" type="number" inputMode="decimal" step="0.01" min="0.01" max="100" disabled={!canEdit} value={f.warn} onChange={(e) => setF({ ...f, warn: e.target.value })} />
        </div>
        <div>
          <label className="label" htmlFor={`al-p-${t.id}`}>Pause at (%)</label>
          <input id={`al-p-${t.id}`} className="field num" type="number" inputMode="decimal" step="0.01" min="0.01" max="100" disabled={!canEdit} value={f.pause} onChange={(e) => setF({ ...f, pause: e.target.value })} />
        </div>
        <div>
          <label className="label" htmlFor={`al-m-${t.id}`}>Minimum sends</label>
          <input id={`al-m-${t.id}`} className="field num" type="number" inputMode="numeric" min="0" disabled={!canEdit} value={f.min} onChange={(e) => setF({ ...f, min: e.target.value })} />
        </div>
        <label className="flex items-center gap-2 pb-2 text-[15px]"><input type="checkbox" disabled={!canEdit} checked={f.on} onChange={(e) => setF({ ...f, on: e.target.checked })} /> On</label>
        {canEdit && <div className="sm:col-span-4"><Button type="submit" variant="primary" size="sm" disabled={pending || !changed}>Save</Button></div>}
      </form>
      {problem && <p role="alert" className="mt-2 text-[15px] text-signal">{problem}</p>}
    </Card>
  );
}

/** Alert thresholds (percent in, basis points stored) and the alerts that fired in the last 30 days. */
export function AlertsSettings({ thresholds, recent, canEdit, save }: { thresholds: ThresholdView[]; recent: AlertView[]; canEdit: boolean; save: Save }) {
  return (
    <div className="grid gap-8">
      <section aria-labelledby="al-th">
        <h2 id="al-th" className="text-[19px] text-ink">Thresholds</h2>
        <p className="mb-3 text-[15px] text-ink-soft">Rates are measured over the last 7 days, and only once the minimum number of sends exists. A warning notifies; the pause level notifies and pauses sending.</p>
        {thresholds.length === 0
          ? <EmptyState title="No thresholds yet">They are created when the server starts. Reload in a moment.</EmptyState>
          : <ul className="grid gap-3">{thresholds.map((t) => <li key={t.id}><Threshold t={t} canEdit={canEdit} save={save} /></li>)}</ul>}
      </section>
      <section aria-labelledby="al-recent">
        <h2 id="al-recent" className="mb-3 text-[19px] text-ink">Alerts in the last 30 days</h2>
        {recent.length === 0 ? (
          <EmptyState title="No alerts in the last 30 days">Sending looks healthy.</EmptyState>
        ) : (
          <ul className="grid gap-2">
            {recent.map((a) => (
              <li key={a.key}>
                <Card className="grid gap-1 p-3">
                  <p className="text-[15px] text-ink"><span className="font-semibold">{a.level}</span> <span className="text-ink-soft">{a.firedAt}</span></p>
                  <p className="break-all text-[14px] text-ink-soft">{a.key}</p>
                  {a.detail && <p className="break-all font-mono text-[12px] text-ink-soft">{a.detail}</p>}
                </Card>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
