'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import type { TriggerSpec } from '../../automation/types';
import { useAct } from '../shell';
import { Button, Card } from '../ui';
import { createAutomationAction } from './actions';

/** Starts a Draft journey (Contact subject) or CRM rule (Deal or Account subject) with one end step; the builder opens next. */
export function NewAutomation({ kind, base }: { kind: 'Journey' | 'Rule'; base: string }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [name, setName] = useState('');
  const [subject, setSubject] = useState<'Deal' | 'Account'>('Deal');
  const label = kind === 'Journey' ? 'journey' : 'rule';
  return (
    <Card className="mb-6 p-4">
      <h2 className="mb-3 text-[18px] text-ink">New {label}</h2>
      <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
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
