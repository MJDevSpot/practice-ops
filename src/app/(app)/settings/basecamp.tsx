'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { disconnectBasecampAction } from '@/app/actions';
import { useAct } from '@/components/shell';
import { Button, Card, cx } from '@/components/ui';

interface Status {
  configured: boolean; missing: string[];
  connection: { Id: string; Status: string; ExternalAccountName: string | null; LastSyncDate: string | null } | null;
}

function notice(result?: { outcome: string; code?: string }): { ok: boolean; text: string } | null {
  if (!result) return null;
  if (result.outcome === 'connected') return { ok: true, text: 'Basecamp connected.' };
  if (result.outcome === 'cancelled') return { ok: true, text: 'Basecamp connection cancelled. Nothing changed.' };
  return { ok: false, text: `Basecamp could not be connected${result.code ? ` (${result.code})` : ''}. Try again.` };
}

const LINK = 'inline-flex h-10 items-center rounded-md bg-ink px-4 text-[15px] font-semibold text-surface shadow-card hover:opacity-90';

export function BasecampSection({ status, result }: { status: Status; result?: { outcome: string; code?: string } }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const n = notice(result);
  const c = status.connection;
  const live = !!c && c.Status !== 'Disconnected';
  const disconnect = () => start(async () => { await act(disconnectBasecampAction(), 'Basecamp disconnected'); setConfirming(false); router.refresh(); });
  return (
    <section>
      <h2 className="text-[19px] text-ink">Basecamp</h2>
      <p className="mt-1 mb-3 text-[15px] text-ink-soft">Practice Ops mirrors to-dos and cards from linked Basecamp projects. It only reads Basecamp and never changes anything there.</p>
      {n && <p role="status" className={cx('mb-3 rounded-md border px-4 py-3 text-[15px]', n.ok ? 'border-rule-soft bg-cloud text-ink' : 'border-transparent bg-signal-wash font-semibold text-signal')}>{n.text}</p>}
      {!status.configured ? (
        <Card className="p-5">
          <div className="font-semibold">Not configured</div>
          <p className="mt-1 text-[15px] text-ink-soft">Basecamp needs these settings on the server: <span className="num">{status.missing.join(', ')}</span>.</p>
        </Card>
      ) : !live || !c ? (
        <a className={LINK} href="/api/basecamp/connect">Connect Basecamp</a>
      ) : (
        <Card className="p-5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="font-semibold">{c.ExternalAccountName ?? 'Basecamp account'}</div>
            <span className={cx('rounded-full px-2 py-0.5 text-[12px] font-semibold', c.Status === 'Connected' ? 'bg-cloud text-ink-soft' : 'bg-gold-wash text-ink')}>{c.Status}</span>
            <span className="flex-1" />
            {c.Status === 'Needs attention' && <a className="inline-flex h-8 items-center rounded-md bg-ink px-3 text-[13px] font-semibold text-surface" href="/api/basecamp/connect">Reconnect</a>}
            {!confirming && <Button size="sm" variant="secondary" disabled={pending} onClick={() => setConfirming(true)}>Disconnect</Button>}
          </div>
          <p className="mt-1 text-[14px] text-ink-soft">{c.LastSyncDate ? `Last synced ${new Date(c.LastSyncDate).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : 'Not synced yet'}</p>
          {confirming && (
            <div className="mt-3 rounded-lg bg-gold-wash p-3">
              <div className="text-[14px] font-semibold">Disconnect Basecamp?</div>
              <p className="mt-0.5 text-[13px] text-ink-soft">Sync stops and the stored sign-in is erased. Items already mirrored stay.</p>
              <div className="mt-2.5 flex gap-2">
                <Button size="sm" variant="decision" disabled={pending} onClick={disconnect}>Yes, disconnect</Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button>
              </div>
            </div>
          )}
        </Card>
      )}
    </section>
  );
}
