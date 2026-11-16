'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { linkBasecampProjectAction, listBasecampProjectsAction, syncBasecampProjectAction, unlinkBasecampProjectAction } from '@/app/actions';
import { useAct } from '@/components/shell';
import { Button } from '@/components/ui';

export interface BasecampCardData {
  configured: boolean; connected: boolean; canLink: boolean;
  link: { Id: string; ExternalProjectId: string; ExternalProjectName: string | null; ExternalUrl: string | null; SyncMode: string; Status: string; LastSyncDate: string | null } | null;
  lastRun: { StartedAt: string | null; FinishedAt: string | null; CreatedCount: number | null; UpdatedCount: number | null; RemovedCount: number | null; ErrorCount: number | null; ErrorDetail: string | null } | null;
  counts: { active: number; removed: number; linkedTasks: number };
}

const MODES = ['Mirror only', 'Mirror and create tasks'] as const;
const when = (s: string | null) => (s ? new Date(s).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never');

function ModeSelect({ id, value, onChange, disabled }: { id: string; value: string; onChange: (v: string) => void; disabled?: boolean }) {
  return (
    <select id={id} className="field" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      {MODES.map((m) => <option key={m} value={m}>{m}</option>)}
    </select>
  );
}

export function BasecampCard({ projectId, data }: { projectId: string; data: BasecampCardData }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [options, setOptions] = useState<{ id: string; name: string }[] | null>(null);
  const [pick, setPick] = useState('');
  const [mode, setMode] = useState<string>(MODES[0]);
  const [confirming, setConfirming] = useState(false);
  const [syncError, setSyncError] = useState<{ message: string; hint?: string } | null>(null);
  const { link, lastRun } = data;

  if (!data.configured || !data.connected) {
    return <p className="text-[15px] text-ink-soft">Basecamp is not connected. Connect it in Settings, API and integrations.</p>;
  }

  const load = () => start(async () => {
    const r = await listBasecampProjectsAction();
    if (!r.ok) { await act(Promise.resolve(r)); return; }
    const list = r.data as { id: string; name: string }[];
    setOptions(list); setPick(list[0]?.id ?? '');
  });
  const doLink = (basecampProject: string, syncMode: string, done: string) => start(async () => {
    const d = await act(linkBasecampProjectAction({ project: projectId, basecampProject, syncMode }), done);
    if (d !== null) { setOptions(null); router.refresh(); }
  });
  const sync = () => start(async () => {
    if (!link) return;
    setSyncError(null);
    const d = await act(syncBasecampProjectAction(link.Id), 'Sync finished') as { error?: { message: string; hint?: string } } | null;
    if (d?.error) setSyncError(d.error);
    router.refresh();
  });
  const unlink = () => start(async () => { await act(unlinkBasecampProjectAction(projectId), 'Basecamp project unlinked'); setConfirming(false); router.refresh(); });

  if (!link) {
    if (!data.canLink) return <p className="text-[15px] text-ink-soft">This project is not linked to a Basecamp project.</p>;
    if (!options) return <Button disabled={pending} onClick={load}>Link to Basecamp</Button>;
    return (
      <div className="grid gap-3 sm:max-w-md">
        {options.length === 0 ? <p className="text-[15px] text-ink-soft">No Basecamp projects found on the connected account.</p> : (
          <>
            <div><label className="label" htmlFor="bc-project">Basecamp project</label>
              <select id="bc-project" className="field" value={pick} onChange={(e) => setPick(e.target.value)}>
                {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select></div>
            <div><label className="label" htmlFor="bc-mode">Sync mode</label>
              <ModeSelect id="bc-mode" value={mode} onChange={setMode} />
              {mode === MODES[1] && <p className="mt-1 text-[13px] text-ink-soft">Creates an internal task for each Basecamp item not already matched.</p>}
            </div>
          </>
        )}
        <div className="flex gap-2">
          {options.length > 0 && <Button disabled={pending || !pick} onClick={() => doLink(pick, mode, 'Linked to Basecamp')}>Link project</Button>}
          <Button variant="ghost" onClick={() => setOptions(null)}>Cancel</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {link.ExternalUrl
          ? <a className="font-semibold text-ink underline" href={link.ExternalUrl} target="_blank" rel="noopener noreferrer">{link.ExternalProjectName ?? link.ExternalProjectId}</a>
          : <span className="font-semibold">{link.ExternalProjectName ?? link.ExternalProjectId}</span>}
        <span className="rounded-full bg-cloud px-2 py-0.5 text-[12px] font-semibold text-ink-soft">{link.Status}</span>
        <span className="text-[14px] text-ink-soft">{link.SyncMode}</span>
      </div>
      <p className="text-[14px] text-ink-soft">
        Last synced {when(link.LastSyncDate)}
        {lastRun && <> · last run: {lastRun.CreatedCount ?? 0} created, {lastRun.UpdatedCount ?? 0} updated, {lastRun.RemovedCount ?? 0} removed{lastRun.ErrorCount ? `, ${lastRun.ErrorCount} errors` : ''}</>}
        <br />{data.counts.active} active items, {data.counts.removed} removed upstream, {data.counts.linkedTasks} linked to tasks
      </p>
      {lastRun?.ErrorDetail && <p className="text-[14px] text-signal">{lastRun.ErrorDetail}</p>}
      {syncError && <p role="alert" className="text-[14px] text-signal">{syncError.message}{syncError.hint ? ` ${syncError.hint}` : ''}</p>}
      {data.canLink && (
        <div className="flex flex-wrap items-end gap-2">
          <Button disabled={pending} onClick={sync}>Sync now</Button>
          <div><label className="label" htmlFor="bc-mode-edit">Sync mode</label>
            <ModeSelect id="bc-mode-edit" value={link.SyncMode} disabled={pending} onChange={(v) => doLink(link.ExternalProjectId, v, 'Sync mode updated')} /></div>
          <span className="flex-1" />
          {!confirming && <Button variant="danger" disabled={pending} onClick={() => setConfirming(true)}>Unlink</Button>}
        </div>
      )}
      {confirming && (
        <div className="rounded-lg bg-cloud p-3">
          <div className="text-[14px] font-semibold">Unlink this Basecamp project?</div>
          <p className="mt-0.5 text-[13px] text-ink-soft">Syncing stops. Items already mirrored stay. Nothing changes in Basecamp.</p>
          <div className="mt-2.5 flex gap-2">
            <Button size="sm" variant="danger" disabled={pending} onClick={unlink}>Yes, unlink</Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  );
}
