'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import { saveMailboxCapAction, saveSequenceSettingsAction } from './settings-actions';

export interface MailboxCap {
  id: string; emailAddress: string; ownedByMe: boolean; dailySendCap: number; timeZone: string; sentToday: number;
  limit: number; binding: 'mailbox' | 'sequence' | 'equal'; canChange: boolean;
}
export interface SettingsData {
  sequenceId: string; sendWindow: { days: number[]; startMinute: number; endMinute: number } | null; sequenceCap: number; paceMinutes: number;
  campaignId: string | null; reEnrol?: string; mailboxes: MailboxCap[];
}

const DAYS = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [7, 'Sun']] as const;
const DAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const toTime = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const toMinute = (t: string) => { const [h, m] = t.split(':').map(Number); return (h ?? 0) * 60 + (m ?? 0); };
const whole = (v: string) => (/^\d+$/.test(v.trim()) ? Number(v) : NaN);

/**
 * How a sales sequence sends: when (a window in each contact's time zone), how fast (pace between enrolments), how many
 * (the sequence's daily cap, alongside each mailbox's own daily cap, with the one that binds named), and its campaign.
 */
export function SettingsSection({ data, canEdit, campaigns }: { data: SettingsData; canEdit: boolean; campaigns: { id: string; name: string }[] }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const w = data.sendWindow;
  const [windowOn, setWindowOn] = useState(w != null);
  const [days, setDays] = useState<number[]>(w?.days ?? [1, 2, 3, 4, 5]);
  const [from, setFrom] = useState(toTime(w?.startMinute ?? 540));
  const [to, setTo] = useState(toTime(w?.endMinute ?? 1020));
  const [pace, setPace] = useState(String(data.paceMinutes));
  const [cap, setCap] = useState(String(data.sequenceCap));
  const [campaign, setCampaign] = useState(data.campaignId ?? '');
  const [reEnrol, setReEnrol] = useState<'Never' | 'AfterEnd'>(data.reEnrol === 'Never' ? 'Never' : 'AfterEnd');
  const [error, setError] = useState<string | null>(null);

  const toggleDay = (d: number) => setDays((xs) => (xs.includes(d) ? xs.filter((x) => x !== d) : [...xs, d].sort((a, b) => a - b)));
  const save = () => {
    const paceN = whole(pace), capN = whole(cap);
    if (windowOn && !days.length) return setError('Pick at least one day, or turn the send window off.');
    if (windowOn && from === to) return setError('The window starts and ends at the same time. Change one, or turn the window off.');
    if (!Number.isInteger(paceN) || paceN > 1440) return setError('Pace must be a whole number of minutes from 0 to 1440.');
    if (!Number.isInteger(capN) || capN < 1 || capN > 2000) return setError('The sequence cap must be a whole number from 1 to 2000.');
    setError(null);
    start(async () => {
      const r = await act(saveSequenceSettingsAction({
        sequenceId: data.sequenceId, sendWindow: windowOn ? { days, startMinute: toMinute(from), endMinute: toMinute(to) } : null,
        mailboxDailyCap: capN, paceMinutes: paceN, campaignId: campaign || null, reEnrol,
      }), 'Settings saved');
      if (r) router.refresh();
    });
  };

  return (
    <section aria-labelledby="settings-h" className="mb-8">
      <h2 id="settings-h" className="mb-3 text-[22px] text-ink">Sending settings</h2>
      <Card className="p-5">
        <form className="grid gap-5 md:grid-cols-2" onSubmit={(e) => { e.preventDefault(); save(); }} noValidate>
          <fieldset className="grid content-start gap-3" disabled={!canEdit}>
            <legend className="mb-1 text-[15px] font-semibold text-ink">Send window</legend>
            <label className="flex items-start gap-2 text-[15px] text-ink">
              <input type="checkbox" className="mt-1" checked={windowOn} onChange={(e) => setWindowOn(e.target.checked)} />
              <span>Only send at certain times, in each contact&apos;s time zone</span>
            </label>
            {windowOn ? (
              <>
                <fieldset>
                  <legend className="label">Days</legend>
                  <div className="flex flex-wrap gap-2">
                    {DAYS.map(([d, short]) => (
                      <label key={d} className="flex min-h-[44px] items-center gap-1.5 rounded border border-rule px-2.5 text-[15px] text-ink focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ink">
                        <input type="checkbox" checked={days.includes(d)} onChange={() => toggleDay(d)} aria-label={DAY_NAMES[d]} />
                        <span aria-hidden="true">{short}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="label" htmlFor="win-from">From</label>
                    <input id="win-from" type="time" className="field" value={from} onChange={(e) => setFrom(e.target.value)} required />
                  </div>
                  <div>
                    <label className="label" htmlFor="win-to">Until</label>
                    <input id="win-to" type="time" className="field" value={to} onChange={(e) => setTo(e.target.value)} required />
                  </div>
                </div>
                <p className="text-[14px] text-ink-soft">A step due outside the window waits for the next opening.</p>
              </>
            ) : <p className="text-[14px] text-ink-soft">Steps send whenever they are due.</p>}
          </fieldset>

          <fieldset className="grid content-start gap-3.5" disabled={!canEdit}>
            <legend className="mb-1 text-[15px] font-semibold text-ink">Pace and volume</legend>
            <div>
              <label className="label" htmlFor="set-pace">Minutes between first emails</label>
              <input id="set-pace" className="field" inputMode="numeric" value={pace} onChange={(e) => setPace(e.target.value)} aria-describedby="set-pace-help" />
              <p id="set-pace-help" className="mt-1 text-[14px] text-ink-soft">When you enrol several people at once, their first emails are spaced out by this much.</p>
            </div>
            <div>
              <label className="label" htmlFor="set-cap">This sequence&apos;s cap (emails in 24 hours)</label>
              <input id="set-cap" className="field" inputMode="numeric" value={cap} onChange={(e) => setCap(e.target.value)} aria-describedby="set-cap-help" />
              <p id="set-cap-help" className="mt-1 text-[14px] text-ink-soft">It never lifts a mailbox&apos;s own daily cap below: the lower of the two applies.</p>
            </div>
            <div>
              <label className="label" htmlFor="set-campaign">Campaign</label>
              <select id="set-campaign" className="field" value={campaign} onChange={(e) => setCampaign(e.target.value)}>
                <option value="">No campaign</option>
                {campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
            <fieldset>
              <legend className="label">Enrolling someone again</legend>
              <div className="flex flex-wrap gap-2">
                {([['AfterEnd', 'After it ends'], ['Never', 'Never']] as const).map(([v, label]) => (
                  <label key={v} className="flex min-h-[44px] items-center gap-1.5 rounded border border-rule px-2.5 text-[15px] text-ink focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ink">
                    <input type="radio" name="re-enrol" value={v} checked={reEnrol === v} onChange={() => setReEnrol(v)} />
                    <span>{label}</span>
                  </label>
                ))}
              </div>
              <p className="mt-1 text-[14px] text-ink-soft">{reEnrol === 'Never' ? 'A contact who finished or left this sequence cannot be enrolled in it again.' : 'A contact who finished or left this sequence may be enrolled again.'}</p>
            </fieldset>
          </fieldset>

          {error && <p role="alert" className="text-[15px] text-signal md:col-span-2">{error}</p>}
          {canEdit && <div className="flex justify-end md:col-span-2"><Button variant="primary" disabled={pending}>{pending ? 'Saving…' : 'Save settings'}</Button></div>}
        </form>
      </Card>

      <h3 className="mb-2 mt-6 text-[17px] font-semibold text-ink">Daily caps by mailbox</h3>
      {data.mailboxes.length === 0 ? (
        <Card className="p-5 text-[15px] text-ink-soft">
          You have no connected mailbox, so this sequence cannot send from you yet. <Link href="/settings" className="underline underline-offset-4">Connect one in Settings</Link>.
        </Card>
      ) : (
        <ul className="grid gap-3">
          {data.mailboxes.map((m) => <MailboxCapRow key={m.id} m={m} sequenceCap={data.sequenceCap} />)}
        </ul>
      )}
    </section>
  );
}

function MailboxCapRow({ m, sequenceCap }: { m: MailboxCap; sequenceCap: number }) {
  const act = useAct();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [value, setValue] = useState(String(m.dailySendCap));
  const [error, setError] = useState<string | null>(null);
  const inputId = `mbx-cap-${m.id}`;
  const binds = m.binding === 'mailbox' ? `The mailbox cap binds: at most ${m.limit} today from this sequence.`
    : m.binding === 'sequence' ? `This sequence's cap binds: at most ${m.limit} in 24 hours.`
      : `Both caps are ${m.limit}.`;
  const save = () => {
    const n = whole(value);
    if (!Number.isInteger(n) || n < 1 || n > 2000) return setError('The mailbox cap must be a whole number from 1 to 2000.');
    setError(null);
    start(async () => {
      const r = await act(saveMailboxCapAction({ mailboxConnectionId: m.id, dailySendCap: n }), 'Mailbox cap saved');
      if (r) router.refresh();
    });
  };
  return (
    <li>
      <Card className="grid gap-3 p-4 md:grid-cols-[1fr_auto] md:items-end">
        <div className="min-w-0">
          <p className="break-words text-[15px] font-semibold text-ink">{m.emailAddress}{m.ownedByMe ? '' : ' (another user\'s)'}</p>
          <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-[14px] text-ink-soft">
            <dt>Mailbox cap</dt><dd className="num">{m.dailySendCap} a day, across all its sequences ({m.timeZone})</dd>
            <dt>Sequence cap</dt><dd className="num">{sequenceCap} in 24 hours</dd>
            <dt>Sent today</dt><dd className="num">{m.sentToday}</dd>
          </dl>
          <p className="mt-1.5 text-[14px] font-medium text-ink">{binds}</p>
        </div>
        {m.canChange ? (
          <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); save(); }} noValidate>
            <div>
              <label className="label" htmlFor={inputId}>Mailbox cap per day</label>
              <input id={inputId} className="field w-28" inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value)}
                aria-invalid={error ? true : undefined} aria-describedby={error ? `${inputId}-err` : undefined} />
            </div>
            <Button disabled={pending || value === String(m.dailySendCap)}>{pending ? 'Saving…' : 'Save cap'}</Button>
            {error && <p id={`${inputId}-err`} role="alert" className="w-full text-[14px] text-signal">{error}</p>}
          </form>
        ) : <p className="text-[14px] text-ink-soft">Only the mailbox owner or someone who configures marketing can change this.</p>}
      </Card>
    </li>
  );
}
