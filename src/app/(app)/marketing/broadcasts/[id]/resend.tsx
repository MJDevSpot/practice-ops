'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { prepareResendAction } from './resend-actions';
import type { ResendChoice } from './resend-ops';

const utc = (iso: string) => `${new Date(iso).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/**
 * A Sent email broadcast: "Resend to people who did not open". Prepares a Draft only; the person then reviews and
 * schedules it like any broadcast. The resend needs a different email or a new subject.
 */
export function Resend({ id, choices, existing, readyAt, waiting, canEdit }: {
  id: string; choices: ResendChoice[]; existing: { id: string; name: string; status: string } | null;
  /** When a resend may be prepared (24 hours after the last send); null when nobody received the broadcast. */
  readyAt: string | null; waiting: boolean; canEdit: boolean;
}) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [rule, setRule] = useState<'NotOpened' | 'NotClicked'>('NotOpened');
  const [emailId, setEmailId] = useState('');
  const [subject, setSubject] = useState('');
  const blocked = !canEdit || pending || waiting || readyAt === null;

  return (
    <Card className="mb-4 p-4">
      <h2 className="mb-1 text-[18px] text-ink">Resend to people who did not open</h2>
      {existing ? (
        <p className="text-[15px]">
          This broadcast already has its resend:{' '}
          <Link className="underline underline-offset-4" href={`/marketing/broadcasts/${existing.id}`}>{existing.name}</Link> ({existing.status.toLowerCase()}).
          Each broadcast gets one resend.
        </p>
      ) : (
        <>
          <p className="mb-3 text-[14px] text-ink-soft">
            Makes a new draft broadcast for the people this one reached who have not opened (or clicked) it. Opens by mail scanners and privacy
            proxies do not count. Anyone suppressed or unsubscribed since is left out, and every email still passes the usual sending checks.
            You review and schedule the draft yourself. Pick a different email, or give a new subject and this email is copied with it.
          </p>
          {readyAt === null && <p role="status" className="mb-3 text-[14px] text-ink-soft">Nobody received this broadcast, so there is nobody to resend it to.</p>}
          {readyAt !== null && waiting && (
            <p role="status" className="mb-3 text-[14px] font-semibold text-signal">People get a day to open it first. You can prepare a resend after {utc(readyAt)}.</p>
          )}
          <form className="grid gap-3 md:grid-cols-2" onSubmit={(e) => {
            e.preventDefault();
            start(async () => {
              const r = await act(prepareResendAction(id, { rule, emailId: emailId || undefined, subject: subject.trim() || undefined }), 'Resend draft prepared');
              if (r) router.push(`/marketing/broadcasts/${r.id}`);
            });
          }}>
            <fieldset disabled={blocked} className="contents">
              <fieldset className="md:col-span-2">
                <legend className="label">Send to people who</legend>
                <div className="flex flex-wrap gap-4 text-[15px]">
                  <label className="flex items-center gap-2">
                    <input type="radio" name="resend-rule" value="NotOpened" checked={rule === 'NotOpened'} onChange={() => setRule('NotOpened')} /> did not open it
                  </label>
                  <label className="flex items-center gap-2">
                    <input type="radio" name="resend-rule" value="NotClicked" checked={rule === 'NotClicked'} onChange={() => setRule('NotClicked')} /> did not click a link in it
                  </label>
                </div>
              </fieldset>
              <div>
                <label className="label" htmlFor="resend-email">Email to send</label>
                <select id="resend-email" className="field" value={emailId} onChange={(e) => setEmailId(e.target.value)}>
                  <option value="">This email, with a new subject</option>
                  {choices.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="resend-subject">New subject {emailId ? '(optional)' : '(needed)'}</label>
                <input id="resend-subject" className="field" maxLength={300} value={subject} onChange={(e) => setSubject(e.target.value)} />
              </div>
              <div className="md:col-span-2">
                <Button type="submit" variant="primary" disabled={blocked || (!emailId && !subject.trim())}>{pending ? 'Preparing…' : 'Prepare the resend draft'}</Button>
                {!canEdit && <span className="ml-2 text-[13px] text-ink-soft">Preparing a resend needs marketing edit access.</span>}
              </div>
            </fieldset>
          </form>
        </>
      )}
    </Card>
  );
}
