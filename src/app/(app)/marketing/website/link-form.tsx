'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { createLinkAction } from './actions';

/** Creates a tracked link: a web address to send people to, or a file from the asset library. */
export function NewLinkForm({ assets }: { assets: { id: string; name: string }[] }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [kind, setKind] = useState<'Link' | 'File'>('Link');
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [assetId, setAssetId] = useState('');
  const [source, setSource] = useState('');
  const [medium, setMedium] = useState('');
  const submit = () => start(async () => {
    const utm: Record<string, string> = {};
    if (source.trim()) utm.utm_source = source.trim();
    if (medium.trim()) utm.utm_medium = medium.trim();
    const r = await act(createLinkAction({ name, kind, ...(kind === 'Link' ? { targetUrl: url } : { assetId }), ...(Object.keys(utm).length ? { utm } : {}) }), 'Link created');
    if (r) { setName(''); setUrl(''); setAssetId(''); setSource(''); setMedium(''); }
  });
  return (
    <Card className="mb-4 p-4">
      <form className="grid gap-3 sm:grid-cols-6" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <div className="sm:col-span-2"><label className="label" htmlFor="tl-name">Name</label><input id="tl-name" className="field" required value={name} onChange={(e) => setName(e.target.value)} /></div>
        <div><label className="label" htmlFor="tl-kind">Kind</label>
          <select id="tl-kind" className="field" value={kind} onChange={(e) => setKind(e.target.value as 'Link' | 'File')}><option value="Link">Link</option><option value="File">File</option></select></div>
        {kind === 'Link' ? (
          <div className="sm:col-span-3"><label className="label" htmlFor="tl-url">Send people to</label><input id="tl-url" className="field" type="url" required placeholder="https://" value={url} onChange={(e) => setUrl(e.target.value)} /></div>
        ) : (
          <div className="sm:col-span-3"><label className="label" htmlFor="tl-asset">File</label>
            <select id="tl-asset" className="field" required value={assetId} onChange={(e) => setAssetId(e.target.value)}><option value="">Choose a file</option>{assets.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select></div>
        )}
        <div className="sm:col-span-2"><label className="label" htmlFor="tl-src">utm_source (optional)</label><input id="tl-src" className="field" value={source} onChange={(e) => setSource(e.target.value)} /></div>
        <div className="sm:col-span-2"><label className="label" htmlFor="tl-med">utm_medium (optional)</label><input id="tl-med" className="field" value={medium} onChange={(e) => setMedium(e.target.value)} /></div>
        <div className="flex items-end"><Button type="submit" variant="primary" disabled={pending || !name.trim()}>Create link</Button></div>
      </form>
    </Card>
  );
}

/** Copies a short URL to the clipboard. */
export function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button size="sm" variant="ghost" type="button" aria-label={`Copy ${text}`} onClick={() => {
      navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }, () => undefined);
    }}>{done ? 'Copied' : 'Copy'}</Button>
  );
}
