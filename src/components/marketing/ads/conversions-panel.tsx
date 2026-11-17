'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, EmptyState, StatusBadge } from '@/components/ui';
import { ConfirmBox, dollars, text, when, type Result, type Row } from './shared';

interface Patch { enabled?: boolean; dryRun?: boolean; map?: Record<string, { action: string; sendValue?: boolean }> }
type EventKey = 'won' | 'qualified';
const EVENTS: { key: EventKey; label: string }[] = [{ key: 'won', label: 'Deal won' }, { key: 'qualified', label: 'Deal qualified' }];

function SettingsCard({ account, canEdit, confirmTexts, save }: {
  account: Row; canEdit: boolean; confirmTexts: (id: string, patch: Patch) => Result<string[]>; save: (id: string, patch: Patch, confirm: boolean) => Result<unknown>;
}) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const id = text(account.Id);
  const map = (account.ConversionMap ?? {}) as Record<string, { action?: string; sendValue?: boolean } | undefined>;
  const [enabled, setEnabled] = useState(account.ConversionsEnabled === true);
  const [dryRun, setDryRun] = useState(account.ConversionsDryRun !== false);
  const [actions, setActions] = useState<Record<EventKey, string>>({ won: map.won?.action ?? '', qualified: map.qualified?.action ?? '' });
  const [values, setValues] = useState<Record<EventKey, boolean>>({ won: map.won?.sendValue === true, qualified: map.qualified?.sendValue === true });
  const [lines, setLines] = useState<string[] | null>(null);

  const patch = (): Patch => {
    const p: Patch = {};
    if (enabled !== (account.ConversionsEnabled === true)) p.enabled = enabled;
    if (dryRun !== (account.ConversionsDryRun !== false)) p.dryRun = dryRun;
    const next: NonNullable<Patch['map']> = {};
    for (const e of EVENTS) if (actions[e.key].trim()) next[e.key] = { action: actions[e.key].trim(), sendValue: values[e.key] };
    p.map = next;
    return p;
  };
  const submit = (confirm: boolean) => start(async () => {
    const r = await act(save(id, patch(), confirm), 'Conversion settings saved');
    if (r !== null) { setLines(null); router.refresh(); }
  });
  const check = () => start(async () => {
    const t = await act(confirmTexts(id, patch()));
    if (t === null) return;
    if (t.length) setLines(t); else submit(false);
  });

  return (
    <Card className="mb-4 p-4">
      <h2 className="mb-3 text-[17px] font-semibold text-ink">{text(account.Platform)}: {text(account.Name)}</h2>
      <div className="mb-4 flex flex-wrap gap-6">
        <label className="flex items-center gap-2 text-[15px]"><input type="checkbox" disabled={!canEdit} checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Enabled</label>
        <label className="flex items-center gap-2 text-[15px]"><input type="checkbox" disabled={!canEdit} checked={dryRun} onChange={(e) => setDryRun(e.target.checked)} /> Dry run (build and preview, send nothing)</label>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        {EVENTS.map((e) => (
          <div key={e.key}>
            <label className="label" htmlFor={`act-${id}-${e.key}`}>{e.label}: conversion action id or event name</label>
            <input id={`act-${id}-${e.key}`} className="field" disabled={!canEdit} maxLength={200} value={actions[e.key]} onChange={(ev) => setActions({ ...actions, [e.key]: ev.target.value })} />
            <label className="mt-2 flex items-center gap-2 text-[14px] text-ink-soft">
              <input type="checkbox" disabled={!canEdit} checked={values[e.key]} onChange={(ev) => setValues({ ...values, [e.key]: ev.target.checked })} /> Send the deal amount with this event
            </label>
          </div>
        ))}
      </div>
      {lines && <ConfirmBox title="Confirm this change" lines={lines} busy={pending} onCancel={() => setLines(null)} onConfirm={() => submit(true)} />}
      {canEdit && !lines && <div className="mt-4"><Button variant="primary" disabled={pending} onClick={check}>Save settings</Button></div>}
    </Card>
  );
}

/** Per-account conversion settings, then the upload list with status, skip reason and Send now for Failed or Pending rows. */
export function ConversionsPanel({ accounts, uploads, canEdit, canSend, confirmTexts, save, sendNow }: {
  accounts: Row[]; uploads: Row[]; canEdit: boolean; canSend: boolean;
  confirmTexts: (id: string, patch: Patch) => Result<string[]>; save: (id: string, patch: Patch, confirm: boolean) => Result<unknown>;
  sendNow: (uploadId: string, confirm: boolean) => Result<unknown>;
}) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [sending, setSending] = useState<string | null>(null);
  const names = new Map(accounts.map((a) => [text(a.Id), `${text(a.Platform)}: ${text(a.Name)}`]));
  return (
    <>
      {accounts.length === 0 && <EmptyState title="No ad accounts connected">Connect an account on the Accounts tab first.</EmptyState>}
      {accounts.filter((a) => a.Status !== 'Disconnected').map((a) => (
        <SettingsCard key={text(a.Id)} account={a} canEdit={canEdit} confirmTexts={confirmTexts} save={save} />
      ))}
      <h2 className="mb-3 mt-8 text-[22px] text-ink">Uploads</h2>
      <Card className="overflow-x-auto">
        {uploads.length === 0 ? <EmptyState title="No conversion uploads yet">A won or qualified deal creates one for each account that maps the event.</EmptyState> : (
          <table className="w-full">
            <thead><tr><th className="th">When</th><th className="th">Account</th><th className="th">Event</th><th className="th">Status</th><th className="th">Why</th><th className="th text-right">Value</th><th className="th"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {uploads.map((u) => {
                const id = text(u.Id);
                const retry = canSend && (u.Status === 'Failed' || u.Status === 'Pending');
                return (
                  <tr key={id} className="row">
                    <td className="td num">{when(u.OccurredAt)}</td>
                    <td className="td">{names.get(text(u.AdAccountId)) ?? text(u.Platform)}</td>
                    <td className="td">{text(u.Event)}</td>
                    <td className="td"><StatusBadge status={text(u.Status)} /></td>
                    <td className="td">{text(u.SkipReason) || text(u.Error)}</td>
                    <td className="td num text-right">{u.Value === null || u.Value === undefined ? 'Not sent' : dollars(u.Value)}</td>
                    <td className="td text-right">
                      {retry && <Button size="sm" aria-label={`Send now: ${text(u.Event)} upload to ${text(u.Platform)}`} disabled={pending} onClick={() => setSending(id)}>Send now</Button>}
                      {sending === id && (
                        <ConfirmBox title="Send this conversion now?" busy={pending}
                          lines={[`It will be reported to ${text(u.Platform)} now. Outside production this is a dry run and nothing leaves.`]}
                          onCancel={() => setSending(null)}
                          onConfirm={() => start(async () => { const r = await act(sendNow(id, true), 'Upload processed'); if (r !== null) { setSending(null); router.refresh(); } })} />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
