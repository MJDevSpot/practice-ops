'use client';

import { Plus } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { useRouter } from 'next/navigation';
import { useRef, useState, useTransition } from 'react';
import { addCommentAction, completeTaskAction, createQuoteAction, logActivityAction, markPrivateAction, setQuoteStatusAction, type Result } from '@/app/(app)/crm/record-actions';
import { parseMoney, parseQuantity } from '@/platform/money';
import { useAct } from '../shell';
import { Button } from '../ui';
import type { FormField } from '../record-form';
import type { LogForm, Target } from './record-logic';

/** Client pieces of the record pages: log-activity, task and privacy buttons, comments, uploads, small action dialogs. */

const TYPES: LogForm['type'][] = ['Note', 'Call', 'Meeting', 'Email', 'Task'];

/** Log a call, meeting, email, note or task on this record. Tasks get a due date. */
export function LogActivityForm({ target }: { target: Target }) {
  const [type, setType] = useState<LogForm['type']>('Note');
  const [pending, start] = useTransition();
  const act = useAct();
  const form = useRef<HTMLFormElement>(null);
  function submit(fd: FormData) {
    const f: LogForm = { type, subject: String(fd.get('subject') ?? ''), body: String(fd.get('body') ?? ''), dueDate: String(fd.get('dueDate') ?? '') };
    start(async () => { if (await act(logActivityAction(target, f), 'Activity logged')) form.current?.reset(); });
  }
  return (
    <form ref={form} action={submit} className="grid gap-3">
      <div role="radiogroup" aria-label="Activity type" className="flex flex-wrap gap-1.5">
        {TYPES.map((t) => (
          <button key={t} type="button" role="radio" aria-checked={type === t} onClick={() => setType(t)}
            className={`h-8 rounded-md border px-3 text-[13px] font-semibold ${type === t ? 'border-ink bg-navy text-white' : 'border-rule bg-surface text-ink hover:border-ink/40'}`}>{t}</button>
        ))}
      </div>
      <div>
        <label className="label" htmlFor="la-subject">Subject</label>
        <input id="la-subject" name="subject" className="field" required autoComplete="off" />
      </div>
      <div>
        <label className="label" htmlFor="la-body">Notes</label>
        <textarea id="la-body" name="body" className="field h-20 py-2" />
      </div>
      {type === 'Task' && (
        <div>
          <label className="label" htmlFor="la-due">Due date</label>
          <input id="la-due" name="dueDate" type="date" className="field" />
        </div>
      )}
      <div className="flex justify-end"><Button variant="primary" disabled={pending}>{pending ? 'Saving…' : type === 'Task' ? 'Add task' : 'Log activity'}</Button></div>
    </form>
  );
}

/** Complete an open task, or hide the text of an activity you own. */
export function ActivityButtons({ target, activity, canComplete, canPrivate }: { target: Target; activity: string; canComplete: boolean; canPrivate: boolean }) {
  const [pending, start] = useTransition();
  const act = useAct();
  return (
    <span className="flex gap-2">
      {canComplete && <Button size="sm" disabled={pending} onClick={() => start(async () => { await act(completeTaskAction(target, activity), 'Task completed'); })}>Mark done</Button>}
      {canPrivate && (
        <Button size="sm" variant="ghost" disabled={pending}
          onClick={() => { if (confirm('Make this private? The text is removed for everyone, including you.')) start(async () => { await act(markPrivateAction(target, activity), 'Made private'); }); }}>Make private</Button>
      )}
    </span>
  );
}

export function CommentForm({ target }: { target: Target }) {
  const [pending, start] = useTransition();
  const act = useAct();
  const form = useRef<HTMLFormElement>(null);
  return (
    <form ref={form} className="mt-3 grid gap-2" action={(fd) => { const body = String(fd.get('body') ?? ''); start(async () => { if (await act(addCommentAction(target, body), 'Comment added')) form.current?.reset(); }); }}>
      <label className="label" htmlFor="cm-body">Add a comment</label>
      <textarea id="cm-body" name="body" className="field h-16 py-2" required />
      <div className="flex justify-end"><Button size="sm" disabled={pending}>{pending ? 'Posting…' : 'Comment'}</Button></div>
    </form>
  );
}

/** Uploads one file through /api/files, which checks the same read and write rules as the record. */
export function UploadForm({ target }: { target: Target }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  function submit(fd: FormData) {
    const file = fd.get('file');
    if (!(file instanceof File) || !file.size) return setError('Choose a file first.');
    setError(null);
    const body = new FormData();
    body.set('targetType', target.type); body.set('targetId', target.id); body.set('file', file);
    start(async () => {
      const res = await fetch('/api/files', { method: 'POST', body }).catch(() => null);
      const json = (await res?.json().catch(() => null)) as { ok?: boolean; error?: { message?: string } } | null;
      if (!json?.ok) return setError(json?.error?.message ?? 'The upload failed. Try again.');
      form.current?.reset();
      router.refresh();
    });
  }
  return (
    <form ref={form} action={submit} className="mt-3 grid gap-2">
      <label className="label" htmlFor="up-file">Attach a file</label>
      <input id="up-file" name="file" type="file" className="text-[14px] text-ink-soft file:mr-3 file:rounded-md file:border file:border-rule file:bg-surface file:px-3 file:py-1.5 file:text-ink" />
      {error && <p role="alert" className="text-[14px] font-semibold text-signal">{error}</p>}
      <div className="flex justify-end"><Button size="sm" disabled={pending}>{pending ? 'Uploading…' : 'Attach'}</Button></div>
    </form>
  );
}

/** A small dialog form that calls one record action. Money fields are typed in dollars, quantities as 1.5. */
export function ActionDialog<I>({ title, trigger, fields, target, action, fixed, lead, done }: {
  title: string; trigger: string; fields: FormField[]; target: Target; fixed?: Partial<I>; lead?: string; done?: string;
  action: (target: Target, input: I) => Promise<Result<unknown>>;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const act = useAct();
  function submit(fd: FormData) {
    setError(null);
    const v: Record<string, unknown> = {};
    for (const f of fields) {
      const raw = String(fd.get(f.name) ?? '').trim();
      if (!raw) continue;
      if (f.type === 'money') { const c = parseMoney(raw); if (c == null) return setError(`${f.label} should be an amount like 4,000 or 4000.50.`); v[f.name] = c; }
      else if (f.type === 'quantity') { const q = parseQuantity(raw); if (q == null) return setError(`${f.label} should be a number like 6 or 1.5.`); v[f.name] = q; }
      else v[f.name] = raw;
    }
    start(async () => { if (await act(action(target, { ...fixed, ...v } as I), done ?? `${title}: saved`)) setOpen(false); });
  }
  return (
    <Dialog.Root open={open} onOpenChange={(o) => { setOpen(o); setError(null); }}>
      <Dialog.Trigger asChild><Button size="sm"><Plus className="size-3.5" aria-hidden />{trigger}</Button></Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 animate-fade bg-navy-deep/40 backdrop-blur-[2px]" />
        <Dialog.Content className="fixed left-1/2 top-[10vh] z-50 max-h-[82vh] w-[min(520px,calc(100vw-2rem))] -translate-x-1/2 animate-rise overflow-y-auto rounded-xl border border-rule bg-surface p-6 shadow-pop">
          <Dialog.Title className="font-display text-[22px] font-extrabold text-ink">{title}</Dialog.Title>
          <Dialog.Description className="mt-1 text-[15px] text-ink-soft">{lead ?? 'Fields marked required must be filled in.'}</Dialog.Description>
          <form action={submit} className="mt-5 grid grid-cols-2 gap-x-4 gap-y-3.5">
            {fields.map((f, i) => (
              <div key={f.name} className={f.half ? 'col-span-1' : 'col-span-2'}>
                <label className="label" htmlFor={`ad-${f.name}`}>{f.label}{f.required && <span className="font-normal"> (required)</span>}</label>
                {f.type === 'select' ? (
                  <select id={`ad-${f.name}`} name={f.name} className="field" required={f.required} defaultValue={f.default ?? ''}>
                    {!f.required && <option value="">None</option>}{f.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                ) : (
                  <input id={`ad-${f.name}`} name={f.name} className={`field ${f.type === 'money' || f.type === 'quantity' ? 'num' : ''}`} required={f.required} defaultValue={f.default} autoFocus={i === 0} autoComplete="off"
                    inputMode={f.type === 'money' || f.type === 'quantity' ? 'decimal' : undefined} placeholder={f.type === 'money' ? '0.00' : undefined} />
                )}
                {f.help && <p className="mt-1 text-[13px] text-ink-soft">{f.help}</p>}
              </div>
            ))}
            {error && <p role="alert" className="col-span-2 rounded-md bg-signal-wash px-3 py-2 text-[14px] font-semibold text-signal">{error}</p>}
            <div className="col-span-2 mt-2 flex justify-end gap-2">
              <Dialog.Close asChild><Button type="button" variant="ghost">Cancel</Button></Dialog.Close>
              <Button variant="primary" disabled={pending}>{pending ? 'Saving…' : 'Save'}</Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

const NEXT: Record<string, ('Sent' | 'Accepted' | 'Declined' | 'Expired')[]> = { Draft: ['Sent', 'Accepted'], Sent: ['Accepted', 'Declined', 'Expired'] };

/** The status moves a quote can make from where it is. */
export function QuoteStatusButtons({ target, quote, status }: { target: Target; quote: string; status: string }) {
  const [pending, start] = useTransition();
  const act = useAct();
  const next = NEXT[status] ?? [];
  if (!next.length) return null;
  return (
    <span className="flex flex-wrap gap-1.5">
      {next.map((s) => <Button key={s} size="sm" variant="ghost" disabled={pending} onClick={() => start(async () => { await act(setQuoteStatusAction(target, quote, s), `Quote ${s.toLowerCase()}`); })}>Mark {s.toLowerCase()}</Button>)}
    </span>
  );
}

/** A Draft quote on this deal, copying the deal lines when there are any. */
export function CreateQuoteButton({ target, copyLines }: { target: Target; copyLines: boolean }) {
  const [pending, start] = useTransition();
  const act = useAct();
  return <Button size="sm" disabled={pending} onClick={() => start(async () => { await act(createQuoteAction(target, copyLines), 'Quote created'); })}><Plus className="size-3.5" aria-hidden />New quote</Button>;
}

/** A small button on one row of a related list: remove from a list, end a relationship, leave a sequence. */
export function RowAction({ target, action, arg, label, done, confirmText }: {
  target: Target; action: (target: Target, arg: string) => Promise<Result<unknown>>; arg: string; label: string; done: string; confirmText?: string;
}) {
  const [pending, start] = useTransition();
  const act = useAct();
  return (
    <Button size="sm" variant="ghost" disabled={pending} className="shrink-0"
      onClick={() => { if (!confirmText || confirm(confirmText)) start(async () => { await act(action(target, arg), done); }); }}>{label}</Button>
  );
}
