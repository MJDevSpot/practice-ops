'use client';

import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Card, EmptyState } from '@/components/ui';
import { text, type Opt, type Result, type Row } from './shared';

/** Ad campaigns with the Example Co campaign each maps to, how it was mapped, and a manual select. */
export function MappingTable({ entities, campaigns, accounts, canEdit, map }: {
  entities: Row[]; campaigns: Opt[]; accounts: Opt[]; canEdit: boolean; map: (entityId: string, campaignId: string | null) => Result<unknown>;
}) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const acct = new Map(accounts.map((a) => [a.id, a.name]));
  const change = (id: string, v: string) => start(async () => { await act(map(id, v || null), 'Mapping saved'); router.refresh(); });
  return (
    <Card className="overflow-x-auto">
      {entities.length === 0 ? <EmptyState title="No ad campaigns yet">Campaigns appear after the first spend import.</EmptyState> : (
        <table className="w-full">
          <thead><tr><th className="th">Ad campaign</th><th className="th">Account</th><th className="th">Mapped by</th><th className="th">Example Co campaign</th></tr></thead>
          <tbody>
            {entities.map((e) => (
              <tr key={text(e.Id)} className="row">
                <td className="td">{text(e.Name)}<div className="text-[13px] text-ink-soft">{text(e.ExternalId)}</div></td>
                <td className="td">{acct.get(text(e.AdAccountId)) ?? ''}</td>
                <td className="td">{text(e.MappedBy) || 'Unmapped'}</td>
                <td className="td">
                  <select aria-label={`Example Co campaign for ${text(e.Name)}`} className="field" disabled={!canEdit || pending} value={text(e.CampaignId)} onChange={(ev) => change(text(e.Id), ev.target.value)}>
                    <option value="">Not mapped</option>
                    {campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
