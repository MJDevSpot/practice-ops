'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { createCampaignAction } from './actions';

/** Name, goal, budget in dollars (stored as cents) and dates. */
export function NewCampaign() {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [v, setV] = useState({ name: '', goal: '', budgetDollars: '', startDate: '', endDate: '' });
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setV({ ...v, [k]: e.target.value });
  const create = () => start(async () => {
    const r = await act(createCampaignAction(v), 'Campaign created');
    if (r) router.push(`/marketing/campaigns/${(r as { Id: string }).Id}`);
  });
  return (
    <Card className="mb-6 p-4">
      <form className="grid gap-3 md:grid-cols-2" onSubmit={(e) => { e.preventDefault(); create(); }}>
        <div><label className="label" htmlFor="c-name">Campaign name</label><input id="c-name" className="field" value={v.name} onChange={set('name')} /></div>
        <div><label className="label" htmlFor="c-budget">Budget in dollars (optional)</label><input id="c-budget" inputMode="decimal" className="field" placeholder="1500" value={v.budgetDollars} onChange={set('budgetDollars')} /></div>
        <div className="md:col-span-2"><label className="label" htmlFor="c-goal">Goal (optional)</label><textarea id="c-goal" rows={2} className="field" value={v.goal} onChange={set('goal')} /></div>
        <div><label className="label" htmlFor="c-start">Start date</label><input id="c-start" type="date" className="field" value={v.startDate} onChange={set('startDate')} /></div>
        <div><label className="label" htmlFor="c-end">End date</label><input id="c-end" type="date" className="field" value={v.endDate} onChange={set('endDate')} /></div>
        <div className="md:col-span-2"><Button type="submit" variant="primary" disabled={pending || !v.name.trim()}>Create campaign</Button></div>
      </form>
    </Card>
  );
}
