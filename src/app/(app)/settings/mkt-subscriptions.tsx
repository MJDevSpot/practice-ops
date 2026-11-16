'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, cx } from '@/components/ui';
import { saveSubscriptionTypeAction } from './mkt-actions';

export interface SubscriptionTypeRow { Id: string; Name: string; PublicLabel: string; Description: string | null; DefaultState: 'Subscribed' | 'NotSubscribed'; IsActive: boolean; SortOrder: number }

function TypeForm({ row, onDone }: { row?: SubscriptionTypeRow; onDone: () => void }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [f, setF] = useState({
    name: row?.Name ?? '', label: row?.PublicLabel ?? '', description: row?.Description ?? '', state: row?.DefaultState ?? 'NotSubscribed',
    active: row?.IsActive ?? true, order: String(row?.SortOrder ?? 0),
  });
  const id = row?.Id ?? 'new';
  return (
    <form className="grid gap-2 sm:grid-cols-4" onSubmit={(e) => {
      e.preventDefault();
      start(async () => {
        const r = await act(saveSubscriptionTypeAction({ id: row?.Id, name: f.name, publicLabel: f.label, description: f.description || null, defaultState: f.state, isActive: f.active, sortOrder: Number(f.order) || 0 }), row ? 'Subscription type saved' : 'Subscription type added');
        if (r) { if (!row) setF({ ...f, name: '', label: '', description: '' }); onDone(); }
      });
    }}>
      <div><label className="label" htmlFor={`st-n-${id}`}>Name</label><input id={`st-n-${id}`} className="field" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} autoComplete="off" /></div>
      <div><label className="label" htmlFor={`st-l-${id}`}>Public label</label><input id={`st-l-${id}`} className="field" required value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} autoComplete="off" /></div>
      <div><label className="label" htmlFor={`st-s-${id}`}>Default state</label>
        <select id={`st-s-${id}`} className="field" value={f.state} onChange={(e) => setF({ ...f, state: e.target.value as 'Subscribed' | 'NotSubscribed' })}><option value="NotSubscribed">Not subscribed</option><option value="Subscribed">Subscribed</option></select></div>
      <div><label className="label" htmlFor={`st-o-${id}`}>Sort order</label><input id={`st-o-${id}`} className="field num" type="number" value={f.order} onChange={(e) => setF({ ...f, order: e.target.value })} /></div>
      <div className="sm:col-span-3"><label className="label" htmlFor={`st-d-${id}`}>Description</label><input id={`st-d-${id}`} className="field" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} autoComplete="off" /></div>
      <label className="flex items-end gap-2 pb-2 text-[15px]"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> Active</label>
      {f.state === 'Subscribed' && (
        <p className="sm:col-span-4 rounded-md bg-cloud px-3 py-2 text-[14px]" role="note">Careful: with Subscribed as the default, imported contacts and anyone with no recorded choice can be mailed this type straight away.</p>
      )}
      <div className="flex items-end gap-2 sm:col-span-4"><Button type="submit" variant="secondary" disabled={pending}>{row ? 'Save' : 'Add subscription type'}</Button>{row && <Button type="button" variant="ghost" onClick={onDone}>Cancel</Button>}</div>
    </form>
  );
}

export function SubscriptionsSection({ types }: { types: SubscriptionTypeRow[] }) {
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <section>
      <h2 className="text-[19px] text-ink">Subscription types</h2>
      <p className="mb-3 text-[15px] text-ink-soft">What a contact can opt in or out of. The public label is what they see on the preference page.</p>
      <Card className="mb-3 p-5"><TypeForm onDone={() => {}} /></Card>
      <Card className="overflow-x-auto">
        <table className="w-full">
          <thead><tr><th className="th">Name</th><th className="th">Public label</th><th className="th">Default</th><th className="th text-right">Order</th><th className="th" /></tr></thead>
          <tbody>
            {types.length === 0 && <tr><td colSpan={5} className="td text-ink-soft">No subscription types yet.</td></tr>}
            {types.map((t) => editing === t.Id ? (
              <tr key={t.Id}><td colSpan={5} className="bg-cloud/50 px-4 py-3"><TypeForm row={t} onDone={() => setEditing(null)} /></td></tr>
            ) : (
              <tr key={t.Id} className="row">
                <td className={cx('td font-semibold', !t.IsActive && 'text-ink-soft line-through')}>{t.Name}</td>
                <td className="td">{t.PublicLabel}</td>
                <td className="td text-ink-soft">{t.DefaultState === 'Subscribed' ? 'Subscribed' : 'Not subscribed'}</td>
                <td className="td num text-right">{t.SortOrder}</td>
                <td className="td text-right"><Button variant="ghost" size="sm" onClick={() => setEditing(t.Id)}>Edit</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}
