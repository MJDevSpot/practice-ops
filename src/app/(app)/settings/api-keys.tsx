'use client';

import { Dialog } from 'radix-ui';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, cx } from '@/components/ui';
import { createApiKeyAction, revokeApiKeyAction } from './platform-actions';

export interface ApiKeyRow { Id: string; Name: string; Prefix: string; ExpiresAt: string | null; RevokedAt: string | null; LastUsedAt: string | null }

/** A secret shown once, right after creation. Closing it discards it for good. */
export function SecretOnce({ title, secret, onDone }: { title: string; secret: string; onDone: () => void }) {
  return (
    <Card className="mb-4 border-gold p-5" role="status">
      <div className="font-semibold text-ink">{title}</div>
      <p className="mt-1 text-[14px] text-ink-soft">Copy it now and keep it somewhere safe. It is shown only this once and cannot be looked up later.</p>
      <input readOnly aria-label="Secret" value={secret} onFocus={(e) => e.currentTarget.select()} className="field num mt-3 w-full" />
      <div className="mt-3 flex gap-2">
        <Button variant="secondary" size="sm" onClick={() => navigator.clipboard?.writeText(secret)}>Copy</Button>
        <Button variant="ghost" size="sm" onClick={onDone}>I have saved it</Button>
      </div>
    </Card>
  );
}

/** Revoking or deleting is a human decision, so it asks for an explicit confirmation in Gold (same dialog as permission changes). */
export function ConfirmButton({ label, title, body, confirmLabel, done, run }: { label: string; title: string; body: string; confirmLabel: string; done: string; run: () => Promise<{ ok: boolean }> }) {
  const act = useAct();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild><Button variant="danger" size="sm">{label}</Button></Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 animate-fade bg-navy-deep/40 backdrop-blur-[2px]" />
        <Dialog.Content className="fixed left-1/2 top-[22vh] z-50 w-[min(440px,calc(100vw-2rem))] -translate-x-1/2 animate-rise rounded-xl border border-rule bg-surface p-6 shadow-pop">
          <Dialog.Title className="font-display text-[20px] font-extrabold text-ink">{title}</Dialog.Title>
          <Dialog.Description className="mt-2 text-[15px] text-ink-soft">{body} The change is recorded in the audit log.</Dialog.Description>
          <div className="mt-5 flex justify-end gap-2">
            <Dialog.Close asChild><Button variant="ghost">Cancel</Button></Dialog.Close>
            <Button variant="decision" disabled={pending} onClick={() => start(async () => { await act(run() as never, done); setOpen(false); })}>{confirmLabel}</Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function ApiKeysSection({ keys }: { keys: ApiKeyRow[] }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [secret, setSecret] = useState<string | null>(null);
  const [name, setName] = useState('');
  const fmt = (d: string | null) => (d ? new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'Never');
  return (
    <section>
      <h2 className="text-[19px] text-ink">API keys</h2>
      <p className="mb-3 text-[15px] text-ink-soft">A key acts as you, with your permissions. Send it as “Authorization: Bearer …”. Name each key after the system that uses it.</p>
      {secret && <SecretOnce title="Your new API key" secret={secret} onDone={() => setSecret(null)} />}
      <form className="mb-3 flex items-end gap-2" onSubmit={(e) => {
        e.preventDefault();
        start(async () => { const r = await act(createApiKeyAction(name)); if (r) { setSecret(r.secret); setName(''); } });
      }}>
        <div className="flex-1"><label className="label" htmlFor="apikey-name">Key name</label>
          <input id="apikey-name" className="field" required value={name} onChange={(e) => setName(e.target.value)} placeholder="Zapier" autoComplete="off" /></div>
        <Button type="submit" variant="secondary" disabled={pending || !name.trim()}>Create key</Button>
      </form>
      <Card className="overflow-x-auto">
        <table className="w-full">
          <thead><tr><th className="th">Name</th><th className="th">Key</th><th className="th">Expires</th><th className="th">Last used</th><th className="th" /></tr></thead>
          <tbody>
            {keys.length === 0 && <tr><td colSpan={5} className="td text-ink-soft">No API keys yet.</td></tr>}
            {keys.map((k) => (
              <tr key={k.Id} className="row">
                <td className={cx('td font-semibold', k.RevokedAt && 'text-ink-soft line-through')}>{k.Name}</td>
                <td className="td num text-ink-soft">fo_{k.Prefix}…</td>
                <td className="td text-ink-soft">{fmt(k.ExpiresAt)}</td>
                <td className="td text-ink-soft">{k.LastUsedAt ? fmt(k.LastUsedAt) : 'Not yet'}</td>
                <td className="td text-right">{k.RevokedAt ? <span className="text-[14px] text-ink-soft">Revoked</span>
                  : <ConfirmButton label="Revoke" title={`Revoke “${k.Name}”?`} body="Anything using this key stops working at once. This cannot be undone." confirmLabel="Revoke key" done="Key revoked" run={() => revokeApiKeyAction(k.Id)} />}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}
