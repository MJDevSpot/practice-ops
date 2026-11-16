'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import type { Result } from './format';

export interface Settings {
  DefaultModel: 'FirstTouch' | 'LastTouch' | 'Linear' | 'PositionBased';
  PositionWeights: { first: number; middle: number; last: number };
  LookbackDays: number;
  KeyPagePrefixes: string[];
}

/** Default model, position weights, lookback and key pages. Read-only for anyone without `marketing.configure`. */
export function SettingsForm({ settings, canEdit, save }: { settings: Settings; canEdit: boolean; save: (patch: Partial<Settings>) => Result<Settings> }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [s, setS] = useState(settings);
  const [pages, setPages] = useState(settings.KeyPagePrefixes.join('\n'));
  const total = s.PositionWeights.first + s.PositionWeights.middle + s.PositionWeights.last;
  const w = (k: 'first' | 'middle' | 'last', v: string) => setS({ ...s, PositionWeights: { ...s.PositionWeights, [k]: Number(v) } });
  const submit = () => start(async () => {
    const r = await act(save({
      DefaultModel: s.DefaultModel, PositionWeights: s.PositionWeights, LookbackDays: s.LookbackDays,
      KeyPagePrefixes: pages.split('\n').map((x) => x.trim()).filter(Boolean),
    }), 'Attribution settings saved.');
    if (r) { setS(r); setPages(r.KeyPagePrefixes.join('\n')); }
  });
  return (
    <Card className="max-w-xl p-5">
      {!canEdit && <p className="mb-3 text-[15px] text-ink-soft">Only people who can configure marketing change these.</p>}
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <div>
          <label className="label" htmlFor="as-model">Default model</label>
          <select id="as-model" className="field" disabled={!canEdit} value={s.DefaultModel} onChange={(e) => setS({ ...s, DefaultModel: e.target.value as Settings['DefaultModel'] })}>
            <option value="FirstTouch">First touch</option><option value="LastTouch">Last touch</option><option value="Linear">Linear</option><option value="PositionBased">Position based</option>
          </select>
        </div>
        <fieldset>
          <legend className="label">Position weights (percent)</legend>
          <div className="flex gap-3">
            {(['first', 'middle', 'last'] as const).map((k) => (
              <div key={k}>
                <label className="label" htmlFor={`as-${k}`}>{k[0]!.toUpperCase() + k.slice(1)}</label>
                <input id={`as-${k}`} type="number" min={0} max={100} className="field w-24" disabled={!canEdit} value={s.PositionWeights[k]} onChange={(e) => w(k, e.target.value)} />
              </div>
            ))}
          </div>
          <p className="mt-1 text-[13px] text-ink-soft" role="status">Adds up to {total}. It must be 100.</p>
        </fieldset>
        <div>
          <label className="label" htmlFor="as-look">Lookback (days before a deal was created)</label>
          <input id="as-look" type="number" min={1} max={365} className="field w-28" disabled={!canEdit} value={s.LookbackDays} onChange={(e) => setS({ ...s, LookbackDays: Number(e.target.value) })} />
        </div>
        <div>
          <label className="label" htmlFor="as-pages">Key pages (one path per line, starting with a slash)</label>
          <textarea id="as-pages" rows={4} className="field" disabled={!canEdit} value={pages} onChange={(e) => setPages(e.target.value)} />
        </div>
        {canEdit && <Button type="submit" variant="primary" disabled={pending || total !== 100}>Save settings</Button>}
      </form>
    </Card>
  );
}
