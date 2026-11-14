'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, cx } from '@/components/ui';
import { ConfirmButton } from './api-keys';
import { defineCustomFieldAction, deleteCustomFieldAction, setCustomFieldActiveAction } from './platform-actions';

export interface CustomFieldRow { Id: string; ObjectName: string; ApiName: string; Label: string; Kind: string; Options: string[] | null; IsActive: boolean }

const KINDS = ['Text', 'LongText', 'Integer', 'Currency', 'Date', 'Boolean', 'Picklist', 'Email', 'Url', 'Phone'];

export function CustomFieldsSection({ fields, objects }: { fields: CustomFieldRow[]; objects: { name: string; label: string }[] }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [f, setF] = useState({ object: objects[0]?.name ?? '', apiName: '', label: '', kind: 'Text', options: '' });
  return (
    <section>
      <h2 className="text-[19px] text-ink">Custom fields</h2>
      <p className="mb-3 text-[15px] text-ink-soft">Extra fields on a record. The API name (letters and digits, starting with a capital) and the kind cannot change later; deactivate a field to hide it.</p>
      <form className="mb-3 grid gap-2 sm:grid-cols-[1fr_1fr_1fr_1fr_auto] sm:items-end" onSubmit={(e) => {
        e.preventDefault();
        const options = f.kind === 'Picklist' ? f.options.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
        start(async () => { const r = await act(defineCustomFieldAction({ object: f.object, apiName: f.apiName, label: f.label, kind: f.kind, options }), 'Custom field added'); if (r) setF({ ...f, apiName: '', label: '', options: '' }); });
      }}>
        <div><label className="label" htmlFor="cf-object">Object</label>
          <select id="cf-object" className="field" value={f.object} onChange={(e) => setF({ ...f, object: e.target.value })}>{objects.map((o) => <option key={o.name} value={o.name}>{o.label}</option>)}</select></div>
        <div><label className="label" htmlFor="cf-api">API name</label><input id="cf-api" className="field" required pattern="[A-Z][A-Za-z0-9]{0,39}" title="Letters and digits, starting with a capital" value={f.apiName} onChange={(e) => setF({ ...f, apiName: e.target.value })} autoComplete="off" /></div>
        <div><label className="label" htmlFor="cf-label">Label</label><input id="cf-label" className="field" required value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} autoComplete="off" /></div>
        <div><label className="label" htmlFor="cf-kind">Kind</label>
          <select id="cf-kind" className="field" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{KINDS.map((k) => <option key={k}>{k}</option>)}</select></div>
        <Button type="submit" variant="secondary" disabled={pending}>Add field</Button>
        {f.kind === 'Picklist' && (
          <div className="sm:col-span-5"><label className="label" htmlFor="cf-options">Options (comma separated)</label>
            <input id="cf-options" className="field" required value={f.options} onChange={(e) => setF({ ...f, options: e.target.value })} autoComplete="off" /></div>
        )}
      </form>
      <Card className="overflow-x-auto">
        <table className="w-full">
          <thead><tr><th className="th">Object</th><th className="th">Label</th><th className="th">API name</th><th className="th">Kind</th><th className="th" /></tr></thead>
          <tbody>
            {fields.length === 0 && <tr><td colSpan={5} className="td text-ink-soft">No custom fields yet.</td></tr>}
            {fields.map((c) => (
              <tr key={c.Id} className="row">
                <td className="td">{c.ObjectName}</td>
                <td className={cx('td font-semibold', !c.IsActive && 'text-ink-soft line-through')}>{c.Label}</td>
                <td className="td num text-ink-soft">{c.ApiName}</td>
                <td className="td text-ink-soft">{c.Kind}{c.Options?.length ? ` (${c.Options.join(', ')})` : ''}</td>
                <td className="td whitespace-nowrap text-right">
                  <Button variant="ghost" size="sm" disabled={pending} onClick={() => start(async () => { await act(setCustomFieldActiveAction(c.Id, !c.IsActive), c.IsActive ? 'Field hidden' : 'Field shown'); })}>
                    {c.IsActive ? 'Deactivate' : 'Activate'}
                  </Button>{' '}
                  <ConfirmButton label="Delete" title={`Delete “${c.Label}”?`} body="The field is removed from the record forms. Values already saved on records stay in their data." confirmLabel="Delete field" done="Field deleted" run={() => deleteCustomFieldAction(c.Id)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}
