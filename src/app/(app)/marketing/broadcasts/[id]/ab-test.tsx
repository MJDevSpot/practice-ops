'use client';

import { useRouter } from 'next/navigation';
import { useId, useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button } from '@/components/ui';
import { saveAbTestAction } from './ab-actions';
import type { AbChoice } from './ab-ops';

export interface AbVariantForm { key: string; subject: string; fromName: string; emailVersionId: string }
export interface AbForm { variants: AbVariantForm[]; samplePercent: number; waitMinutes: number }
const MAX = 5;
const blank = (key: string): AbVariantForm => ({ key, subject: '', fromName: '', emailVersionId: '' });
const DEFAULT_AB: AbForm = { variants: [blank('A'), blank('B')], samplePercent: 10, waitMinutes: 240 };

/** Content A/B test for a draft: each variant changes the subject, the sender name or the whole email version. The winner is still picked by unique human clicks. */
export function AbTest({ id, initial, choices, canEdit }: { id: string; initial: AbForm | null; choices: AbChoice[]; canEdit: boolean }) {
  const act = useAct();
  const router = useRouter();
  const uid = useId();
  const [pending, start] = useTransition();
  const [on, setOn] = useState(!!initial);
  const [ab, setAb] = useState<AbForm>(initial ?? DEFAULT_AB);
  const [problem, setProblem] = useState<string | null>(null);
  const setVariant = (i: number, patch: Partial<AbVariantForm>) => setAb({ ...ab, variants: ab.variants.map((v, j) => (j === i ? { ...v, ...patch } : v)) });
  const known = new Set(choices.map((c) => c.versionId));
  const keys = ab.variants.map((v) => v.key.trim());

  const save = () => {
    if (keys.some((k) => !/^[A-Za-z0-9_-]{1,20}$/.test(k))) { setProblem('Give each variant a short key of letters, digits, - or _.'); return; }
    if (new Set(keys).size !== keys.length) { setProblem('Each variant needs a different key.'); return; }
    if (ab.variants.some((v) => v.emailVersionId && !known.has(v.emailVersionId))) { setProblem('A chosen email version is no longer available. Pick another.'); return; }
    if (ab.variants.some((v) => !v.subject.trim() && !v.fromName.trim() && !v.emailVersionId)) { setProblem('Each variant needs a subject, a sender name or an email version, so it differs from the rest.'); return; }
    setProblem(null);
    start(async () => {
      const r = await act(saveAbTestAction(id, {
        variants: ab.variants.map((v) => ({ key: v.key.trim(), subject: v.subject, fromName: v.fromName, emailVersionId: v.emailVersionId || undefined })),
        samplePercent: ab.samplePercent, waitMinutes: ab.waitMinutes,
      }), 'A/B test saved');
      if (r) router.refresh();
    });
  };

  const locked = !canEdit || pending;
  return (
    <section aria-labelledby={`${uid}-h`} className="rounded-md border border-rule p-4">
      <h3 id={`${uid}-h`} className="text-[17px] text-ink">A/B test</h3>
      <label className="mt-2 flex items-center gap-2 text-[15px] font-semibold">
        <input type="checkbox" checked={on} disabled={locked || !!initial} onChange={(e) => setOn(e.target.checked)} /> Test two or more versions of this email
      </label>
      {!on && <p className="mt-1 text-[14px] text-ink-soft">Off. The whole audience gets the email as it is. Turn it on to try different subjects, sender names or saved versions on a small sample first.</p>}
      {on && (
        <fieldset disabled={locked} className="mt-3 space-y-3">
          <legend className="sr-only">A/B variants</legend>
          {choices.length === 0 && <p className="text-[14px] text-ink-soft">No saved email versions are available to pick. You can still test subjects and sender names.</p>}
          {ab.variants.map((v, i) => (
            <div key={i} className="rounded-md bg-ink/[0.04] p-3">
              <div className="grid gap-2 md:grid-cols-[6rem_1fr_1fr]">
                <div>
                  <label className="label" htmlFor={`${uid}-k${i}`}>Variant {i + 1} key</label>
                  <input id={`${uid}-k${i}`} className="field" value={v.key} maxLength={20} onChange={(e) => setVariant(i, { key: e.target.value })} />
                </div>
                <div>
                  <label className="label" htmlFor={`${uid}-s${i}`}>Subject for {v.key || `variant ${i + 1}`} (optional)</label>
                  <input id={`${uid}-s${i}`} className="field" value={v.subject} onChange={(e) => setVariant(i, { subject: e.target.value })} />
                </div>
                <div>
                  <label className="label" htmlFor={`${uid}-f${i}`}>Sender name for {v.key || `variant ${i + 1}`} (optional)</label>
                  <input id={`${uid}-f${i}`} className="field" value={v.fromName} onChange={(e) => setVariant(i, { fromName: e.target.value })} />
                </div>
              </div>
              <div className="mt-2">
                <label className="label" htmlFor={`${uid}-e${i}`}>Email version for {v.key || `variant ${i + 1}`}</label>
                <select id={`${uid}-e${i}`} className="field" value={v.emailVersionId} onChange={(e) => setVariant(i, { emailVersionId: e.target.value })}>
                  <option value="">This broadcast&apos;s email, as it is</option>
                  {v.emailVersionId && !known.has(v.emailVersionId) && <option value={v.emailVersionId}>A version that is no longer available</option>}
                  {choices.map((c) => <option key={c.versionId} value={c.versionId}>{c.label}</option>)}
                </select>
              </div>
              {ab.variants.length > 2 && <Button type="button" variant="ghost" size="sm" className="mt-2" onClick={() => setAb({ ...ab, variants: ab.variants.filter((_, j) => j !== i) })}>Remove variant {v.key || i + 1}</Button>}
            </div>
          ))}
          {ab.variants.length < MAX && <Button type="button" size="sm" onClick={() => setAb({ ...ab, variants: [...ab.variants, blank(String.fromCharCode(65 + ab.variants.length))] })}>Add a variant</Button>}
          <div className="flex flex-wrap gap-3">
            <div>
              <label className="label" htmlFor={`${uid}-pct`}>Test audience, percent</label>
              <input id={`${uid}-pct`} type="number" min={1} max={100} className="field num w-28" value={ab.samplePercent} onChange={(e) => setAb({ ...ab, samplePercent: Number(e.target.value) })} />
            </div>
            <div>
              <label className="label" htmlFor={`${uid}-wait`}>Wait before the winner is sent, minutes</label>
              <input id={`${uid}-wait`} type="number" min={1} className="field num w-28" value={ab.waitMinutes} onChange={(e) => setAb({ ...ab, waitMinutes: Number(e.target.value) })} />
            </div>
          </div>
          <p className="text-[13px] text-ink-soft">The winner is the variant with the most unique human clicks when the wait ends. It then goes to everyone else.</p>
        </fieldset>
      )}
      {problem && <p role="alert" className="mt-2 text-[14px] font-semibold text-signal">{problem}</p>}
      {!canEdit && <p className="mt-2 text-[14px] text-ink-soft">You can look at the test but not change it. Changing it needs marketing edit access.</p>}
      {on && <Button type="button" variant="primary" className="mt-3" onClick={save} disabled={locked}>{pending ? 'Saving…' : 'Save A/B test'}</Button>}
    </section>
  );
}
