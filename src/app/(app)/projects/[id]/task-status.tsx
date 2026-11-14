'use client';

import { useOptimistic, useTransition } from 'react';
import { updateRecordAction } from '@/app/actions';
import { useAct } from '@/components/shell';

export function TaskStatus({ id, status, options }: { id: string; status: string; options: string[] }) {
  const act = useAct();
  const [, start] = useTransition();
  const [value, setValue] = useOptimistic(status);
  return (
    <select aria-label="Status" value={value} className="h-8 rounded-full border border-rule bg-surface px-2.5 text-[13px] font-semibold text-ink hover:border-ink/40"
      onChange={(e) => start(async () => { setValue(e.target.value); await act(updateRecordAction('ProjectTask', id, { Status: e.target.value })); })}>
      {options.map((o) => <option key={o}>{o}</option>)}
    </select>
  );
}
