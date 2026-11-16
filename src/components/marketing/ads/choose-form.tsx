'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import type { Result } from './shared';

type Account = { externalId: string; name: string; currency: string };

/**
 * The account-choice step after a callback that found several accounts. The pending sign-in waits server-side behind an
 * HttpOnly cookie; the accounts are listed by name and the server checks the chosen ids again. Names are third-party text,
 * rendered as plain text only.
 */
export function ChooseForm({ platform, accounts, problem, choose }: { platform: string; accounts: Account[]; problem: string | null; choose: (externalIds: string[]) => Result<unknown> }) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [picked, setPicked] = useState<string[]>([]);
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const go = () => start(async () => {
    const r = await act(choose(picked), 'Ad accounts connected');
    if (r !== null) router.push('/marketing/ads');
  });
  if (problem || accounts.length === 0) {
    return <Card className="p-4"><p role="alert">{problem ?? `No ${platform} ad accounts are waiting. Start connecting again from the Ads screen.`}</p></Card>;
  }
  return (
    <Card className="p-4">
      <form onSubmit={(e) => { e.preventDefault(); go(); }}>
        <fieldset>
          <legend className="label">{platform} ad accounts to connect</legend>
          <ul className="mt-2 space-y-2">
            {accounts.map((a) => (
              <li key={a.externalId}>
                <label className="flex items-center gap-2 text-[15px]">
                  <input type="checkbox" checked={picked.includes(a.externalId)} onChange={() => toggle(a.externalId)} />
                  <span>{a.name}</span>
                  <span className="text-ink-soft">{a.currency ? `${a.currency} · ` : ''}{a.externalId}</span>
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
        <div className="mt-3"><Button type="submit" variant="primary" disabled={pending || picked.length === 0}>Connect accounts</Button></div>
      </form>
    </Card>
  );
}
