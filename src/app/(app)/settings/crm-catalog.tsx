'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, cx } from '@/components/ui';
import { fmtMoney, parseMoney } from '@/platform/money';
import { ConfirmButton } from './api-keys';
import { deleteProductAction, saveProductAction } from './crm-actions';

export interface ProductRow { Id: string; Name: string; Code: string | null; Unit: string; DefaultUnitPrice: number | null; RevenueSchedule: string; IsActive: boolean; Description: string | null }

const SCHEDULES = ['Even over term', 'On set dates', 'As delivered'];

function ProductForm({ product, units, canPrice, onDone }: { product?: ProductRow; units: string[]; canPrice: boolean; onDone: () => void }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [f, setF] = useState({
    name: product?.Name ?? '', code: product?.Code ?? '', unit: product?.Unit ?? units[0] ?? '',
    price: product?.DefaultUnitPrice != null ? String(product.DefaultUnitPrice / 100) : '', schedule: product?.RevenueSchedule ?? 'Even over term', description: product?.Description ?? '',
  });
  const id = product?.Id ?? 'new';
  return (
    <form className="grid gap-2 sm:grid-cols-4" onSubmit={(e) => {
      e.preventDefault();
      start(async () => {
        const price = f.price.trim() === '' ? null : parseMoney(f.price);
        const r = await act(saveProductAction({ id: product?.Id, name: f.name, code: f.code, unit: f.unit, ...(canPrice && { defaultUnitPrice: price }), revenueSchedule: f.schedule, description: f.description }), product ? 'Product saved' : 'Product added');
        if (r) onDone();
      });
    }}>
      <div className="sm:col-span-2"><label className="label" htmlFor={`pr-n-${id}`}>Name</label><input id={`pr-n-${id}`} className="field" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} autoComplete="off" /></div>
      <div><label className="label" htmlFor={`pr-c-${id}`}>Code</label><input id={`pr-c-${id}`} className="field" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} autoComplete="off" /></div>
      <div><label className="label" htmlFor={`pr-u-${id}`}>Unit</label>
        <select id={`pr-u-${id}`} className="field" required value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value })}>{units.map((u) => <option key={u}>{u}</option>)}</select></div>
      {canPrice && <div><label className="label" htmlFor={`pr-p-${id}`}>Default unit price</label><input id={`pr-p-${id}`} className="field num" inputMode="decimal" placeholder="0.00" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} /></div>}
      <div><label className="label" htmlFor={`pr-s-${id}`}>Revenue schedule</label>
        <select id={`pr-s-${id}`} className="field" value={f.schedule} onChange={(e) => setF({ ...f, schedule: e.target.value })}>{SCHEDULES.map((u) => <option key={u}>{u}</option>)}</select></div>
      <div className="sm:col-span-2"><label className="label" htmlFor={`pr-d-${id}`}>Description</label><input id={`pr-d-${id}`} className="field" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} autoComplete="off" /></div>
      <div className="flex items-end gap-2"><Button type="submit" variant="secondary" disabled={pending}>{product ? 'Save' : 'Add product'}</Button>{product && <Button type="button" variant="ghost" onClick={onDone}>Cancel</Button>}</div>
    </form>
  );
}

export function CatalogSection({ products, units, canPrice }: { products: ProductRow[]; units: string[]; canPrice: boolean }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <section>
      <h2 className="text-[19px] text-ink">Service catalog</h2>
      <p className="mb-3 text-[15px] text-ink-soft">Products fill in a quote or deal line. The unit comes from the contract line units, so there is one list.</p>
      <Card className="mb-3 p-5"><ProductForm units={units} canPrice={canPrice} onDone={() => {}} /></Card>
      <Card className="overflow-x-auto">
        <table className="w-full">
          <thead><tr><th className="th">Product</th><th className="th">Code</th><th className="th">Unit</th>{canPrice && <th className="th text-right">Default price</th>}<th className="th">Schedule</th><th className="th" /></tr></thead>
          <tbody>
            {products.length === 0 && <tr><td colSpan={6} className="td text-ink-soft">No products yet.</td></tr>}
            {products.map((p) => editing === p.Id ? (
              <tr key={p.Id}><td colSpan={6} className="bg-cloud/50 px-4 py-3"><ProductForm product={p} units={units} canPrice={canPrice} onDone={() => setEditing(null)} /></td></tr>
            ) : (
              <tr key={p.Id} className="row">
                <td className={cx('td font-semibold', !p.IsActive && 'text-ink-soft line-through')}>{p.Name}</td>
                <td className="td text-ink-soft">{p.Code ?? ''}</td>
                <td className="td">{p.Unit}</td>
                {canPrice && <td className="td num text-right">{p.DefaultUnitPrice != null ? fmtMoney(p.DefaultUnitPrice) : ''}</td>}
                <td className="td text-[14px] text-ink-soft">{p.RevenueSchedule}</td>
                <td className="td whitespace-nowrap text-right">
                  <Button variant="ghost" size="sm" onClick={() => setEditing(p.Id)}>Edit</Button>{' '}
                  <Button variant="ghost" size="sm" disabled={pending} onClick={() => start(async () => { await act(saveProductAction({ id: p.Id, isActive: !p.IsActive }), p.IsActive ? 'Product hidden' : 'Product restored'); })}>{p.IsActive ? 'Hide' : 'Restore'}</Button>{' '}
                  <ConfirmButton label="Delete" title={`Delete “${p.Name}”?`} body="Lines already created keep their own copy of the name and price." confirmLabel="Delete product" done="Product deleted" run={() => deleteProductAction(p.Id)} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </section>
  );
}
