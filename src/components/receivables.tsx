'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { linkInvoiceAction, mapMercuryCustomerAction } from '@/app/actions';
import { useAct } from './shell';
import { Button } from './ui';

/** Links one invoice to a contract. Linking is the person's call, so the confirming button is Gold. */
export function LinkInvoiceControl({ invoiceId, contracts }: { invoiceId: string; contracts: { Id: string; Name: string }[] }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [contract, setContract] = useState('');
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select className="field h-8 w-48 text-[13px]" aria-label="Link to contract" value={contract} onChange={(e) => setContract(e.target.value)}>
        <option value="">Link to contract…</option>
        {contracts.map((c) => <option key={c.Id} value={c.Id}>{c.Name}</option>)}
      </select>
      {contract && (
        <Button size="sm" variant="decision" disabled={pending}
          onClick={() => start(async () => { await act(linkInvoiceAction({ invoice: invoiceId, contract }), 'Invoice linked'); setContract(''); router.refresh(); })}>
          Confirm
        </Button>
      )}
    </div>
  );
}

/** Maps one Mercury customer to an account. A person confirms it once; later invoices follow it. */
export function MapCustomerControl({ customerId, accounts, current }: { customerId: string; accounts: { Id: string; Name: string }[]; current?: string }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [account, setAccount] = useState('');
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select className="field h-8 w-52 text-[13px]" aria-label={current ? 'Change account' : 'Map to account'} value={account} onChange={(e) => setAccount(e.target.value)}>
        <option value="">{current ? 'Change account…' : 'Map to account…'}</option>
        {accounts.filter((a) => a.Id !== current).map((a) => <option key={a.Id} value={a.Id}>{a.Name}</option>)}
      </select>
      {account && (
        <Button size="sm" variant="decision" disabled={pending}
          onClick={() => start(async () => { await act(mapMercuryCustomerAction({ customer: customerId, account }), 'Customer mapped'); setAccount(''); router.refresh(); })}>
          Confirm
        </Button>
      )}
    </div>
  );
}
