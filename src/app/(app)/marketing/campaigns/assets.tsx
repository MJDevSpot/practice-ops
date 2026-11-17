'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, EmptyState, StatusBadge } from '@/components/ui';
import { attachAction, newAssetAction, pickableAction } from './actions';

type Row = Record<string, unknown>;
type AssetType = 'Email' | 'Broadcast' | 'Automation' | 'Form' | 'TrackedLink' | 'Sequence';
export interface CampaignAssetLists { emails: Row[]; broadcasts: Row[]; journeys: Row[]; forms: Row[]; links: Row[]; sequences: Row[] }
interface Pickable { id: string; name: string; note: string }

const SECTIONS: { type: AssetType; key: keyof CampaignAssetLists; title: string; one: string; empty: string }[] = [
  { type: 'Email', key: 'emails', title: 'Emails', one: 'email', empty: 'Emails written for this campaign show here. Tracking links in them carry its name.' },
  { type: 'Broadcast', key: 'broadcasts', title: 'Broadcasts', one: 'broadcast', empty: 'People sent a broadcast tied here join the campaign.' },
  { type: 'Automation', key: 'journeys', title: 'Journeys', one: 'journey', empty: 'Journeys tied here count their sends toward this campaign.' },
  { type: 'Form', key: 'forms', title: 'Forms', one: 'form', empty: 'Everyone who fills in a form tied here becomes a Responded member.' },
  { type: 'TrackedLink', key: 'links', title: 'Tracked links', one: 'tracked link', empty: 'Short links for ads, posts and slides, counted toward this campaign.' },
  { type: 'Sequence', key: 'sequences', title: 'Sales sequences', one: 'sales sequence', empty: 'Sales sequences tied here count toward this campaign.' },
];

const href = (type: AssetType, id: string) => (type === 'Email' ? `/marketing/emails/${id}` : type === 'Broadcast' ? `/marketing/broadcasts/${id}`
  : type === 'Automation' ? `/marketing/journeys/${id}` : type === 'Form' ? `/marketing/forms/${id}` : type === 'Sequence' ? `/marketing/sequences/${id}` : '/marketing/website');

const detail = (type: AssetType, r: Row): string => {
  if (type === 'Broadcast') return r.ScheduledAt ? `Scheduled ${String(r.ScheduledAt).slice(0, 10)}` : String(r.Medium ?? 'Email');
  if (type === 'Form') return `${String(r.Submissions ?? 0)} submissions`;
  if (type === 'TrackedLink') return `${String(r.Clicks ?? 0)} clicks`;
  if (type === 'Automation') return r.ActivatedAt ? `Activated ${String(r.ActivatedAt).slice(0, 10)}` : 'Not activated';
  if (type === 'Email') return r.Subject ? String(r.Subject) : 'No subject yet';
  return String(r.Kind ?? '');
};

/** One section: what is tied to the campaign, Add (pick an existing one), New (create one already tied), and Untie. */
function Section({ campaignId, s, rows, canEdit }: { campaignId: string; s: (typeof SECTIONS)[number]; rows: Row[]; canEdit: boolean }) {
  const router = useRouter();
  const act = useAct();
  const [mode, setMode] = useState<'' | 'add' | 'new'>('');
  const [options, setOptions] = useState<Pickable[] | null>(null);
  const [pick, setPick] = useState('');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [kind, setKind] = useState<'Plain' | 'Designed'>('Designed');
  const [pending, start] = useTransition();
  const id = `ca-${s.type.toLowerCase()}`;

  const openAdd = () => start(async () => {
    setMode('add'); setPick('');
    const r = (await act(pickableAction(campaignId, s.type))) as Pickable[] | null;
    setOptions(r ?? []);
  });
  const add = () => start(async () => {
    const chosen = options?.find((o) => o.id === pick);
    if (!chosen) return;
    const r = await act(attachAction({ campaignId, type: s.type, id: chosen.id }), `${chosen.name} tied to this campaign`);
    if (r) { setMode(''); router.refresh(); }
  });
  const create = () => start(async () => {
    const r = (await act(newAssetAction({ campaignId, type: s.type as Exclude<AssetType, 'Broadcast'>, name, ...(s.type === 'TrackedLink' ? { url } : {}), ...(s.type === 'Email' ? { emailKind: kind } : {}) }),
      `New ${s.one} created in this campaign`)) as { href: string } | null;
    if (!r) return;
    setName(''); setUrl(''); setMode('');
    if (s.type === 'TrackedLink') router.refresh(); else router.push(r.href);
  });
  const untie = (r: Row) => start(async () => {
    const ok = await act(attachAction({ campaignId: null, type: s.type, id: String(r.Id) }), `${String(r.Name)} is no longer in this campaign`);
    if (ok) router.refresh();
  });

  return (
    <Card className="overflow-x-auto p-4" aria-labelledby={`${id}-h`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={`${id}-h`} className="text-[17px] font-semibold text-ink">{s.title} <span className="num text-ink-soft">{rows.length}</span></h3>
        {canEdit && (
          <div className="flex gap-2">
            <Button size="sm" onClick={openAdd} disabled={pending} aria-expanded={mode === 'add'} aria-controls={`${id}-panel`}>Add</Button>
            {s.type === 'Broadcast'
              ? <Link href="/marketing/broadcasts" className="rounded-md border border-rule px-3 py-1 text-[14px] font-semibold text-ink hover:bg-sky/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">New</Link>
              : <Button size="sm" onClick={() => setMode(mode === 'new' ? '' : 'new')} aria-expanded={mode === 'new'} aria-controls={`${id}-panel`}>New</Button>}
          </div>
        )}
      </div>

      {mode === 'add' && (
        <form id={`${id}-panel`} className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); add(); }}>
          {options === null ? <p className="text-[14px] text-ink-soft" role="status">Loading…</p> : options.length === 0 ? (
            <p className="text-[14px] text-ink-soft" role="status">There is no other {s.one} to add. Use New to create one.</p>
          ) : (
            <>
              <div className="min-w-[200px] flex-1">
                <label className="label" htmlFor={`${id}-pick`}>Pick a {s.one}</label>
                <select id={`${id}-pick`} className="field" value={pick} onChange={(e) => setPick(e.target.value)}>
                  <option value="">Choose…</option>
                  {options.map((o) => <option key={o.id} value={o.id}>{o.name}{o.note ? ` (${o.note})` : ''}</option>)}
                </select>
              </div>
              <Button type="submit" variant="primary" disabled={pending || !pick}>Add to campaign</Button>
            </>
          )}
          <Button type="button" variant="ghost" onClick={() => setMode('')}>Cancel</Button>
        </form>
      )}

      {mode === 'new' && (
        <form id={`${id}-panel`} className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); create(); }}>
          <div className="min-w-[180px] flex-1"><label className="label" htmlFor={`${id}-name`}>Name of the new {s.one}</label><input id={`${id}-name`} className="field" value={name} onChange={(e) => setName(e.target.value)} /></div>
          {s.type === 'TrackedLink' && (
            <div className="min-w-[220px] flex-1"><label className="label" htmlFor={`${id}-url`}>Where it goes</label><input id={`${id}-url`} type="url" inputMode="url" className="field" placeholder="https://www.example.com/guide" value={url} onChange={(e) => setUrl(e.target.value)} /></div>
          )}
          {s.type === 'Email' && (
            <div><label className="label" htmlFor={`${id}-kind`}>Kind</label>
              <select id={`${id}-kind`} className="field" value={kind} onChange={(e) => setKind(e.target.value as 'Plain' | 'Designed')}><option value="Designed">Designed</option><option value="Plain">Plain</option></select></div>
          )}
          <Button type="submit" variant="primary" disabled={pending || !name.trim() || (s.type === 'TrackedLink' && !url.trim())}>Create</Button>
          <Button type="button" variant="ghost" onClick={() => setMode('')}>Cancel</Button>
          {s.type !== 'TrackedLink' && <p className="w-full text-[13px] text-ink-soft">It opens next so you can finish it. Nothing is sent.</p>}
        </form>
      )}

      {rows.length === 0 ? <EmptyState title={`No ${s.title.toLowerCase()}`}>{s.empty}</EmptyState> : (
        <table className="mt-2 w-full">
          <thead className="sr-only"><tr><th>{s.title}</th><th>Status</th><th>Detail</th>{canEdit && <th>Actions</th>}</tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={String(r.Id)} className="row">
                <td className="td"><Link href={href(s.type, String(r.Id))} className="font-semibold text-navy hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">{String(r.Name)}</Link></td>
                <td className="td">{r.Status ? <StatusBadge status={String(r.Status)} /> : <span className="text-ink-soft">{String(r.Kind ?? '')}</span>}</td>
                <td className="td text-[14px] text-ink-soft">{detail(s.type, r)}</td>
                {canEdit && (
                  <td className="td text-right">
                    {!(s.type === 'Broadcast' && ['Snapshotting', 'Sending', 'Sent'].includes(String(r.Status))) && (
                      <Button size="sm" variant="ghost" disabled={pending} onClick={() => untie(r)} aria-label={`Take ${String(r.Name)} out of this campaign`}>Untie</Button>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

/** The campaign's assets, one section per kind. Tying or untying changes which campaign an asset counts toward; it sends nothing. */
export function CampaignAssets({ campaignId, assets, canEdit, canEditJourneys, canEditSequences }: {
  campaignId: string; assets: CampaignAssetLists; canEdit: boolean; canEditJourneys: boolean; canEditSequences: boolean;
}) {
  const may = (t: AssetType) => (t === 'Automation' ? canEditJourneys : t === 'Sequence' ? canEditSequences : canEdit);
  return (
    <section className="mb-6" aria-labelledby="ca-heading">
      <h2 id="ca-heading" className="mb-3 text-[19px] text-ink">What is in this campaign</h2>
      <div className="grid gap-4 md:grid-cols-2">
        {SECTIONS.map((s) => <Section key={s.type} campaignId={campaignId} s={s} rows={assets[s.key]} canEdit={may(s.type)} />)}
      </div>
    </section>
  );
}
