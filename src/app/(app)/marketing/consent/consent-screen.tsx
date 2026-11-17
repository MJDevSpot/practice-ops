'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, EmptyState, StatusBadge } from '@/components/ui';
import { ConfirmDialog } from '../broadcasts/confirm-dialog';
import type { EmailConsentLookup } from './ops';

type Res<T> = Promise<{ ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } }>;
type Row = Record<string, unknown>;

const STATE_TEXT = { in: 'Agreed', out: 'Opted out', default: 'No choice recorded (the default applies)' } as const;
const REASON_TEXT: Record<string, string> = {
  HardBounce: 'The address does not exist (hard bounce)', RepeatedSoftBounce: 'Repeated soft bounces', Complaint: 'Marked an email as spam',
  Manual: 'Suppressed by a person', Invalid: 'Not a valid address',
};
const stamp = (v: unknown) => (v ? `${String(v).slice(0, 16).replace('T', ' ')} UTC` : '');
const text = (v: unknown) => (v == null ? '' : String(v));

/**
 * Search an address; its consent history, consent per topic and suppressions. Add a manual suppression, or lift the live
 * one as a confirmed decision with a reason. Everything shown that people typed is plain text.
 */
export function ConsentScreen({ can, lookup, add, lift }: {
  can: { suppress: boolean; lift: boolean };
  lookup: (address: string) => Res<EmailConsentLookup>;
  add: (input: { address: string; note: string }) => Res<unknown>;
  lift: (input: { address: string; reason: string; confirmed: boolean }) => Res<unknown>;
}) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [address, setAddress] = useState('');
  const [result, setResult] = useState<EmailConsentLookup | null>(null);
  const [dialog, setDialog] = useState<null | 'add' | 'lift'>(null);
  const [note, setNote] = useState('');

  const find = (a: string) => start(async () => {
    const r = await act(lookup(a));
    if (r) setResult(r);
  });
  const close = () => { setDialog(null); setNote(''); };
  const after = (p: Res<unknown>, msg: string) => start(async () => {
    if (await act(p, msg) !== null && result) { close(); const r = await act(lookup(result.address)); if (r) setResult(r); }
  });

  return (
    <>
      <Card className="mb-6 p-4">
        <form role="search" className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); find(address); }}>
          <div className="min-w-0 flex-1 sm:flex-none">
            <label className="label" htmlFor="ec-address">Email address</label>
            <input id="ec-address" type="email" inputMode="email" autoComplete="off" maxLength={254} className="field w-full sm:w-80" value={address}
              onChange={(e) => setAddress(e.target.value)} placeholder="name@example.com" />
          </div>
          <Button type="submit" variant="primary" disabled={pending || !address.trim()}>{pending && !dialog ? 'Looking up…' : 'Look up'}</Button>
        </form>
      </Card>

      {!result && <EmptyState title="Look up an address">Type an email address to see its consent and any suppression.</EmptyState>}

      {result && (
        <>
          <section aria-labelledby="ec-now" className="mb-8">
            <h2 id="ec-now" className="mb-3 break-all text-[22px] text-ink">{result.address}</h2>
            <Card className="p-4">
              <p className="text-[15px]">All marketing email: <strong>{STATE_TEXT[result.state.all]}</strong></p>
              {result.state.types.length > 0 && (
                <ul className="mt-2 space-y-1 text-[14px]">
                  {result.state.types.map((t) => <li key={t.id}>{t.label}: {STATE_TEXT[t.state]}</li>)}
                </ul>
              )}
              <p className="mt-2 text-[14px] text-ink-soft">{result.contact ? `Contact: ${result.contact.name}` : 'No contact has this address.'}</p>
            </Card>
          </section>

          <section aria-labelledby="ec-supp" className="mb-8">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <h2 id="ec-supp" className="text-[22px] text-ink">Suppression</h2>
              {!result.live && (
                <Button onClick={() => setDialog('add')} disabled={!can.suppress || pending} title={can.suppress ? undefined : 'Needs the manage consent permission'}>Suppress this address</Button>
              )}
            </div>
            <Card className="p-4">
              {result.live ? (
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="text-[15px]"><StatusBadge status="Suppressed" /> <strong className="ml-1">{REASON_TEXT[text(result.live.Reason)] ?? text(result.live.Reason)}</strong></p>
                    <p className="mt-1 text-[14px] text-ink-soft">Since {stamp(result.live.CreatedDate)}. No marketing or sequence email goes to this address.</p>
                    {result.live.Note ? <p className="mt-1 whitespace-pre-wrap break-words text-[14px]">Note: {text(result.live.Note)}</p> : null}
                  </div>
                  {can.lift
                    ? <Button variant="decision" onClick={() => setDialog('lift')} disabled={pending}>Lift suppression</Button>
                    : <span className="text-[13px] text-ink-soft">Lifting needs the manage consent and lift suppression permissions.</span>}
                </div>
              ) : <p className="text-[15px]">Not suppressed. Email can go to this address if its consent allows.</p>}
            </Card>
            {result.suppressions.some((s) => s.LiftedAt) && (
              <Card className="mt-3 overflow-x-auto">
                <table className="w-full">
                  <caption className="sr-only">Earlier suppressions, lifted</caption>
                  <thead><tr><th className="th">Reason</th><th className="th">Since</th><th className="th">Lifted</th><th className="th">Note</th></tr></thead>
                  <tbody>
                    {result.suppressions.filter((s) => s.LiftedAt).map((s: Row) => (
                      <tr key={text(s.Id)} className="row align-top">
                        <td className="td">{REASON_TEXT[text(s.Reason)] ?? text(s.Reason)}</td>
                        <td className="td num whitespace-nowrap text-[14px]">{stamp(s.CreatedDate)}</td>
                        <td className="td num whitespace-nowrap text-[14px]">{stamp(s.LiftedAt)}</td>
                        <td className="td whitespace-pre-wrap break-words text-[14px]">{text(s.Note)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
            )}
          </section>

          <section aria-labelledby="ec-hist" className="mb-8">
            <h2 id="ec-hist" className="mb-3 text-[22px] text-ink">Consent history</h2>
            <Card className="overflow-x-auto">
              {result.events.length === 0 ? <EmptyState title="No history">Nothing has been recorded for this address.</EmptyState> : (
                <table className="w-full">
                  <thead><tr><th className="th">When</th><th className="th">Action</th><th className="th">Topic</th><th className="th">Source</th><th className="th">Wording</th></tr></thead>
                  <tbody>
                    {result.events.map((e) => (
                      <tr key={text(e.Id)} className="row align-top">
                        <td className="td num whitespace-nowrap text-[14px]">{stamp(e.OccurredAt)}</td>
                        <td className="td">{text(e.Action)}</td>
                        <td className="td text-[14px]">{e.SubscriptionTypeId ? (result.state.types.find((t) => t.id === e.SubscriptionTypeId)?.label ?? 'A topic') : 'All marketing'}</td>
                        <td className="td">{text(e.Source)}</td>
                        <td className="td whitespace-pre-wrap break-words text-[14px]">{text(e.Wording)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>
          </section>
        </>
      )}

      {dialog === 'add' && result && (
        <ConfirmDialog title="Suppress this address" confirmLabel="Suppress" tone="primary" pending={pending} onCancel={close}
          onConfirm={() => after(add({ address: result.address, note }), 'Address suppressed')}>
          <p>No marketing or sequence email will go to <span className="break-all font-semibold">{result.address}</span> until a person lifts this.</p>
          <label className="label" htmlFor="ec-add-note">Note (optional)</label>
          <input id="ec-add-note" className="field" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
        </ConfirmDialog>
      )}

      {dialog === 'lift' && result?.live && (
        <ConfirmDialog title="Lift this suppression" confirmLabel="Confirm lift" pending={pending} disabled={!note.trim()} onCancel={close}
          onConfirm={() => after(lift({ address: result.address, reason: note, confirmed: true }), 'Suppression lifted')}>
          <p>Email can go to <span className="break-all font-semibold">{result.address}</span> again, as its consent allows. This is your decision and is kept in the audit log with your reason.</p>
          {['Complaint', 'HardBounce'].includes(text(result.live.Reason)) && (
            <p className="font-semibold text-signal">This address {result.live.Reason === 'Complaint' ? 'marked an email as spam' : 'bounced as not existing'}. Lifting it is rarely right.</p>
          )}
          <label className="label" htmlFor="ec-lift-reason">Why is it safe to email this address again? (required)</label>
          <textarea id="ec-lift-reason" className="field h-24 py-2" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} />
        </ConfirmDialog>
      )}
    </>
  );
}
