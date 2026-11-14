'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, cx } from '@/components/ui';
import { ConfirmButton } from './api-keys';
import { createPipelineAction, createStageAction, deletePipelineAction, deleteStageAction, updatePipelineAction, updateStageAction } from './crm-actions';

export interface PipelineRow { Id: string; Name: string; IsDefault: boolean; IsActive: boolean }
export interface StageRow { Id: string; PipelineId: string; Name: string; SortOrder: number; Probability: number; StageGroup: 'Open' | 'Won' | 'Lost'; ForecastCategory: string; RequiredFields: string[] | null; IsActive: boolean }
export interface DealFieldOption { name: string; label: string }

const GROUPS = ['Open', 'Won', 'Lost'] as const;
const CATEGORIES = ['Pipeline', 'Best case', 'Commit', 'Closed', 'Omitted'];

interface Draft { name: string; probability: string; group: 'Open' | 'Won' | 'Lost'; forecastCategory: string; requiredFields: string[] }
const blank = (): Draft => ({ name: '', probability: '10', group: 'Open', forecastCategory: 'Pipeline', requiredFields: [] });

/** The fields of one stage; shared by "first stage", "add a stage" and "edit a stage". */
function StageFields({ id, d, set, dealFields }: { id: string; d: Draft; set: (d: Draft) => void; dealFields: DealFieldOption[] }) {
  return (
    <div className="grid gap-2 sm:grid-cols-4">
      <div className="sm:col-span-2"><label className="label" htmlFor={`${id}-n`}>Stage name</label><input id={`${id}-n`} className="field" required value={d.name} onChange={(e) => set({ ...d, name: e.target.value })} autoComplete="off" /></div>
      <div><label className="label" htmlFor={`${id}-p`}>Probability %</label><input id={`${id}-p`} className="field num" type="number" min={0} max={100} required value={d.probability} onChange={(e) => set({ ...d, probability: e.target.value })} /></div>
      <div><label className="label" htmlFor={`${id}-g`}>Group</label>
        <select id={`${id}-g`} className="field" value={d.group} onChange={(e) => set({ ...d, group: e.target.value as Draft['group'] })}>{GROUPS.map((g) => <option key={g}>{g}</option>)}</select></div>
      <div><label className="label" htmlFor={`${id}-f`}>Forecast category</label>
        <select id={`${id}-f`} className="field" value={d.forecastCategory} onChange={(e) => set({ ...d, forecastCategory: e.target.value })}>{CATEGORIES.map((g) => <option key={g}>{g}</option>)}</select></div>
      <div className="sm:col-span-3"><label className="label" htmlFor={`${id}-r`}>Deal fields required to enter this stage</label>
        <select id={`${id}-r`} multiple size={Math.min(6, Math.max(3, dealFields.length))} className="field h-auto py-1" value={d.requiredFields}
          onChange={(e) => set({ ...d, requiredFields: [...e.target.selectedOptions].map((o) => o.value) })}>
          {dealFields.map((f) => <option key={f.name} value={f.name}>{f.label}</option>)}
        </select>
        <p className="mt-1 text-[13px] text-ink-soft">Hold Ctrl or Cmd to pick several. Won and Lost stages have their own built-in requirements.</p>
      </div>
    </div>
  );
}

const toDraft = (s: StageRow): Draft => ({ name: s.Name, probability: String(s.Probability), group: s.StageGroup, forecastCategory: s.ForecastCategory, requiredFields: s.RequiredFields ?? [] });
const toValues = (d: Draft) => ({ name: d.name, probability: Number(d.probability), group: d.group, forecastCategory: d.forecastCategory, requiredFields: d.requiredFields });

function StageEditor({ stage, dealFields }: { stage: StageRow; dealFields: DealFieldOption[] }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(false);
  const [d, setD] = useState(toDraft(stage));
  const labels = new Map(dealFields.map((f) => [f.name, f.label]));
  return (
    <>
      <tr className="row">
        <td className={cx('td font-semibold', !stage.IsActive && 'text-ink-soft line-through')}>{stage.Name}</td>
        <td className="td num">{stage.Probability}%</td>
        <td className="td text-ink-soft">{stage.StageGroup}</td>
        <td className="td text-ink-soft">{stage.ForecastCategory}</td>
        <td className="td text-[14px] text-ink-soft">{(stage.RequiredFields ?? []).map((f) => labels.get(f) ?? f).join(', ') || 'None'}</td>
        <td className="td whitespace-nowrap text-right">
          <Button variant="ghost" size="sm" onClick={() => setOpen(!open)}>{open ? 'Close' : 'Edit'}</Button>{' '}
          <ConfirmButton label="Delete" title={`Delete the stage “${stage.Name}”?`} body="A stage that still has deals cannot be deleted. Move them first." confirmLabel="Delete stage" done="Stage deleted" run={() => deleteStageAction(stage.Id)} />
        </td>
      </tr>
      {open && (
        <tr><td colSpan={6} className="bg-cloud/50 px-4 py-3">
          <form onSubmit={(e) => { e.preventDefault(); start(async () => { if (await act(updateStageAction(stage.Id, toValues(d)), 'Stage saved')) setOpen(false); }); }}>
            <StageFields id={`st-${stage.Id}`} d={d} set={setD} dealFields={dealFields} />
            <div className="mt-3 flex gap-2">
              <Button type="submit" variant="secondary" size="sm" disabled={pending}>Save stage</Button>
              <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => start(async () => { await act(updateStageAction(stage.Id, { isActive: !stage.IsActive }), stage.IsActive ? 'Stage hidden' : 'Stage restored'); })}>{stage.IsActive ? 'Hide stage' : 'Restore stage'}</Button>
            </div>
          </form>
        </td></tr>
      )}
    </>
  );
}

function PipelineCard({ pipeline, stages, dealFields }: { pipeline: PipelineRow; stages: StageRow[]; dealFields: DealFieldOption[] }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [adding, setAdding] = useState(false);
  const [d, setD] = useState(blank());
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-rule px-5 py-3">
        <h3 className={cx('text-[17px] font-semibold', !pipeline.IsActive && 'text-ink-soft line-through')}>{pipeline.Name}</h3>
        {pipeline.IsDefault && <span className="rounded-full bg-cloud-deep px-2 py-0.5 text-[12px] font-semibold text-ink-soft">Default</span>}
        <span className="flex-1" />
        {!pipeline.IsDefault && <Button variant="ghost" size="sm" disabled={pending} onClick={() => start(async () => { await act(updatePipelineAction(pipeline.Id, { isDefault: true }), 'Default pipeline changed'); })}>Make default</Button>}
        <Button variant="ghost" size="sm" disabled={pending} onClick={() => start(async () => { await act(updatePipelineAction(pipeline.Id, { isActive: !pipeline.IsActive }), pipeline.IsActive ? 'Pipeline hidden' : 'Pipeline restored'); })}>{pipeline.IsActive ? 'Hide' : 'Restore'}</Button>
        <ConfirmButton label="Delete" title={`Delete “${pipeline.Name}”?`} body="Its stages go with it. A pipeline that still has deals cannot be deleted." confirmLabel="Delete pipeline" done="Pipeline deleted" run={() => deletePipelineAction(pipeline.Id)} />
      </div>
      <div className="overflow-x-auto">
        <table className="w-full">
          <thead><tr><th className="th">Stage</th><th className="th">Probability</th><th className="th">Group</th><th className="th">Forecast</th><th className="th">Required fields</th><th className="th" /></tr></thead>
          <tbody>
            {stages.length === 0 && <tr><td colSpan={6} className="td text-ink-soft">No stages yet.</td></tr>}
            {stages.map((s) => <StageEditor key={s.Id} stage={s} dealFields={dealFields} />)}
          </tbody>
        </table>
      </div>
      <div className="border-t border-rule px-5 py-3">
        {!adding ? <Button variant="secondary" size="sm" onClick={() => setAdding(true)}>Add a stage</Button> : (
          <form onSubmit={(e) => { e.preventDefault(); start(async () => { if (await act(createStageAction({ pipeline: pipeline.Id, ...toValues(d) }), 'Stage added')) { setD(blank()); setAdding(false); } }); }}>
            <StageFields id={`new-${pipeline.Id}`} d={d} set={setD} dealFields={dealFields} />
            <div className="mt-3 flex gap-2"><Button type="submit" variant="secondary" size="sm" disabled={pending}>Add stage</Button><Button type="button" variant="ghost" size="sm" onClick={() => setAdding(false)}>Cancel</Button></div>
          </form>
        )}
      </div>
    </Card>
  );
}

export function PipelinesSection({ pipelines, stages, dealFields }: { pipelines: PipelineRow[]; stages: StageRow[]; dealFields: DealFieldOption[] }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [d, setD] = useState(blank());
  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div><h2 className="text-[19px] text-ink">Pipelines and stages</h2><p className="text-[15px] text-ink-soft">Each stage carries a win probability, a forecast category and the deal fields a deal must have to enter it.</p></div>
        <Button variant="secondary" onClick={() => setOpen(!open)}>{open ? 'Cancel' : 'New pipeline'}</Button>
      </div>
      {open && (
        <Card className="mb-4 p-5">
          <form onSubmit={(e) => { e.preventDefault(); start(async () => { if (await act(createPipelineAction({ name, stages: [toValues(d)] }), 'Pipeline created')) { setName(''); setD(blank()); setOpen(false); } }); }}>
            <label className="label" htmlFor="pl-name">Pipeline name</label>
            <input id="pl-name" className="field mb-3 sm:max-w-sm" required value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
            <div className="mb-1 text-[14px] font-semibold text-ink">First stage</div>
            <StageFields id="pl-first" d={d} set={setD} dealFields={dealFields} />
            <p className="mt-2 text-[13px] text-ink-soft">Add the other stages after the pipeline exists.</p>
            <Button type="submit" variant="primary" className="mt-3" disabled={pending}>Create pipeline</Button>
          </form>
        </Card>
      )}
      <div className="grid gap-4">
        {pipelines.map((p) => <PipelineCard key={p.Id} pipeline={p} stages={stages.filter((s) => s.PipelineId === p.Id).sort((a, b) => a.SortOrder - b.SortOrder)} dealFields={dealFields} />)}
      </div>
    </section>
  );
}
