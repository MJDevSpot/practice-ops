'use client';

import { History, Save } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  listVersionsAction, restoreVersionAction, saveDraftAction, saveVersionAction,
} from '@/app/(app)/marketing/emails/[id]/actions';
import { EditorTools } from '@/components/marketing/editor/bar/tools';
import { SenderFields, type SenderValues, type SubscriptionTypeOption } from '@/components/marketing/editor/bar/sender-fields';
import { TokenPicker } from '@/components/marketing/editor/bar/token-picker';
import { InspectorPanel, SmartSubject } from '@/components/marketing/editor/panels';
import { Button, StatusBadge } from '@/components/ui';
import type { Block, BlockDocument, CheckResult } from '@/marketing/types';
import { Canvas, EditorDnd, Palette, type SectionRef } from './canvas';
import { extractSelection, insertBlock, plainBodyOf, plainDocument, replaceBlock } from './model';
import { PreviewPane, type ContactOption } from './preview-pane';

export interface EditorProps {
  emailId: string; name: string; kind: 'Designed' | 'Plain'; messageClass: string; status: string;
  document: BlockDocument; subject: string; previewText: string; lastVersion: number;
  canEdit: boolean; contacts: ContactOption[]; sections: SectionRef[];
  sender: SenderValues; subscriptionTypes: SubscriptionTypeOption[]; aiAvailable: boolean; seedCount: number; myEmail: string;
}

type Saving = { state: 'idle' | 'saving' | 'saved' | 'error'; message?: string; issues?: string[] };
type VersionRow = { versionNumber: number; at: string; errors: number; warnings: number };

const AUTOSAVE_MS = 2000;

/** The editor: palette, canvas and preview, with the draft saved two seconds after the last change and the live preview reloaded then. */
export function EmailEditor(p: EditorProps) {
  const [doc, setDocRaw] = useState<BlockDocument>(p.document);
  const [subject, setSubjectRaw] = useState(p.subject);
  const [previewText, setPreviewTextRaw] = useState(p.previewText);
  const subjectRef = useRef<HTMLInputElement>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [saving, setSaving] = useState<Saving>({ state: 'idle' });
  const [version, setVersion] = useState(p.lastVersion);
  const [changedSince, setChangedSince] = useState(false);
  const [draftRev, setDraftRev] = useState(0); // bumps after each autosave: the live preview reloads
  const setDoc = (d: BlockDocument) => { setDocRaw(d); setChangedSince(true); };
  const setSubject = (v: string) => { setSubjectRaw(v); setChangedSince(true); };
  const setPreviewText = (v: string) => { setPreviewTextRaw(v); setChangedSince(true); };
  const [status, setStatus] = useState(p.status);
  const [checks, setChecks] = useState<CheckResult[] | null>(null);
  const [versions, setVersions] = useState<VersionRow[] | null>(null);
  const [busy, setBusy] = useState(false);

  const latest = useRef({ doc, subject, previewText });
  useEffect(() => { latest.current = { doc, subject, previewText }; });
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const first = useRef(true);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  /** Sends the latest draft now. Resolves true when the server has it (or nothing was waiting). */
  const flush = useCallback(async (): Promise<boolean> => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (!dirty.current) return true;
    dirty.current = false;
    const sent = latest.current;
    setSaving({ state: 'saving' });
    const r = await saveDraftAction(p.emailId, { document: sent.doc, subject: sent.subject || null, previewText: sent.previewText || null });
    if (!alive.current) return r.ok;
    if (r.ok) { setSaving((s) => (dirty.current ? s : { state: 'saved' })); setDraftRev((n) => n + 1); return true; }
    dirty.current = true;
    setSaving({ state: 'error', message: `${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}`, issues: r.error.issues });
    return false;
  }, [p.emailId]);

  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (!p.canEdit) return;
    dirty.current = true;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { void flush(); }, AUTOSAVE_MS);
    return () => { if (timer.current) clearTimeout(timer.current); };
  }, [doc, subject, previewText, p.canEdit, flush]);

  // Leaving with unsaved changes asks first.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty.current) e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  const change = (next: BlockDocument, select?: string) => { setDoc(next); if (select) setSelected(select); };
  const addToEnd = (block: Block) => {
    const r = insertBlock(doc, block, { kind: 'root' });
    if (r.id) change(r.doc, r.id);
  };

  async function saveVersion() {
    setBusy(true);
    try {
      if (!(await flush())) return;
      const r = await saveVersionAction(p.emailId);
      if (!r.ok) { setSaving({ state: 'error', message: `${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}`, issues: r.error.issues }); return; }
      setVersion(r.data.versionNumber);
      setStatus(r.data.status);
      setChecks(r.data.results);
      setChangedSince(false);
      setVersions(null);
    } finally { setBusy(false); }
  }

  async function openVersions() {
    if (versions) { setVersions(null); return; }
    const r = await listVersionsAction(p.emailId);
    if (r.ok) setVersions(r.data);
    else setSaving({ state: 'error', message: r.error.message });
  }

  async function restore(n: number) {
    if (!window.confirm(`Replace the draft with version ${n}? The current draft will be lost. Saved versions are not changed.`)) return;
    setBusy(true);
    try {
      const r = await restoreVersionAction(p.emailId, n);
      if (!r.ok) { setSaving({ state: 'error', message: r.error.message }); return; }
      dirty.current = false;
      if (timer.current) clearTimeout(timer.current);
      setDocRaw(r.data.document);
      setDraftRev((n) => n + 1);
      setSelected(null);
      setStatus('Draft');
      setSaving({ state: 'saved' });
      setVersions(null);
    } finally { setBusy(false); }
  }

  const errors = checks?.filter((c) => c.level === 'error') ?? [];
  const warnings = checks?.filter((c) => c.level === 'warning') ?? [];
  const block = selected ? doc.blocks[selected] ?? null : null;
  const savingLabel = saving.state === 'saving' ? 'Saving…' : saving.state === 'saved' ? 'Draft saved' : saving.state === 'error' ? 'Not saved' : p.canEdit ? 'No changes' : 'Read only';

  const bar = (
    <div className="mb-4 grid gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-[22px] font-bold">{p.name}</h1>
        <StatusBadge status={status} />
        <span className="text-[13px] text-ink-soft">{p.kind}, {p.messageClass}</span>
        <span className="ml-auto text-[13px] text-ink-soft" role="status" aria-live="polite">{savingLabel}</span>
        {p.canEdit && <Button variant="secondary" size="sm" onClick={openVersions} disabled={busy} aria-expanded={!!versions}><History className="size-4" aria-hidden />Restore</Button>}
        {p.canEdit && <Button variant="primary" size="sm" onClick={saveVersion} disabled={busy}><Save className="size-4" aria-hidden />Save version</Button>}
      </div>
      {!p.canEdit && <p className="rounded bg-ink/[0.06] px-3 py-2 text-[13px]">You can view this email but not change it. Editing needs the marketing edit permission.</p>}
      {/* Tools row and sender row: later packages add their controls here as siblings, in their own components. */}
      <EditorTools emailId={p.emailId} emailName={p.name} designed={p.kind === 'Designed'} canEdit={p.canEdit} aiAvailable={p.aiAvailable}
        seedCount={p.seedCount} myEmail={p.myEmail} savedVersion={version} changedSince={changedSince}
        selection={selected ? extractSelection(doc, selected) : null}
        onDraft={(d) => { setDoc(d.document); setSelected(null); if (d.subject) setSubject(d.subject); }} />
      <SenderFields emailId={p.emailId} initial={p.sender} messageClass={p.messageClass} types={p.subscriptionTypes} canEdit={p.canEdit} />
      <div className="grid gap-3 md:grid-cols-2">
        <div>
          <label className="label" htmlFor="em-subject">Subject</label>
          {/* The token button sits beside the box, so the Subject and Preview text boxes line up. */}
          <div className="flex items-center gap-2">
            <input id="em-subject" ref={subjectRef} className="field min-w-0 flex-1" value={subject} disabled={!p.canEdit} onChange={(e) => setSubject(e.target.value)} />
            {p.canEdit && <TokenPicker label="Insert token" onInsert={(t) => {
              const el = subjectRef.current;
              const at = el?.selectionStart ?? subject.length;
              const end = el?.selectionEnd ?? at;
              setSubject(`${subject.slice(0, at)}${t}${subject.slice(end)}`);
              requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(at + t.length, at + t.length); });
            }} />}
          </div>
        </div>
        <div><label className="label" htmlFor="em-preview">Preview text</label><input id="em-preview" className="field" value={previewText} disabled={!p.canEdit} onChange={(e) => setPreviewText(e.target.value)} /></div>
      </div>
      {p.kind === 'Designed' && <SmartSubject doc={doc} onChange={(d) => setDoc(d)} disabled={!p.canEdit} />}
      {saving.state === 'error' && (
        <div role="alert" className="rounded bg-signal-wash px-3 py-2 text-[13px] text-signal">
          <p className="font-semibold">{saving.message}</p>
          {saving.issues && <ul className="mt-1 list-disc pl-5">{saving.issues.map((i) => <li key={i}>{i}</li>)}</ul>}
        </div>
      )}
      {versions && (
        <div className="rounded-lg border border-rule bg-surface p-3 shadow-card">
          <h2 className="mb-2 text-[13px] font-semibold uppercase tracking-wide text-ink-soft">Saved versions</h2>
          {versions.length === 0 && <p className="text-[13px] text-ink-soft">No versions yet. Press Save version.</p>}
          <ul className="grid gap-1">
            {versions.map((v) => (
              <li key={v.versionNumber} className="flex items-center gap-3 text-[14px]">
                <span className="font-semibold">Version {v.versionNumber}</span>
                <span className="text-ink-soft">{v.at ? new Date(v.at).toLocaleString() : ''}</span>
                <span className="text-[13px] text-ink-soft">{v.errors} errors, {v.warnings} warnings</span>
                <Button size="sm" className="ml-auto" disabled={busy} onClick={() => restore(v.versionNumber)}>Restore</Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {checks && (
        <div className="rounded-lg border border-rule bg-surface p-3 shadow-card" role="region" aria-label="Check results">
          <h2 className="text-[15px] font-semibold">
            {errors.length ? `${errors.length} ${errors.length === 1 ? 'error blocks' : 'errors block'} sending` : 'No errors'}{warnings.length ? `, ${warnings.length} ${warnings.length === 1 ? 'warning' : 'warnings'}` : ''}
          </h2>
          {checks.length === 0 && <p className="text-[13px] text-ink-soft">Version {version} passed every check.</p>}
          <ul className="mt-1 grid gap-1">
            {checks.map((c, i) => (
              <li key={`${c.code}-${i}`} className={`text-[14px] ${c.level === 'error' ? 'text-signal' : ''}`}>
                <span className="font-semibold">{c.level === 'error' ? 'Error' : 'Warning'}: </span>{c.message}
                {c.blockId && doc.blocks[c.blockId] && <button type="button" className="ml-2 text-[13px] underline" onClick={() => setSelected(c.blockId!)}>Show block</button>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );

  const preview = <PreviewPane emailId={p.emailId} contacts={p.contacts} version={version} stale={changedSince} draftRev={draftRev} />;

  if (p.kind === 'Plain') {
    return (
      <div>
        {bar}
        <div className="grid gap-4 lg:grid-cols-2">
          <div>
            <label className="label" htmlFor="em-body">Message</label>
            <textarea id="em-body" className="field min-h-72 font-mono" value={plainBodyOf(doc)} disabled={!p.canEdit} onChange={(e) => setDoc(plainDocument(e.target.value))}
              aria-describedby="em-body-help" />
            <p id="em-body-help" className="mt-1 text-[13px] text-ink-soft">Plain text, sent as typed. Web addresses become links.</p>
          </div>
          {preview}
        </div>
      </div>
    );
  }

  return (
    <div>
      {bar}
      <div className="grid gap-4 xl:grid-cols-[240px_minmax(0,1fr)_300px]">
        <EditorDnd doc={doc} enabled={p.canEdit} sections={p.sections} onChange={change}>
          <aside className="min-w-0"><Palette enabled={p.canEdit} sections={p.sections} onAdd={addToEnd} /></aside>
          <div className="grid min-w-0 content-start gap-4">
            <Canvas doc={doc} selected={selected} editable={p.canEdit} sections={p.sections} onSelect={setSelected} onChange={(d) => setDoc(d)} />
            {preview}
          </div>
        </EditorDnd>
        <aside aria-label="Block settings" className="min-w-0 rounded-lg border border-rule bg-surface shadow-card">
          <InspectorPanel block={block} onChange={(b) => { if (selected && p.canEdit) change(replaceBlock(doc, selected, b)); }} />
        </aside>
      </div>
    </div>
  );
}
