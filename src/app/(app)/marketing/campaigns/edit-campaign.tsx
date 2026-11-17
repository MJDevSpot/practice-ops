'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button } from '@/components/ui';
import { ConfirmDialog } from '../broadcasts/confirm-dialog';
import { updateCampaignAction } from './actions';

export interface EditValues { name: string; status: string; startDate: string; endDate: string; budgetDollars: string; goalMetric: string; goalTarget: string }

/** The Edit button and its dialog: name, status, dates, budget in dollars, goal measure and target. */
export function EditCampaign({ campaignId, initial }: { campaignId: string; initial: EditValues }) {
  const router = useRouter();
  const act = useAct();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const [v, setV] = useState(initial);
  const set = (k: keyof EditValues) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setV({ ...v, [k]: e.target.value });
  const badDates = !!v.startDate && !!v.endDate && v.endDate < v.startDate;
  const save = () => start(async () => {
    const r = await act(updateCampaignAction({ campaignId, ...v }), 'Campaign saved');
    if (r) { setOpen(false); router.refresh(); }
  });
  return (
    <>
      <Button onClick={() => { setV(initial); setOpen(true); }} aria-haspopup="dialog">Edit campaign</Button>
      {open && (
        <ConfirmDialog title="Edit campaign" confirmLabel="Save changes" tone="primary" pending={pending} disabled={!v.name.trim() || badDates} onConfirm={save} onCancel={() => setOpen(false)}>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2"><label className="label" htmlFor="ec-name">Campaign name</label><input id="ec-name" className="field" required value={v.name} onChange={set('name')} /></div>
            <div>
              <label className="label" htmlFor="ec-status">Status</label>
              <select id="ec-status" className="field" value={v.status} onChange={set('status')}>
                {['Planned', 'Active', 'Completed', 'Cancelled'].map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            <div><label className="label" htmlFor="ec-budget">Budget in dollars</label><input id="ec-budget" inputMode="decimal" className="field" placeholder="1500" value={v.budgetDollars} onChange={set('budgetDollars')} /></div>
            <div><label className="label" htmlFor="ec-start">Start date</label><input id="ec-start" type="date" className="field" value={v.startDate} onChange={set('startDate')} /></div>
            <div><label className="label" htmlFor="ec-end">End date</label><input id="ec-end" type="date" className="field" aria-invalid={badDates} aria-describedby={badDates ? 'ec-dates-err' : undefined} value={v.endDate} onChange={set('endDate')} /></div>
            {badDates && <p id="ec-dates-err" role="alert" className="text-[14px] font-semibold text-negative sm:col-span-2">The end date is before the start date. Pick an end on or after the start.</p>}
            <div>
              <label className="label" htmlFor="ec-metric">Goal measure</label>
              <select id="ec-metric" className="field" value={v.goalMetric} onChange={set('goalMetric')}>
                <option value="">No goal</option>
                {['Contacts', 'Replies', 'Meetings', 'Deals'].map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            <div><label className="label" htmlFor="ec-target">Goal target</label><input id="ec-target" inputMode="numeric" className="field" placeholder="25" disabled={!v.goalMetric} value={v.goalTarget} onChange={set('goalTarget')} /></div>
          </div>
        </ConfirmDialog>
      )}
    </>
  );
}
