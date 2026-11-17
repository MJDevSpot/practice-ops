'use client';

import { useId, useState } from 'react';
import { saveSenderAction } from '@/app/(app)/marketing/emails/[id]/actions';
import { SenderIdentityFields } from './sender-identity';

export interface SenderValues { fromName: string; replyTo: string; subscriptionTypeId: string; allowRepeat: boolean }
export interface SubscriptionTypeOption { id: string; name: string }

type Status = { state: 'idle' | 'saving' | 'saved' | 'error'; message?: string };

/**
 * From name, reply-to, subscription type and the "Allow repeat" switch for one email. Each change is saved on its own
 * (text on leaving the field, the picker and the switch at once) so a bad reply-to never holds up the draft's autosave.
 */
export function SenderFields({ emailId, initial, messageClass, types, canEdit }: {
  emailId: string; initial: SenderValues; messageClass: string; types: SubscriptionTypeOption[]; canEdit: boolean;
}) {
  const [v, setV] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [status, setStatus] = useState<Status>({ state: 'idle' });
  const uid = useId();
  const marketing = messageClass === 'Marketing';

  async function save(patch: Partial<SenderValues>) {
    const next = { ...v, ...patch };
    setV(next);
    const body: Parameters<typeof saveSenderAction>[1] = {};
    if (next.fromName !== saved.fromName) body.fromName = next.fromName;
    if (next.replyTo !== saved.replyTo) body.replyTo = next.replyTo;
    if (marketing && next.subscriptionTypeId !== saved.subscriptionTypeId) body.subscriptionTypeId = next.subscriptionTypeId;
    if (next.allowRepeat !== saved.allowRepeat) body.allowRepeat = next.allowRepeat;
    if (!Object.keys(body).length) return;
    setStatus({ state: 'saving' });
    const r = await saveSenderAction(emailId, body);
    if (r.ok) { setSaved(next); setStatus({ state: 'saved' }); return; }
    setStatus({ state: 'error', message: `${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}` });
  }

  return (
    <fieldset className="grid min-w-0 gap-3 border-0 p-0" aria-label="Sender and options">
      <SenderIdentityFields emailId={emailId} canEdit={canEdit} />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div>
          <label className="label" htmlFor={`${uid}-from`}>From name</label>
          <input id={`${uid}-from`} className="field" value={v.fromName} disabled={!canEdit} placeholder="Example Co" autoComplete="off" maxLength={120}
            onChange={(e) => setV({ ...v, fromName: e.target.value })} onBlur={() => void save({})} />
        </div>
        <div>
          <label className="label" htmlFor={`${uid}-reply`}>Reply-to address</label>
          <input id={`${uid}-reply`} type="email" className="field" value={v.replyTo} disabled={!canEdit} placeholder="name@company.com" autoComplete="off" maxLength={200}
            aria-invalid={status.state === 'error' ? true : undefined} onChange={(e) => setV({ ...v, replyTo: e.target.value })} onBlur={() => void save({})} />
        </div>
        {marketing && (
          <div>
            <label className="label" htmlFor={`${uid}-type`}>Subscription type</label>
            <select id={`${uid}-type`} className="field" value={v.subscriptionTypeId} disabled={!canEdit || types.length === 0}
              onChange={(e) => void save({ subscriptionTypeId: e.target.value })}>
              {!types.some((t) => t.id === v.subscriptionTypeId) && <option value="">Choose a type</option>}
              {types.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            {types.length === 0 && <p className="mt-1 text-[13px] text-ink-soft">No active subscription types. Add one in marketing settings.</p>}
          </div>
        )}
      </div>
      <div className="flex items-start gap-3">
        <button type="button" role="switch" aria-checked={v.allowRepeat} aria-labelledby={`${uid}-rep-l`} aria-describedby={`${uid}-rep-d`} disabled={!canEdit}
          onClick={() => void save({ allowRepeat: !v.allowRepeat })}
          className={`relative mt-0.5 inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50 ${v.allowRepeat ? 'border-navy bg-navy' : 'border-rule bg-ink/20'}`}>
          <span aria-hidden className={`inline-block size-4 rounded-full bg-white shadow transition-transform ${v.allowRepeat ? 'translate-x-6' : 'translate-x-1'}`} />
        </button>
        <div className="min-w-0">
          <span id={`${uid}-rep-l`} className="block text-[14px] font-semibold">Allow repeat</span>
          <p id={`${uid}-rep-d`} className="text-[13px] text-ink-soft">When on, this email can go again to someone who already received it; when off, each person gets it once.</p>
        </div>
      </div>
      <p role="status" aria-live="polite" className="min-h-4 text-[13px] text-ink-soft">
        {status.state === 'saving' ? 'Saving sender…' : status.state === 'saved' ? 'Sender saved' : ''}
      </p>
      {status.state === 'error' && <p role="alert" className="rounded bg-signal-wash px-3 py-2 text-[13px] text-signal">{status.message}</p>}
    </fieldset>
  );
}
