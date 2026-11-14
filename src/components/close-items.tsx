'use client';

import { CircleCheck, CircleDot, CircleSlash, Lock, MessageCircleQuestion, ShieldAlert } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { answerCloseItemAction, closePeriodAction, reopenPeriodAction, runCloseChecksAction, waiveCloseItemAction } from '@/app/actions';
import { useAct } from './shell';
import { Button, cx } from './ui';

export interface CloseItemView {
  Id: string; Name: string; Kind: string; Severity: string; Status: string; AssigneeId: string | null; AssigneeName: string | null;
  Detail: string | null; Options: { choices?: string[]; noteRequired?: boolean } | null; FixHref: string | null;
  Answer: string | null; AnswerNote: string | null; AnsweredByName: string | null; Period?: string;
}

const ICON = { Open: CircleDot, Passed: CircleCheck, Answered: CircleCheck, Waived: CircleSlash } as const;

/** One checklist item. A question shows its answers as buttons; answering is the person's own act, so those are Gold. */
export function CloseItem({ item, userId, canManage, showPeriod }: { item: CloseItemView; userId: string; canManage: boolean; showPeriod?: string }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [note, setNote] = useState('');
  const [waiving, setWaiving] = useState(false);
  const open = item.Status === 'Open';
  const mine = item.AssigneeId === userId;
  const canAnswer = open && item.Kind !== 'Check' && (mine || canManage);
  const Icon = open ? (item.Kind === 'Check' ? ShieldAlert : MessageCircleQuestion) : ICON[item.Status as keyof typeof ICON] ?? CircleDot;
  const done = (p: Promise<unknown>) => start(async () => { await p; router.refresh(); });
  const needsNote = !!item.Options?.noteRequired;

  return (
    <li className="flex gap-3 px-5 py-4">
      <Icon className={cx('mt-0.5 size-5 shrink-0', open ? (item.Severity === 'Blocker' ? 'text-signal' : 'text-ink') : 'text-ink-soft')} aria-hidden />
      <div className="min-w-0 flex-1">
        <div className={cx('text-[15px] font-semibold', !open && 'text-ink-soft')}>
          {showPeriod && <span className="mr-2 rounded bg-cloud-deep px-1.5 py-0.5 text-[12px] font-semibold text-ink-soft">{showPeriod}</span>}
          {item.Name}
        </div>
        {open && item.Detail && <p className="mt-1 text-[14px] text-ink-soft">{item.Detail}</p>}
        {item.Status === 'Passed' && <p className="mt-1 text-[14px] text-ink-soft">Resolved: this no longer applies.</p>}
        {!open && item.Status !== 'Passed' && (
          <p className="mt-1 text-[14px] text-ink-soft">
            {item.Status === 'Waived' ? 'Waived' : `“${item.Answer}”`}{item.AnsweredByName ? ` by ${item.AnsweredByName}` : ''}{item.AnswerNote ? `: ${item.AnswerNote}` : ''}
          </p>
        )}
        {open && (
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            {canAnswer && (needsNote || waiving) && (
              <input className="field h-8 max-w-sm text-[14px]" value={note} onChange={(e) => setNote(e.target.value)} aria-label={waiving ? 'Reason for waiving' : 'Explanation'}
                placeholder={waiving ? 'Why this does not need to hold up the close' : 'Why this is expected'} />
            )}
            {canAnswer && !waiving && (item.Options?.choices ?? []).map((c) => (
              <Button key={c} size="sm" variant="decision" disabled={pending || (needsNote && !note.trim())}
                onClick={() => done(act(answerCloseItemAction({ id: item.Id, answer: c, note: note || undefined }), 'Answer recorded'))}>{c}</Button>
            ))}
            {item.FixHref && !waiving && <Link href={item.FixHref} className="text-[14px] font-semibold text-ink underline decoration-rule decoration-2 underline-offset-4 hover:decoration-ink">{item.Kind === 'Check' ? 'Go fix it' : 'Open it'}</Link>}
            {canManage && !waiving && <button className="text-[13px] text-ink-soft underline underline-offset-4 hover:text-ink" onClick={() => setWaiving(true)}>Waive</button>}
            {waiving && (
              <>
                <Button size="sm" variant="decision" disabled={pending || !note.trim()} onClick={() => done(act(waiveCloseItemAction({ id: item.Id, reason: note }), 'Item waived'))}>Confirm waiver</Button>
                <Button size="sm" variant="ghost" onClick={() => { setWaiving(false); setNote(''); }}>Cancel</Button>
              </>
            )}
            {!mine && item.AssigneeName && <span className="text-[13px] text-ink-soft">Waiting on {item.AssigneeName}</span>}
          </div>
        )}
      </div>
    </li>
  );
}

export function RunChecksButton({ period }: { period: string }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  return <Button size="sm" disabled={pending} onClick={() => start(async () => { await act(runCloseChecksAction(period), 'Checks re-run'); router.refresh(); })}>{pending ? 'Checking…' : 'Run checks again'}</Button>;
}

/** Closing is the one decision in the close that only a person makes. Two steps: see what it does, then confirm. */
export function ClosePeriodPanel({ period, label, ready, summary }: { period: string; label: string; ready: boolean; summary: { locks: string; revenue: string | null; cost: string | null; margin: string | null } | null }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [confirming, setConfirming] = useState(false);
  if (!ready || !summary) return <p className="px-5 py-4 text-[14px] text-ink-soft">The Close button appears here once every item above is resolved.</p>;
  return (
    <div className="px-5 py-4">
      {!confirming ? (
        <Button variant="decision" onClick={() => setConfirming(true)}><Lock className="size-4" aria-hidden />Close {label}</Button>
      ) : (
        <div className="rounded-lg bg-gold-wash p-4">
          <div className="text-[15px] font-semibold">Close {label}?</div>
          <p className="mt-1 text-[14px] text-ink-soft">
            This locks {summary.locks} and the month’s revenue, and stores a snapshot
            {summary.revenue ? <> of <span className="num font-semibold text-ink">{summary.revenue}</span> revenue{summary.cost ? <>, <span className="num font-semibold text-ink">{summary.cost}</span> cost</> : null}{summary.margin ? <> and <span className="num font-semibold text-ink">{summary.margin}</span> margin</> : null}</> : null}.
            Later corrections go in as prior-period adjustments, or the month is reopened with a reason.
          </p>
          <div className="mt-3 flex gap-2">
            <Button variant="decision" disabled={pending} onClick={() => start(async () => { await act(closePeriodAction(period), `${label} is closed`); setConfirming(false); router.refresh(); })}>{pending ? 'Closing…' : 'Yes, close it'}</Button>
            <Button variant="ghost" onClick={() => setConfirming(false)}>Not yet</Button>
          </div>
        </div>
      )}
    </div>
  );
}

export function ReopenPeriodPanel({ period, label }: { period: string; label: string }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [reason, setReason] = useState<string | null>(null);
  if (reason === null) return <Button size="sm" variant="danger" onClick={() => setReason('')}>Reopen {label}</Button>;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <input className="field h-8 w-72 text-[14px]" autoFocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What has to be corrected" aria-label="Reason for reopening" />
      <Button size="sm" variant="decision" disabled={pending || reason.trim().length < 5} onClick={() => start(async () => { await act(reopenPeriodAction({ period, reason }), `${label} is reopened`); setReason(null); router.refresh(); })}>Confirm reopen</Button>
      <Button size="sm" variant="ghost" onClick={() => setReason(null)}>Cancel</Button>
    </div>
  );
}
