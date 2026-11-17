'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { saveSettingsAction } from './mkt-actions';
import { MergeDefaultsSection } from './mkt-merge-defaults';

export interface MarketingSettingsRow {
  FrequencyCapCount: number; FrequencyCapDays: number; UnengagedSends: number; SoftBounceLimit: number; QuietStartMinute: number; QuietEndMinute: number;
  DefaultTimeZone: string; SeedList: string[] | null; AgentSendThreshold: number; AiModel: string; PauseComplaintPermille: number; PauseHardBouncePercent: number; PauseMinSample: number;
}

const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

export function MarketingSettingsSection({ settings: s, aiAvailable }: { settings: MarketingSettingsRow; aiAvailable: boolean }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [f, setF] = useState({
    cap: String(s.FrequencyCapCount), capDays: String(s.FrequencyCapDays), unengaged: String(s.UnengagedSends), soft: String(s.SoftBounceLimit),
    qs: hhmm(s.QuietStartMinute), qe: hhmm(s.QuietEndMinute), tz: s.DefaultTimeZone, seeds: (s.SeedList ?? []).join('\n'), agent: String(s.AgentSendThreshold), model: s.AiModel,
    complaint: String(s.PauseComplaintPermille), hard: String(s.PauseHardBouncePercent), sample: String(s.PauseMinSample),
  });
  const num = (id: string, label: string, key: keyof typeof f, help?: string) => (
    <div><label className="label" htmlFor={`ms-${id}`}>{label}</label><input id={`ms-${id}`} className="field num" type="number" min={0} required value={f[key]} onChange={(e) => setF({ ...f, [key]: e.target.value })} />{help && <p className="mt-1 text-[13px] text-ink-soft">{help}</p>}</div>
  );
  return (
    <section>
      <h2 className="text-[19px] text-ink">Marketing settings</h2>
      <p className="mb-3 text-[15px] text-ink-soft">Limits that protect your sender reputation. They apply to every marketing send.</p>
      <Card className="p-5">
        <form className="grid gap-4 sm:grid-cols-3" onSubmit={(e) => {
          e.preventDefault();
          start(async () => {
            await act(saveSettingsAction({
              frequencyCapCount: Number(f.cap), frequencyCapDays: Number(f.capDays), unengagedSends: Number(f.unengaged), softBounceLimit: Number(f.soft),
              quietStart: f.qs, quietEnd: f.qe, defaultTimeZone: f.tz, seedList: f.seeds, agentSendThreshold: Number(f.agent), aiModel: f.model,
              pauseComplaintPermille: Number(f.complaint), pauseHardBouncePercent: Number(f.hard), pauseMinSample: Number(f.sample),
            }), 'Marketing settings saved');
          });
        }}>
          {num('cap', 'Emails per contact', 'cap', 'Most marketing emails one contact gets in the window.')}
          {num('capd', 'Window in days', 'capDays')}
          {num('un', 'Unengaged sends', 'unengaged', 'Stop mailing someone after this many emails with no open or click.')}
          {num('soft', 'Soft bounce limit', 'soft', 'Soft bounces in a row before the address is suppressed.')}
          <div><label className="label" htmlFor="ms-qs">Quiet hours start</label><input id="ms-qs" className="field" type="time" required value={f.qs} onChange={(e) => setF({ ...f, qs: e.target.value })} /></div>
          <div><label className="label" htmlFor="ms-qe">Quiet hours end</label><input id="ms-qe" className="field" type="time" required value={f.qe} onChange={(e) => setF({ ...f, qe: e.target.value })} /></div>
          <div><label className="label" htmlFor="ms-tz">Default time zone</label><input id="ms-tz" className="field" required value={f.tz} onChange={(e) => setF({ ...f, tz: e.target.value })} autoComplete="off" /></div>
          {num('ag', 'Agent send threshold', 'agent', 'An agent enrolling more contacts than this waits for a person to confirm. 0 means always.')}
          <div className="sm:col-span-2"><label className="label" htmlFor="ms-seed">Seed list</label><textarea id="ms-seed" className="field h-auto" rows={3} value={f.seeds} onChange={(e) => setF({ ...f, seeds: e.target.value })} />
            <p className="mt-1 text-[13px] text-ink-soft">Extra addresses allowed for test sends, one per line. People with a Practice Ops login are always allowed.</p></div>
          {num('cp', 'Pause at complaints per 1,000', 'complaint')}
          {num('hb', 'Pause at hard bounce %', 'hard')}
          {num('sm', 'Sends before pausing applies', 'sample')}
          <div className="sm:col-span-2"><label className="label" htmlFor="ms-model">AI model</label><input id="ms-model" className="field" required value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })} autoComplete="off" />
            <p className="mt-1 text-[13px]" role="status">AI drafting: {aiAvailable ? 'available' : 'not configured. Add an Anthropic API key in Vercel to turn it on.'}</p></div>
          <div className="flex items-end"><Button type="submit" variant="secondary" disabled={pending}>Save settings</Button></div>
        </form>
      </Card>
      <MergeDefaultsSection />
    </section>
  );
}
