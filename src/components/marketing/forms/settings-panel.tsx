'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, StatusBadge } from '@/components/ui';

export interface Opt { id: string; name: string }
type Result<T> = Promise<{ ok: true; data: T } | { ok: false; error: { code: string; message: string; hint?: string } }>;
type Form = Record<string, unknown>;
/** A journey that starts when this form is filled in. */
export interface FormJourney { id: string; name: string; status: string }

const str = (v: unknown) => (typeof v === 'string' ? v : '');

function Pick({ id, label, value, options, onChange, disabled, none = 'None' }: {
  id: string; label: string; value: string; options: Opt[]; onChange: (v: string) => void; disabled: boolean; none?: string;
}) {
  return (
    <div><label className="label" htmlFor={id}>{label}</label>
      <select id={id} className="field" disabled={disabled} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{none}</option>{options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
      </select></div>
  );
}

/** Submit label, success message or redirect, allowed origins, subscription type, consent wording, double opt-in, routing and Turnstile. */
export function SettingsPanel({ form, hasConsentField, options, canEdit, save, publish, archive, journeys = [], canStartJourney = false, startJourney }: {
  form: Form; hasConsentField: boolean; canEdit: boolean;
  /** Journeys whose form.submitted trigger names this form; `startJourney` picks or creates one and clears the old sequence setting. */
  journeys?: FormJourney[]; canStartJourney?: boolean; startJourney?: (input: { journeyId?: string }) => Result<{ journeyId: string; created: boolean }>;
  options: { lists: Opt[]; sequences: Opt[]; campaigns: Opt[]; subscriptionTypes: Opt[]; operationalEmails: Opt[]; users: Opt[] };
  save: (patch: Form) => Result<unknown>; publish: () => Result<unknown>; archive: () => Result<unknown>;
}) {
  const router = useRouter();
  const act = useAct();
  const [pending, start] = useTransition();
  const [v, setV] = useState({
    Name: str(form.Name), SubmitLabel: str(form.SubmitLabel) || 'Submit', SuccessMessage: str(form.SuccessMessage), RedirectUrl: str(form.RedirectUrl),
    AllowedOrigins: ((form.AllowedOrigins as string[] | null) ?? []).join('\n'), SubscriptionTypeId: str(form.SubscriptionTypeId),
    ConsentWording: str(form.ConsentWording), DoubleOptIn: form.DoubleOptIn === true, ConfirmEmailId: str(form.ConfirmEmailId),
    ListId: str(form.ListId), CampaignId: str(form.CampaignId),
    NotifyUserIds: ((form.NotifyUserIds as string[] | null) ?? []), UseTurnstile: form.UseTurnstile !== false, ProgressiveFields: form.ProgressiveFields === true,
  });
  const set = <K extends keyof typeof v>(k: K, x: (typeof v)[K]) => setV((p) => ({ ...p, [k]: x }));
  const off = !canEdit || form.Status === 'Archived';
  const missingWording = hasConsentField && !v.ConsentWording.trim();
  const saveAll = () => start(async () => {
    const blank = (s: string) => (s.trim() === '' ? null : s);
    const r = await act(save({
      Name: v.Name, SubmitLabel: v.SubmitLabel, SuccessMessage: blank(v.SuccessMessage), RedirectUrl: blank(v.RedirectUrl),
      AllowedOrigins: v.AllowedOrigins.split('\n').map((s) => s.trim()).filter(Boolean), SubscriptionTypeId: blank(v.SubscriptionTypeId),
      ConsentWording: v.ConsentWording === '' ? null : v.ConsentWording, ConsentRequired: hasConsentField, DoubleOptIn: v.DoubleOptIn,
      ConfirmEmailId: blank(v.ConfirmEmailId), ListId: blank(v.ListId), CampaignId: blank(v.CampaignId),
      NotifyUserIds: v.NotifyUserIds, UseTurnstile: v.UseTurnstile, ProgressiveFields: v.ProgressiveFields,
    }), 'Settings saved');
    if (r) router.refresh();
  });
  const go = (fn: () => Result<unknown>, ok: string) => start(async () => { if (await act(fn(), ok)) router.refresh(); });
  const oldSequence = str(form.SequenceId);
  const oldName = options.sequences.find((o) => o.id === oldSequence)?.name;
  const begin = () => start(async () => {
    if (!startJourney) return;
    const r = await act(startJourney({}), 'Journey ready for this form');
    if (r) { if (r.created) router.push('/marketing/journeys/' + r.journeyId); else router.refresh(); }
  });

  return (
    <section aria-labelledby="settings-h" className="mb-10">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2 id="settings-h" className="text-[22px] text-ink">Settings</h2>
        {canEdit && form.Status !== 'Archived' && (
          <div className="flex gap-2">
            {form.Status === 'Draft' && <Button variant="decision" disabled={pending} onClick={() => go(publish, 'Form is live')}>Publish</Button>}
            <Button variant="danger" disabled={pending} onClick={() => { if (window.confirm('Archive this form? Its link will stop accepting submissions.')) go(archive, 'Form archived'); }}>Archive</Button>
          </div>
        )}
      </div>
      <Card className="grid gap-4 p-4 sm:grid-cols-2">
        <div><label className="label" htmlFor="s-name">Name</label><input id="s-name" className="field" disabled={off} value={v.Name} onChange={(e) => set('Name', e.target.value)} /></div>
        <div><label className="label" htmlFor="s-submit">Submit button label</label><input id="s-submit" className="field" disabled={off} value={v.SubmitLabel} onChange={(e) => set('SubmitLabel', e.target.value)} /></div>
        <div><label className="label" htmlFor="s-msg">Success message</label><textarea id="s-msg" className="field" rows={2} disabled={off} value={v.SuccessMessage} onChange={(e) => set('SuccessMessage', e.target.value)} /></div>
        <div><label className="label" htmlFor="s-redir">Or redirect to (replaces the message)</label><input id="s-redir" type="url" className="field" placeholder="https://" disabled={off} value={v.RedirectUrl} onChange={(e) => set('RedirectUrl', e.target.value)} /></div>
        <div><label className="label" htmlFor="s-origins">Allowed origins (one host per line)</label><textarea id="s-origins" className="field" rows={3} placeholder="www.example.com" disabled={off} value={v.AllowedOrigins} onChange={(e) => set('AllowedOrigins', e.target.value)} />
          <p className="mt-1 text-[13px] text-ink-soft">Sites other than the hosted page that may embed and submit this form.</p></div>
        <Pick id="s-sub" label="Subscription type" none="Not set" value={v.SubscriptionTypeId} options={options.subscriptionTypes} disabled={off} onChange={(x) => set('SubscriptionTypeId', x)} />

        <div className="sm:col-span-2">
          <label className="label" htmlFor="s-consent">Consent wording{hasConsentField ? ' (required)' : ''}</label>
          <textarea id="s-consent" className="field" rows={3} disabled={off} aria-invalid={missingWording} value={v.ConsentWording} onChange={(e) => set('ConsentWording', e.target.value)} />
          <p className="mt-1 text-[13px] text-ink-soft">Stored exactly as shown, on every submission that ticks the box. Changing it later changes it for new submissions only.</p>
          {missingWording && <p role="alert" className="mt-1 text-[13px] text-signal">This form has a consent checkbox, so the wording must be filled in before it can go live.</p>}
        </div>

        <label className="flex items-center gap-2 text-[15px]"><input type="checkbox" disabled={off} checked={v.DoubleOptIn} onChange={(e) => set('DoubleOptIn', e.target.checked)} /> Double opt-in (send a confirmation email first)</label>
        <Pick id="s-confirm" label="Confirmation email (Operational)" none="Choose an email" value={v.ConfirmEmailId} options={options.operationalEmails} disabled={off || !v.DoubleOptIn} onChange={(x) => set('ConfirmEmailId', x)} />
        <Pick id="s-list" label="Add to list" value={v.ListId} options={options.lists} disabled={off} onChange={(x) => set('ListId', x)} />
        <div className="sm:col-span-2">
          {oldSequence && (
            <div role="alert" className="mb-3 rounded-md border border-signal bg-signal-wash p-3 text-[14px] text-ink">
              <p className="font-semibold">This form still has an old &quot;enrol in sequence&quot; setting{oldName ? ` (${oldName})` : ''}. It no longer enrols anyone.</p>
              <p className="mt-1">People who fill it in are still saved as contacts and the submission is kept. To follow up with them, start a journey from this form.</p>
              {canEdit && canStartJourney && startJourney && <Button className="mt-2" variant="primary" disabled={pending || off} onClick={begin}>Start a journey instead</Button>}
            </div>
          )}
          <h3 className="label">Start a journey</h3>
          {journeys.length === 0 ? <p className="text-[14px] text-ink-soft">No journey starts when this form is filled in yet.</p> : (
            <ul className="mb-2 space-y-1 text-[14px]">
              {journeys.map((j) => <li key={j.id} className="flex flex-wrap items-center gap-2"><Link href={`/marketing/journeys/${j.id}`} className="underline underline-offset-4">{j.name}</Link><StatusBadge status={j.status} /></li>)}
            </ul>
          )}
          <p className="text-[13px] text-ink-soft">A journey starts for each person who fills in this form when its trigger is this form being submitted. Its emails still go through the consent checks.</p>
          {!oldSequence && journeys.length === 0 && canStartJourney && startJourney && !off && <Button className="mt-2" disabled={pending} onClick={begin}>Create a journey for this form</Button>}
        </div>
        <Pick id="s-camp" label="Campaign" value={v.CampaignId} options={options.campaigns} disabled={off} onChange={(x) => set('CampaignId', x)} />
        <div><label className="label" htmlFor="s-notify">Notify users of each submission</label>
          <select id="s-notify" multiple className="field h-28" disabled={off} value={v.NotifyUserIds} onChange={(e) => set('NotifyUserIds', Array.from(e.target.selectedOptions, (o) => o.value))}>
            {options.users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select></div>
        <label className="flex items-center gap-2 text-[15px]"><input type="checkbox" disabled={off} checked={v.UseTurnstile} onChange={(e) => set('UseTurnstile', e.target.checked)} /> Use Turnstile bot check</label>
        <label className="flex items-center gap-2 text-[15px]"><input type="checkbox" disabled={off} checked={v.ProgressiveFields} onChange={(e) => set('ProgressiveFields', e.target.checked)} /> Progressive fields for known visitors</label>
      </Card>
      {!off && <div className="mt-3"><Button variant="primary" disabled={pending || !v.Name.trim()} onClick={saveAll}>Save settings</Button></div>}
    </section>
  );
}
