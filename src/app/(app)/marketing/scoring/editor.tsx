'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { findContactsAction, resetScoresAction, saveModelAction, saveRuleAction } from './actions';

type Row = Record<string, unknown>;
interface Threshold { label: string; fitMin: string; engagementMin: string }

const EVENT_TYPES = ['PageView', 'FormView', 'FormSubmit', 'LinkClick', 'Download', 'EmailClick', 'EmailOpen', 'EmailReply', 'Booking', 'Custom'];
const OPS = [['eq', 'is'], ['ne', 'is not'], ['contains', 'contains'], ['gte', 'at least'], ['lte', 'at most'], ['notNull', 'is filled in'], ['isNull', 'is blank']] as const;

/** One model: caps, service line, default flag and the thresholds editor (first match wins, so order matters). */
export function ModelForm({ model }: { model?: Row }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [name, setName] = useState(String(model?.Name ?? ''));
  const [line, setLine] = useState(String(model?.ServiceLine ?? ''));
  const [isDefault, setIsDefault] = useState(!!model?.IsDefault);
  const [fitCap, setFitCap] = useState(String(model?.FitCap ?? 100));
  const [engCap, setEngCap] = useState(String(model?.EngagementCap ?? 100));
  const [active, setActive] = useState(model ? model.Status !== 'Inactive' : true);
  const [th, setTh] = useState<Threshold[]>(((model?.Thresholds as { label: string; fitMin: number; engagementMin: number }[] | null) ?? []).map((t) => ({ label: t.label, fitMin: String(t.fitMin), engagementMin: String(t.engagementMin) })));
  const id = model ? String(model.Id) : 'new';
  const setT = (i: number, patch: Partial<Threshold>) => setTh(th.map((t, j) => (j === i ? { ...t, ...patch } : t)));
  const move = (i: number, d: number) => { const j = i + d; if (j < 0 || j >= th.length) return; const c = [...th]; [c[i], c[j]] = [c[j]!, c[i]!]; setTh(c); };
  return (
    <form className="grid gap-3 sm:grid-cols-4" onSubmit={(e) => {
      e.preventDefault();
      start(async () => {
        const r = await act(saveModelAction({
          id: model ? String(model.Id) : undefined, name, serviceLine: line, isDefault, fitCap: Number(fitCap), engagementCap: Number(engCap), status: active ? 'Active' : 'Inactive',
          thresholds: th.map((t) => ({ label: t.label, fitMin: Number(t.fitMin), engagementMin: Number(t.engagementMin) })),
        }), 'Model saved');
        if (r && !model) { setName(''); setLine(''); setTh([]); }
      });
    }}>
      <div className="sm:col-span-2"><label className="label" htmlFor={`m-name-${id}`}>Model name</label><input id={`m-name-${id}`} className="field" required value={name} onChange={(e) => setName(e.target.value)} /></div>
      <div className="sm:col-span-2"><label className="label" htmlFor={`m-line-${id}`}>Service line (blank for every contact)</label><input id={`m-line-${id}`} className="field" value={line} onChange={(e) => setLine(e.target.value)} /></div>
      <div><label className="label" htmlFor={`m-fit-${id}`}>Fit cap</label><input id={`m-fit-${id}`} className="field num" type="number" min={0} required value={fitCap} onChange={(e) => setFitCap(e.target.value)} /></div>
      <div><label className="label" htmlFor={`m-eng-${id}`}>Engagement cap</label><input id={`m-eng-${id}`} className="field num" type="number" min={0} required value={engCap} onChange={(e) => setEngCap(e.target.value)} /></div>
      <label className="flex items-end gap-2 pb-2 text-[15px]"><input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} /> Default model</label>
      <label className="flex items-end gap-2 pb-2 text-[15px]"><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Active</label>
      <fieldset className="sm:col-span-4">
        <legend className="label">Thresholds (the first row a contact meets sets the label)</legend>
        {th.map((t, i) => (
          <div key={i} className="mb-2 flex flex-wrap items-end gap-2">
            <div><label className="label" htmlFor={`t-l-${id}-${i}`}>Label</label><input id={`t-l-${id}-${i}`} className="field" value={t.label} onChange={(e) => setT(i, { label: e.target.value })} /></div>
            <div><label className="label" htmlFor={`t-f-${id}-${i}`}>Fit at least</label><input id={`t-f-${id}-${i}`} className="field num" type="number" min={0} value={t.fitMin} onChange={(e) => setT(i, { fitMin: e.target.value })} /></div>
            <div><label className="label" htmlFor={`t-e-${id}-${i}`}>Engagement at least</label><input id={`t-e-${id}-${i}`} className="field num" type="number" min={0} value={t.engagementMin} onChange={(e) => setT(i, { engagementMin: e.target.value })} /></div>
            <Button type="button" size="sm" variant="ghost" aria-label="Move up" onClick={() => move(i, -1)}>Up</Button>
            <Button type="button" size="sm" variant="ghost" aria-label="Move down" onClick={() => move(i, 1)}>Down</Button>
            <Button type="button" size="sm" variant="danger" onClick={() => setTh(th.filter((_, j) => j !== i))}>Remove</Button>
          </div>
        ))}
        <Button type="button" size="sm" onClick={() => setTh([...th, { label: '', fitMin: '0', engagementMin: '0' }])}>Add threshold</Button>
      </fieldset>
      <div className="sm:col-span-4"><Button type="submit" variant="primary" disabled={pending || !name.trim()}>{model ? 'Save model' : 'Create model'}</Button></div>
    </form>
  );
}

interface Cond { field: string; op: string; value: string }

/** Adds a rule to a model. Fit rules are field conditions on the contact or account; Engagement rules match one kind of event. */
export function RuleForm({ modelId }: { modelId: string }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [dimension, setDimension] = useState<'Fit' | 'Engagement'>('Fit');
  const [name, setName] = useState('');
  const [points, setPoints] = useState('10');
  const [decay, setDecay] = useState('0');
  const [cap, setCap] = useState('');
  const [mode, setMode] = useState<'all' | 'any'>('all');
  const [conds, setConds] = useState<Cond[]>([{ field: '', op: 'eq', value: '' }]);
  const [m, setM] = useState({ type: 'PageView', name: '', pathPrefix: '', formId: '', linkId: '', emailId: '' });
  const setC = (i: number, patch: Partial<Cond>) => setConds(conds.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  const rule = () => {
    if (dimension === 'Engagement') return Object.fromEntries(Object.entries(m).filter(([, v]) => v.trim() !== ''));
    const leaves = conds.filter((c) => c.field.trim()).map((c) => (c.op === 'isNull' || c.op === 'notNull' ? { field: c.field.trim(), op: c.op } : { field: c.field.trim(), op: c.op, value: /^(gte|lte)$/.test(c.op) ? Number(c.value) : c.value }));
    return leaves.length === 1 ? leaves[0] : { [mode]: leaves };
  };
  const id = `r-${modelId}`;
  return (
    <form className="grid gap-3 sm:grid-cols-6" onSubmit={(e) => {
      e.preventDefault();
      start(async () => {
        const r = await act(saveRuleAction({
          modelId, name, dimension, rule: rule(), points: Number(points), decayDays: Number(decay) || 0, ...(cap.trim() ? { maxPointsPer30Days: Number(cap) } : {}),
        }), 'Rule saved');
        if (r) setName('');
      });
    }}>
      <div className="sm:col-span-2"><label className="label" htmlFor={`${id}-n`}>Rule name</label><input id={`${id}-n`} className="field" required value={name} onChange={(e) => setName(e.target.value)} /></div>
      <div><label className="label" htmlFor={`${id}-d`}>Dimension</label>
        <select id={`${id}-d`} className="field" value={dimension} onChange={(e) => setDimension(e.target.value as 'Fit' | 'Engagement')}><option>Fit</option><option>Engagement</option></select></div>
      <div><label className="label" htmlFor={`${id}-p`}>Points</label><input id={`${id}-p`} className="field num" type="number" step={1} required value={points} onChange={(e) => setPoints(e.target.value)} /></div>
      {dimension === 'Engagement' && <>
        <div><label className="label" htmlFor={`${id}-dc`}>Decay (days, 0 never)</label><input id={`${id}-dc`} className="field num" type="number" min={0} value={decay} onChange={(e) => setDecay(e.target.value)} /></div>
        <div><label className="label" htmlFor={`${id}-c`}>Cap per 30 days</label><input id={`${id}-c`} className="field num" type="number" min={0} value={cap} onChange={(e) => setCap(e.target.value)} /></div>
      </>}
      {dimension === 'Fit' ? (
        <fieldset className="sm:col-span-6">
          <legend className="label">Matches when <select aria-label="Match all or any" className="field inline w-auto" value={mode} onChange={(e) => setMode(e.target.value as 'all' | 'any')}><option value="all">all</option><option value="any">any</option></select> of these are true (Contact or Account field names)</legend>
          {conds.map((c, i) => (
            <div key={i} className="mb-2 flex flex-wrap items-end gap-2">
              <input aria-label="Field" className="field w-48" placeholder="Title" value={c.field} onChange={(e) => setC(i, { field: e.target.value })} />
              <select aria-label="Operator" className="field w-auto" value={c.op} onChange={(e) => setC(i, { op: e.target.value })}>{OPS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
              {c.op !== 'isNull' && c.op !== 'notNull' && <input aria-label="Value" className="field w-48" value={c.value} onChange={(e) => setC(i, { value: e.target.value })} />}
              {conds.length > 1 && <Button type="button" size="sm" variant="danger" onClick={() => setConds(conds.filter((_, j) => j !== i))}>Remove</Button>}
            </div>
          ))}
          <Button type="button" size="sm" onClick={() => setConds([...conds, { field: '', op: 'eq', value: '' }])}>Add condition</Button>
        </fieldset>
      ) : (
        <fieldset className="grid gap-3 sm:col-span-6 sm:grid-cols-3">
          <legend className="label">Counts when this event happens</legend>
          <div><label className="label" htmlFor={`${id}-t`}>Event</label><select id={`${id}-t`} className="field" value={m.type} onChange={(e) => setM({ ...m, type: e.target.value })}>{EVENT_TYPES.map((t) => <option key={t}>{t}</option>)}</select></div>
          <div><label className="label" htmlFor={`${id}-en`}>Event name (custom)</label><input id={`${id}-en`} className="field" value={m.name} onChange={(e) => setM({ ...m, name: e.target.value })} /></div>
          <div><label className="label" htmlFor={`${id}-pp`}>Path starts with</label><input id={`${id}-pp`} className="field" placeholder="/pricing" value={m.pathPrefix} onChange={(e) => setM({ ...m, pathPrefix: e.target.value })} /></div>
          <div><label className="label" htmlFor={`${id}-fi`}>Form id</label><input id={`${id}-fi`} className="field" value={m.formId} onChange={(e) => setM({ ...m, formId: e.target.value })} /></div>
          <div><label className="label" htmlFor={`${id}-li`}>Link id</label><input id={`${id}-li`} className="field" value={m.linkId} onChange={(e) => setM({ ...m, linkId: e.target.value })} /></div>
          <div><label className="label" htmlFor={`${id}-em`}>Email id</label><input id={`${id}-em`} className="field" value={m.emailId} onChange={(e) => setM({ ...m, emailId: e.target.value })} /></div>
        </fieldset>
      )}
      <div className="sm:col-span-6"><Button type="submit" variant="primary" disabled={pending || !name.trim()}>Save rule</Button></div>
    </form>
  );
}

/** Reset scores for one contact: search, pick, give a reason. The reason stays on the score history. */
export function ResetForm({ models }: { models: { id: string; name: string }[] }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [text, setText] = useState('');
  const [found, setFound] = useState<{ id: string; name: string; email: string }[]>([]);
  const [picked, setPicked] = useState<{ id: string; name: string } | null>(null);
  const [modelId, setModelId] = useState('');
  const [reason, setReason] = useState('');
  return (
    <Card className="p-4">
      <h3 className="mb-2 text-[17px] text-ink">Reset scores for a contact</h3>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <div className="min-w-[220px] flex-1"><label className="label" htmlFor="rs-find">Find a contact</label>
          <input id="rs-find" className="field" value={text} onChange={(e) => setText(e.target.value)} /></div>
        <Button type="button" variant="secondary" disabled={pending || text.trim().length < 2} onClick={() => start(async () => { setFound((await act(findContactsAction(text))) ?? []); })}>Search</Button>
      </div>
      {found.length > 0 && !picked && (
        <ul className="mb-3 divide-y divide-rule rounded-md border border-rule">
          {found.map((c) => <li key={c.id}><button type="button" className="w-full px-3 py-2 text-left text-[15px] hover:bg-ink/[0.06]" onClick={() => setPicked({ id: c.id, name: c.name })}>{c.name} <span className="text-ink-soft">{c.email}</span></button></li>)}
        </ul>
      )}
      {picked && (
        <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
          e.preventDefault();
          start(async () => {
            const r = await act(resetScoresAction({ contactIds: [picked.id], ...(modelId ? { modelId } : {}), reason }), 'Scores reset');
            if (r !== null) { setPicked(null); setFound([]); setReason(''); setText(''); }
          });
        }}>
          <p className="w-full text-[15px]">Resetting {picked.name}. <button type="button" className="underline" onClick={() => setPicked(null)}>Choose someone else</button></p>
          <div><label className="label" htmlFor="rs-model">Model</label>
            <select id="rs-model" className="field" value={modelId} onChange={(e) => setModelId(e.target.value)}><option value="">Every active model</option>{models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}</select></div>
          <div className="min-w-[220px] flex-1"><label className="label" htmlFor="rs-why">Reason</label><input id="rs-why" className="field" required value={reason} onChange={(e) => setReason(e.target.value)} /></div>
          <Button type="submit" variant="danger" disabled={pending || !reason.trim()}>Reset scores</Button>
        </form>
      )}
    </Card>
  );
}
