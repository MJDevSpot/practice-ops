'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, EmptyState, StatusBadge } from '@/components/ui';
import { ConfirmBox, text, when, type Result, type Row } from './shared';

/** Per-platform Connect or "not configured", then each account with status, the reason it needs attention, last import, Import now and Disconnect. */
export function AccountsPanel({ accounts, platforms, canConnect, importNow, disconnect }: {
  accounts: Row[]; platforms: { platform: string; configured: boolean }[]; canConnect: boolean;
  importNow: (id: string) => Result<unknown>; disconnect: (id: string) => Result<unknown>;
}) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [confirming, setConfirming] = useState<string | null>(null);
  const run = (fn: () => Promise<unknown>) => start(async () => { await fn(); router.refresh(); });
  return (
    <>
      <Card className="mb-6 p-4">
        <div className="flex flex-wrap gap-6">
          {platforms.map((p) => (
            <div key={p.platform} className="min-w-[160px]">
              <div className="label">{p.platform}</div>
              {!p.configured ? <span className="text-[15px] text-ink-soft">Not configured</span>
                : canConnect ? <a className="inline-flex h-10 items-center rounded-md border border-rule bg-surface px-4 text-[15px] font-semibold text-ink shadow-card hover:border-ink/40" href={`/api/ads/${p.platform.toLowerCase()}/start`}>Connect {p.platform}</a>
                : <span className="text-[15px] text-ink-soft">Ready to connect</span>}
            </div>
          ))}
        </div>
      </Card>
      <Card className="overflow-x-auto">
        {accounts.length === 0 ? <EmptyState title="No ad accounts connected">Connect a platform above. Spend imports daily once an account is connected.</EmptyState> : (
          <table className="w-full">
            <thead><tr><th className="th">Account</th><th className="th">Platform</th><th className="th">Status</th><th className="th">Last import</th><th className="th"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {accounts.map((a) => {
                const id = text(a.Id);
                return (
                  <tr key={id} className="row">
                    <td className="td">{text(a.Name)}<div className="text-[13px] text-ink-soft">{text(a.ExternalAccountId)}{a.Currency ? ` · ${text(a.Currency)}` : ''}</div></td>
                    <td className="td">{text(a.Platform)}</td>
                    <td className="td">
                      <StatusBadge status={text(a.Status)} />
                      {a.Status === 'Needs attention' && a.LastError ? <div className="mt-1 max-w-xs text-[13px] text-ink-soft">{text(a.LastError)}</div> : null}
                    </td>
                    <td className="td num">{when(a.LastImportAt)}</td>
                    <td className="td text-right">
                      {canConnect && a.Status !== 'Disconnected' && (
                        <div className="flex justify-end gap-2">
                          <Button size="sm" aria-label={`Import now for ${text(a.Name)}`} disabled={pending} onClick={() => run(() => act(importNow(id), 'Import finished'))}>Import now</Button>
                          <Button size="sm" variant="danger" aria-label={`Disconnect ${text(a.Name)}`} disabled={pending} onClick={() => setConfirming(id)}>Disconnect</Button>
                        </div>
                      )}
                      {confirming === id && (
                        <ConfirmBox title={`Disconnect ${text(a.Name)}?`} busy={pending} lines={['The sign-in is deleted and conversion uploads are turned off.', 'Spend and past uploads are kept.']}
                          onCancel={() => setConfirming(null)} onConfirm={() => run(async () => { await act(disconnect(id), 'Disconnected'); setConfirming(null); })} />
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
