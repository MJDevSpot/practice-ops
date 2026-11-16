'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, Card, cx } from '@/components/ui';
import { ConfirmButton } from './api-keys';
import { disconnectMailboxAction, updateMailboxSettingsAction } from './crm-actions';
import { mailboxNotice } from './mailbox-notice';

export interface MailboxRow {
  Id: string; EmailAddress: string; Provider: string; Status: 'Connected' | 'Needs attention' | 'Disconnected';
  SyncMail: boolean; SyncCalendar: boolean; StoreBodies: boolean; ExcludedDomains: string[] | null; LastSyncAt: string | null; LastError: string | null;
  GrantedScopes?: string | null;
}

/** Mirrors canSend in src/integrations/mailbox/send.ts (a client component cannot import it): gmail.send granted. */
const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const sendGranted = (m: MailboxRow) => (m.GrantedScopes ?? '').split(/\s+/).includes(GMAIL_SEND_SCOPE);
/** Mirrors canWriteCalendar in src/integrations/mailbox/calendar.ts: calendar.events (or full calendar access) granted. */
const CALENDAR_WRITE_SCOPES = ['https://www.googleapis.com/auth/calendar.events', 'https://www.googleapis.com/auth/calendar'];
const calendarGranted = (m: MailboxRow) => (m.GrantedScopes ?? '').split(/\s+/).some((x) => CALENDAR_WRITE_SCOPES.includes(x));

function Connection({ m }: { m: MailboxRow }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [domains, setDomains] = useState((m.ExcludedDomains ?? []).join(', '));
  const live = m.Status !== 'Disconnected';
  const save = (patch: { syncMail?: boolean; syncCalendar?: boolean; storeBodies?: boolean; excludedDomains?: string[] }, done = 'Mailbox settings saved') =>
    start(async () => { await act(updateMailboxSettingsAction({ connection: m.Id, ...patch }), done); });
  const toggle = (id: string, label: string, help: string, on: boolean, key: 'syncMail' | 'syncCalendar' | 'storeBodies') => (
    <label htmlFor={id} className="flex items-start gap-3 py-2">
      <input id={id} type="checkbox" className="mt-1 size-4" checked={on} disabled={pending || !live} onChange={(e) => save({ [key]: e.target.checked })} />
      <span><span className="font-semibold">{label}</span><span className="block text-[14px] text-ink-soft">{help}</span></span>
    </label>
  );
  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-center gap-2">
        <div className="font-semibold">{m.EmailAddress}</div>
        <span className="text-[14px] text-ink-soft">{m.Provider}</span>
        <span className={cx('rounded-full px-2 py-0.5 text-[12px] font-semibold', m.Status === 'Connected' ? 'bg-cloud-deep text-ink-soft' : m.Status === 'Needs attention' ? 'bg-gold text-on-gold' : 'bg-signal-wash text-signal')}>{m.Status}</span>
        <span className="flex-1" />
        {m.Status === 'Needs attention' && <a className="inline-flex h-8 items-center rounded-md bg-navy px-3 text-[13px] font-semibold text-white" href="/api/mailbox/connect">Reconnect</a>}
        {live && <ConfirmButton label="Disconnect" title={`Disconnect ${m.EmailAddress}?`} body="Sync stops and the stored sign-in is erased. Mail already saved stays." confirmLabel="Disconnect" done="Mailbox disconnected" run={() => disconnectMailboxAction(m.Id)} />}
      </div>
      {m.Status === 'Needs attention' && m.LastError && <p className="mt-2 text-[14px] text-ink-soft">{m.LastError}</p>}
      {m.Status === 'Connected' && !sendGranted(m) && (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-rule-soft bg-cloud-deep px-3 py-2">
          <span className="flex-1 text-[14px] text-ink">Reconnect to send from this mailbox</span>
          <a className="inline-flex h-8 items-center rounded-md bg-navy px-3 text-[13px] font-semibold text-white" href={`/api/mailbox/connect?reconnect=${encodeURIComponent(m.Id)}`}>Reconnect</a>
        </div>
      )}
      {m.Status === 'Connected' && !calendarGranted(m) && (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-rule-soft bg-cloud-deep px-3 py-2">
          <span className="flex-1 text-[14px] text-ink">Reconnect to take bookings</span>
          <a className="inline-flex h-8 items-center rounded-md bg-navy px-3 text-[13px] font-semibold text-white" href={`/api/mailbox/connect?calendar=${encodeURIComponent(m.Id)}`}>Reconnect</a>
        </div>
      )}
      <p className="mt-1 text-[14px] text-ink-soft">{m.LastSyncAt ? `Last synced ${new Date(m.LastSyncAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : 'Not synced yet'}</p>
      {live && (
        <div className="mt-3 border-t border-rule-soft pt-3">
          <div className="text-[14px] font-semibold text-ink">Privacy</div>
          {toggle(`sm-${m.Id}`, 'Sync mail', 'Match email to contacts and deals.', m.SyncMail, 'syncMail')}
          {toggle(`sc-${m.Id}`, 'Sync calendar', 'Match meetings to contacts and deals.', m.SyncCalendar, 'syncCalendar')}
          {toggle(`sb-${m.Id}`, 'Store message bodies', 'Off keeps only who, when and the subject line.', m.StoreBodies, 'storeBodies')}
          <form className="mt-2 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); save({ excludedDomains: domains.split(/[,\s]+/).filter(Boolean) }, 'Excluded domains saved'); }}>
            <div className="min-w-[220px] flex-1"><label className="label" htmlFor={`ed-${m.Id}`}>Excluded domains (comma separated)</label>
              <input id={`ed-${m.Id}`} className="field" value={domains} onChange={(e) => setDomains(e.target.value)} placeholder="family.example, bank.example" autoComplete="off" /></div>
            <Button type="submit" variant="secondary" disabled={pending}>Save domains</Button>
          </form>
          <p className="mt-1 text-[13px] text-ink-soft">Nothing to or from these domains is stored.</p>
        </div>
      )}
    </Card>
  );
}

export function MailboxSection({ configured, envVars, connections, result }: { configured: boolean; envVars: string[]; connections: MailboxRow[]; result?: { outcome: string; code?: string } }) {
  const notice = mailboxNotice(result);
  return (
    <section>
      <h2 className="text-[19px] text-ink">Mailbox and calendar</h2>
      {!configured ? (
        <Card className="mt-3 p-5">
          <div className="font-semibold">Not configured</div>
          <p className="mt-1 text-[15px] text-ink-soft">Mailbox sync needs these settings on the server: <span className="num">{envVars.join(', ')}</span>.</p>
        </Card>
      ) : (
        <>
          {notice && (
            <p role="status" className={cx('mb-3 rounded-md border px-4 py-3 text-[15px]', notice.ok ? 'border-rule-soft bg-cloud-deep text-ink' : 'border-transparent bg-signal-wash font-semibold text-signal')}>{notice.text}</p>
          )}
          <p className="mb-3 text-[15px] text-ink-soft">Connect your own mailboxes and calendars, one Google account at a time. Only you see your connections. Messages are matched to contacts; everything else is dropped.</p>
          <div className="mb-3"><a className="inline-flex h-10 items-center rounded-md bg-navy px-4 text-[15px] font-semibold text-white shadow-card hover:bg-navy-soft" href="/api/mailbox/connect">{connections.length ? 'Connect another mailbox' : 'Connect a mailbox'}</a></div>
          <div className="grid gap-3">
            {connections.length === 0 && <Card className="p-5 text-[15px] text-ink-soft">No mailbox connected yet.</Card>}
            {connections.map((m) => <Connection key={m.Id} m={m} />)}
          </div>
        </>
      )}
    </section>
  );
}
