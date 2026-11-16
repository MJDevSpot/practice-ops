'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, StatusBadge } from '@/components/ui';
import { addDomainAction, checkDnsAction, startWarmupAction } from './mkt-actions';

export interface DnsRecordRow { host: string; type: string; value: string; purpose: string; ok: boolean }
export interface CheckResultRow { code: string; level: string; message: string }
export interface DomainRow {
  Id: string; Name: string; Purpose: 'Sending' | 'Links'; Status: string; DnsRecords: DnsRecordRow[] | null; CheckResults: CheckResultRow[] | null;
  LastCheckedAt: string | null; WarmupStartedOn: string | null; IsDefault: boolean; limitToday: number | null;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button variant="ghost" size="sm" aria-label={`Copy ${label}`} onClick={async () => { await navigator.clipboard?.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); }}>{done ? 'Copied' : 'Copy'}</Button>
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
                <td className="td text-ink-soft">{r.purpose}</td>
                <td className="td whitespace-nowrap">{r.ok ? 'Found' : checked ? 'Missing or wrong' : 'Not checked'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {d.CheckResults && d.CheckResults.length > 0 && (
        <ul className="border-t border-rule px-5 py-3 text-[14px] text-ink-soft">{d.CheckResults.map((c, i) => <li key={i}>{c.message}</li>)}</ul>
      )}
      {d.Purpose === 'Sending' && (
        <form className="flex flex-wrap items-end gap-3 border-t border-rule px-5 py-3" onSubmit={(e) => { e.preventDefault(); start(async () => { await act(startWarmupAction(d.Id, date), 'Warm-up started'); }); }}>
          <div><label className="label" htmlFor={`wu-${d.Id}`}>Warm-up starts on</label><input id={`wu-${d.Id}`} className="field" type="date" required value={date} onChange={(e) => setDate(e.target.value)} /></div>
          <Button type="submit" variant="secondary" size="sm" disabled={pending}>{d.WarmupStartedOn ? 'Change start' : 'Start warm-up'}</Button>
          <p className="text-[14px] text-ink-soft">{d.WarmupStartedOn ? (d.limitToday != null ? `Today's limit: ${d.limitToday.toLocaleString('en-US')} emails.` : 'Warm-up is finished. No daily limit.') : 'No warm-up yet, so no daily limit.'}</p>
        </form>
      )}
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
