'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button } from '@/components/ui';
import { convertDealAction } from './actions';

/** Start date and the confirm button. Converting is a human decision, so the button is Signal Gold. */
export function ConvertForm({ deal, defaultStart, disabled }: { deal: string; defaultStart: string; disabled: boolean }) {
  const act = useAct();
  const router = useRouter();
  const [start, setStart] = useState(defaultStart);
  const [pending, begin] = useTransition();
  return (
    <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
      e.preventDefault();
      begin(async () => {
        const r = await act(convertDealAction(deal, start), (d) => ({ title: d.created ? `Contract ${d.contractNumber} created` : `Already converted to ${d.contractNumber}` }));
        if (r) router.push(`/contracts/${r.contractId}`);
      });
    }}>
      <label className="flex flex-col gap-1 text-[14px] text-ink-soft">
        Contract start date
        <input type="date" required value={start} onChange={(e) => setStart(e.target.value)} className="field num" />
      </label>
      <Button type="submit" variant="decision" disabled={disabled || pending}>{pending ? 'Converting…' : 'Convert to contract'}</Button>
    </form>
  );
}
