'use client';

import { Plus } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { addLineAction, createContractAction, createRecordAction, recordDeliveryAction, setCostRateAction, updateRecordAction, type Result } from '@/app/actions';
import { parseMoney, parseQuantity } from '@/platform/money';
import { formErrorText } from './a11y';
import { useToast } from './shell';
import { Button } from './ui';

export interface FormField {
  name: string; label: string; type?: 'text' | 'date' | 'select' | 'money' | 'quantity' | 'number' | 'textarea' | 'url' | 'bool';
  options?: { value: string; label: string }[]; required?: boolean; default?: string; help?: string; half?: boolean;
}
type Kind =
  | { kind: 'record'; object: string; fixed?: Record<string, unknown>; go?: string }
  | { kind: 'update'; object: string; id: string }
  | { kind: 'contract' } | { kind: 'line'; contract: string } | { kind: 'delivery'; line: string } | { kind: 'rate' };

/** One dialog form for every create and edit. Money is typed in dollars and stored in cents; quantities in hundredths. */
export function RecordForm({ title, lead, trigger, fields, decision, submitLabel, variant = 'primary', ...kind }: {
  title: string; lead?: string; trigger: string; fields: FormField[]; decision?: boolean; submitLabel?: string; variant?: 'primary' | 'secondary';
} & Kind) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const toast = useToast();
  const router = useRouter();

  function submit(fd: FormData) {
    setError(null);
    const v: Record<string, unknown> = {};
    for (const f of fields) {
      const raw = String(fd.get(f.name) ?? '').trim();
      if (!raw) continue;
      if (f.type === 'money') { const c = parseMoney(raw); if (c == null) return setError(`${f.label} should be an amount like 4,000 or 4000.50.`); v[f.name] = c; }
      else if (f.type === 'quantity') { const q = parseQuantity(raw); if (q == null) return setError(`${f.label} should be a number like 6 or 1.5.`); v[f.name] = q; }
      else if (f.type === 'number') v[f.name] = Number(raw);
      else if (f.type === 'bool') v[f.name] = raw === 'true';
      else v[f.name] = raw;
    }
    const s = (k: string) => v[k] as string;
    start(async () => {
      const call: Promise<Result<unknown>> =
        kind.kind === 'record' ? createRecordAction(kind.object, { ...v, ...kind.fixed })
        : kind.kind === 'update' ? updateRecordAction(kind.object, kind.id, v)
        : kind.kind === 'contract' ? createContractAction({ account: s('account'), name: s('name'), startDate: s('startDate'), endDate: s('endDate'), billingModel: s('billingModel'), projectName: s('projectName') })
        : kind.kind === 'line' ? addLineAction({ contract: kind.contract, name: s('name'), unit: s('unit'), quantity: v.quantity as number, unitPrice: v.unitPrice as number, revenueSchedule: s('revenueSchedule'), startDate: s('startDate'), endDate: s('endDate') })
        : kind.kind === 'delivery' ? recordDeliveryAction({ line: kind.line, quantity: v.quantity as number, date: s('date'), description: s('description') })
        : setCostRateAction({ user: s('user'), hourlyCost: v.hourlyCost as number, effectiveStartDate: s('effectiveStartDate'), notes: s('notes') });
      const r = await call;
      if (!r.ok) { setError(formErrorText(r.error)); return; }
      toast({ title: `${title}: saved` });
      const data = r.data as { Id?: string; contract?: { Id: string } } | null;
      if (!data) return;
      setOpen(false);
      if (kind.kind === 'record' && kind.go && data.Id) router.push(`${kind.go}/${data.Id}`);
      if (kind.kind === 'contract' && data.contract) router.push(`/contracts/${data.contract.Id}`);
    });
  }

  return (
    <Dialog.Root open={open} onOpenChange={(o) => { setOpen(o); setError(null); }}>
      <Dialog.Trigger asChild><Button variant={variant}>{variant === 'primary' && <Plus className="size-4" aria-hidden />}{trigger}</Button></Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 animate-fade bg-navy-deep/40 backdrop-blur-[2px]" />
        <Dialog.Content className="fixed left-1/2 top-[10vh] z-50 max-h-[82vh] w-[min(560px,calc(100vw-2rem))] -translate-x-1/2 animate-rise overflow-y-auto rounded-xl border border-rule bg-surface p-6 shadow-pop">
          <Dialog.Title className="font-display text-[22px] font-extrabold text-ink">{title}</Dialog.Title>
          <Dialog.Description className="mt-1 text-[15px] text-ink-soft">{lead ?? 'Fields marked required must be filled in.'}</Dialog.Description>
          <form action={submit} className="mt-5 grid grid-cols-2 gap-x-4 gap-y-3.5">
            {fields.map((f, i) => (
              <div key={f.name} className={f.half ? 'col-span-1' : 'col-span-2'}>
                <label className="label" htmlFor={`rf-${f.name}`}>{f.label}{f.required && <span className="font-normal"> (required)</span>}</label>
                {f.type === 'select' || f.type === 'bool' ? (
                  <select id={`rf-${f.name}`} name={f.name} className="field" required={f.required} defaultValue={f.default ?? ''} autoFocus={i === 0}>
                    {!f.required && <option value="">None</option>}
                    {(f.type === 'bool' ? f.options ?? [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }] : f.options)?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                ) : f.type === 'textarea' ? (
                  <textarea id={`rf-${f.name}`} name={f.name} className="field h-24 py-2" defaultValue={f.default} />
                ) : (
                  <input id={`rf-${f.name}`} name={f.name} className={`field ${f.type === 'money' || f.type === 'quantity' || f.type === 'number' ? 'num' : ''}`} required={f.required} defaultValue={f.default} autoFocus={i === 0} autoComplete="off"
                    type={f.type === 'date' ? 'date' : f.type === 'url' ? 'url' : 'text'} inputMode={f.type === 'money' || f.type === 'quantity' || f.type === 'number' ? 'decimal' : undefined} placeholder={f.type === 'money' ? '0.00' : f.type === 'url' ? 'https://' : undefined} />
                )}
                {f.help && <p className="mt-1 text-[13px] text-ink-soft">{f.help}</p>}
              </div>
            ))}
            {error && <p role="alert" className="col-span-2 rounded-md bg-signal-wash px-3 py-2 text-[14px] font-semibold text-signal">{error}</p>}
            <div className="col-span-2 mt-2 flex justify-end gap-2">
              <Dialog.Close asChild><Button type="button" variant="ghost">Cancel</Button></Dialog.Close>
              <Button variant={decision ? 'decision' : 'primary'} disabled={pending}>{pending ? 'Saving…' : submitLabel ?? 'Save'}</Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
