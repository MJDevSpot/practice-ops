'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, cx } from '@/components/ui';
import { ConfirmButton, SecretOnce } from './api-keys';
import { createWebhookAction, deleteWebhookAction, setWebhookActiveAction } from './platform-actions';

export interface WebhookRow { Id: string; Name: string; Url: string; Events: string[] | null; IsActive: boolean }

export function WebhooksSection({ hooks }: { hooks: WebhookRow[] }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [secret, setSecret] = useState<string | null>(null);
  const [f, setF] = useState({ name: '', url: '', events: '*' });
  return (
    <section>
      <h2 className="text-[19px] text-ink">Webhooks</h2>
      <p className="mb-3 text-[15px] text-ink-soft">Practice Ops sends a signed POST to your URL when a subscribed event happens. Events look like “Account.created”; use * for all.</p>
      {secret && <SecretOnce title="Signing secret" secret={secret} onDone={() => setSecret(null)} />}
      <form className="mb-3 grid gap-2 sm:grid-cols-[1fr_2fr_1fr_auto] sm:items-end" onSubmit={(e) => {
        e.preventDefault();
        const events = f.events.split(',').map((s) => s.trim()).filter(Boolean);
        start(async () => { const r = await act(createWebhookAction({ name: f.name, url: f.url, events })); if (r) { setSecret(r.secret); setF({ name: '', url: '', events: '*' }); } });
      }}>
        <div><label className="label" htmlFor="wh-name">Name</label><input id="wh-name" className="field" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} autoComplete="off" /></div>
        <div><label className="label" htmlFor="wh-url">URL</label><input id="wh-url" className="field" type="url" required placeholder="https://" value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} autoComplete="off" /></div>
        <div><label className="label" htmlFor="wh-events">Events (comma separated)</label><input id="wh-events" className="field" required value={f.events} onChange={(e) => setF({ ...f, events: e.target.value })} autoComplete="off" /></div>
        <Button type="submit" variant="secondary" disabled={pending}>Create webhook</Button>
      </form>
      <Card className="overflow-x-auto">
        <table className="w-full">
          <thead><tr><th className="th">Name</th><th className="th">URL</th><th className="th">Events</th><th className="th">Status</th><th className="th" /></tr></thead>
          <tbody>
            {hooks.length === 0 && <tr><td colSpan={5} className="td text-ink-soft">No webhooks yet.</td></tr>}
            {hooks.map((h) => (
              <tr key={h.Id} className="row">
                <td className={cx('td font-semibold', !h.IsActive && 'text-ink-soft')}>{h.Name}</td>
                <td className="td max-w-xs truncate text-[14px] text-ink-soft" title={h.Url}>{h.Url}</td>
                <td className="td text-[14px] text-ink-soft">{(h.Events ?? []).join(', ')}</td>
                <td className="td">{h.IsActive ? 'Active' : 'Off'}</td>
                <td className="td whitespace-nowrap text-right">
                  <Button variant="ghost" size="sm" disabled={pending} onClick={() => start(async () => { await act(setWebhookActiveAction(h.Id, !h.IsActive), h.IsActive ? 'Webhook turned off' : 'Webhook turned on'); })}>
                    {h.IsActive ? 'Deactivate' : 'Activate'}
                  </Button>{' '}
                  <ConfirmButton label="Delete" title={`Delete “${h.Name}”?`} body="Deliveries to this URL stop. This cannot be undone." confirmLabel="Delete webhook" done="Webhook deleted" run={() => deleteWebhookAction(h.Id)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}
