'use client';

import { CornerDownRight, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';
import type { AutomationGraph, StepType } from '../../automation/types';
import { cx } from '../ui';
import { describeStep, deleteStep, insertStep, stepTypesFor, STEP_LABELS, TWO_WAY, type Slot } from './graph';

type Names = (kind: 'emails' | 'texts' | 'lists' | 'sequences' | 'segments', id: unknown) => string;

function AddSlot({ slot, subjectType, onAdd, readOnly, branches }: { slot: Slot; subjectType: string; onAdd: (slot: Slot, type: StepType) => void; readOnly: boolean; branches: boolean }) {
  if (readOnly) return <div className="mx-auto h-5 w-px bg-rule" aria-hidden />;
  return (
    <div className="flex flex-col items-center py-1">
      <div className="h-3 w-px bg-rule" aria-hidden />
      <select aria-label="Add a step here" className="field h-8 w-auto max-w-[170px] py-0 text-[13px]" value="" onChange={(e) => { if (e.target.value) onAdd(slot, e.target.value as StepType); }}>
        <option value="">+ Add step</option>
        {stepTypesFor(subjectType, { branches }).map((t) => <option key={t} value={t}>{STEP_LABELS[t]}</option>)}
      </select>
      <div className="h-3 w-px bg-rule" aria-hidden />
    </div>
  );
}

/** The graph as a vertical flow; a branch shows its yes and no paths side by side. A step reached from two paths is drawn once and linked from the other. */
export function Flow({ graph, subjectType, selected, errors, names, readOnly, onSelect, onChange, branches = true }: {
  /** false hides branches and other steps: the menu offers only emails and waits (the simple cadence view). */
  branches?: boolean; graph: AutomationGraph; subjectType: string; selected: string | null; errors: Record<string, string>; names: Names; readOnly: boolean;
  onSelect: (id: string | null) => void; onChange: (g: AutomationGraph, selectId?: string) => void;
}) {
  const seen = new Set<string>();
  const add = (slot: Slot, type: StepType) => { const r = insertStep(graph, slot, type); onChange(r.graph, r.id); };

  const render = (id: string): ReactNode => {
    const s = graph.steps[id];
    if (!s) return null;
    if (seen.has(id)) {
      return <div className="mx-auto flex w-fit items-center gap-1.5 rounded-full bg-sky-wash px-3 py-1 text-[13px] font-semibold text-ink"><CornerDownRight className="size-3.5" aria-hidden />Continues at {STEP_LABELS[s.type]} ({id})</div>;
    }
    seen.add(id);
    const detail = describeStep(s, names);
    const err = errors[id];
    const two = TWO_WAY.has(s.type);
    return (
      <div className="flex flex-col items-stretch">
        <div className={cx('mx-auto w-full max-w-[320px] rounded-lg border bg-surface p-3 shadow-card', selected === id ? 'border-ink ring-1 ring-ink' : err ? 'border-signal' : 'border-rule')}>
          <div className="flex items-start gap-2">
            <button type="button" className="min-w-0 flex-1 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink" aria-pressed={selected === id} onClick={() => onSelect(selected === id ? null : id)}>
              <span className="block text-[15px] font-semibold text-ink">{STEP_LABELS[s.type]}</span>
              {detail && <span className="block truncate text-[13px] text-ink-soft">{detail}</span>}
              <span className="block text-[12px] text-ink-soft">{id}</span>
            </button>
            {!readOnly && s.type !== 'exit' && (
              <button type="button" aria-label={`Delete step ${id}`} className="rounded p-1 text-ink-soft hover:bg-ink/[0.06] hover:text-signal" onClick={() => { onChange(deleteStep(graph, id)); if (selected === id) onSelect(null); }}>
                <Trash2 className="size-4" aria-hidden />
              </button>
            )}
          </div>
          {err && <p className="mt-2 text-[13px] text-signal" role="alert">{id}: {err}</p>}
        </div>
        {two ? (
          <div className="mt-1 grid grid-cols-1 gap-4 sm:grid-cols-2">
            {(['yes', 'no'] as const).map((edge) => (
              <div key={edge} className="min-w-0 rounded-lg border border-dashed border-rule p-2">
                <p className="text-center text-[13px] font-semibold uppercase tracking-wide text-ink-soft">{edge === 'yes' ? 'Yes' : 'No'}{s.type === 'wait_for_event' && edge === 'no' ? ' (timed out)' : ''}</p>
                <AddSlot slot={{ from: id, edge }} subjectType={subjectType} onAdd={add} readOnly={readOnly} branches={branches} />
                {s[edge] ? render(s[edge]!) : null}
              </div>
            ))}
          </div>
        ) : s.next ? (
          <>
            <AddSlot slot={{ from: id, edge: 'next' }} subjectType={subjectType} onAdd={add} readOnly={readOnly} branches={branches} />
            {render(s.next)}
          </>
        ) : null}
      </div>
    );
  };

  return (
    <div>
      <p className="mb-1 text-center text-[13px] font-semibold uppercase tracking-wide text-ink-soft">Start</p>
      <AddSlot slot={{ from: null }} subjectType={subjectType} onAdd={add} readOnly={readOnly} branches={branches} />
      {render(graph.start)}
    </div>
  );
}
