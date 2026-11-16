'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { saveTrackingAction } from './p3-actions';

export interface TrackingRow { Enabled: boolean; AllowedHosts: string[] | null; CookieDomain: string | null; RetentionDays: number; RespectDoNotTrack: boolean }

/** Website tracking: on or off, allowed hosts, cookie domain, retention, Do Not Track, and the snippet to paste into the site. */
export function TrackingSection({ settings: s, snippet, canEdit }: { settings: TrackingRow; snippet: string; canEdit: boolean }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [f, setF] = useState({ enabled: !!s.Enabled, hosts: (s.AllowedHosts ?? []).join('\n'), cookie: s.CookieDomain ?? '', days: String(s.RetentionDays ?? 395), dnt: !!s.RespectDoNotTrack });
  return (
    <section>
      <h2 className="text-[19px] text-ink">Website tracking</h2>
      <p className="mb-3 text-[15px] text-ink-soft">Records page views from visitors who agree to tracking. Nothing is collected until your site calls the consent line below.</p>
      <Card className="p-5">
        <form className="grid gap-4 sm:grid-cols-3" onSubmit={(e) => {
          e.preventDefault();
          start(async () => { await act(saveTrackingAction({ enabled: f.enabled, allowedHosts: f.hosts, cookieDomain: f.cookie, retentionDays: Number(f.days), respectDoNotTrack: f.dnt }), 'Tracking settings saved'); });
        }}>
          <label className="flex items-center gap-2 text-[15px] sm:col-span-3"><input type="checkbox" disabled={!canEdit} checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> Tracking is on</label>
          <div className="sm:col-span-2"><label className="label" htmlFor="tr-hosts">Allowed hosts</label>
            <textarea id="tr-hosts" className="field h-auto" rows={3} disabled={!canEdit} value={f.hosts} onChange={(e) => setF({ ...f, hosts: e.target.value })} />
            <p className="mt-1 text-[13px] text-ink-soft">One site name per line, such as www.example.com. Events from other sites are refused.</p></div>
          <div className="grid content-start gap-4">
            <div><label className="label" htmlFor="tr-cookie">Cookie domain</label><input id="tr-cookie" className="field" disabled={!canEdit} value={f.cookie} onChange={(e) => setF({ ...f, cookie: e.target.value })} autoComplete="off" /></div>
            <div><label className="label" htmlFor="tr-days">Keep data (days)</label><input id="tr-days" className="field num" type="number" min={1} max={3650} required disabled={!canEdit} value={f.days} onChange={(e) => setF({ ...f, days: e.target.value })} /></div>
          </div>
          <label className="flex items-center gap-2 text-[15px] sm:col-span-2"><input type="checkbox" disabled={!canEdit} checked={f.dnt} onChange={(e) => setF({ ...f, dnt: e.target.checked })} /> Respect Do Not Track</label>
          {canEdit && <div className="flex items-end"><Button type="submit" variant="secondary" disabled={pending}>Save tracking settings</Button></div>}
        </form>
        <div className="mt-5">
          <label className="label" htmlFor="tr-snippet">Embed snippet</label>
          <textarea id="tr-snippet" className="field h-auto font-mono text-[13px]" rows={6} readOnly value={snippet} onFocus={(e) => e.currentTarget.select()} />
          <p className="mt-1 text-[13px] text-ink-soft">Paste the script tag before the closing body tag. Run the consent line from your cookie banner when a visitor agrees.</p>
          <p className="mt-2 text-[13px] text-ink-soft">Sending your own events from a server? The events API needs a REST API key whose owner holds the Send custom events permission (marketing.sendEvents).</p>
        </div>
      </Card>
    </section>
  );
}
