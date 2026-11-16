'use client';

import { useEffect, useState } from 'react';
import { previewAction } from '@/app/(app)/marketing/emails/[id]/actions';

export type PreviewMode = 'desktop' | 'mobile' | 'dark' | 'text';
export interface ContactOption { id: string; label: string }

const TABS: { mode: PreviewMode; label: string }[] = [
  { mode: 'desktop', label: 'Desktop' }, { mode: 'mobile', label: 'Mobile' }, { mode: 'dark', label: 'Dark' }, { mode: 'text', label: 'Plain text' },
];

/**
 * The saved version as a chosen contact sees it. The page is shown in a sandboxed frame with no scripts, no forms and no
 * links that go anywhere. `version` changes each time a version is saved, which reloads the preview.
 */
export function PreviewPane({ emailId, contacts, version, stale }: { emailId: string; contacts: ContactOption[]; version: number; stale: boolean }) {
  const [mode, setMode] = useState<PreviewMode>('desktop');
  const [contactId, setContactId] = useState(contacts[0]?.id ?? '');
  const [out, setOut] = useState<{ html: string; subject: string; unresolved: string[]; width?: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const key = `${emailId}|${contactId}|${mode}|${version}|${nonce}`;
  const [done, setDone] = useState('');
  const busy = done !== key && version >= 1 && !!contactId;

  useEffect(() => {
    if (!contactId || version < 1) return;
    let live = true;
    previewAction({ emailId, contactId, mode }).then((r) => {
      if (!live) return;
      setDone(key);
      if (r.ok) { setOut(r.data); setError(null); } else { setOut(null); setError(`${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}`); }
    });
    return () => { live = false; };
  }, [emailId, contactId, mode, version, key]);

  return (
    <section aria-label="Preview" className="rounded-lg border border-rule bg-surface p-3 shadow-card">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <div role="tablist" aria-label="Preview mode" className="flex gap-1">
          {TABS.map((t) => (
            <button key={t.mode} role="tab" type="button" aria-selected={mode === t.mode} onClick={() => setMode(t.mode)}
              className={`h-8 rounded-md border px-3 text-[13px] font-semibold ${mode === t.mode ? 'border-navy bg-navy text-white' : 'border-rule bg-surface hover:border-ink/40'}`}>{t.label}</button>
          ))}
        </div>
        <label className="ml-auto flex items-center gap-2 text-[13px]">
          <span className="font-semibold text-ink-soft">As</span>
          <select className="field h-8 max-w-56 py-0" value={contactId} onChange={(e) => setContactId(e.target.value)} aria-label="Preview as contact" disabled={!contacts.length}>
            {contacts.length === 0 && <option value="">No contacts with an email</option>}
            {contacts.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
          </select>
        </label>
        <button type="button" onClick={() => setNonce((n) => n + 1)} className="h-8 rounded-md border border-rule px-3 text-[13px] font-semibold hover:border-ink/40">Refresh</button>
      </div>
      {version < 1 && <p className="rounded bg-ink/[0.04] px-3 py-6 text-center text-[13px] text-ink-soft">Save a version to preview it. The preview shows the last saved version.</p>}
      {version >= 1 && stale && <p className="mb-2 rounded bg-gold/20 px-3 py-1.5 text-[13px]">You have changes since the last saved version. Save a version to see them here.</p>}
      {error && <p role="alert" className="rounded bg-signal-wash px-3 py-2 text-[13px] text-signal">{error}</p>}
      {out && (
        <>
          <p className="mb-1 truncate text-[13px]"><span className="font-semibold text-ink-soft">Subject </span>{out.subject}</p>
          {out.unresolved.length > 0 && <p className="mb-1 text-[13px] text-ink-soft">Empty for this contact: {out.unresolved.join(', ')}</p>}
          <div className={`overflow-auto rounded border border-rule bg-white ${busy ? 'opacity-60' : ''}`}>
            <iframe title={`Email preview, ${mode}`} sandbox="" srcDoc={out.html} style={{ width: out.width ?? '100%', maxWidth: '100%', height: 560, border: 0, display: 'block', margin: '0 auto' }} />
          </div>
        </>
      )}
    </section>
  );
}
