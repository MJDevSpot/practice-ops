'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, EmptyState, StatusBadge } from '@/components/ui';
import { stamp } from './mask';

type Res<T> = Promise<{ ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } }>;
type Row = Record<string, unknown>;
interface Lookup { phone: string; contactId: string | null; state: 'in' | 'out' | 'none'; events: Row[]; suppressions: Row[] }

const STATE_TEXT = { in: 'Agreed to texts', out: 'Opted out', none: 'No consent on record' } as const;
/** Only these can be lifted by a person. A STOP comes back only when the person texts START. */
const LIFTABLE = ['Manual', 'CarrierInvalid', 'Landline', 'CarrierBlocked'];

/** Look up a number or contact: consent history, live holds, and Lift for the holds a person may lift. */
export function ConsentLookup({ initialPhone, initialContactId, canLift, lookup, lift }: {
  initialPhone: string; initialContactId: string; canLift: boolean;
  lookup: (input: { phone?: string; contactId?: string }) => Res<Lookup>;
  lift: (input: { phone: string; reason: string; note: string }) => Res<unknown>;
}) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [phone, setPhone] = useState(initialPhone);
  const [contactId, setContactId] = useState(initialContactId);
  const [result, setResult] = useState<Lookup | null>(null);
  const [lifting, setLifting] = useState<string | null>(null);
  const [note, setNote] = useState('');

  const find = (input: { phone?: string; contactId?: string }) => start(async () => {
    const r = await act(lookup(input));
    if (r) { setResult(r); setLifting(null); }
  });
  useEffect(() => {
    if (initialPhone || initialContactId) find({ phone: initialPhone || undefined, contactId: initialContactId || undefined });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <Card className="mb-6 p-4">
        <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => { e.preventDefault(); find(contactId.trim() ? { contactId: contactId.trim() } : { phone }); }}>
          <div><label className="label" htmlFor="cl-phone">Phone number</label>
            <input id="cl-phone" className="field" value={phone} onChange={(e) => { setPhone(e.target.value); setContactId(''); }} placeholder="415 555 0123" /></div>
          <Button type="submit" variant="primary" disabled={pending || (!phone.trim() && !contactId.trim())}>Look up</Button>
          {contactId && <span className="text-[14px] text-ink-soft">Looking up the number on contact {contactId}.</span>}
        </form>
      </Card>

      {result && (
        <>
          <section aria-labelledby="cl-now" className="mb-8">
            <h2 id="cl-now" className="mb-3 text-[22px] text-ink">{result.phone}</h2>
            <Card className="p-4">
              <p className="text-[15px]">Consent: <strong>{STATE_TEXT[result.state]}</strong></p>
              {result.contactId && <p className="mt-1 text-[14px] text-ink-soft">Contact {result.contactId}</p>}
            </Card>
          </section>

          <section aria-labelledby="cl-supp" className="mb-8">
            <h2 id="cl-supp" className="mb-3 text-[22px] text-ink">Holds on this number</h2>
            <Card className="overflow-x-auto">
              {result.suppressions.length === 0 ? <EmptyState title="No holds">Texts can go to this number if the person has agreed.</EmptyState> : (
                <table className="w-full">
                  <thead><tr><th className="th">Reason</th><th className="th">Note</th><th className="th">Since</th><th className="th"><span className="sr-only">Actions</span></th></tr></thead>
                  <tbody>
                    {result.suppressions.map((s) => {
                      const reason = String(s.Reason);
                      return (
                        <tr key={String(s.Id)} className="row align-top">
                          <td className="td"><StatusBadge status={reason} />{s.ErrorCode ? <span className="num ml-2 text-[13px] text-ink-soft">{String(s.ErrorCode)}</span> : null}</td>
                          <td className="td whitespace-pre-wrap break-words text-[14px]">{String(s.Note ?? '')}</td>
                          <td className="td num text-[14px]">{stamp(String(s.CreatedDate ?? ''))}</td>
                          <td className="td text-right">
                            {reason === 'Stop' ? <span className="text-[13px] text-ink-soft">Only the person can lift this, by texting START.</span>
                              : canLift && LIFTABLE.includes(reason) ? (lifting === reason ? (
                                <form className="flex flex-wrap items-center justify-end gap-2" onSubmit={(e) => {
                                  e.preventDefault();
                                  start(async () => { if (await act(lift({ phone: result.phone, reason, note }), 'Hold lifted') !== null) { setNote(''); find({ phone: result.phone }); router.refresh(); } });
                                }}>
                                  <input className="field" aria-label="Why lift this hold" placeholder="Why is it safe to lift?" value={note} onChange={(e) => setNote(e.target.value)} />
                                  <Button type="submit" variant="decision" size="sm" disabled={pending || !note.trim()}>Confirm lift</Button>
                                  <Button type="button" variant="ghost" size="sm" onClick={() => setLifting(null)}>Cancel</Button>
                                </form>
                              ) : <Button size="sm" onClick={() => { setLifting(reason); setNote(''); }}>Lift</Button>) : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </Card>
          </section>

          <section aria-labelledby="cl-hist" className="mb-8">
            <h2 id="cl-hist" className="mb-3 text-[22px] text-ink">Consent history</h2>
            <Card className="overflow-x-auto">
              {result.events.length === 0 ? <EmptyState title="No history">Nothing has been recorded for this number.</EmptyState> : (
                <table className="w-full">
                  <thead><tr><th className="th">When</th><th className="th">Action</th><th className="th">Source</th><th className="th">Wording</th><th className="th">Evidence</th></tr></thead>
                  <tbody>
                    {result.events.map((e) => (
                      <tr key={String(e.Id)} className="row align-top">
                        <td className="td num whitespace-nowrap text-[14px]">{stamp(String(e.OccurredAt ?? ''))}</td>
                        <td className="td">{String(e.Action)}</td>
                        <td className="td">{String(e.Source)}</td>
                        <td className="td whitespace-pre-wrap break-words text-[14px]">{String(e.Wording ?? '')}</td>
                        <td className="td whitespace-pre-wrap break-words text-[14px]">{String(e.Evidence ?? '')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>
          </section>
        </>
      )}
    </>
  );
}
