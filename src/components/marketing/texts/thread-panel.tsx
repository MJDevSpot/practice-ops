'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, cx } from '@/components/ui';
import { countSegments } from '@/marketing/sms-segments';
import { maskPhone, stamp } from './mask';

type Res<T> = Promise<{ ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } }>;
export interface ThreadItemView { direction: 'in' | 'out'; at: string; body: string; status: string; id: string }
export interface InboundView { id: string; phone: string; contactId: string | null; status: string; possibleOptOut: boolean; ambiguous: boolean; assignedToId: string | null }
type SendRow = { Status?: string; BlockReason?: string; BlockDetail?: string };

/** One conversation: messages in and out (always plain text), a reply box, and the inbox actions. */
export function ThreadPanel({ inbound, items, me, canReply, reply, setStatus, link, recordStop }: {
  inbound: InboundView; items: ThreadItemView[]; me: string; canReply: boolean;
  reply: (id: string, body: string) => Res<SendRow>;
  setStatus: (ids: string[], input: { status?: 'Read' | 'Archived'; assignedToId?: string | null }) => Res<unknown>;
  link: (id: string, contactId: string) => Res<unknown>;
  recordStop: (input: { phone: string; note: string }) => Res<unknown>;
}) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [body, setBody] = useState('');
  const [outcome, setOutcome] = useState<string | null>(null);
  const [contact, setContact] = useState('');
  const [confirmStop, setConfirmStop] = useState(false);
  const count = countSegments(body);
  const done = (p: Res<unknown>, msg: string) => start(async () => { if (await act(p, msg) !== null) router.refresh(); });
  const send = () => start(async () => {
    setOutcome(null);
    const r = await act(reply(inbound.id, body));
    if (!r) return;
    setOutcome(r.Status === 'Blocked' ? `Not sent: ${r.BlockDetail || r.BlockReason || 'the reply was blocked.'}` : 'Reply queued. It goes out in a moment.');
    if (r.Status !== 'Blocked') setBody('');
    router.refresh();
  });
  const mine = inbound.assignedToId === me;
  return (
    <Card className="p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[19px] text-ink">{maskPhone(inbound.phone)}</h2>
        <div className="flex flex-wrap gap-2">
          {inbound.status === 'New' && <Button size="sm" disabled={pending} onClick={() => done(setStatus([inbound.id], { status: 'Read' }), 'Marked read')}>Mark read</Button>}
          {inbound.status !== 'Archived' && <Button size="sm" disabled={pending} onClick={() => done(setStatus([inbound.id], { status: 'Archived' }), 'Archived')}>Archive</Button>}
          <Button size="sm" disabled={pending} onClick={() => done(setStatus([inbound.id], { assignedToId: mine ? null : me }), mine ? 'Unassigned' : 'Assigned to you')}>{mine ? 'Unassign' : 'Assign to me'}</Button>
        </div>
      </div>

      {(inbound.possibleOptOut || inbound.ambiguous) && (
        <div className="mb-3 rounded-md bg-signal-wash p-3 text-[14px] text-ink">
          {inbound.ambiguous && <p>This number belongs to more than one contact. Link the text to the right one.</p>}
          {inbound.possibleOptOut && (
            <div className="mt-1">
              <p>This may be a request to stop texts. Recording a STOP holds the number so no more texts go to it.</p>
              {confirmStop ? (
                <span className="mt-2 inline-flex gap-2">
                  <Button size="sm" variant="danger" disabled={pending} onClick={() => done(recordStop({ phone: inbound.phone, note: `Recorded from the inbox, text ${inbound.id}` }), 'STOP recorded')}>Yes, record STOP</Button>
                  <Button size="sm" variant="ghost" onClick={() => setConfirmStop(false)}>Cancel</Button>
                </span>
              ) : <Button size="sm" variant="danger" className="mt-2" onClick={() => setConfirmStop(true)}>Record STOP</Button>}
            </div>
          )}
        </div>
      )}

      <ol className="mb-4 flex max-h-[420px] flex-col gap-2 overflow-y-auto" aria-label="Messages">
        {[...items].reverse().map((m) => (
          <li key={`${m.direction}${m.id}`} className={cx('max-w-[85%] rounded-xl px-3 py-2 text-[15px]', m.direction === 'in' ? 'self-start bg-ink/[0.06]' : 'self-end bg-navy text-white')}>
            <p className="whitespace-pre-wrap break-words">{m.body}</p>
            <p className={cx('num mt-1 text-[12px]', m.direction === 'in' ? 'text-ink-soft' : 'text-white/75')}>{stamp(m.at)}{m.direction === 'out' ? ` · ${m.status}` : ''}</p>
          </li>
        ))}
      </ol>

      {!inbound.contactId && (
        <form className="mb-4 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); const id = contact.trim().split('/').pop() ?? ''; if (id) done(link(inbound.id, id), 'Linked to the contact'); }}>
          <div className="min-w-0 flex-1"><label className="label" htmlFor="tp-contact">Link to contact (paste the contact address or id)</label>
            <input id="tp-contact" className="field w-full" value={contact} onChange={(e) => setContact(e.target.value)} /></div>
          <Button type="submit" disabled={pending || !contact.trim()}>Link to contact</Button>
        </form>
      )}

      {canReply ? (
        <form onSubmit={(e) => { e.preventDefault(); if (body.trim()) send(); }}>
          <label className="label" htmlFor="tp-reply">Reply</label>
          <textarea id="tp-reply" className="field w-full" rows={3} maxLength={1600} value={body} onChange={(e) => setBody(e.target.value)} />
          <p className="num mt-1 text-[13px] text-ink-soft">{count.chars} characters · {count.segments} {count.segments === 1 ? 'segment' : 'segments'} · {count.encoding === 'Gsm7' ? 'standard characters' : 'unicode characters'}</p>
          <p className="mt-1 text-[13px] text-ink-soft">You can reply for 24 hours after they last texted, or any time if they gave written consent to texts. Otherwise the reply is held and says why.</p>
          {outcome && <p role="status" className="mt-2 text-[14px] font-semibold text-ink">{outcome}</p>}
          <Button type="submit" variant="primary" className="mt-3" disabled={pending || !body.trim()}>Send reply</Button>
        </form>
      ) : <p className="text-[14px] text-ink-soft">You can read this conversation but not reply to it.</p>}
    </Card>
  );
}
