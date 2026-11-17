'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { addSelectedToCampaignAction, openCampaignsAction } from './campaign-actions';

interface Opt { id: string; name: string }

/** Bulk "Add to campaign" for the ticked contacts (#40). Adding is not consent and sends nothing. */
export function AddToCampaign({ ids }: { ids: string[] }) {
  const act = useAct();
  const [open, setOpen] = useState(false);
  const [campaigns, setCampaigns] = useState<Opt[] | null>(null);
  const [campaignId, setCampaignId] = useState('');
  const [pending, start] = useTransition();
  const show = () => start(async () => {
    setOpen(true);
    if (!campaigns) setCampaigns(((await act(openCampaignsAction())) as Opt[] | null) ?? []);
  });
  const add = () => start(async () => {
    const name = campaigns?.find((c) => c.id === campaignId)?.name ?? 'the campaign';
    const r = await act(addSelectedToCampaignAction(campaignId, ids), (d) => {
      const { added, already } = d as { added: number; already: number };
      return { title: `${added} added to ${name}`, body: already ? `${already} already in it were left as they were.` : undefined };
    });
    if (r) { setOpen(false); setCampaignId(''); }
  });
  return (
    <Card className="mb-4 p-4" role="region" aria-label="Add to campaign">
      {!open ? (
        <Button onClick={show} disabled={pending}>Add {ids.length} to a campaign</Button>
      ) : (
        <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); add(); }}>
          {campaigns === null ? <p className="text-[14px] text-ink-soft" role="status">Loading campaigns…</p> : campaigns.length === 0 ? (
            <p className="text-[14px] text-ink-soft" role="status">There is no planned or active campaign. Create one under Marketing, Campaigns.</p>
          ) : (
            <>
              <div className="min-w-[220px]">
                <label className="label" htmlFor="atc-campaign">Add {ids.length} {ids.length === 1 ? 'contact' : 'contacts'} to</label>
                <select id="atc-campaign" className="field" value={campaignId} onChange={(e) => setCampaignId(e.target.value)}>
                  <option value="">Choose a campaign…</option>
                  {campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <Button type="submit" variant="primary" disabled={pending || !campaignId}>{pending ? 'Adding…' : 'Add to campaign'}</Button>
            </>
          )}
          <Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
          <p className="w-full text-[13px] text-ink-soft">They join as Targeted. Nobody is sent anything and no consent is recorded.</p>
        </form>
      )}
    </Card>
  );
}
