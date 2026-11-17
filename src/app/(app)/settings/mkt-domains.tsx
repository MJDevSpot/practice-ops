'use client';

import { useEffect, useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, StatusBadge } from '@/components/ui';
import { addDomainAction, checkDnsAction, startWarmupAction } from './mkt-actions';
import {
  disableDomainAction, dmarcStepsAction, removeDomainAction, setDefaultDomainAction, updateDomainIdentityAction, type DmarcStep,
} from './mkt-domains-actions';

export interface DnsRecordRow { host: string; type: string; value: string; purpose: string; ok: boolean; note?: string }
export interface CheckResultRow { code: string; level: string; message: string }
export interface DomainRow {
  Id: string; Name: string; Purpose: 'Sending' | 'Links'; Status: string; DnsRecords: DnsRecordRow[] | null; CheckResults: CheckResultRow[] | null;
  LastCheckedAt: string | null; WarmupStartedOn: string | null; IsDefault: boolean; limitToday: number | null;
  // Phase 8 (#39): sender identity and the DMARC path.
  FromLocalPart?: string | null; FromName?: string | null; ReplyTo?: string | null; AllowedSenders?: { localPart: string; name?: string }[] | null;
  WarmupPlan?: number[] | null; DmarcStage?: 'None' | 'Quarantine' | 'Reject' | null; CleanSince?: string | null;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button variant="ghost" size="sm" aria-label={`Copy ${label}`} onClick={async () => { await navigator.clipboard?.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); }}>{done ? 'Copied' : 'Copy'}</Button>
  );
}

/** "news, News desk" per line to [{ localPart, name }]. */
function parseSenders(text: string): { localPart: string; name?: string }[] {
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((l) => {
    const [lp, ...rest] = l.split(',');
    const name = rest.join(',').trim();
    return name ? { localPart: lp!.trim(), name } : { localPart: lp!.trim() };
  });
}
const sendersText = (a: DomainRow['AllowedSenders']) => (a ?? []).map((s) => (s.name ? `${s.localPart}, ${s.name}` : s.localPart)).join('\n');

/** From address, from name, reply-to, allowed senders and the warm-up plan for one Sending domain. */
function IdentityForm({ d }: { d: DomainRow }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const id = d.Id;
  const [v, setV] = useState({
    fromLocalPart: d.FromLocalPart ?? 'hello', fromName: d.FromName ?? '', replyTo: d.ReplyTo ?? '',
    senders: sendersText(d.AllowedSenders), plan: (d.WarmupPlan ?? []).join(', '),
  });
  const [planError, setPlanError] = useState<string | null>(null);
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setV({ ...v, [k]: e.target.value });
  function submit(e: React.FormEvent) {
    e.preventDefault();
    const parts = v.plan.split(/[\s,]+/).filter(Boolean);
    const plan = parts.map(Number);
    if (parts.length && !plan.every((x) => Number.isInteger(x) && x > 0)) { setPlanError('List whole numbers above 0, separated by commas.'); return; }
    setPlanError(null);
    start(async () => {
      await act(updateDomainIdentityAction(id, {
        fromLocalPart: v.fromLocalPart, fromName: v.fromName, replyTo: v.replyTo.trim() || null,
        allowedSenders: parseSenders(v.senders), warmupPlan: plan.length ? plan : null,
      }), 'Sender settings saved');
    });
  }
  return (
    <form className="grid gap-3 border-t border-rule px-5 py-4 sm:grid-cols-2" onSubmit={submit} aria-label={`Sender settings for ${d.Name}`}>
      <h4 className="text-[15px] font-semibold sm:col-span-2">Sender</h4>
      <div className="min-w-0">
        <label className="label" htmlFor={`fl-${id}`}>From address</label>
        <div className="flex min-w-0 items-center gap-1">
          <input id={`fl-${id}`} className="field min-w-0" required maxLength={64} autoComplete="off" value={v.fromLocalPart} onChange={set('fromLocalPart')} aria-describedby={`fl-${id}-d`} />
          <span id={`fl-${id}-d`} className="min-w-0 break-all text-[14px] text-ink-soft">@{d.Name}</span>
        </div>
      </div>
      <div><label className="label" htmlFor={`fn-${id}`}>From name</label><input id={`fn-${id}`} className="field" required maxLength={120} autoComplete="off" value={v.fromName} onChange={set('fromName')} /></div>
      <div className="sm:col-span-2"><label className="label" htmlFor={`rt-${id}`}>Reply-to address</label>
        <input id={`rt-${id}`} type="email" className="field" maxLength={254} autoComplete="off" placeholder="Blank: replies go to the from address" value={v.replyTo} onChange={set('replyTo')} /></div>
      <div>
        <label className="label" htmlFor={`as-${id}`}>Allowed senders</label>
        <textarea id={`as-${id}`} className="field min-h-24 font-mono text-[13px]" value={v.senders} onChange={set('senders')} aria-describedby={`as-${id}-d`} />
        <p id={`as-${id}-d`} className="mt-1 text-[13px] text-ink-soft">
          One per line: the part before the @, then optionally a comma and a from name, such as <span className="font-mono">news, News desk</span>. An email
          sends only from the from address or one of these. To send as a contact&apos;s owner, list the owner&apos;s address name here.
        </p>
      </div>
      <div>
        <label className="label" htmlFor={`wp-${id}`}>Warm-up plan (emails per day)</label>
        <input id={`wp-${id}`} className="field font-mono text-[13px]" autoComplete="off" inputMode="numeric" placeholder="Blank: the default plan" value={v.plan} onChange={set('plan')}
          aria-invalid={planError ? true : undefined} aria-describedby={planError ? `wp-${id}-d wp-${id}-e` : `wp-${id}-d`} />
        <p id={`wp-${id}-d`} className="mt-1 text-[13px] text-ink-soft">Daily limits from the first warm-up day, separated by commas, such as 50, 100, 250, 500. After the last day there is no limit.</p>
        {planError && <p id={`wp-${id}-e`} role="alert" className="mt-1 text-[13px] text-signal">{planError}</p>}
      </div>
      <div className="sm:col-span-2"><Button type="submit" variant="secondary" size="sm" disabled={pending}>Save sender settings</Button></div>
    </form>
  );
}

const STAGE_LABEL = { None: 'Monitor (p=none)', Quarantine: 'Quarantine', Reject: 'Reject' } as const;

/** Monitor, Quarantine, Reject with the exact TXT value for each, and the stage the owner says is published. */
function DmarcPanel({ d }: { d: DomainRow }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [steps, setSteps] = useState<DmarcStep[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const stage = d.DmarcStage ?? 'None';
  useEffect(() => {
    let live = true;
    void dmarcStepsAction(d.Id).then((r) => {
      if (!live) return;
      if (r.ok) setSteps(r.data); else setError(r.error.message);
    });
    return () => { live = false; };
  }, [d.Id, stage, d.CleanSince, d.Status]);
  const host = `_dmarc.${d.Name}`;
  return (
    <section className="border-t border-rule px-5 py-4" aria-labelledby={`dm-${d.Id}-h`}>
      <h4 id={`dm-${d.Id}-h`} className="text-[15px] font-semibold">DMARC</h4>
      <p className="text-[14px] text-ink-soft">
        Move one step at a time, after a clean month on the step before. Each step replaces the TXT record at{' '}
        <span className="break-all font-mono text-[13px]">{host}</span>. The DNS change is made by hand; then set the stage here.
      </p>
      {error && <p role="alert" className="mt-2 rounded bg-signal-wash px-3 py-2 text-[13px] text-signal">{error}</p>}
      {!steps && !error && <p className="mt-2 text-[14px] text-ink-soft">Loading the steps…</p>}
      {steps && (
        <ol className="mt-2 grid gap-2">
          {steps.map((s, i) => (
            <li key={s.step} className="rounded border border-rule p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{i + 1}. {s.step === 'Monitor' ? 'Monitor (p=none)' : s.step}</span>
                <span className={`rounded-full px-2 py-0.5 text-[12px] font-semibold ${s.ready ? 'bg-cloud-deep text-ink' : 'bg-ink/10 text-ink-soft'}`}>{s.ready ? 'Ready' : 'Not yet'}</span>
              </div>
              <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1">
                <span className="break-all font-mono text-[13px]">{s.record}</span> <CopyButton text={s.record} label={`${s.step} record`} />
              </div>
              <p className="mt-1 text-[13px] text-ink-soft">{s.reason}</p>
            </li>
          ))}
        </ol>
      )}
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <div>
          <label className="label" htmlFor={`ds-${d.Id}`}>Published stage</label>
          <select id={`ds-${d.Id}`} className="field" value={stage} disabled={pending}
            onChange={(e) => {
              const next = e.target.value as 'None' | 'Quarantine' | 'Reject';
              start(async () => { await act(updateDomainIdentityAction(d.Id, { dmarcStage: next }), 'DMARC stage saved'); });
            }}>
            {(['None', 'Quarantine', 'Reject'] as const).map((k) => <option key={k} value={k}>{STAGE_LABEL[k]}</option>)}
          </select>
        </div>
        <p className="text-[13px] text-ink-soft">
          {d.CleanSince ? `Clean since ${String(d.CleanSince).slice(0, 10)}.` : 'No clean days counted yet.'} A reminder arrives in notifications when the next step is ready.
        </p>
      </div>
    </section>
  );
}

/** Make default, disable and remove; the service explains any refusal. */
function DomainActions({ d }: { d: DomainRow }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const sending = d.Purpose === 'Sending';
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-rule px-5 py-3">
      {sending && !d.IsDefault && d.Status === 'Verified' && (
        <Button variant="secondary" size="sm" disabled={pending} onClick={() => start(async () => { await act(setDefaultDomainAction(d.Id), `${d.Name} is now the default`); })}>
          Make default
        </Button>
      )}
      {sending && d.Status !== 'Disabled' && (
        <Button variant="ghost" size="sm" disabled={pending} onClick={() => {
          if (!window.confirm(`Disable ${d.Name}? Nothing will send from it, and ready emails that use it go back to draft.`)) return;
          start(async () => { await act(disableDomainAction(d.Id), `${d.Name} disabled`); });
        }}>Disable</Button>
      )}
      <Button variant="ghost" size="sm" disabled={pending} onClick={() => {
        if (!window.confirm(`Remove ${d.Name}? Draft emails that use it go back to the default sender.`)) return;
        start(async () => { await act(removeDomainAction(d.Id), `${d.Name} removed`); });
      }}>Remove</Button>
      {sending && d.Status === 'Disabled' && <p className="text-[13px] text-ink-soft">Disabled: nothing sends from this domain. Check DNS to verify it again.</p>}
    </div>
  );
}

function DomainCard({ d, today }: { d: DomainRow; today: string }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [date, setDate] = useState(d.WarmupStartedOn?.slice(0, 10) ?? today);
  const records = d.DnsRecords ?? [];
  const checked = d.LastCheckedAt != null;
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-rule px-5 py-3">
        <h3 className="text-[17px] font-semibold">{d.Name}</h3>
        <span className="text-[14px] text-ink-soft">{d.Purpose}</span>
        {d.IsDefault && <span className="rounded-full bg-cloud-deep px-2 py-0.5 text-[12px] font-semibold text-ink-soft">Default</span>}
        <StatusBadge status={d.Status} />
        <span className="flex-1" />
        <Button variant="secondary" size="sm" disabled={pending} onClick={() => start(async () => { await act(checkDnsAction(d.Id), 'DNS checked'); })}>Check DNS</Button>
      </div>
      <p className="px-5 pt-3 text-[14px] text-ink-soft">Morgan adds these records in Cloudflare, one at a time, then comes back and checks. DNS can take a few minutes to show up.</p>
      <div className="overflow-x-auto px-1 py-2">
        <table className="w-full">
          <thead><tr><th className="th">Host</th><th className="th">Type</th><th className="th">Value</th><th className="th">Purpose</th><th className="th">Status</th></tr></thead>
          <tbody>
            {records.map((r, i) => (
              <tr key={`${r.host}-${r.type}-${i}`} className="row">
                <td className="td"><span className="break-all font-mono text-[13px]">{r.host}</span> <CopyButton text={r.host} label={`host ${r.host}`} /></td>
                <td className="td font-mono text-[13px]">{r.type}</td>
                <td className="td"><span className="break-all font-mono text-[13px]">{r.value}</span> <CopyButton text={r.value} label={`value for ${r.host}`} /></td>
                <td className="td text-ink-soft">{r.purpose}{r.note && <p className="mt-1 text-[13px]"><span className="font-semibold">Note: </span>{r.note}</p>}</td>
                <td className="td whitespace-nowrap">{r.ok ? 'Found' : checked ? 'Missing or wrong' : 'Not checked'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {d.CheckResults && d.CheckResults.length > 0 && (
        <ul className="border-t border-rule px-5 py-3 text-[14px] text-ink-soft">{d.CheckResults.map((c, i) => <li key={i}>{c.message}</li>)}</ul>
      )}
      {d.Purpose === 'Sending' && <IdentityForm d={d} />}
      {d.Purpose === 'Sending' && <DmarcPanel d={d} />}
      {d.Purpose === 'Sending' && (
        <form className="flex flex-wrap items-end gap-3 border-t border-rule px-5 py-3" onSubmit={(e) => { e.preventDefault(); start(async () => { await act(startWarmupAction(d.Id, date), 'Warm-up started'); }); }}>
          <div><label className="label" htmlFor={`wu-${d.Id}`}>Warm-up starts on</label><input id={`wu-${d.Id}`} className="field" type="date" required value={date} onChange={(e) => setDate(e.target.value)} /></div>
          <Button type="submit" variant="secondary" size="sm" disabled={pending}>{d.WarmupStartedOn ? 'Change start' : 'Start warm-up'}</Button>
          <p className="text-[14px] text-ink-soft">{d.WarmupStartedOn ? (d.limitToday != null ? `Today's limit: ${d.limitToday.toLocaleString('en-US')} emails.` : 'Warm-up is finished. No daily limit.') : 'No warm-up yet, so no daily limit.'}</p>
        </form>
      )}
      <DomainActions d={d} />
    </Card>
  );
}

export function DomainsSection({ domains, ses, today }: { domains: DomainRow[]; ses: { configured: boolean; missing: string[] }; today: string }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [purpose, setPurpose] = useState<'Sending' | 'Links'>('Sending');
  const [name, setName] = useState('mail.example.com');
  const pick = (p: 'Sending' | 'Links') => { setPurpose(p); setName(p === 'Sending' ? 'mail.example.com' : 'go.example.com'); };
  return (
    <section>
      <h2 className="text-[19px] text-ink">Sending domains</h2>
      <p className="mb-3 text-[15px] text-ink-soft">Add a domain, put its DNS records in Cloudflare, then check them. A domain sends only once every record is found.</p>
      {!ses.configured && (
        <Card className="mb-3 border-l-4 border-l-sky p-4" role="status">
          <div className="font-semibold">SES is not configured</div>
          <p className="text-[14px] text-ink-soft">Email will not send until {ses.missing.join(', ')} {ses.missing.length === 1 ? 'is' : 'are'} set in Vercel. Domains can still be added and checked.</p>
        </Card>
      )}
      <Card className="mb-3 p-5">
        <form className="grid gap-2 sm:grid-cols-4" onSubmit={(e) => { e.preventDefault(); start(async () => { await act(addDomainAction({ name, purpose }), 'Domain added'); }); }}>
          <div><label className="label" htmlFor="dm-p">Used for</label>
            <select id="dm-p" className="field" value={purpose} onChange={(e) => pick(e.target.value as 'Sending' | 'Links')}><option value="Sending">Sending email</option><option value="Links">Links in email</option></select></div>
          <div className="sm:col-span-2"><label className="label" htmlFor="dm-n">Domain</label><input id="dm-n" className="field" required value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" /></div>
          <div className="flex items-end"><Button type="submit" variant="secondary" disabled={pending}>Add domain</Button></div>
        </form>
      </Card>
      <div className="grid gap-4">
        {domains.length === 0 && <Card className="p-5 text-ink-soft">No domains yet.</Card>}
        {domains.map((d) => <DomainCard key={d.Id} d={d} today={today} />)}
      </div>
    </section>
  );
}
