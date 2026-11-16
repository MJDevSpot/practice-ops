'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, EmptyState } from '@/components/ui';
import { dollars, text, type Result, type Row } from './shared';

/** Spend by Example Co campaign for a date range. Costs are summed as if USD; rows from other currencies are flagged. */
export function SpendPanel({ initial, from, to, load }: { initial: Row[]; from: string; to: string; load: (from: string, to: string) => Result<Row[]> }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [range, setRange] = useState({ from, to });
  const [rows, setRows] = useState(initial);
  const go = () => start(async () => { const r = await act(load(range.from, range.to)); if (r) setRows(r); });
  return (
    <>
      <Card className="mb-4 p-4">
        <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); go(); }}>
          <div><label className="label" htmlFor="sp-from">From</label><input id="sp-from" type="date" className="field" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} /></div>
          <div><label className="label" htmlFor="sp-to">To</label><input id="sp-to" type="date" className="field" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} /></div>
          <Button type="submit" variant="primary" disabled={pending}>Show spend</Button>
        </form>
      </Card>
      <Card className="overflow-x-auto">
        {rows.length === 0 ? <EmptyState title="No spend in this range">Spend appears after an account is connected and imported.</EmptyState> : (
          <table className="w-full">
            <thead><tr><th className="th">Campaign</th><th className="th text-right">Spend</th><th className="th text-right">Impressions</th><th className="th text-right">Clicks</th><th className="th text-right">Platform conversions</th></tr></thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={text(r.CampaignId) || `u${i}`} className="row">
                  <td className="td">{text(r.Campaign) || 'Campaign'}{r.NonUsd ? <div className="text-[13px] text-ink-soft">Includes non-USD spend ({((r.NonUsdAccounts as string[]) ?? []).join(', ')}), added as if USD.</div> : null}</td>
                  <td className="td num text-right">{dollars(r.Cost)}</td>
                  <td className="td num text-right">{Number(r.Impressions ?? 0).toLocaleString()}</td>
                  <td className="td num text-right">{Number(r.Clicks ?? 0).toLocaleString()}</td>
                  <td className="td num text-right">{(Number(r.PlatformConversions ?? 0) / 100).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}
