'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { grantPortalAccessAction, revokePortalAccessAction } from '@/app/actions';
import { useAct } from '@/components/shell';
import { Button } from '@/components/ui';

export interface PortalContact { ContactId: string; Name: string; Email: string | null; HasAccess: boolean; LastSeenDate: string | null }

/** Letting a client contact into the portal is a decision, so it is confirmed with the Gold button. */
export function PortalAccess({ projectId, contacts, canManage }: { projectId: string; contacts: PortalContact[]; canManage: boolean }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [confirming, setConfirming] = useState<string | null>(null);
  const run = (p: Promise<unknown>) => start(async () => { await p; setConfirming(null); router.refresh(); });
  return (
    <ul className="divide-y divide-rule-soft">
      {contacts.map((c) => (
        <li key={c.ContactId} className="px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="truncate text-[15px] font-semibold">{c.Name}</div>
              <div className="truncate text-[13px] text-ink-soft">
                {c.Email ?? 'No email on file'}{c.HasAccess ? (c.LastSeenDate ? ` · last signed in ${c.LastSeenDate.slice(0, 10)}` : ' · has not signed in yet') : ''}
              </div>
            </div>
            {canManage && confirming !== c.ContactId && (c.HasAccess
              ? <Button size="sm" variant="danger" disabled={pending} onClick={() => run(act(revokePortalAccessAction({ contact: c.ContactId, project: projectId }), 'Portal access removed'))}>Remove access</Button>
              : <Button size="sm" disabled={pending || !c.Email} title={c.Email ? undefined : 'Add an email to this contact first'} onClick={() => setConfirming(c.ContactId)}>Give access</Button>)}
          </div>
          {confirming === c.ContactId && (
            <div className="mt-2.5 rounded-lg bg-gold-wash p-3">
              <div className="text-[14px] font-semibold">Give {c.Name} access to the client portal?</div>
              <p className="mt-0.5 text-[13px] text-ink-soft">They sign in with {c.Email} and see only the tasks you have shared on this project, plus the agreement without prices. They can add requests to the backlog.</p>
              <div className="mt-2.5 flex gap-2">
                <Button size="sm" variant="decision" disabled={pending} onClick={() => run(act(grantPortalAccessAction({ contact: c.ContactId, project: projectId }), 'Portal access given'))}>Yes, give access</Button>
                <Button size="sm" variant="ghost" onClick={() => setConfirming(null)}>Cancel</Button>
              </div>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}
