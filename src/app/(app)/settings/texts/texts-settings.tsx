'use client';

import { Check, X } from 'lucide-react';
import { useState, useTransition } from 'react';
import { ConfirmDialog } from '@/app/(app)/marketing/broadcasts/confirm-dialog';
import { useAct } from '@/components/shell';
import { Button, Card } from '@/components/ui';
import type { ReadinessItem, TextSettingsInput } from './ops';

type Result = { ok: true; data: unknown } | { ok: false; error: { code: string; message: string; hint?: string } };
const STATUSES = ['Unregistered', 'Pending', 'Verified', 'Failed'] as const;

export interface TextSettingsRow {
  Enabled: boolean; SenderNumber: string | null; MessagingServiceSid: string | null; BrandStatus: string; CampaignStatus: string;
  BrandRegistrationId: string | null; CampaignRegistrationId: string | null; QuietStartMinute: number; QuietEndMinute: number;
  CapCount: number; CapDays: number; MaxSegments: number; PerMinute: number; BrandPrefix: string | null; OptOutText: string | null;
  OptOutReminderDays: number; HelpText: string | null; ConsentWording: string | null; ProgramDescription: string | null; ConfirmationText: string | null;
  KeywordReplies: string; AllowedCountries: string[] | null; WebhookBaseUrl: string | null;
}

const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

/** The text settings: readiness checklist, webhook addresses for Twilio, registration status (confirmed), and every sending rule and wording. */
export function TextSettingsForm({ settings: s, webhooks, readiness, canEdit, save, setRegistration }: {
  settings: TextSettingsRow; webhooks: { inbound: string; status: string; baseMissing: boolean }; readiness: { ready: boolean; items: ReadinessItem[] };
  canEdit: boolean; save: (input: TextSettingsInput) => Promise<Result>;
  setRegistration: (input: { brand?: string; campaign?: string; brandId?: string; campaignId?: string }) => Promise<Result>;
}) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [problem, setProblem] = useState<string | null>(null);
  const [f, setF] = useState({
    enabled: !!s.Enabled, sender: s.SenderNumber ?? '', sid: s.MessagingServiceSid ?? '', qs: hhmm(s.QuietStartMinute ?? 1260), qe: hhmm(s.QuietEndMinute ?? 480),
    capCount: String(s.CapCount ?? 2), capDays: String(s.CapDays ?? 7), maxSeg: String(s.MaxSegments ?? 4), perMin: String(s.PerMinute ?? 60),
    prefix: s.BrandPrefix ?? '', optOut: s.OptOutText ?? '', remind: String(s.OptOutReminderDays ?? 30), help: s.HelpText ?? '', consent: s.ConsentWording ?? '',
    program: s.ProgramDescription ?? '', confirm: s.ConfirmationText ?? '', replies: s.KeywordReplies ?? 'Provider', countries: (s.AllowedCountries ?? ['US']).join(', '),
    base: s.WebhookBaseUrl ?? '',
  });
  const [reg, setReg] = useState({ brand: s.BrandStatus, campaign: s.CampaignStatus, brandId: s.BrandRegistrationId ?? '', campaignId: s.CampaignRegistrationId ?? '' });
  const [confirming, setConfirming] = useState(false);
  const [regProblem, setRegProblem] = useState<string | null>(null);
  const set = (k: keyof typeof f, v: string | boolean) => setF({ ...f, [k]: v });
  const regChanged = reg.brand !== s.BrandStatus || reg.campaign !== s.CampaignStatus || reg.brandId !== (s.BrandRegistrationId ?? '') || reg.campaignId !== (s.CampaignRegistrationId ?? '');

  const submit = () => start(async () => {
    setProblem(null);
    const r = await save({
      enabled: f.enabled, senderNumber: f.sender, messagingServiceSid: f.sid, quietStart: f.qs, quietEnd: f.qe, capCount: Number(f.capCount), capDays: Number(f.capDays),
      maxSegments: Number(f.maxSeg), perMinute: Number(f.perMin), brandPrefix: f.prefix, optOutText: f.optOut, optOutReminderDays: Number(f.remind), helpText: f.help,
      consentWording: f.consent, programDescription: f.program, confirmationText: f.confirm, keywordReplies: f.replies, allowedCountries: f.countries, webhookBaseUrl: f.base,
    });
    if (!r.ok) { setProblem(`${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}`); return; }
    await act(Promise.resolve(r), 'Text settings saved');
  });
  const applyReg = () => start(async () => {
    const r = await setRegistration({
      brand: reg.brand, campaign: reg.campaign, ...(reg.brandId.trim() ? { brandId: reg.brandId } : {}), ...(reg.campaignId.trim() ? { campaignId: reg.campaignId } : {}),
    });
    setConfirming(false);
    setRegProblem(null);
    if (!r.ok) { setRegProblem(`${r.error.message}${r.error.hint ? ` ${r.error.hint}` : ''}`); return; }
    await act(Promise.resolve(r), 'Registration status saved');
  });

  const input = (id: string, label: string, k: keyof typeof f, extra: { type?: string; hint?: string; mono?: boolean } = {}) => (
    <div>
      <label className="label" htmlFor={id}>{label}</label>
      <input id={id} className={`field ${extra.type === 'number' ? 'num' : ''}`} type={extra.type ?? 'text'} disabled={!canEdit} value={String(f[k])} onChange={(e) => set(k, e.target.value)} autoComplete="off" />
      {extra.hint && <p className="mt-1 text-[13px] text-ink-soft">{extra.hint}</p>}
    </div>
  );
  const area = (id: string, label: string, k: keyof typeof f, hint: string) => (
    <div className="sm:col-span-3">
      <label className="label" htmlFor={id}>{label}</label>
      <textarea id={id} className="field h-auto" rows={3} disabled={!canEdit} value={String(f[k])} onChange={(e) => set(k, e.target.value)} />
      <p className="mt-1 text-[13px] text-ink-soft">{hint}</p>
    </div>
  );

  return (
    <div className="grid gap-8">
      <section aria-labelledby="tx-ready">
        <h2 id="tx-ready" className="text-[19px] text-ink">{readiness.ready ? 'Ready to send texts' : 'Not ready to send texts yet'}</h2>
        <p className="mb-3 text-[15px] text-ink-soft">Texts are held until every item below is done.</p>
        <Card className="p-4">
          <ul className="grid gap-2">
            {readiness.items.map((i) => (
              <li key={i.key} className="flex items-start gap-2 text-[15px]">
                {i.ok ? <Check size={18} className="mt-0.5 shrink-0 text-ink" aria-label="Done" /> : <X size={18} className="mt-0.5 shrink-0 text-signal" aria-label="Missing" />}
                <span><span className="text-ink">{i.label}</span>{!i.ok && <span className="block text-[13px] text-ink-soft">{i.fix}</span>}</span>
              </li>
            ))}
          </ul>
        </Card>
      </section>

      <section aria-labelledby="tx-hooks">
        <h2 id="tx-hooks" className="text-[19px] text-ink">Webhook addresses for Twilio</h2>
        <p className="mb-3 text-[15px] text-ink-soft">Paste these into the Messaging Service in Twilio: the first for incoming messages, the second for delivery status.</p>
        <Card className="grid gap-3 p-4">
          <div><label className="label" htmlFor="tx-in">Incoming messages</label><input id="tx-in" className="field font-mono text-[13px]" readOnly value={webhooks.inbound} onFocus={(e) => e.currentTarget.select()} /></div>
          <div><label className="label" htmlFor="tx-st">Delivery status</label><input id="tx-st" className="field font-mono text-[13px]" readOnly value={webhooks.status} onFocus={(e) => e.currentTarget.select()} /></div>
          {webhooks.baseMissing && <p className="text-[14px] text-signal" role="alert">No public base address is set. Fill in the webhook base address below before giving these to Twilio.</p>}
        </Card>
      </section>

      <section aria-labelledby="tx-reg">
        <h2 id="tx-reg" className="text-[19px] text-ink">Registration</h2>
        <p className="mb-3 text-[15px] text-ink-soft">US carriers need the brand and campaign approved before texts go out. Twilio decides; mark them here once you have seen the result in Twilio.</p>
        <Card className="p-4">
          <form className="grid gap-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); setConfirming(true); }}>
            <div><label className="label" htmlFor="tx-bs">Brand status</label>
              <select id="tx-bs" className="field" disabled={!canEdit} value={reg.brand} onChange={(e) => setReg({ ...reg, brand: e.target.value })}>{STATUSES.map((x) => <option key={x}>{x}</option>)}</select></div>
            <div><label className="label" htmlFor="tx-bi">Brand registration id</label><input id="tx-bi" className="field" disabled={!canEdit} value={reg.brandId} onChange={(e) => setReg({ ...reg, brandId: e.target.value })} autoComplete="off" /></div>
            <div><label className="label" htmlFor="tx-cs">Campaign status</label>
              <select id="tx-cs" className="field" disabled={!canEdit} value={reg.campaign} onChange={(e) => setReg({ ...reg, campaign: e.target.value })}>{STATUSES.map((x) => <option key={x}>{x}</option>)}</select></div>
            <div><label className="label" htmlFor="tx-ci">Campaign registration id</label><input id="tx-ci" className="field" disabled={!canEdit} value={reg.campaignId} onChange={(e) => setReg({ ...reg, campaignId: e.target.value })} autoComplete="off" /></div>
            {canEdit && <div><Button type="submit" variant="secondary" disabled={pending || !regChanged}>Save registration</Button></div>}
          </form>
          {regProblem && <p role="alert" className="mt-3 text-[15px] text-signal">{regProblem}</p>}
        </Card>
      </section>
      {confirming && (
        <ConfirmDialog title="Confirm registration status" confirmLabel="Yes, save it" onConfirm={applyReg} onCancel={() => setConfirming(false)} pending={pending}>
          <p>Brand: <strong>{reg.brand}</strong>. Campaign: <strong>{reg.campaign}</strong>.</p>
          {(reg.brand === 'Verified' || reg.campaign === 'Verified') && (
            <p>Marking a registration Verified tells Ops it may send texts to real people. Only confirm if Twilio shows it as approved. Your name is recorded with this change.</p>
          )}
        </ConfirmDialog>
      )}

      <section aria-labelledby="tx-set">
        <h2 id="tx-set" className="text-[19px] text-ink">Sending rules and wording</h2>
        <Card className="p-5">
          <form className="grid gap-4 sm:grid-cols-3" onSubmit={(e) => { e.preventDefault(); submit(); }}>
            <label className="flex items-center gap-2 text-[15px] sm:col-span-3"><input type="checkbox" disabled={!canEdit} checked={f.enabled} onChange={(e) => set('enabled', e.target.checked)} /> Texts are on</label>
            {input('tx-sender', 'Sender number', 'sender', { hint: 'The 10DLC number from Twilio.' })}
            {input('tx-sid', 'Messaging Service SID', 'sid', { hint: 'Starts with MG.' })}
            {input('tx-countries', 'Allowed countries', 'countries', { hint: 'Two-letter codes, separated by commas.' })}
            {input('tx-qs', 'Quiet hours start', 'qs', { type: 'time', hint: 'No marketing texts from this time...' })}
            {input('tx-qe', 'Quiet hours end', 'qe', { type: 'time', hint: '...until this time, in the recipient’s time zone.' })}
            {input('tx-perm', 'Texts per minute', 'perMin', { type: 'number' })}
            {input('tx-cc', 'Texts per person', 'capCount', { type: 'number', hint: 'At most this many marketing texts...' })}
            {input('tx-cd', 'In this many days', 'capDays', { type: 'number' })}
            {input('tx-ms', 'Most segments per text', 'maxSeg', { type: 'number', hint: 'A segment is 160 standard characters, or 70 with special characters.' })}
            {input('tx-prefix', 'Brand prefix', 'prefix', { hint: 'Starts every marketing text, such as Example Co: ...' })}
            {input('tx-opt', 'Opt-out text', 'optOut', { hint: 'Added to a text when the person has not seen it lately.' })}
            {input('tx-rem', 'Repeat opt-out text after (days)', 'remind', { type: 'number' })}
            {area('tx-help', 'Help text', 'help', 'Sent when someone texts HELP.')}
            {area('tx-consent', 'Consent wording', 'consent', 'Shown beside text consent checkboxes on forms. Stored exactly as written with each opt-in.')}
            {input('tx-prog', 'Program description', 'program', { hint: 'What people are signing up for, such as news and event updates.' })}
            <div className="sm:col-span-2" />
            {area('tx-conf', 'Confirmation text', 'confirm', 'Sent once after someone opts in. You can use {{brand}}, {{program}}, {{capCount}} and {{capDays}}.')}
            <div>
              <label className="label" htmlFor="tx-rep">Keyword replies</label>
              <select id="tx-rep" className="field" disabled={!canEdit} value={f.replies} onChange={(e) => set('replies', e.target.value)}>
                <option value="Provider">Twilio answers STOP, START and HELP</option><option value="Ops">Ops sends those replies</option>
              </select>
            </div>
            {input('tx-base', 'Webhook base address', 'base', { hint: 'Public https address of Ops. Blank uses OPS_BASE_URL.' })}
            {problem && <p role="alert" className="text-[15px] text-signal sm:col-span-3">{problem}</p>}
            {canEdit && <div className="sm:col-span-3"><Button type="submit" variant="primary" disabled={pending}>Save text settings</Button></div>}
          </form>
        </Card>
      </section>
    </div>
  );
}
