'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import {
  cancelAction, confirmScheduleAction, exemptCapAction, pauseAction, resumeAction, reviewAction, saveSetupAction,
} from '../actions';
import { ConfirmDialog } from '../confirm-dialog';
import type { Review } from '../ops';
import type { AbChoice } from './ab-ops';
import { AbTest, type AbForm } from './ab-test';

interface Setup { scheduledAt: string | null; recipientTimeZone: boolean; throttlePerHour: number; includeUnengaged: boolean; ab: AbForm | null }
interface Props { id: string; status: string; /** A Text broadcast hides the email-only options. */ text?: boolean; capExempt: boolean; abChoices?: AbChoice[]; setup: Setup; can: { edit: boolean; send: boolean; exempt: boolean } }
type Dialog = null | 'review' | 'exempt' | 'pause' | 'resume' | 'cancel';

/** The input wants local wall-clock time; the broadcast stores UTC. */
function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Draft setup, the two-step approval, the cap exemption and pause, resume and cancel. Buttons the person cannot use are disabled with a reason. */
export function BroadcastControls({ id, status, text = false, capExempt, abChoices = [], setup, can }: Props) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [reason, setReason] = useState('');
  const [at, setAt] = useState(toLocalInput(setup.scheduledAt));
  const [zone, setZone] = useState(setup.recipientTimeZone);
  const [throttle, setThrottle] = useState(String(setup.throttlePerHour || ''));
  const [unengaged, setUnengaged] = useState(setup.includeUnengaged);
  const editable = status === 'Draft' || status === 'Paused';
  const closed = (s: string) => s === 'Sent' || s === 'Cancelled';
  const close = () => { setDialog(null); setReason(''); };
  const done = () => { close(); router.refresh(); };

  const save = () => start(async () => {
    const r = await act(saveSetupAction(id, {
      scheduledAt: at ? new Date(at).toISOString() : undefined, recipientTimeZone: zone,
      ...(text ? {} : { throttlePerHour: Number(throttle) || 0, includeUnengaged: unengaged }),
    }), 'Setup saved');
    if (r) { setReview(null); router.refresh(); }
  });
  const openReview = () => start(async () => {
    const r = await act(reviewAction(id));
    if (r) { setReview(r); setDialog('review'); }
  });
  const run = (p: Parameters<typeof act<unknown>>[0], msg: string) => start(async () => {
    const r = await act(p, msg);
    if (r !== null) done();
  });

  return (
    <>
      {editable && (
        <Card className="mb-4 p-4">
          <h2 className="mb-3 text-[18px] text-ink">Setup</h2>
          {!can.edit && <p className="mb-3 text-[14px] text-ink-soft">You can look at the setup but not change it. Changing it needs marketing edit access.</p>}
          <fieldset disabled={!can.edit || pending} className="grid gap-3 md:grid-cols-2">
            <div>
              <label className="label" htmlFor="bc-at">Send at (your local time)</label>
              <input id="bc-at" type="datetime-local" className="field num" value={at} onChange={(e) => setAt(e.target.value)} />
            </div>
            {!text && <div>
              <label className="label" htmlFor="bc-throttle">Throttle, emails per hour (blank for none)</label>
              <input id="bc-throttle" type="number" min={0} className="field num" value={throttle} onChange={(e) => setThrottle(e.target.value)} />
            </div>}
            <label className="flex items-center gap-2 text-[15px]"><input type="checkbox" checked={zone} onChange={(e) => setZone(e.target.checked)} /> Send at the same local time in each recipient&apos;s time zone</label>
            {!text && <label className="flex items-center gap-2 text-[15px]"><input type="checkbox" checked={unengaged} onChange={(e) => setUnengaged(e.target.checked)} /> Include contacts who have not engaged recently</label>}
            {text && <p className="text-[13px] text-ink-soft md:col-span-2">Texts are held outside quiet hours in each person&apos;s time zone, and each person gets at most the number of marketing texts set in the text settings.</p>}
            <div className="md:col-span-2"><Button type="button" variant="primary" onClick={save} disabled={!can.edit || pending}>{pending ? 'Saving…' : 'Save setup'}</Button></div>
          </fieldset>
          {!text && <div className="mt-4"><AbTest id={id} initial={setup.ab} choices={abChoices} canEdit={can.edit} /></div>}
        </Card>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {status === 'Draft' && <Button variant="primary" onClick={openReview} disabled={pending}>Review</Button>}
        {status === 'Draft' && <span className="text-[13px] text-ink-soft">Review shows who would be reached. Nothing is scheduled until you confirm.</span>}
        {!closed(status) && !text && <Button onClick={() => setDialog('exempt')} disabled={!can.exempt || capExempt} title={can.exempt ? undefined : 'Needs the cap exemption permission'}>{capExempt ? 'Exempt from cap' : 'Exempt from frequency cap'}</Button>}
        {!closed(status) && status !== 'Paused' && <Button onClick={() => setDialog('pause')} disabled={!can.edit}>Pause</Button>}
        {status === 'Paused' && <Button variant="decision" onClick={() => setDialog('resume')} disabled={!can.send} title={can.send ? undefined : 'Needs marketing send access'}>Resume</Button>}
        {!closed(status) && <Button variant="danger" onClick={() => setDialog('cancel')} disabled={!can.edit}>Cancel broadcast</Button>}
      </div>

      {dialog === 'review' && review && (
        <ConfirmDialog title="Confirm and schedule" confirmLabel="Confirm and schedule" pending={pending} disabled={!can.send} onCancel={close}
          onConfirm={() => run(confirmScheduleAction(id), 'Broadcast scheduled')}>
          <div className="rounded-md bg-gold-wash p-3 ring-1 ring-inset ring-ink/15">
            <div className="num font-display text-[30px] font-extrabold leading-none text-ink">{review.defaultConsentOnly}</div>
            <div className="mt-1 text-[14px] font-semibold text-ink">recipients have only default consent (no recorded opt-in)</div>
          </div>
          <p><span className="num font-semibold">{review.audience}</span> contacts are in the audience.</p>
          <dl className="grid grid-cols-2 gap-2 text-[14px]">
            <div><dt className="label">Left out by lists</dt><dd className="num font-semibold">{review.excluded.lists}</dd></div>
            <div><dt className="label">Then left out by segments</dt><dd className="num font-semibold">{review.excluded.segments}</dd></div>
          </dl>
          <p className="text-ink-soft">{review.summary}</p>
          {review.skips.length > 0 && (
            <div>
              <div className="label">Expected to be skipped</div>
              <ul className="space-y-1 text-[14px]">{review.skips.map((s) => <li key={s.reason}><span className="num font-semibold">{s.count}</span> · {s.sentence}</li>)}</ul>
            </div>
          )}
          {!can.send && <p className="text-[14px] font-semibold text-signal">Scheduling needs marketing send access. You can review but not confirm.</p>}
        </ConfirmDialog>
      )}

      {dialog === 'exempt' && (
        <ConfirmDialog title="Exempt from the frequency cap" confirmLabel="Exempt this broadcast" pending={pending} disabled={!reason.trim()} onCancel={close}
          onConfirm={() => run(exemptCapAction(id, reason), 'Exempted from the frequency cap')}>
          <p>Contacts who already reached the cap will receive this email anyway. The reason is kept in the audit log.</p>
          <label className="label" htmlFor="cap-reason">Reason (required)</label>
          <textarea id="cap-reason" className="field h-24 py-2" value={reason} onChange={(e) => setReason(e.target.value)} />
        </ConfirmDialog>
      )}

      {dialog === 'pause' && (
        <ConfirmDialog title="Pause this broadcast" confirmLabel="Pause" tone="primary" pending={pending} onCancel={close}
          onConfirm={() => run(pauseAction(id, reason), 'Broadcast paused')}>
          <p>Emails not yet sent wait until someone resumes it.</p>
          <label className="label" htmlFor="pause-reason">Reason (optional)</label>
          <input id="pause-reason" className="field" value={reason} onChange={(e) => setReason(e.target.value)} />
        </ConfirmDialog>
      )}

      {dialog === 'resume' && (
        <ConfirmDialog title="Resume this broadcast" confirmLabel="Resume sending" pending={pending} onCancel={close}
          onConfirm={() => run(resumeAction(id), 'Broadcast resumed')}>
          <p>Emails that were waiting go back into the queue and sending continues.</p>
        </ConfirmDialog>
      )}

      {dialog === 'cancel' && (
        <ConfirmDialog title="Cancel this broadcast" confirmLabel="Cancel broadcast" tone="danger" pending={pending} onCancel={close}
          onConfirm={() => run(cancelAction(id), 'Broadcast cancelled')}>
          <p>Emails not yet sent are cancelled and cannot be restarted. Emails already handed to the provider are not recalled.</p>
        </ConfirmDialog>
      )}
    </>
  );
}
