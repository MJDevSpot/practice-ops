'use client';

import { Download } from 'lucide-react';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, cx } from '@/components/ui';
import type { Col, Result } from './format';
import { ResultTable } from './result-table';
import { SettingsForm, type Settings } from './settings-form';

type Model = Settings['DefaultModel'];
export type Report = { columns: Col[]; rows: unknown[][]; truncated: boolean; footnotes?: string[] };
const MODELS: { value: Model; label: string }[] = [
  { value: 'FirstTouch', label: 'First touch' }, { value: 'LastTouch', label: 'Last touch' }, { value: 'Linear', label: 'Linear' }, { value: 'PositionBased', label: 'Position based' },
];
const TABS = [
  { key: 'revenue', label: 'Campaign revenue' }, { key: 'attribution', label: 'Attribution' }, { key: 'funnel', label: 'Funnel and velocity' }, { key: 'settings', label: 'Settings' },
] as const;
type Tab = (typeof TABS)[number]['key'];

/**
 * The Attribution screen: one date range and model picker over the campaign revenue report, attribution by campaign or
 * channel, the funnel and velocity, and the attribution settings. Every table is what the viewer's own permissions
 * returned; nothing is filled in on this side.
 */
export function AttributionView({ initial, from: f0, to: t0, model: m0, settings, canConfigure, canExport, actions }: {
  initial: Report; from: string; to: string; model: Model; settings: Settings; canConfigure: boolean; canExport: boolean;
  actions: {
    revenue: (from: string, to: string, model?: Model) => Result<Report>;
    attribution: (from: string, to: string, by: 'campaign' | 'channel', model?: Model) => Result<Report>;
    funnel: (from: string, to: string, by: 'campaign' | 'channel') => Result<Report>;
    velocity: (from: string, to: string) => Result<Report>;
    saveSettings: (patch: Partial<Settings>) => Result<Settings>;
  };
}) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [tab, setTab] = useState<Tab>('revenue');
  const [range, setRange] = useState({ from: f0, to: t0 });
  const [model, setModel] = useState<Model>(m0);
  const [by, setBy] = useState<'campaign' | 'channel'>('campaign');
  const [revenue, setRevenue] = useState<Report>(initial);
  const [attr, setAttr] = useState<Report | null>(null);
  const [funnel, setFunnel] = useState<Report | null>(null);
  const [velocity, setVelocity] = useState<Report | null>(null);
  const [failed, setFailed] = useState<Tab | null>(null);

  const load = (t: Tab, b = by) => start(async () => {
    if (t === 'revenue') { const r = await act(actions.revenue(range.from, range.to, model)); if (r) setRevenue(r); }
    setFailed(null);
    if (t === 'attribution') { const r = await act(actions.attribution(range.from, range.to, b, model)); if (r) setAttr(r); else setFailed(t); }
    if (t === 'funnel') {
      const [a, v] = await Promise.all([act(actions.funnel(range.from, range.to, b)), act(actions.velocity(range.from, range.to))]);
      if (a) setFunnel(a); else setFailed(t);
      if (v) setVelocity(v);
    }
  });
  const open = (t: Tab) => { setTab(t); if ((t === 'attribution' && !attr) || (t === 'funnel' && !funnel)) load(t); };
  const csv = new URLSearchParams({ fixed: 'campaignRevenueReport', from: range.from, to: range.to, model });

  return (
    <>
      <Card className="mb-4 p-4">
        <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); load(tab); }}>
          <div><label className="label" htmlFor="at-from">From</label><input id="at-from" type="date" className="field" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} /></div>
          <div><label className="label" htmlFor="at-to">To</label><input id="at-to" type="date" className="field" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} /></div>
          <div>
            <label className="label" htmlFor="at-model">Attribution model</label>
            <select id="at-model" className="field" value={model} onChange={(e) => setModel(e.target.value as Model)}>
              {MODELS.map((m) => <option key={m.value} value={m.value}>{m.label}{m.value === settings.DefaultModel ? ' (default)' : ''}</option>)}
            </select>
          </div>
          <Button type="submit" variant="primary" disabled={pending}>Run</Button>
          {canExport && tab === 'revenue' && (
            <a className="inline-flex h-9 items-center gap-2 rounded-md border border-rule bg-surface px-3 text-[14px] font-semibold text-ink" download
              href={`/marketing/analytics/export?${csv.toString()}`}><Download aria-hidden className="size-4" />Download CSV</a>
          )}
        </form>
      </Card>
      <nav aria-label="Attribution sections" className="mb-4 flex flex-wrap gap-1 border-b border-rule">
        {TABS.map((t) => (
          <button key={t.key} type="button" onClick={() => open(t.key)} aria-current={t.key === tab ? 'page' : undefined}
            className={cx('-mb-px border-b-2 px-4 py-2 text-[15px] font-semibold', t.key === tab ? 'border-navy text-ink' : 'border-transparent text-ink-soft hover:text-ink')}>{t.label}</button>
        ))}
      </nav>
      {tab === 'revenue' && <ResultTable columns={revenue.columns} rows={revenue.rows} truncated={revenue.truncated} footnotes={revenue.footnotes} />}
      {(tab === 'attribution' || tab === 'funnel') && (
        <div className="mb-3 flex items-center gap-2">
          <span className="text-[15px] text-ink-soft">Group by</span>
          {(['campaign', 'channel'] as const).map((b) => (
            <Button key={b} size="sm" variant={by === b ? 'primary' : 'secondary'} aria-pressed={by === b} disabled={pending} onClick={() => { setBy(b); load(tab, b); }}>{b === 'campaign' ? 'Campaign' : 'Channel'}</Button>
          ))}
        </div>
      )}
      {tab === 'attribution' && (attr ? <ResultTable columns={attr.columns} rows={attr.rows} truncated={attr.truncated} /> : <p role="status" className="text-[15px] text-ink-soft">{failed === 'attribution' ? 'This report could not be loaded. The reason is shown in the message above. Choose Run to try again.' : 'Loading.'}</p>)}
      {tab === 'funnel' && (
        <>
          {funnel ? <ResultTable columns={funnel.columns} rows={funnel.rows} truncated={funnel.truncated} /> : <p role="status" className="text-[15px] text-ink-soft">{failed === 'funnel' ? 'This report could not be loaded. The reason is shown in the message above. Choose Run to try again.' : 'Loading.'}</p>}
          <h2 className="mb-2 mt-6 text-[15px] font-semibold text-ink">Velocity</h2>
          {velocity && <ResultTable columns={velocity.columns} rows={velocity.rows} truncated={velocity.truncated} />}
        </>
      )}
      {tab === 'settings' && <SettingsForm settings={settings} canEdit={canConfigure} save={actions.saveSettings} />}
    </>
  );
}
