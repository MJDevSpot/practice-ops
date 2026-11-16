'use client';

import { useState, useTransition } from 'react';
import { useAct } from '@/components/shell';
import { Button, StatusBadge } from '@/components/ui';
import { cancelBookingAction, saveBookingPageAction } from './actions';

export interface Window { day: number; startMinute: number; endMinute: number }
export interface Question { id: string; label: string; required?: boolean }
export interface PageRow {
  Id: string; Name: string; Slug: string; OwnerId: string; MailboxConnectionId: string; DurationMinutes: number; BufferMinutes: number; MinNoticeMinutes: number;
  MaxDaysAhead: number; Availability: { timeZone: string; windows: Window[] } | null; Questions: Question[] | null; Location: 'Meet' | 'Phone' | 'Custom' | null;
  LocationDetail: string | null; ConfirmEmailId: string | null; Status: 'Draft' | 'Live' | 'Archived'; ServiceLine: string | null;
}
export interface ConnectionOption { Id: string; UserId: string; EmailAddress: string; canWriteCalendar: boolean }
export interface EmailOption { Id: string; Name: string }
export interface BookingRow { Id: string; Status: string; PageName: string; Contact: string; Start: string }

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const minutes = (s: string) => { const [h, m] = s.split(':').map(Number); return (h ?? 0) * 60 + (m ?? 0); };
const WEEKDAYS: Window[] = [1, 2, 3, 4, 5].map((day) => ({ day, startMinute: 540, endMinute: 1020 }));

interface Form {
  id?: string; name: string; slug: string; ownerId: string; mailboxConnectionId: string; duration: string; buffer: string; notice: string; horizon: string;
  timeZone: string; windows: Window[]; questions: Question[]; location: 'Meet' | 'Phone' | 'Custom'; locationDetail: string; confirmEmailId: string;
  status: 'Draft' | 'Live' | 'Archived'; serviceLine: string;
}

function blank(viewerId: string, zone: string, connections: ConnectionOption[]): Form {
  const first = connections.find((c) => c.UserId === viewerId);
  return {
    name: '', slug: '', ownerId: viewerId, mailboxConnectionId: first?.Id ?? '', duration: '30', buffer: '0', notice: '240', horizon: '30', timeZone: zone, windows: WEEKDAYS,
    questions: [], location: 'Meet', locationDetail: '', confirmEmailId: '', status: 'Draft', serviceLine: '',
  };
}

function fromPage(p: PageRow): Form {
  return {
    id: p.Id, name: p.Name, slug: p.Slug, ownerId: p.OwnerId, mailboxConnectionId: p.MailboxConnectionId, duration: String(p.DurationMinutes), buffer: String(p.BufferMinutes),
    notice: String(p.MinNoticeMinutes), horizon: String(p.MaxDaysAhead), timeZone: p.Availability?.timeZone ?? 'UTC', windows: p.Availability?.windows ?? [],
    questions: p.Questions ?? [], location: p.Location ?? 'Meet', locationDetail: p.LocationDetail ?? '', confirmEmailId: p.ConfirmEmailId ?? '', status: p.Status, serviceLine: p.ServiceLine ?? '',
  };
}

function CopyLink({ url }: { url: string }) {
  const [done, setDone] = useState(false);
  return <Button variant="ghost" size="sm" aria-label={`Copy ${url}`} onClick={async () => { await navigator.clipboard?.writeText(url); setDone(true); setTimeout(() => setDone(false), 1500); }}>{done ? 'Copied' : 'Copy'}</Button>;
}

function PageForm({ initial, connections, emails, onDone }: { initial: Form; connections: ConnectionOption[]; emails: EmailOption[]; onDone: () => void }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const [f, setF] = useState(initial);
  const set = <K extends keyof Form>(k: K, v: Form[K]) => setF((x) => ({ ...x, [k]: v }));
  const owned = connections.filter((c) => c.UserId === f.ownerId);
  const chosen = owned.find((c) => c.Id === f.mailboxConnectionId);
  const setWindow = (i: number, patch: Partial<Window>) => set('windows', f.windows.map((w, j) => (j === i ? { ...w, ...patch } : w)));
  const setQuestion = (i: number, patch: Partial<Question>) => set('questions', f.questions.map((q, j) => (j === i ? { ...q, ...patch } : q)));
  const nextId = () => { let n = f.questions.length + 1; while (f.questions.some((q) => q.id === `q${n}`)) n += 1; return `q${n}`; };
  return (
    <form className="grid gap-4 border-t border-rule p-5 sm:grid-cols-3" onSubmit={(e) => {
      e.preventDefault();
      start(async () => {
        const saved = await act(saveBookingPageAction({
          ...(f.id && { id: f.id }), name: f.name, slug: f.slug, mailboxConnectionId: f.mailboxConnectionId,
          durationMinutes: Number(f.duration), bufferMinutes: Number(f.buffer), minNoticeMinutes: Number(f.notice), maxDaysAhead: Number(f.horizon),
          availability: { timeZone: f.timeZone, windows: f.windows }, questions: f.questions.filter((q) => q.label.trim()),
          location: f.location, locationDetail: f.locationDetail || null, confirmEmailId: f.confirmEmailId || null, status: f.status, serviceLine: f.serviceLine || null,
        }), 'Booking page saved');
        if (saved) onDone();
      });
    }}>
      <div><label className="label" htmlFor="bk-name">Name</label><input id="bk-name" className="field" required maxLength={200} value={f.name} onChange={(e) => set('name', e.target.value)} /></div>
      <div><label className="label" htmlFor="bk-slug">Link name</label><input id="bk-slug" className="field font-mono" required value={f.slug} onChange={(e) => set('slug', e.target.value.toLowerCase())} autoComplete="off" />
        <p className="mt-1 text-[13px] text-ink-soft">Lower-case letters, digits and dashes. For example: intro-call.</p></div>
      <div><label className="label" htmlFor="bk-status">Status</label>
        <select id="bk-status" className="field" value={f.status} onChange={(e) => set('status', e.target.value as Form['status'])}><option>Draft</option><option>Live</option><option>Archived</option></select>
        <p className="mt-1 text-[13px] text-ink-soft">Only Live pages take bookings.</p></div>
      <div className="sm:col-span-2"><label className="label" htmlFor="bk-conn">Calendar to book into</label>
        <select id="bk-conn" className="field" required value={f.mailboxConnectionId} onChange={(e) => set('mailboxConnectionId', e.target.value)}>
          <option value="" disabled>{owned.length ? 'Choose a connection' : 'No connected Google account yet'}</option>
          {owned.map((c) => <option key={c.Id} value={c.Id}>{c.EmailAddress}{c.canWriteCalendar ? '' : ' (needs calendar access)'}</option>)}
        </select>
        {owned.length === 0 && <p className="mt-1 text-[13px] text-ink-soft">Connect your Google account under Settings, CRM, Mailbox first.</p>}
        {chosen && !chosen.canWriteCalendar && (
          <p className="mt-1 text-[14px] text-negative" role="alert">This connection cannot write to the calendar. <a className="font-semibold underline" href={`/api/mailbox/connect?calendar=${chosen.Id}`}>Reconnect to take bookings</a></p>
        )}</div>
      <div><label className="label" htmlFor="bk-svc">Service line</label><input id="bk-svc" className="field" maxLength={100} value={f.serviceLine} onChange={(e) => set('serviceLine', e.target.value)} /></div>
      <div><label className="label" htmlFor="bk-dur">Length in minutes</label><input id="bk-dur" className="field num" type="number" min={5} max={480} required value={f.duration} onChange={(e) => set('duration', e.target.value)} /></div>
      <div><label className="label" htmlFor="bk-buf">Buffer in minutes</label><input id="bk-buf" className="field num" type="number" min={0} max={240} required value={f.buffer} onChange={(e) => set('buffer', e.target.value)} />
        <p className="mt-1 text-[13px] text-ink-soft">Kept free before and after each booking.</p></div>
      <div><label className="label" htmlFor="bk-not">Minimum notice in minutes</label><input id="bk-not" className="field num" type="number" min={0} required value={f.notice} onChange={(e) => set('notice', e.target.value)} /></div>
      <div><label className="label" htmlFor="bk-hor">Days ahead people can book</label><input id="bk-hor" className="field num" type="number" min={1} max={365} required value={f.horizon} onChange={(e) => set('horizon', e.target.value)} /></div>
      <div><label className="label" htmlFor="bk-loc">Location</label>
        <select id="bk-loc" className="field" value={f.location} onChange={(e) => set('location', e.target.value as Form['location'])}><option value="Meet">Google Meet</option><option value="Phone">Phone</option><option value="Custom">Custom</option></select></div>
      <div><label className="label" htmlFor="bk-locd">Location details</label><input id="bk-locd" className="field" maxLength={500} value={f.locationDetail} onChange={(e) => set('locationDetail', e.target.value)} />
        <p className="mt-1 text-[13px] text-ink-soft">A phone number or an address, if it is not Meet.</p></div>
      <div className="sm:col-span-3"><label className="label" htmlFor="bk-email">Confirmation email</label>
        <select id="bk-email" className="field" value={f.confirmEmailId} onChange={(e) => set('confirmEmailId', e.target.value)}>
          <option value="">No confirmation email</option>{emails.map((m) => <option key={m.Id} value={m.Id}>{m.Name}</option>)}
        </select>
        <p className="mt-1 text-[13px] text-ink-soft">Only Operational emails can be sent when someone books.</p></div>

      <fieldset className="sm:col-span-3">
        <legend className="label">Weekly availability</legend>
        <div className="mb-2 max-w-sm"><label className="label" htmlFor="bk-tz">Time zone</label><input id="bk-tz" className="field" required value={f.timeZone} onChange={(e) => set('timeZone', e.target.value)} autoComplete="off" /></div>
        <ul className="grid gap-2">
          {f.windows.map((w, i) => (
            <li key={i} className="flex flex-wrap items-center gap-2">
              <select aria-label="Day" className="field w-auto" value={w.day} onChange={(e) => setWindow(i, { day: Number(e.target.value) })}>{DAYS.map((d, n) => <option key={d} value={n}>{d}</option>)}</select>
              <input aria-label="From" className="field w-auto" type="time" required value={hhmm(w.startMinute)} onChange={(e) => setWindow(i, { startMinute: minutes(e.target.value) })} />
              <span className="text-ink-soft">to</span>
              <input aria-label="Until" className="field w-auto" type="time" required value={hhmm(w.endMinute)} onChange={(e) => setWindow(i, { endMinute: minutes(e.target.value) })} />
              <Button type="button" variant="ghost" size="sm" onClick={() => set('windows', f.windows.filter((_, j) => j !== i))}>Remove</Button>
            </li>
          ))}
        </ul>
        {f.windows.length === 0 && <p className="text-[14px] text-ink-soft">No hours yet, so nobody can book.</p>}
        <Button type="button" variant="secondary" size="sm" className="mt-2" onClick={() => set('windows', [...f.windows, { day: 1, startMinute: 540, endMinute: 1020 }])}>Add hours</Button>
      </fieldset>

      <fieldset className="sm:col-span-3">
        <legend className="label">Questions for the visitor</legend>
        <ul className="grid gap-2">
          {f.questions.map((q, i) => (
            <li key={q.id} className="flex flex-wrap items-center gap-2">
              <input aria-label="Question" className="field min-w-[16rem] flex-1" maxLength={200} value={q.label} onChange={(e) => setQuestion(i, { label: e.target.value })} />
              <label className="flex items-center gap-1 text-[14px]"><input type="checkbox" checked={q.required === true} onChange={(e) => setQuestion(i, { required: e.target.checked })} />Required</label>
              <Button type="button" variant="ghost" size="sm" onClick={() => set('questions', f.questions.filter((_, j) => j !== i))}>Remove</Button>
            </li>
          ))}
        </ul>
        <Button type="button" variant="secondary" size="sm" className="mt-2" onClick={() => set('questions', [...f.questions, { id: nextId(), label: '', required: false }])}>Add question</Button>
      </fieldset>

      <div className="flex gap-2 sm:col-span-3">
        <Button type="submit" variant="primary" disabled={pending}>{f.id ? 'Save changes' : 'Create page'}</Button>
        <Button type="button" variant="ghost" onClick={onDone}>Cancel</Button>
      </div>
    </form>
  );
}

function BookingRowView({ b }: { b: BookingRow }) {
  const act = useAct();
  const [pending, start] = useTransition();
  const live = b.Status === 'Held' || b.Status === 'Confirmed';
  return (
    <tr className="row">
      <td className="td whitespace-nowrap">{b.Start}</td>
      <td className="td">{b.Contact}</td>
      <td className="td text-ink-soft">{b.PageName}</td>
      <td className="td"><StatusBadge status={b.Status} /></td>
      <td className="td text-right">
        {live && <Button variant="ghost" size="sm" disabled={pending} aria-label={`Cancel booking with ${b.Contact} at ${b.Start}`}
          onClick={() => { if (window.confirm('Cancel this booking? The calendar event is removed.')) start(async () => { await act(cancelBookingAction(b.Id), 'Booking cancelled'); }); }}>Cancel booking</Button>}
      </td>
    </tr>
  );
}

export function BookingSettings({ pages, connections, emails, bookings, linksBase, viewerId, manageAll, zone }: {
  pages: PageRow[]; connections: ConnectionOption[]; emails: EmailOption[]; bookings: BookingRow[]; linksBase: string; viewerId: string; manageAll: boolean; zone: string;
}) {
  const [editing, setEditing] = useState<Form | null>(null);
  const byId = new Map(connections.map((c) => [c.Id, c]));
  return (
    <div>
      <div className="flex items-center justify-between px-5 py-3">
        <h2 className="text-[19px] text-ink">{manageAll ? 'All booking pages' : 'Your booking pages'}</h2>
        {!editing && <Button variant="primary" size="sm" onClick={() => setEditing(blank(viewerId, zone, connections))}>New booking page</Button>}
      </div>
      {editing && <PageForm key={editing.id ?? 'new'} initial={editing} connections={connections} emails={emails} onDone={() => setEditing(null)} />}
      <div className="overflow-x-auto border-t border-rule px-1 py-2">
        {pages.length === 0 ? <p className="px-4 py-3 text-[15px] text-ink-soft">No booking pages yet.</p> : (
          <table className="w-full">
            <thead><tr><th className="th">Page</th><th className="th">Status</th><th className="th">Public link</th><th className="th" /></tr></thead>
            <tbody>
              {pages.map((p) => {
                const url = linksBase ? `${linksBase}/p/b/${p.Slug}` : '';
                const conn = byId.get(p.MailboxConnectionId);
                const blocked = conn ? !conn.canWriteCalendar : false;
                return (
                  <tr key={p.Id} className="row">
                    <td className="td"><span className="font-semibold">{p.Name}</span><span className="block text-[13px] text-ink-soft">{p.DurationMinutes} minutes</span></td>
                    <td className="td"><StatusBadge status={p.Status} />
                      {blocked && <p className="mt-1 text-[13px] text-negative" role="alert"><a className="font-semibold underline" href={`/api/mailbox/connect?calendar=${conn!.Id}`}>Reconnect to take bookings</a></p>}</td>
                    <td className="td">{url ? <><span className="break-all font-mono text-[13px]">{url}</span> <CopyLink url={url} /></> : <span className="text-ink-soft">Set a links address first</span>}</td>
                    <td className="td text-right"><Button variant="secondary" size="sm" onClick={() => setEditing(fromPage(p))}>Edit</Button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="border-t border-rule px-5 pb-2 pt-4">
        <h2 className="text-[19px] text-ink">Upcoming bookings</h2>
        <p className="text-[14px] text-ink-soft">Times are shown in {zone}.</p>
      </div>
      <div className="overflow-x-auto px-1 pb-3">
        {bookings.length === 0 ? <p className="px-4 py-3 text-[15px] text-ink-soft">Nothing booked yet.</p> : (
          <table className="w-full">
            <thead><tr><th className="th">When</th><th className="th">Contact</th><th className="th">Page</th><th className="th">Status</th><th className="th" /></tr></thead>
            <tbody>{bookings.map((b) => <BookingRowView key={b.Id} b={b} />)}</tbody>
          </table>
        )}
      </div>
    </div>
  );
}
