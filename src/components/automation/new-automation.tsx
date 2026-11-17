'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import type { TriggerSpec } from '../../automation/types';
import { useAct } from '../shell';
import { Button, Card } from '../ui';
import { createAutomationAction, createCadenceAction } from './actions';

/**
 * Starts a Draft journey (Contact subject) or CRM rule (Deal or Account subject); the builder opens next. A journey starts as a simple cadence
 * (a straight line of emails with waits between them, no branches shown) unless the person asks for a blank one.
 */
export function NewAutomation({ kind, base }: { kind: 'Journey' | 'Rule'; base: string }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [name, setName] = useState('');
  const [subject, setSubject] = useState<'Deal' | 'Account'>('Deal');
  const [from, setFrom] = useState<'cadence' | 'blank'>('cadence');
  const [emails, setEmails] = useState(3);
  const [gap, setGap] = useState(3);
  const label = kind === 'Journey' ? 'journey' : 'rule';
  return (
    <Card className="mb-6 p-4">
      <h2 className="mb-3 text-[18px] text-ink">New {label}</h2>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          if (kind === 'Journey' && from === 'cadence') {
            const c = await act(createCadenceAction({ name, emails, gapDays: gap }), 'Journey created');
            if (c) router.push(`${base}/${String((c as { Id: string }).Id)}`);
            return;
          }
          const subjectType: 'Contact' | 'Deal' | 'Account' = kind === 'Journey' ? 'Contact' : subject;
          const triggers: TriggerSpec[] = kind === 'Journey' ? [{ id: 't1', kind: 'manual' as const }] : [{ id: 't1', kind: 'record.created' as const, object: subjectType }];
          const r = await act(createAutomationAction({ name, kind, subjectType, triggers }), `${kind === 'Journey' ? 'Journey' : 'Rule'} created`);
          if (r) router.push(`${base}/${String((r as { Id: string }).Id)}`);
        });
      }}>
        <div className="min-w-[220px] flex-1">
          <label className="label" htmlFor="na-name">Name</label>
          <input id="na-name" className="field" required maxLength={200} value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        {kind === 'Journey' && (
          <>
            <div>
              <label className="label" htmlFor="na-from">Start from</label>
              <select id="na-from" className="field" value={from} onChange={(e) => setFrom(e.target.value as 'cadence' | 'blank')}>
                <option value="cadence">Simple cadence</option><option value="blank">A blank journey</option>
              </select>
            </div>
            {from === 'cadence' && (
              <>
                <div>
                  <label className="label" htmlFor="na-emails">Emails</label>
                  <input id="na-emails" type="number" min={1} max={10} className="field w-24" value={emails} onChange={(e) => setEmails(Math.min(10, Math.max(1, Number(e.target.value) || 1)))} />
                </div>
                <div>
                  <label className="label" htmlFor="na-gap">Days between emails</label>
                  <input id="na-gap" type="number" min={1} max={365} className="field w-24" value={gap} onChange={(e) => setGap(Math.min(365, Math.max(1, Number(e.target.value) || 1)))} />
                </div>
              </>
            )}
          </>
        )}
        {kind === 'Rule' && (
          <div>
            <label className="label" htmlFor="na-subject">Runs on</label>
            <select id="na-subject" className="field" value={subject} onChange={(e) => setSubject(e.target.value as 'Deal' | 'Account')}>
              <option value="Deal">Deals</option><option value="Account">Accounts</option>
            </select>
          </div>
        )}
        <Button type="submit" variant="primary" disabled={pending || !name.trim()}>{pending ? 'Creating…' : `Create ${label}`}</Button>
      </form>
    </Card>
  );
}
