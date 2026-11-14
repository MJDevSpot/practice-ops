'use client';

import { useRouter } from 'next/navigation';
import { useOptimistic, useTransition } from 'react';
import { updateRecordAction } from '@/app/actions';
import { useAct } from '@/components/shell';

const STATUSES = ['Draft', 'Active', 'Completed', 'Cancelled'];

/** Lets someone who manages contracts mark one Completed or Cancelled. The change is audited like any other. */
export function ContractStatus({ id, status }: { id: string; status: string }) {
  const act = useAct();
  const router = useRouter();
  const [, start] = useTransition();
  const [value, setValue] = useOptimistic(status);
  return (
    <select aria-label="Contract status" value={value} className="h-9 rounded-full border border-rule bg-surface px-3 text-[14px] font-semibold text-ink hover:border-ink/40"
      onChange={(e) => start(async () => { setValue(e.target.value); await act(updateRecordAction('Contract', id, { Status: e.target.value }), `Contract marked ${e.target.value}`); router.refresh(); })}>
      {STATUSES.map((s) => <option key={s}>{s}</option>)}
    </select>
  );
}
