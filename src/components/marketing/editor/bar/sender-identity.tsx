'use client';

import { useEffect, useId, useState } from 'react';
import { saveEmailSenderAction, senderIdentityAction, type SenderDomainOption, type SenderIdentity } from './sender-actions';

type Status = { state: 'loading' | 'idle' | 'saving' | 'saved' | 'error'; message?: string };

/**
 * Phase 8 (#39): the email's sending domain and from address (verified domains and their allowed senders only) and the
 * "Send as the contact's owner" switch. Each change saves at once. The send itself always uses a verified address: an
 * owner without an allowed sender on the domain gets this email's own sender.
 */
export function SenderIdentityFields({ emailId, canEdit }: { emailId: string; canEdit: boolean }) {
  const uid = useId();
  const [options, setOptions] = useState<SenderDomainOption[]>([]);
  const [v, setV] = useState<SenderIdentity>({ sendingDomainId: null, fromLocalPart: null, sendAsOwner: false });
  const [status, setStatus] = useState<Status>({ state: 'loading' });

  useEffect(() => {
    let live = true;
    void senderIdentityAction(emailId).then((r) => {
      if (!live) return;
      if (r.ok) { setOptions(r.data.options); setV(r.data.current); setStatus({ state: 'idle' }); }
      else setStatus({ state: 'error', message: `${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}` });
    });
    return () => { live = false; };
  }, [emailId]);

  const fallback = options.find((o) => o.isDefault) ?? options[0];
  const domain = options.find((o) => o.id === v.sendingDomainId) ?? null;
  const shown = domain ?? fallback;
  const unknownDomain = v.sendingDomainId !== null && !domain;

  async function save(patch: { sendingDomainId?: string | null; fromLocalPart?: string | null; sendAsOwner?: boolean }) {
    const prev = v;
    setV({ ...v, ...patch, ...(patch.sendingDomainId !== undefined && patch.fromLocalPart === undefined ? { fromLocalPart: null } : {}) });
    setStatus({ state: 'saving' });
    const r = await saveEmailSenderAction(emailId, patch);
    if (r.ok) { setV(r.data); setStatus({ state: 'saved' }); return; }
    setV(prev);
    setStatus({ state: 'error', message: `${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}` });
  }

  const disabled = !canEdit || status.state === 'loading' || options.length === 0;
  return (
    <div className="grid min-w-0 gap-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="min-w-0">
          <label className="label" htmlFor={`${uid}-dom`}>Sending domain</label>
          <select id={`${uid}-dom`} className="field" value={v.sendingDomainId ?? ''} disabled={disabled}
            onChange={(e) => void save({ sendingDomainId: e.target.value || null })}>
            <option value="">{fallback ? `Default (${fallback.name})` : 'Default'}</option>
            {unknownDomain && <option value={v.sendingDomainId!}>A domain that can no longer send</option>}
            {options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
          {status.state !== 'loading' && options.length === 0 && (
            <p className="mt-1 text-[13px] text-ink-soft">No verified sending domain yet. Add and verify one in marketing settings.</p>
          )}
        </div>
        <div className="min-w-0">
          <label className="label" htmlFor={`${uid}-addr`}>From address</label>
          <select id={`${uid}-addr`} className="field" value={v.fromLocalPart ?? ''} disabled={disabled || !shown}
            onChange={(e) => void save({ sendingDomainId: v.sendingDomainId, fromLocalPart: e.target.value || null })}>
            <option value="">{shown ? `${shown.senders[0]?.localPart ?? 'hello'}@${shown.name} (the domain's from address)` : 'The domain\'s from address'}</option>
            {(shown?.senders ?? []).slice(1).map((s) => (
              <option key={s.localPart} value={s.localPart}>{`${s.localPart}@${shown!.name}${s.name ? ` (${s.name})` : ''}`}</option>
            ))}
          </select>
        </div>
      </div>
      <div className="flex items-start gap-3">
        <button type="button" role="switch" aria-checked={v.sendAsOwner} aria-labelledby={`${uid}-own-l`} aria-describedby={`${uid}-own-d`} disabled={disabled}
          onClick={() => void save({ sendAsOwner: !v.sendAsOwner })}
          className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50 ${v.sendAsOwner ? 'border-navy bg-navy' : 'border-rule bg-ink/20'}`}>
          <span aria-hidden className={`inline-block size-4 rounded-full bg-white shadow transition-transform ${v.sendAsOwner ? 'translate-x-6' : 'translate-x-1'}`} />
        </button>
        <div className="min-w-0">
          <span id={`${uid}-own-l`} className="block text-[14px] font-semibold">Send as the contact&apos;s owner</span>
          <p id={`${uid}-own-d`} className="text-[13px] text-ink-soft">
            When on, each person gets the email from their owner&apos;s address on the sending domain, if the owner is an allowed sender there.
            Otherwise it comes from the address above. Replies go to the owner unless a reply-to is set.
          </p>
        </div>
      </div>
      <p role="status" aria-live="polite" className="min-h-4 text-[13px] text-ink-soft">
        {status.state === 'saving' ? 'Saving the from address…' : status.state === 'saved' ? 'From address saved' : ''}
      </p>
      {status.state === 'error' && <p role="alert" className="rounded bg-signal-wash px-3 py-2 text-[13px] text-signal">{status.message}</p>}
    </div>
  );
}
