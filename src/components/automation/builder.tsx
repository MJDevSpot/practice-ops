'use client';

import { useRouter } from 'next/navigation';
import { useMemo, useRef, useState, useTransition } from 'react';
import type { AutomationGraph, JourneyExits, JourneyWindow, PauseRange, TriggerSpec } from '../../automation/types';
import { nextTabIndex } from '../a11y';
import { useAct, useToast } from '../shell';
import { Button, Card, cx, StatusBadge } from '../ui';
import { useModalFocus } from '../use-modal-focus';
import {
  activateAction, archiveAction, pauseAction, prepareActivationAction, resumeAction, saveGraphAction, saveSettingsAction, setCampaignAction,
} from './actions';
import { Flow } from './flow';
import { hasBranching, patchStep, STEP_LABELS } from './graph';
import { JourneySettings } from './journey-settings';
import type { BuilderOptions } from './options';
import { RuleEditor } from './rule-editor';
import { RunsTable, type RunRow } from './runs';
import { journeySettingsPatch, type JourneySettingsState } from './settings-model';
import { StepForm } from './step-form';
import { TriggerEditor } from './trigger-editor';

export interface VersionRow { number: number; note: string | null; at: string | null; steps: number; current: boolean }
export interface BuilderProps {
  id: string; kind: 'Rule' | 'Journey'; subjectType: 'Contact' | 'Deal' | 'Account'; status: string; version: number; graph: AutomationGraph;
  triggers: TriggerSpec[]; entryPolicy: 'Once' | 'ReEnter'; reEntryTriggerIds: string[]; suppressionListId: string | null; suppressionSegmentId: string | null;
  goal: Record<string, unknown> | null;
  /** Journey settings (Phase 7): exits, reply channel, send window, pause dates, leaving, several suppression lists and segments, campaign. */
  exits: JourneyExits; onReply: 'email' | 'text' | 'any'; replyMatch: 'Thread' | 'AnyInbound'; window: JourneyWindow | null; pauseDates: PauseRange[]; leaveWhenNoLongerMatching: boolean;
  suppressionListIds: string[]; suppressionSegmentIds: string[]; campaignId: string | null;
  canEdit: boolean; canActivate: boolean; opts: BuilderOptions; versions: VersionRow[]; runs: RunRow[];
}
type Tab = 'flow' | 'settings' | 'versions' | 'runs';
const TABS: [Tab, string][] = [['flow', 'Flow'], ['settings', 'Triggers and settings'], ['versions', 'Versions'], ['runs', 'Runs']];

/** The builder: flow, step inspector, triggers and entry settings, versions, runs, and the lifecycle buttons. Every change goes through a server action that calls one service. */
export function Builder(p: BuilderProps) {
  const router = useRouter();
  const act = useAct();
  const toast = useToast();
  const [pending, start] = useTransition();
  const [tab, setTab] = useState<Tab>('flow');
  const [graph, setGraph] = useState(p.graph);
  const [selected, setSelected] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [flowDirty, setFlowDirty] = useState(false);
  const [triggers, setTriggers] = useState(p.triggers);
  const [entryPolicy, setEntryPolicy] = useState(p.entryPolicy);
  const [reEntry, setReEntry] = useState(p.reEntryTriggerIds);
  const [listId, setListId] = useState(p.suppressionListId ?? '');
  const [segmentId, setSegmentId] = useState(p.suppressionSegmentId ?? '');
  const [goal, setGoal] = useState(p.goal);
  const [jset, setJset] = useState<JourneySettingsState>({
    exits: p.exits, onReply: p.onReply, replyMatch: p.replyMatch, window: p.window, pauses: p.pauseDates, leaveWhenNoLongerMatching: p.leaveWhenNoLongerMatching,
    suppressionListIds: p.suppressionListIds, suppressionSegmentIds: p.suppressionSegmentIds,
  });
  const [campaignId, setCampaignId] = useState(p.campaignId ?? '');
  const [showBranches, setShowBranches] = useState(p.kind === 'Rule' || hasBranching(p.graph));
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [summary, setSummary] = useState<{ text: string; sends: boolean } | null>(null);
  const activateRef = useRef<HTMLElement | null>(null);

  const archived = p.status === 'Archived';
  const readOnly = !p.canEdit || archived;
  const live = p.status === 'Active';
  const lookup = useMemo(() => {
    const m = { emails: p.opts.emails, texts: p.opts.textTemplates, lists: p.opts.lists, sequences: p.opts.sequences, segments: p.opts.segments };
    return (kind: keyof typeof m, id: unknown) => (id ? m[kind].find((o) => o.id === id)?.name ?? String(id) : 'Not chosen yet');
  }, [p.opts]);
  const step = selected ? graph.steps[selected] : undefined;

  const edit = (g: AutomationGraph, selectId?: string) => { setGraph(g); setFlowDirty(true); setErrors({}); if (selectId) setSelected(selectId); };
  const markSettings = <T,>(set: (v: T) => void) => (v: T) => { set(v); setSettingsDirty(true); };

  const saveFlow = () => start(async () => {
    setErrors({});
    const r = await saveGraphAction(p.id, graph, note.trim() || undefined);
    if (!r.ok) {
      if (r.error.stepId) setErrors({ [r.error.stepId]: r.error.message.replace(/^Step "[^"]*" /, '') });
      toast({ tone: 'error', title: r.error.message, body: r.error.hint });
      return;
    }
    const d = r.data as { version: number; newVersion: boolean };
    setFlowDirty(false);
    setNote('');
    toast({ title: d.newVersion ? `Saved as new version ${d.version}. Running people use it from their current step on.` : 'Saved' });
    router.refresh();
  });
  const saveSettings = () => start(async () => {
    const common = { triggers, entryPolicy, reEntryTriggerIds: reEntry.filter((x) => triggers.some((t) => t.id === x)) };
    const goalPatch = p.subjectType === 'Contact' ? { goal: goal && Object.keys(goal).length ? goal : null } : {};
    const patch = p.kind === 'Journey'
      ? { ...common, ...goalPatch, ...journeySettingsPatch(jset, triggers) }
      : { ...common, ...goalPatch, suppressionListId: listId || null, suppressionSegmentId: segmentId || null };
    const r = await act(saveSettingsAction(p.id, patch), p.kind === 'Journey' && campaignId === (p.campaignId ?? '') ? 'Settings saved' : undefined);
    if (!r) return;
    if (p.kind === 'Journey' && campaignId !== (p.campaignId ?? '')) {
      if (!(await act(setCampaignAction(p.id, campaignId || null), 'Settings saved'))) { router.refresh(); return; }
    }
    setSettingsDirty(false);
    router.refresh();
  });
  const review = () => start(async () => {
    const r = await act(prepareActivationAction(p.id));
    if (r) setSummary({ text: (r as { summary: string }).summary, sends: (r as { sends: boolean }).sends });
  });
  const confirm = () => start(async () => {
    const r = await act(activateAction(p.id, true), 'Activated');
    if (r) { setSummary(null); router.refresh(); }
  });
  const simple = (fn: () => Promise<{ ok: true; data: unknown } | { ok: false; error: { code: string; message: string; hint?: string } }>, ok: string) =>
    start(async () => { if (await act(fn(), ok)) router.refresh(); });

  const dirty = flowDirty || settingsDirty;
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <StatusBadge status={p.status} />
        <span className="text-[14px] text-ink-soft">Version {p.version}</span>
        <span className="flex-1" />
        {!archived && p.canActivate && (p.status === 'Draft') && <Button variant="decision" disabled={pending || dirty} onClick={(e) => { activateRef.current = e.currentTarget; review(); }} title={dirty ? 'Save your changes first' : undefined}>Activate…</Button>}
        {!archived && p.canActivate && p.status === 'Paused' && <Button variant="decision" disabled={pending || dirty} onClick={() => simple(() => resumeAction(p.id), 'Resumed')}>Resume</Button>}
        {live && p.canEdit && <Button disabled={pending} onClick={() => simple(() => pauseAction(p.id), 'Paused')}>Pause</Button>}
        {!archived && p.canEdit && <Button variant="danger" disabled={pending} onClick={() => { if (window.confirm('Archive this? Everyone still in it leaves, and it cannot be switched on again.')) simple(() => archiveAction(p.id), 'Archived'); }}>Archive</Button>}
      </div>
      {dirty && <p className="mb-3 text-[14px] text-ink-soft" role="status">You have unsaved changes. Save them before activating.</p>}

      {summary && <ActivationDialog summary={summary} pending={pending} onConfirm={confirm} onCancel={() => setSummary(null)} trigger={activateRef} />}

      <div role="tablist" aria-label="Builder sections" className="mb-4 flex flex-wrap gap-1 border-b border-rule">
        {TABS.map(([t, label], i) => (
          <button key={t} id={`bt-tab-${t}`} type="button" role="tab" aria-selected={tab === t} aria-controls={`bt-panel-${t}`} tabIndex={tab === t ? 0 : -1} onClick={() => setTab(t)}
            onKeyDown={(e) => {
              const to = nextTabIndex(e.key, i, TABS.length);
              if (to === null) return;
              e.preventDefault();
              setTab(TABS[to]![0]);
              document.getElementById(`bt-tab-${TABS[to]![0]}`)?.focus();
            }}
            className={cx('-mb-px h-10 border-b-2 px-4 text-[15px] font-semibold', tab === t ? 'border-ink text-ink' : 'border-transparent text-ink-soft hover:text-ink')}>{label}</button>
        ))}
      </div>

      {tab === 'flow' && (
        <div role="tabpanel" id="bt-panel-flow" aria-labelledby="bt-tab-flow">
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
          <Card className="p-4">
            <Flow graph={graph} subjectType={p.subjectType} selected={selected} errors={errors} names={lookup} readOnly={readOnly} onSelect={setSelected} onChange={edit} branches={showBranches} />
            {!readOnly && p.kind === 'Journey' && !showBranches && (
              <div className="mt-4 text-center">
                <Button variant="ghost" onClick={() => setShowBranches(true)}>Show branches and other steps</Button>
              </div>
            )}
            {p.kind === 'Journey' && showBranches && !hasBranching(graph) && !readOnly && (
              <div className="mt-4 text-center"><Button variant="ghost" onClick={() => setShowBranches(false)}>Back to the simple view</Button></div>
            )}
            {!readOnly && (
              <div className="mt-6 flex flex-wrap items-end gap-3 border-t border-rule pt-4">
                <div className="min-w-[200px] flex-1">
                  <label className="label" htmlFor="b-note">Note for this version (optional)</label>
                  <input id="b-note" className="field" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
                </div>
                <Button variant="primary" disabled={pending || !flowDirty} onClick={saveFlow}>{live ? 'Save as new version' : 'Save'}</Button>
              </div>
            )}
            {Object.keys(errors).length > 0 && <p className="mt-3 text-[14px] text-signal" role="alert">Fix the step marked in red, then save again.</p>}
          </Card>
          <Card className="h-fit p-4" aria-live="polite">
            {step ? (
              <>
                <h2 className="mb-1 text-[18px] text-ink">{STEP_LABELS[step.type]}</h2>
                <p className="mb-3 text-[13px] text-ink-soft">Step {step.id}</p>
                {errors[step.id] && <p className="mb-3 text-[14px] text-signal" role="alert">{step.id}: {errors[step.id]}</p>}
                <StepForm key={step.id} step={step} subjectType={p.subjectType} opts={p.opts} readOnly={readOnly} onConfig={(c) => edit(patchStep(graph, step.id, { config: c }))} />
              </>
            ) : <p className="text-[14px] text-ink-soft">Choose a step in the flow to edit it, or use the Add step menu to place a new one.</p>}
          </Card>
        </div>
        </div>
      )}

      {tab === 'settings' && (
        <div role="tabpanel" id="bt-panel-settings" aria-labelledby="bt-tab-settings">
        <div className="space-y-6">
          <Card className="p-4">
            <h2 className="mb-3 text-[18px] text-ink">Triggers</h2>
            <TriggerEditor triggers={triggers} subjectType={p.subjectType} opts={p.opts} readOnly={readOnly} onChange={markSettings(setTriggers)} />
          </Card>
          <Card className="space-y-4 p-4">
            <h2 className="text-[18px] text-ink">{p.kind === 'Journey' ? 'Who can enter, and the goal' : 'Entry, suppression and goal'}</h2>
            <fieldset disabled={readOnly} className="space-y-4">
              <div>
                <label className="label" htmlFor="s-entry">Who can enter</label>
                <select id="s-entry" className="field" value={entryPolicy} onChange={(e) => markSettings(setEntryPolicy)(e.target.value as 'Once' | 'ReEnter')}>
                  <option value="Once">Each person once</option><option value="ReEnter">A person can enter again on chosen triggers</option>
                </select>
              </div>
              {entryPolicy === 'ReEnter' && (
                <fieldset>
                  <legend className="label">Triggers that allow re-entry</legend>
                  <div className="flex flex-wrap gap-x-4 gap-y-1">
                    {triggers.map((t) => (
                      <label key={t.id} className="flex items-center gap-2 text-[14px]">
                        <input type="checkbox" checked={reEntry.includes(t.id)} onChange={(e) => markSettings(setReEntry)(e.target.checked ? [...reEntry, t.id] : reEntry.filter((x) => x !== t.id))} />{t.id} ({t.kind})
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
              {p.kind === 'Rule' && <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="label" htmlFor="s-list">Never enter people on this list</label>
                  <select id="s-list" className="field" value={listId} onChange={(e) => markSettings(setListId)(e.target.value)}>
                    <option value="">No suppression list</option>{p.opts.lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="label" htmlFor="s-seg">Never enter people in this segment</label>
                  <select id="s-seg" className="field" value={segmentId} onChange={(e) => markSettings(setSegmentId)(e.target.value)}>
                    <option value="">No suppression segment</option>{p.opts.segments.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                  </select>
                </div>
              </div>}
              {p.subjectType === 'Contact' && (
                <div>
                  <h3 className="mb-1 text-[15px] font-semibold text-ink">Goal</h3>
                  <p className="mb-2 text-[13px] text-ink-soft">A contact who matches this leaves the flow with the reason Goal. Leave empty for no goal.</p>
                  <RuleEditor id="goal" rule={goal} fields={p.opts.fields.Contact} onChange={markSettings(setGoal)} />
                </div>
              )}
            </fieldset>
            {p.kind === 'Journey' && (
              <div className="border-t border-rule pt-4">
                <JourneySettings state={jset} onChange={markSettings(setJset)} triggers={triggers} opts={p.opts} campaignId={campaignId} onCampaign={markSettings(setCampaignId)} readOnly={readOnly} />
              </div>
            )}
            {!readOnly && <Button variant="primary" disabled={pending || !settingsDirty} onClick={saveSettings}>Save triggers and settings</Button>}
          </Card>
        </div>
        </div>
      )}

      {tab === 'versions' && (
        <div role="tabpanel" id="bt-panel-versions" aria-labelledby="bt-tab-versions">
        <Card className="overflow-x-auto">
          <table className="w-full">
            <thead><tr><th className="th">Version</th><th className="th">Saved</th><th className="th text-right">Steps</th><th className="th">Note</th></tr></thead>
            <tbody>
              {p.versions.map((v) => (
                <tr key={v.number} className="row">
                  <td className="td">{v.number}{v.current ? <span className="ml-2 text-[13px] font-semibold text-ink-soft">current</span> : null}</td>
                  <td className="td num">{v.at?.slice(0, 16).replace('T', ' ') ?? '—'}</td>
                  <td className="td num text-right">{v.steps}</td>
                  <td className="td">{v.note ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
        </div>
      )}

      {tab === 'runs' && <div role="tabpanel" id="bt-panel-runs" aria-labelledby="bt-tab-runs"><RunsTable runs={p.runs} /></div>}
    </>
  );
}

/** The activation summary as a modal alertdialog: focus moves in, Tab stays inside, Escape closes and focus returns to Activate. */
function ActivationDialog({ summary, pending, onConfirm, onCancel, trigger }: {
  summary: { text: string; sends: boolean }; pending: boolean; onConfirm: () => void; onCancel: () => void; trigger: React.RefObject<HTMLElement | null>;
}) {
  const { ref, onKeyDown } = useModalFocus<HTMLDivElement>(onCancel, trigger);
  return (
    <Card className="mb-4 border-ink p-4">
      <div ref={ref} onKeyDown={onKeyDown} role="alertdialog" aria-modal="true" aria-labelledby="act-h" tabIndex={-1}>
        <h2 id="act-h" className="mb-2 text-[18px] text-ink">Review before activating</h2>
        <pre className="mb-3 whitespace-pre-wrap text-[14px] text-ink">{summary.text}</pre>
        {summary.sends && <p className="mb-3 text-[14px] font-semibold text-ink">This sends email. Every send still goes through the consent and frequency checks.</p>}
        <div className="flex gap-2">
          <Button variant="decision" disabled={pending} onClick={onConfirm}>Confirm and activate</Button>
          <Button variant="ghost" data-autofocus="" disabled={pending} onClick={onCancel}>Cancel</Button>
        </div>
      </div>
    </Card>
  );
}
