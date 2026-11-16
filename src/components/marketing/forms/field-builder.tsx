'use client';

import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { GripVertical, Trash2 } from 'lucide-react';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import type { FieldType, FormField } from '@/marketing/p3-types';

const TYPES: { type: FieldType; label: string }[] = [
  { type: 'text', label: 'Text' }, { type: 'email', label: 'Email' }, { type: 'phone', label: 'Phone' }, { type: 'textarea', label: 'Long text' },
  { type: 'select', label: 'Dropdown' }, { type: 'checkbox', label: 'Checkbox' }, { type: 'hidden', label: 'Hidden' }, { type: 'consent', label: 'Consent checkbox' },
  { type: 'text_consent', label: 'Text consent checkbox' },
];
const HIDDEN = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'page_url', 'referrer'] as const;

export interface FieldOption { name: string; label: string }
type Save = (fields: FormField[]) => Promise<{ ok: true; data: unknown } | { ok: false; error: { code: string; message: string; hint?: string; path?: string } }>;

function Row({ f, i, all, maps, canEdit, onChange, onRemove }: {
  f: FormField; i: number; all: FormField[]; maps: { group: string; items: FieldOption[] }[]; canEdit: boolean;
  onChange: (next: FormField) => void; onRemove: () => void;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: f.id, disabled: !canEdit });
  const set = (patch: Partial<FormField>) => onChange({ ...f, ...patch });
  const id = (k: string) => `ff-${i}-${k}`;
  const mapsMatter = f.type !== 'consent' && f.type !== 'checkbox' && f.type !== 'text_consent';
  return (
    <li ref={setNodeRef} style={{ transform: transform ? `translate3d(${Math.round(transform.x)}px, ${Math.round(transform.y)}px, 0)` : undefined, transition }} className={isDragging ? 'opacity-60' : ''}>
      <Card className="mb-2 p-3">
        <div className="flex items-start gap-3">
          <button ref={setActivatorNodeRef} {...attributes} {...listeners} disabled={!canEdit} aria-label={`Move ${f.label || 'field'}`} className="mt-6 cursor-grab text-ink-soft disabled:opacity-40">
            <GripVertical size={18} />
          </button>
          <div className="grid flex-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div><label className="label" htmlFor={id('label')}>{f.type === 'text_consent' ? 'Wording (optional)' : `${TYPES.find((t) => t.type === f.type)?.label} label`}</label>
              <input id={id('label')} className="field" disabled={!canEdit} value={f.label} onChange={(e) => set({ label: e.target.value })} aria-describedby={f.type === 'text_consent' ? id('tcnote') : undefined} />
              {f.type === 'text_consent' && <p id={id('tcnote')} className="mt-1 text-[13px] text-ink-soft">Leave blank to show the consent wording from the text settings.</p>}</div>
            <div><label className="label" htmlFor={id('id')}>Field id</label>
              <input id={id('id')} className="field" disabled={!canEdit} value={f.id} onChange={(e) => onChange({ ...f, id: e.target.value })} /></div>
            {mapsMatter && (
              <div><label className="label" htmlFor={id('maps')}>Saves to</label>
                <select id={id('maps')} className="field" disabled={!canEdit} value={f.maps ?? ''} onChange={(e) => set({ maps: e.target.value || undefined })}>
                  <option value="">Keep on the submission only</option>
                  {maps.map((g) => <optgroup key={g.group} label={g.group}>{g.items.map((o) => <option key={o.name} value={o.name}>{o.label}</option>)}</optgroup>)}
                </select></div>
            )}
            {(f.type === 'text' || f.type === 'textarea') && (
              <div><label className="label" htmlFor={id('max')}>Max length</label>
                <input id={id('max')} type="number" min={1} max={10000} className="field" disabled={!canEdit} value={f.maxLength ?? ''} onChange={(e) => set({ maxLength: e.target.value ? Number(e.target.value) : undefined })} /></div>
            )}
            {f.type === 'hidden' && (
              <div><label className="label" htmlFor={id('src')}>Filled from</label>
                <select id={id('src')} className="field" disabled={!canEdit} value={f.hiddenSource ?? ''} onChange={(e) => set({ hiddenSource: (e.target.value || undefined) as FormField['hiddenSource'] })}>
                  <option value="">Nothing</option>{HIDDEN.map((h) => <option key={h} value={h}>{h}</option>)}
                </select></div>
            )}
            {f.type === 'select' && (
              <div className="sm:col-span-2"><label className="label" htmlFor={id('opts')}>Options (one per line)</label>
                <textarea id={id('opts')} className="field" rows={3} disabled={!canEdit} value={(f.options ?? []).join('\n')} onChange={(e) => set({ options: e.target.value.split('\n') })} /></div>
            )}
            <div><label className="label" htmlFor={id('prog')}>Progressive: replaces</label>
              <select id={id('prog')} className="field" disabled={!canEdit} value={f.progressive?.replaces ?? ''} onChange={(e) => set({ progressive: e.target.value ? { replaces: e.target.value } : undefined })}>
                <option value="">No, always shown</option>
                {all.filter((x) => x.id !== f.id && !x.progressive).map((x) => <option key={x.id} value={x.id}>{x.label || x.id}</option>)}
              </select></div>
            {f.type !== 'hidden' && f.type !== 'text_consent' && (
              <label className="flex items-center gap-2 pt-6 text-[15px]"><input type="checkbox" disabled={!canEdit} checked={f.required === true} onChange={(e) => set({ required: e.target.checked })} /> Required</label>
            )}
          </div>
          {canEdit && <button type="button" aria-label={`Remove ${f.label || 'field'}`} onClick={onRemove} className="mt-6 text-ink-soft hover:text-signal"><Trash2 size={18} /></button>}
        </div>
      </Card>
    </li>
  );
}

/** The field list: add each field type, edit it, drag to reorder, then save. A bad field comes back named by its path. */
export function FieldBuilder({ initial, contactFields, accountFields, canEdit, save }: {
  initial: FormField[]; contactFields: FieldOption[]; accountFields: FieldOption[]; canEdit: boolean; save: Save;
}) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [fields, setFields] = useState<FormField[]>(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const maps = [{ group: 'Contact', items: contactFields }, { group: 'Account', items: accountFields.filter((a) => !contactFields.some((c) => c.name === a.name)) }];

  const add = (type: FieldType) => {
    let n = 1;
    while (fields.some((f) => f.id === `${type}${n}`)) n += 1;
    setFields([...fields, { id: `${type}${n}`, type, label: type === 'text_consent' ? '' : TYPES.find((t) => t.type === type)!.label, ...(type === 'select' ? { options: ['Option 1'] } : {}) }]);
  };
  const end = (e: DragEndEvent) => {
    if (!e.over || e.active.id === e.over.id) return;
    const from = fields.findIndex((f) => f.id === e.active.id);
    const to = fields.findIndex((f) => f.id === e.over!.id);
    if (from >= 0 && to >= 0) setFields(arrayMove(fields, from, to));
  };
  const run = () => start(async () => {
    setProblem(null);
    const r = await save(fields);
    if (!r.ok) { setProblem(`${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}`); return; }
    await act(Promise.resolve(r), 'Fields saved');
  });

  return (
    <section aria-labelledby="fields-h" className="mb-10">
      <h2 id="fields-h" className="mb-3 text-[22px] text-ink">Fields</h2>
      {canEdit && (
        <div className="mb-3 flex flex-wrap gap-2" role="group" aria-label="Add a field">
          {TYPES.map((t) => <Button key={t.type} size="sm" onClick={() => add(t.type)}>+ {t.label}</Button>)}
        </div>
      )}
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={end}>
        <SortableContext items={fields.map((f) => f.id)} strategy={verticalListSortingStrategy}>
          <ul>
            {fields.map((f, i) => (
              <Row key={i} f={f} i={i} all={fields} maps={maps} canEdit={canEdit}
                onChange={(next) => setFields(fields.map((x, j) => (j === i ? next : x)))} onRemove={() => setFields(fields.filter((_, j) => j !== i))} />
            ))}
          </ul>
        </SortableContext>
      </DndContext>
      {fields.some((f) => f.type === 'text_consent') && !fields.some((f) => f.type === 'phone') && (
        <p role="alert" className="mb-3 text-[15px] text-signal">A text consent checkbox needs a phone field on the same form. Add a Phone field before saving.</p>
      )}
      {problem && <p role="alert" className="mb-3 text-[15px] text-signal">{problem}</p>}
      {canEdit && <Button variant="primary" disabled={pending} onClick={run}>Save fields</Button>}
    </section>
  );
}
