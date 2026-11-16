'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { TextPreviewPanel, type ContactChoice, type PreviewCall } from '@/components/marketing/texts/text-composer';
import { Button, Card, cx } from '@/components/ui';
import { saveStepAction } from '../actions';

export interface StepRow {
  id: string; stepNumber: number; type: 'AutoEmail' | 'AutoText' | 'ManualEmail' | 'Task' | 'LinkedInTask'; delayMinutes: number; emailId: string | null; emailName: string | null;
  textTemplateId?: string | null; textTemplateName?: string | null;
  subject: string | null; body: string | null; taskTitle: string | null; variants: { key: string; subject?: string }[]; isActive: boolean;
}
const TYPES: Record<StepRow['type'], string> = { AutoEmail: 'Automatic email', AutoText: 'Automatic text', ManualEmail: 'Manual email (a task to send it)', Task: 'Task', LinkedInTask: 'LinkedIn task' };
const UNITS = { minutes: 1, hours: 60, days: 1440 } as const;
type Unit = keyof typeof UNITS;

/** "2 days", "3 hours", "10 minutes", or "right away". */
export function delayText(min: number): string {
  if (min <= 0) return 'right away';
  const u: Unit = min % 1440 === 0 ? 'days' : min % 60 === 0 ? 'hours' : 'minutes';
  const n = min / UNITS[u];
  return `${n} ${n === 1 ? u.slice(0, -1) : u}`;
}
function splitDelay(min: number): { n: number; unit: Unit } {
  const unit: Unit = min > 0 && min % 1440 === 0 ? 'days' : min > 0 && min % 60 === 0 ? 'hours' : 'minutes';
  return { n: min / UNITS[unit], unit };
}
interface Form { stepNumber: number; type: StepRow['type']; delay: number; unit: Unit; emailId: string; textTemplateId: string; subject: string; body: string; taskTitle: string; variants: { key: string; subject: string }[] }

/** Steps list and the form to add or change one. Steps can change only while the sequence is Draft or Paused; they are turned off, never deleted. */
export function StepsEditor({ id, kind, status, canEdit, steps, emails, textEnabled = false, textTemplates = [], contacts = [], preview, maxSegments = 4 }: {
  id: string; kind: string; status: string; canEdit: boolean; steps: StepRow[]; emails: { id: string; name: string }[];
  /** Text steps are offered only when texting is turned on; templates are the Ready ones. */
  textEnabled?: boolean; textTemplates?: { id: string; name: string }[]; contacts?: ContactChoice[]; preview?: PreviewCall; maxSegments?: number;
}) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [form, setForm] = useState<Form | null>(null);
  const sales = kind === 'Sales';
  const locked = status !== 'Draft' && status !== 'Paused';
  const nextNumber = (steps.at(-1)?.stepNumber ?? 0) + 1;
  const blank = (): Form => ({ stepNumber: nextNumber, type: 'AutoEmail', delay: 0, unit: 'days', emailId: '', textTemplateId: '', subject: '', body: '', taskTitle: '', variants: [] });
  const edit = (s: StepRow): Form => ({ stepNumber: s.stepNumber, type: s.type, ...(() => { const d = splitDelay(s.delayMinutes); return { delay: d.n, unit: d.unit }; })(), emailId: s.emailId ?? '', textTemplateId: s.textTemplateId ?? '', subject: s.subject ?? '', body: s.body ?? '', taskTitle: s.taskTitle ?? '', variants: s.variants.map((v) => ({ key: v.key, subject: v.subject ?? '' })) });
  const patch = (p: Partial<Form>) => setForm((f) => (f ? { ...f, ...p } : f));

  const submit = (f: Form, isActive = true) => start(async () => {
    const email = f.type === 'AutoEmail' && !sales;
    const r = await act(saveStepAction(id, f.type === 'AutoText' ? { stepNumber: f.stepNumber, type: 'AutoText', delayMinutes: Math.round(f.delay * UNITS[f.unit]), textTemplateId: f.textTemplateId, isActive } : {
      stepNumber: f.stepNumber, type: f.type, delayMinutes: Math.round(f.delay * UNITS[f.unit]), isActive,
      ...(email && f.emailId ? { emailId: f.emailId } : {}),
      ...((sales && (f.type === 'AutoEmail' || f.type === 'ManualEmail')) ? { subject: f.subject, body: f.body } : {}),
      ...((f.type === 'Task' || f.type === 'LinkedInTask') ? { taskTitle: f.taskTitle } : {}),
      ...(f.variants.length >= 2 ? { variants: f.variants.map((v) => ({ key: v.key.trim(), ...(v.subject.trim() ? { subject: v.subject.trim() } : {}) })) } : {}),
    }), 'Step saved');
    if (r) { setForm(null); router.refresh(); }
  });
  const toggle = (s: StepRow) => submit({ ...edit(s) }, !s.isActive);

  return (
    <Card className="mb-6 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[18px] text-ink">Steps</h2>
        {!locked && canEdit && !form && <Button size="sm" onClick={() => setForm(blank())}>Add a step</Button>}
      </div>
      {locked && <p className="mb-3 rounded-md bg-gold-wash px-3 py-2 text-[14px] font-semibold text-ink">Pause the sequence to edit it</p>}
      {!locked && !canEdit && <p className="mb-3 text-[14px] text-ink-soft">You can look at the steps but not change them.</p>}

      {steps.length === 0 ? <p className="text-[15px] text-ink-soft">No steps yet.</p> : (
        <ol className="divide-y divide-rule-soft">
          {steps.map((s) => (
            <li key={s.id} className={cx('flex flex-wrap items-center justify-between gap-2 py-2.5', !s.isActive && 'opacity-60')}>
              <div className="min-w-0">
                <div className="text-[15px] font-semibold text-ink">Step {s.stepNumber} · {TYPES[s.type]}{!s.isActive ? ' (off)' : ''}</div>
                <div className="text-[14px] text-ink-soft">
                  {s.stepNumber === 1 ? 'Starts' : 'Waits'} {delayText(s.delayMinutes)}
                  {s.emailName ? ` · ${s.emailName}` : ''}{s.textTemplateName ? ` · ${s.textTemplateName}` : ''}{s.subject ? ` · ${s.subject}` : ''}{s.taskTitle ? ` · ${s.taskTitle}` : ''}
                  {s.variants.length >= 2 ? ` · A/B ${s.variants.map((v) => v.key).join('/')}` : ''}
                </div>
              </div>
              {!locked && canEdit && (
                <div className="flex gap-2">
                  <Button size="sm" onClick={() => setForm(edit(s))} disabled={pending}>Edit</Button>
                  <Button size="sm" variant="ghost" onClick={() => toggle(s)} disabled={pending}>{s.isActive ? 'Turn off' : 'Turn on'}</Button>
                </div>
              )}
            </li>
          ))}
        </ol>
      )}

      {form && !locked && canEdit && (
        <form className="mt-4 grid gap-3 rounded-md border border-rule p-3 md:grid-cols-2" onSubmit={(e) => { e.preventDefault(); submit(form); }}>
          <div>
            <label className="label" htmlFor="st-type">Type</label>
            <select id="st-type" className="field" value={form.type} onChange={(e) => patch({ type: e.target.value as Form['type'] })}>
              {(Object.keys(TYPES) as StepRow['type'][]).filter((t) => t !== 'AutoText' || textEnabled || form.type === 'AutoText').map((t) => <option key={t} value={t}>{TYPES[t]}</option>)}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="st-delay">Wait before this step</label>
            <div className="flex gap-2">
              <input id="st-delay" type="number" min={0} className="field num" value={form.delay} onChange={(e) => patch({ delay: Number(e.target.value) })} />
              <select aria-label="Unit" className="field w-32" value={form.unit} onChange={(e) => patch({ unit: e.target.value as Unit })}>
                {(Object.keys(UNITS) as Unit[]).map((u) => <option key={u} value={u}>{u}</option>)}
              </select>
            </div>
          </div>
          {form.type === 'AutoEmail' && !sales && (
            <div className="md:col-span-2">
              <label className="label" htmlFor="st-email">Email (Ready marketing emails)</label>
              <select id="st-email" className="field" required value={form.emailId} onChange={(e) => patch({ emailId: e.target.value })}>
                <option value="">Choose an email</option>
                {emails.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
            </div>
          )}
          {form.type === 'AutoText' && (
            <div className="md:col-span-2">
              <label className="label" htmlFor="st-text">Text template (Ready templates only)</label>
              <select id="st-text" className="field" required value={form.textTemplateId} onChange={(e) => patch({ textTemplateId: e.target.value })}>
                <option value="">Choose a text template</option>
                {textTemplates.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
              {textTemplates.length === 0 && <p className="mt-1 text-[13px] text-ink-soft">No text template is Ready yet. Write one under Text templates and mark it ready.</p>}
              {form.textTemplateId && preview && <div className="mt-3"><TextPreviewPanel templateId={form.textTemplateId} contacts={contacts} preview={preview} maxSegments={maxSegments} /></div>}
            </div>
          )}
          {sales && (form.type === 'AutoEmail' || form.type === 'ManualEmail') && (
            <>
              <div className="md:col-span-2">
                <label className="label" htmlFor="st-subject">Subject</label>
                <input id="st-subject" className="field" value={form.subject} onChange={(e) => patch({ subject: e.target.value })} />
              </div>
              <div className="md:col-span-2">
                <label className="label" htmlFor="st-body">Message (plain text; merge fields like {'{{ contact.FirstName }}'} are allowed)</label>
                <textarea id="st-body" className="field h-32 py-2" required={form.type === 'AutoEmail'} value={form.body} onChange={(e) => patch({ body: e.target.value })} />
              </div>
            </>
          )}
          {(form.type === 'Task' || form.type === 'LinkedInTask') && (
            <div className="md:col-span-2">
              <label className="label" htmlFor="st-task">Task title</label>
              <input id="st-task" className="field" required value={form.taskTitle} onChange={(e) => patch({ taskTitle: e.target.value })} />
            </div>
          )}
          {(form.type === 'AutoEmail' || form.type === 'ManualEmail') && (
            <div className="md:col-span-2">
              <div className="label">Subject variants (optional, at least two)</div>
              {form.variants.map((v, i) => (
                <div key={i} className="mb-2 flex gap-2">
                  <input aria-label={`Variant ${i + 1} key`} className="field w-20" value={v.key} onChange={(e) => patch({ variants: form.variants.map((x, j) => (j === i ? { ...x, key: e.target.value } : x)) })} />
                  <input aria-label={`Variant ${v.key} subject`} className="field" placeholder="Subject for this variant" value={v.subject} onChange={(e) => patch({ variants: form.variants.map((x, j) => (j === i ? { ...x, subject: e.target.value } : x)) })} />
                  <Button type="button" variant="ghost" size="sm" onClick={() => patch({ variants: form.variants.filter((_, j) => j !== i) })}>Remove</Button>
                </div>
              ))}
              <Button type="button" size="sm" onClick={() => patch({ variants: [...form.variants, { key: String.fromCharCode(65 + form.variants.length), subject: '' }] })}>Add a variant</Button>
            </div>
          )}
          <div className="flex gap-2 md:col-span-2">
            <Button type="submit" variant="primary" disabled={pending}>{pending ? 'Saving…' : `Save step ${form.stepNumber}`}</Button>
            <Button type="button" variant="ghost" onClick={() => setForm(null)} disabled={pending}>Cancel</Button>
          </div>
        </form>
      )}
    </Card>
  );
}
