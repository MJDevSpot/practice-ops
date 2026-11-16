'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, StatusBadge } from '@/components/ui';
import { TextComposer, TextPreviewPanel, type ContactChoice, type PreviewCall } from './text-composer';

type Result = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string; hint?: string } };
export interface TemplateView {
  Id: string; Name: string; Body: string; Status: string; Version: number; AllowRepeat: boolean;
  CheckResults: { encoding?: string; segments?: number; segmentsWithOptOut?: number; mergeFields?: string[]; links?: string[] } | null;
}

/** Edits one text template: Draft is editable with the composer, Ready is frozen and shows its check results, Archived is read only. */
export function TemplateEditor({ template: t, canEdit, maxSegments, contacts, preview, save, markReady, archive }: {
  template: TemplateView; canEdit: boolean; maxSegments: number; contacts: ContactChoice[]; preview: PreviewCall;
  save: (patch: { name?: string; body?: string; allowRepeat?: boolean }) => Promise<Result>; markReady: () => Promise<Result>; archive: () => Promise<Result>;
}) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [name, setName] = useState(t.Name);
  const [body, setBody] = useState(t.Body);
  const [repeat, setRepeat] = useState(t.AllowRepeat);
  const [problem, setProblem] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const draft = t.Status === 'Draft';
  const editable = canEdit && draft;
  const dirty = name !== t.Name || body !== t.Body || repeat !== t.AllowRepeat;

  const say = (r: Result) => { if (!r.ok) setProblem(`${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}`); return r.ok; };
  const doSave = () => start(async () => {
    setProblem(null);
    const r = await save({ name, body, allowRepeat: repeat });
    if (say(r)) { await act(Promise.resolve(r), 'Text saved'); router.refresh(); }
  });
  const doReady = () => start(async () => {
    setProblem(null);
    if (dirty) { const s = await save({ name, body, allowRepeat: repeat }); if (!say(s)) return; }
    const r = await markReady();
    if (say(r)) { await act(Promise.resolve(r), 'Marked ready'); router.refresh(); }
  });
  const doArchive = () => start(async () => {
    setProblem(null);
    const r = await archive();
    setConfirmArchive(false);
    if (say(r)) { await act(Promise.resolve(r), 'Template archived'); router.refresh(); }
  });

  return (
    <section aria-labelledby="tt-h" className="mb-10">
      <h2 id="tt-h" className="mb-3 flex items-center gap-3 text-[22px] text-ink">Message <StatusBadge status={t.Status} /><span className="text-[14px] text-ink-soft">Version {t.Version}</span></h2>
      <div className="mb-4 grid gap-3 sm:grid-cols-2">
        <div><label className="label" htmlFor="tt-name">Name</label><input id="tt-name" className="field" disabled={!editable} value={name} onChange={(e) => setName(e.target.value)} /></div>
        <label className="flex items-center gap-2 pt-6 text-[15px]"><input type="checkbox" disabled={!editable} checked={repeat} onChange={(e) => setRepeat(e.target.checked)} /> Allow sending this to the same person more than once</label>
      </div>
      {editable ? (
        <TextComposer value={body} onChange={setBody} maxSegments={maxSegments} contacts={contacts} preview={preview} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card className="p-4"><p className="label">Message (frozen)</p><p className="whitespace-pre-wrap text-[15px] text-ink">{t.Body}</p></Card>
          <TextPreviewPanel templateId={t.Id} contacts={contacts} preview={preview} maxSegments={maxSegments} />
        </div>
      )}
      {t.CheckResults && (
        <Card className="mt-4 p-4">
          <h3 className="mb-2 text-[17px] text-ink">Checks when marked ready</h3>
          <dl className="grid gap-x-6 gap-y-1 text-[15px] sm:grid-cols-2">
            <dt className="text-ink-soft">Characters</dt><dd>{t.CheckResults.encoding === 'Ucs2' ? 'Special characters, 70 per segment' : 'Standard characters, 160 per segment'}</dd>
            <dt className="text-ink-soft">Segments, worst case</dt><dd className="num">{t.CheckResults.segments} without the opt-out text, {t.CheckResults.segmentsWithOptOut} with it</dd>
            <dt className="text-ink-soft">Merge fields</dt><dd>{(t.CheckResults.mergeFields ?? []).join(', ') || 'None'}</dd>
            <dt className="text-ink-soft">Links</dt><dd className="break-all">{(t.CheckResults.links ?? []).join(', ') || 'None'}</dd>
          </dl>
        </Card>
      )}
      {problem && <p role="alert" className="mt-3 text-[15px] text-signal">{problem}</p>}
      {canEdit && t.Status !== 'Archived' && (
        <div className="mt-4 flex flex-wrap gap-2">
          {draft && <Button variant="secondary" disabled={pending || !dirty || !body.trim() || !name.trim()} onClick={doSave}>Save draft</Button>}
          {draft && <Button variant="primary" disabled={pending || !body.trim() || !name.trim()} onClick={doReady}>Mark ready</Button>}
          <Button variant="ghost" disabled={pending} onClick={() => setConfirmArchive(true)}>Archive</Button>
        </div>
      )}
      {confirmArchive && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-ink/40 p-4" onClick={() => setConfirmArchive(false)}>
          <div role="dialog" aria-modal="true" aria-label="Archive this text template" className="w-full max-w-md rounded-xl border border-rule bg-surface p-6 shadow-card" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-[20px] text-ink">Archive this template?</h2>
            <p className="mt-3 text-[15px] text-ink">It can no longer be picked for new broadcasts, sequences or journeys. Texts already queued are not changed.</p>
            <div className="mt-6 flex justify-end gap-2"><Button variant="ghost" onClick={() => setConfirmArchive(false)}>Cancel</Button><Button variant="danger" disabled={pending} onClick={doArchive}>Archive</Button></div>
          </div>
        </div>
      )}
    </section>
  );
}
