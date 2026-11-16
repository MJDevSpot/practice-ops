'use client';

import { RefreshCw } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { matchTransactionAction, syncBankAction, unmatchTransactionAction, type Result } from '@/app/actions';
import { useAct } from './shell';
import { Button } from './ui';

export interface BankOptions { contracts: { Id: string; Name: string }[]; reasons: string[] }
export interface BankTxn {
  Id: string; Amount: number; Counterparty: string | null; MatchStatus: string; Status: string;
  suggestion: { contractId?: string; expenseId?: string; invoiceId?: string; reason?: string; label: string; why: string } | null;
}

export function SyncBankButton({ configured }: { configured: boolean }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button disabled={pending || !configured} title={configured ? undefined : 'Add MERCURY_API_TOKEN in Vercel first'}
      onClick={() => start(async () => { await act(syncBankAction(), (d) => ({ title: 'Mercury synced', body: `${d.created} new, ${d.updated} updated, ${d.matchedByRule} matched by rule.` })); router.refresh(); })}>
      <RefreshCw className={`size-4 ${pending ? 'animate-spin' : ''}`} aria-hidden />{pending ? 'Syncing…' : 'Sync now'}
    </Button>
  );
}

/** Matching is the person's call, so the confirming buttons are Gold. A suggestion is one click; anything else is a pick. */
export function MatchControl({ txn, options, canMatch }: { txn: BankTxn; options: BankOptions; canMatch: boolean }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [target, setTarget] = useState('');
  const [remember, setRemember] = useState(false);
  const go = (p: Promise<Result<unknown>>, msg: string) => start(async () => { await act(p, msg); router.refresh(); });
  if (!canMatch || txn.Status !== 'Posted') return null;
  if (txn.MatchStatus !== 'Unmatched') {
    return <button className="text-[13px] text-ink-soft underline underline-offset-4 hover:text-ink" disabled={pending} onClick={() => go(unmatchTransactionAction(txn.Id), 'Match removed')}>Undo</button>;
  }
  const moneyIn = txn.Amount > 0;
  const submit = () => {
    const [kind, value] = [target.slice(0, 1), target.slice(2)];
    go(matchTransactionAction({ transaction: txn.Id, ...(kind === 'c' ? { contract: value } : { reason: value }), remember: remember && !!txn.Counterparty }), 'Matched');
  };
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {txn.suggestion && !target && (
        <div className="flex flex-col items-end gap-1">
          <Button size="sm" variant="decision" disabled={pending} title={txn.suggestion.why}
            onClick={() => go(matchTransactionAction({ transaction: txn.Id, contract: txn.suggestion!.contractId, expense: txn.suggestion!.expenseId, reason: txn.suggestion!.reason, invoice: txn.suggestion!.invoiceId,
              ...(txn.suggestion!.invoiceId ? {} : { remember: !!txn.suggestion!.reason && !!txn.Counterparty }) }), 'Matched')}>
            {txn.suggestion.label}
          </Button>
          <span className="max-w-64 text-right text-[12px] text-ink-soft">{txn.suggestion.why}</span>
        </div>
      )}
      <select className="field h-8 w-48 text-[13px]" aria-label="Match to" value={target} onChange={(e) => setTarget(e.target.value)}>
        <option value="">{txn.suggestion ? 'Something else…' : 'Match to…'}</option>
        {moneyIn && <optgroup label="Contract">{options.contracts.map((c) => <option key={c.Id} value={`c:${c.Id}`}>{c.Name}</option>)}</optgroup>}
        <optgroup label="Reason">{options.reasons.map((r) => <option key={r} value={`r:${r}`}>{r}</option>)}</optgroup>
      </select>
      {target && (
        <>
          {txn.Counterparty && <label className="flex items-center gap-1.5 text-[13px] text-ink-soft"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />Always for {txn.Counterparty}</label>}
          <Button size="sm" variant="decision" disabled={pending} onClick={submit}>Confirm</Button>
        </>
      )}
    </div>
  );
}
