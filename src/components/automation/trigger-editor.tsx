'use client';

import { Plus, X } from 'lucide-react';
import { TRIGGER_KINDS, type TriggerKind, type TriggerSpec } from '../../automation/types';
import { Button } from '../ui';
import type { BuilderOptions, Opt } from './options';
import { MatchFields } from './step-form';

const KIND_LABELS: Record<TriggerKind, string> = {
  'record.created': 'A record is created', 'record.changed': 'A field changes', 'segment.entered': 'A contact enters a segment',
  'segment.exited': 'A contact leaves a segment', 'form.submitted': 'A form is submitted', 'event.received': 'A web or email event happens',
  'date.reached': 'A date is reached', manual: 'Someone enrols people by hand',
};
const CONTACT_ONLY = new Set<TriggerKind>(['segment.entered', 'segment.exited', 'form.submitted', 'event.received']);
const minuteToTime = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const timeToMinute = (t: string) => { const [h, m] = t.split(':').map(Number); return (h || 0) * 60 + (m || 0); };

/** The trigger kinds a subject type can use. */
export const triggerKindsFor = (subjectType: string): TriggerKind[] => TRIGGER_KINDS.filter((k) => subjectType === 'Contact' || !CONTACT_ONLY.has(k));

function blank(kind: TriggerKind, subjectType: string, id: string, opts: BuilderOptions): TriggerSpec {
  const t: TriggerSpec = { id, kind };
  if (kind === 'record.created' || kind === 'record.changed') t.object = subjectType as TriggerSpec['object'];
  if (kind === 'record.changed') t.field = opts.fields[subjectType as 'Contact']?.[0]?.name;
  if (kind === 'segment.entered' || kind === 'segment.exited') t.segmentId = opts.segments[0]?.id;
  if (kind === 'form.submitted') t.formId = opts.forms[0]?.id;
  if (kind === 'event.received') t.match = { type: 'FormSubmit' };
  if (kind === 'date.reached') t.date = { field: opts.fields[subjectType as 'Contact']?.find((f) => f.kind === 'Date' || f.kind === 'DateTime')?.name ?? '', offsetDays: 0, atMinute: 540 };
  return t;
}

function Select({ id, label, value, options, onChange }: { id: string; label: string; value: string | undefined; options: Opt[]; onChange: (v: string) => void }) {
  return (
    <div>
      <label className="label" htmlFor={id}>{label}</label>
      <select id={id} className="field" value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose one</option>
        {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      </select>
    </div>
  );
}

/** Add, change and remove triggers; each kind shows only the filters it reads. */
export function TriggerEditor({ triggers, subjectType, opts, readOnly, onChange }: {
  triggers: TriggerSpec[]; subjectType: 'Contact' | 'Deal' | 'Account'; opts: BuilderOptions; readOnly: boolean; onChange: (t: TriggerSpec[]) => void;
}) {
  const fields = opts.fields[subjectType];
  const dateFields = fields.filter((f) => f.kind === 'Date' || f.kind === 'DateTime');
  const patch = (i: number, p: Partial<TriggerSpec>) => onChange(triggers.map((t, j) => (j === i ? { ...t, ...p } : t)));
  const nextId = () => { for (let n = triggers.length + 1; ; n += 1) if (!triggers.some((t) => t.id === `t${n}`)) return `t${n}`; };
  return (
    <div className="space-y-4">
      {triggers.map((t, i) => {
        const id = `trg-${t.id}`;
        const objFields = opts.fields[(t.object ?? subjectType) as keyof BuilderOptions['fields']] ?? fields;
        return (
          <fieldset key={t.id} disabled={readOnly} className="space-y-3 rounded-lg border border-rule p-3">
            <legend className="px-1 text-[13px] font-semibold text-ink-soft">Trigger {t.id}</legend>
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-[220px] flex-1">
                <label className="label" htmlFor={`${id}-kind`}>When</label>
                <select id={`${id}-kind`} className="field" value={t.kind} onChange={(e) => onChange(triggers.map((x, j) => (j === i ? blank(e.target.value as TriggerKind, subjectType, t.id, opts) : x)))}>
                  {triggerKindsFor(subjectType).map((k) => <option key={k} value={k}>{KIND_LABELS[k]}</option>)}
                </select>
              </div>
              {(t.kind === 'record.created' || t.kind === 'record.changed') && (
                <div>
                  <label className="label" htmlFor={`${id}-obj`}>Record type</label>
                  <select id={`${id}-obj`} className="field" value={t.object ?? ''} onChange={(e) => patch(i, { object: e.target.value as TriggerSpec['object'], field: undefined })}>
                    {(t.kind === 'record.created' ? ['Contact', 'Account', 'Deal', 'Activity'] : ['Contact', 'Account', 'Deal']).map((o) => <option key={o} value={o}>{o}</option>)}
                  </select>
                </div>
              )}
              {!readOnly && <Button type="button" variant="ghost" size="sm" aria-label={`Remove trigger ${t.id}`} disabled={triggers.length < 2} onClick={() => onChange(triggers.filter((_, j) => j !== i))}><X className="size-4" aria-hidden /></Button>}
            </div>
            {t.kind === 'record.changed' && (
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="label" htmlFor={`${id}-field`}>Field</label>
                  <select id={`${id}-field`} className="field" value={t.field ?? ''} onChange={(e) => patch(i, { field: e.target.value })}>
                    <option value="">Choose a field</option>
                    {objFields.map((f) => <option key={f.name} value={f.name}>{f.label}</option>)}
                  </select>
                </div>
                <div>
                  <label className="label" htmlFor={`${id}-from`}>From (optional)</label>
                  <input id={`${id}-from`} className="field" value={t.from == null ? '' : String(t.from)} onChange={(e) => patch(i, { from: e.target.value || undefined })} />
                </div>
                <div>
                  <label className="label" htmlFor={`${id}-to`}>To (optional)</label>
                  <input id={`${id}-to`} className="field" value={t.to == null ? '' : String(t.to)} onChange={(e) => patch(i, { to: e.target.value || undefined })} />
                </div>
              </div>
            )}
            {(t.kind === 'segment.entered' || t.kind === 'segment.exited') && <Select id={`${id}-seg`} label="Segment" value={t.segmentId} options={opts.segments} onChange={(v) => patch(i, { segmentId: v })} />}
            {t.kind === 'form.submitted' && <Select id={`${id}-form`} label="Form" value={t.formId} options={opts.forms} onChange={(v) => patch(i, { formId: v })} />}
            {t.kind === 'event.received' && <MatchFields id={id} match={(t.match ?? {}) as Record<string, unknown>} opts={opts} onChange={(m) => patch(i, { match: m as unknown as TriggerSpec['match'] })} />}
            {t.kind === 'date.reached' && (
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="label" htmlFor={`${id}-df`}>Date field</label>
                  <select id={`${id}-df`} className="field" value={t.date?.field ?? ''} onChange={(e) => patch(i, { date: { ...(t.date ?? { offsetDays: 0, atMinute: 540 }), field: e.target.value } })}>
                    <option value="">Choose a field</option>
                    {dateFields.map((f) => <option key={f.name} value={f.name}>{f.label}</option>)}
                  </select>
                </div>
                <div>
                  <label className="label" htmlFor={`${id}-off`}>Days after (negative for before)</label>
                  <input id={`${id}-off`} type="number" className="field" value={t.date?.offsetDays ?? 0} onChange={(e) => patch(i, { date: { ...(t.date ?? { field: '', atMinute: 540 }), offsetDays: Math.trunc(Number(e.target.value) || 0) } })} />
                </div>
                <div>
                  <label className="label" htmlFor={`${id}-at`}>At (company time zone)</label>
                  <input id={`${id}-at`} type="time" className="field" value={minuteToTime(t.date?.atMinute ?? 540)} onChange={(e) => patch(i, { date: { ...(t.date ?? { field: '', offsetDays: 0 }), atMinute: timeToMinute(e.target.value) } })} />
                </div>
              </div>
            )}
          </fieldset>
        );
      })}
      {!readOnly && triggers.length < 20 && (
        <Button type="button" size="sm" onClick={() => onChange([...triggers, blank('manual', subjectType, nextId(), opts)])}><Plus className="size-4" aria-hidden />Add a trigger</Button>
      )}
    </div>
  );
}
