'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { setExitRulesAction } from '../actions';

const STAGES = ['Subscriber', 'Lead', 'Qualified', 'Opportunity', 'Customer', 'Former customer'];

/**
 * When people leave the sequence on their own. The first list always applies; below it the owner chooses whether a
 * reply ends it for the whole company, and a goal: reaching a lifecycle stage, or being on a list (a "do not contact"
 * list, say). A person who meets the goal leaves at the next run, even if they were enrolled already meeting it.
 */
export function ExitRules({ id, canEdit, endForCompany, lifecycleStage, listId, custom, lists }: {
  id: string; canEdit: boolean; endForCompany: boolean; lifecycleStage: string; listId: string; custom: boolean; lists: { id: string; name: string }[];
}) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [company, setCompany] = useState(endForCompany);
  const [stage, setStage] = useState(lifecycleStage);
  const [list, setList] = useState(listId);
  const dirty = company !== endForCompany || stage !== lifecycleStage || list !== listId;
  const save = () => start(async () => {
    const r = await act(setExitRulesAction(id, { endForCompanyOnReply: company, lifecycleStage: stage || undefined, listId: list || undefined }, custom), 'Exit rules saved');
    if (r) router.refresh();
  });
  return (
    <section aria-labelledby="exit-h" className="mb-8">
      <h2 id="exit-h" className="mb-3 text-[22px] text-ink">When people leave</h2>
      <Card className="grid gap-5 p-5 md:grid-cols-2">
        <div>
          <h3 className="text-[15px] font-semibold text-ink">Always</h3>
          <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-[15px] text-ink-soft">
            <li>They reply, or book a meeting</li>
            <li>A deal is created or moved for them</li>
            <li>They unsubscribe, or their address bounces</li>
            <li>They finish the last step, or you take them out</li>
          </ul>
        </div>
        <form className="grid content-start gap-3.5" onSubmit={(e) => { e.preventDefault(); save(); }}>
          <label className="flex items-start gap-2 text-[15px] text-ink">
            <input type="checkbox" className="mt-1" checked={company} disabled={!canEdit} onChange={(e) => setCompany(e.target.checked)} />
            <span>When one person replies, end it for everyone at the same company</span>
          </label>
          <div>
            <label className="label" htmlFor="exit-stage">Also leave when their lifecycle stage becomes</label>
            <select id="exit-stage" className="field" value={stage} disabled={!canEdit} onChange={(e) => setStage(e.target.value)}>
              <option value="">No stage</option>
              {STAGES.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          <div>
            <label className="label" htmlFor="exit-list">Also leave when they are on the list</label>
            <select id="exit-list" className="field" value={list} disabled={!canEdit} onChange={(e) => setList(e.target.value)}>
              <option value="">No list</option>
              {lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </div>
          {custom && <p className="text-[14px] text-ink-soft">This sequence has a custom goal rule set through an agent. It stays in place unless you pick a stage or a list here.</p>}
          {canEdit && <div className="flex justify-end"><Button variant="primary" disabled={pending || !dirty}>{pending ? 'Saving…' : 'Save exit rules'}</Button></div>}
        </form>
      </Card>
    </section>
  );
}
