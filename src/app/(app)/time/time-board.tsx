'use client';

import { ChevronLeft, ChevronRight, Lock, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useMemo, useOptimistic, useRef, useState, useTransition } from 'react';
import { deleteTimeAction, logTimeAction, restoreAction, updateTimeAction } from '@/app/actions';
import { usePalette } from '@/components/palette-data';
import { useAct, useToast } from '@/components/shell';
import { Button, Card, cx, EmptyState, PageHeader, ViaAgent } from '@/components/ui';
import { fmtHours, parseDuration } from '@/platform/money';

interface Entry {
  Id: string; WorkDate: string; DurationMinutes: number; ProjectId: string; ProjectName: string | null; TaskName: string | null;
  CategoryName: string | null; Description: string | null; IsBillable: boolean; Status: string; Source: string; pending?: boolean;
}
interface Props {
  from: string; today: string; prevWeek: string; nextWeek: string; entries: Entry[]; tasks: { Id: string; Name: string; ProjectId: string }[];
  prefill: { project?: string; minutes?: number }; requireCategory: boolean; initialDay?: string;
}
type Change = { add: Entry } | { remove: string } | { patch: Partial<Entry> & { Id: string } };

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const fmtDay = (d: string, o: Intl.DateTimeFormatOptions) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', ...o });

export function TimeBoard({ from, today, prevWeek, nextWeek, entries, tasks, prefill, requireCategory, initialDay }: Props) {
  const act = useAct();
  const toast = useToast();
  const [, start] = useTransition();
  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(from, i)), [from]);
  const [list, change] = useOptimistic(entries, (cur: Entry[], c: Change) =>
    'add' in c ? [c.add, ...cur] : 'remove' in c ? cur.filter((e) => e.Id !== c.remove) : cur.map((e) => (e.Id === c.patch.Id ? { ...e, ...c.patch } : e)));

  const [date, setDate] = useState(initialDay && days.includes(initialDay) ? initialDay : days.includes(today) ? today : days[0]!);
  const [project, setProject] = useState(prefill.project ?? '');
  const [duration, setDuration] = useState(prefill.minutes ? fmtHours(prefill.minutes) : '');
  const formRef = useRef<HTMLFormElement>(null);
  const durationRef = useRef<HTMLInputElement>(null);
  const minutes = parseDuration(duration);
  const projectTasks = tasks.filter((t) => t.ProjectId === project);

  const total = list.reduce((n, e) => n + e.DurationMinutes, 0);
  const billable = list.reduce((n, e) => n + (e.IsBillable ? e.DurationMinutes : 0), 0);
  const byDay = (d: string) => list.filter((e) => e.WorkDate === d);
  const max = Math.max(60, ...days.map((d) => byDay(d).reduce((n, e) => n + e.DurationMinutes, 0)));
  const grid = useMemo(() => {
    const m = new Map<string, { name: string; cells: number[] }>();
    for (const e of list) {
      const row = m.get(e.ProjectId) ?? { name: e.ProjectName ?? '', cells: Array<number>(7).fill(0) };
      row.cells[days.indexOf(e.WorkDate)]! += e.DurationMinutes;
      m.set(e.ProjectId, row);
    }
    return [...m.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name));
  }, [list, days]);

  function submit(fd: FormData) {
    if (!minutes || !project) return;
    const sel = (name: string) => (formRef.current?.elements.namedItem(name) as HTMLSelectElement | null);
    const text = (name: string) => sel(name)?.selectedOptions[0]?.text ?? null;
    const input = { project, task: String(fd.get('task') || '') || undefined, category: String(fd.get('category') || '') || undefined, minutes, date, description: String(fd.get('description') || '') || undefined };
    const optimistic: Entry = {
      Id: `tmp-${Date.now()}`, WorkDate: date, DurationMinutes: minutes, ProjectId: project, ProjectName: text('project'), TaskName: input.task ? text('task') : null,
      CategoryName: input.category ? text('category') : null, Description: input.description ?? null, IsBillable: true, Status: 'Approved', Source: 'Screen', pending: true,
    };
    setDuration('');
    (formRef.current?.elements.namedItem('description') as HTMLInputElement).value = '';
    durationRef.current?.focus();
    start(async () => {
      change({ add: optimistic });
      const r = await act(logTimeAction(input));
      if (r?.warnings.length) toast({ title: 'Long day', body: r.warnings[0] });
    });
  }

  const remove = (e: Entry) => start(async () => {
    change({ remove: e.Id });
    await act(deleteTimeAction(e.Id), () => ({ title: `Deleted ${fmtHours(e.DurationMinutes)} on ${e.ProjectName}`, action: { label: 'Undo', run: () => void restoreAction('TimeEntry', e.Id) } }));
  });
  const patch = (e: Entry, p: { DurationMinutes?: number; Description?: string | null }) => start(async () => {
    change({ patch: { Id: e.Id, ...p } });
    await act(updateTimeAction(e.Id, p));
  });

  return (
    <>
      <PageHeader title="Time" lead={<>Week of {fmtDay(from, { month: 'long', day: 'numeric' })}. <strong className="num text-ink">{fmtHours(total)}</strong> logged, <strong className="num text-ink">{fmtHours(billable)}</strong> billable.</>}
        actions={<>
          <Link href={`/time?week=${prevWeek}`} aria-label="Previous week" className="flex size-10 items-center justify-center rounded-md border border-rule bg-surface shadow-card hover:border-ink/40"><ChevronLeft className="size-4" /></Link>
          <Link href="/time" className="flex h-10 items-center rounded-md border border-rule bg-surface px-3.5 text-[15px] font-semibold shadow-card hover:border-ink/40">This week</Link>
          <Link href={`/time?week=${nextWeek}`} aria-label="Next week" className="flex size-10 items-center justify-center rounded-md border border-rule bg-surface shadow-card hover:border-ink/40"><ChevronRight className="size-4" /></Link>
        </>} />

      {/* Week strip: pick the day you are logging for. */}
      <div className="mb-4 grid grid-cols-7 gap-2" role="radiogroup" aria-label="Day">
        {days.map((d) => {
          const mins = byDay(d).reduce((n, e) => n + e.DurationMinutes, 0);
          const future = d > today;
          return (
            <button key={d} role="radio" aria-checked={date === d} disabled={future} onClick={() => setDate(d)}
              className={cx('group relative overflow-hidden rounded-lg border px-2 pb-2 pt-2.5 text-left transition-all md:px-3.5', date === d ? 'border-ink bg-surface shadow-card ring-1 ring-ink' : 'border-rule bg-surface/60 hover:border-ink/40 hover:bg-surface', future && 'opacity-45')}>
              <div className="text-[12px] font-semibold uppercase tracking-wider text-ink-soft">{fmtDay(d, { weekday: 'short' })}{d === today && <span className="ml-1.5 normal-case tracking-normal text-ink">today</span>}</div>
              <div className="num mt-0.5 font-display text-[19px] font-extrabold text-ink">{mins ? fmtHours(mins) : <span className="text-ink-soft/50">0:00</span>}</div>
              <div className="mt-2 h-1 rounded-full bg-cloud-deep"><div className="h-full rounded-full bg-navy transition-[width] duration-500" style={{ width: `${(mins / max) * 100}%` }} /></div>
            </button>
          );
        })}
      </div>

      <Card className="mb-8 p-4">
        <form ref={formRef} action={submit} className="grid items-end gap-3 lg:grid-cols-[6.5rem_minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.6fr)_auto]">
          <div><label className="label" htmlFor="q-dur">Duration</label>
            <input id="q-dur" ref={durationRef} className={cx('field num', duration && !minutes && 'border-signal focus:border-signal')} placeholder="1:30" value={duration} onChange={(e) => setDuration(e.target.value)} autoFocus inputMode="text" autoComplete="off" aria-describedby="q-dur-help" />
          </div>
          <ProjectSelect value={project} onChange={setProject} />
          <div><label className="label" htmlFor="q-task">Task</label>
            <select id="q-task" name="task" className="field" disabled={!projectTasks.length} defaultValue=""><option value="">{projectTasks.length ? 'No task' : '—'}</option>{projectTasks.map((t) => <option key={t.Id} value={t.Id}>{t.Name}</option>)}</select>
          </div>
          <CategorySelect required={requireCategory} />
          <div><label className="label" htmlFor="q-desc">Note</label><input id="q-desc" name="description" className="field" placeholder="What you did" autoComplete="off" /></div>
          <Button variant="primary" disabled={!minutes || !project}>Log {minutes ? fmtHours(minutes) : 'time'}</Button>
        </form>
        <p id="q-dur-help" className="mt-2.5 text-[13px] text-ink-soft">
          Logging for <strong className="text-ink">{fmtDay(date, { weekday: 'long', month: 'short', day: 'numeric' })}</strong>. Type 1:30, 1.5 or 90m. {duration && !minutes && <span className="font-semibold text-signal">That is not a duration yet.</span>}
        </p>
      </Card>

      {list.length === 0 ? (
        <Card><EmptyState title="No time logged this week">Type a duration above and press Enter. Cost is calculated from the internal rate the moment an entry is saved.</EmptyState></Card>
      ) : (
        <div className="grid gap-8 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
          <div className="space-y-5">
            {[...days].reverse().filter((d) => byDay(d).length).map((d) => (
              <section key={d} aria-label={fmtDay(d, { weekday: 'long' })}>
                <div className="mb-2 flex items-baseline justify-between px-1">
                  <h2 className="text-[16px] text-ink">{fmtDay(d, { weekday: 'long', month: 'short', day: 'numeric' })}</h2>
                  <span className="num text-[14px] font-semibold text-ink-soft">{fmtHours(byDay(d).reduce((n, e) => n + e.DurationMinutes, 0))}</span>
                </div>
                <Card className="divide-y divide-rule-soft">
                  {byDay(d).map((e) => <Row key={e.Id} e={e} onDelete={() => remove(e)} onPatch={(p) => patch(e, p)} />)}
                </Card>
              </section>
            ))}
          </div>
          <section aria-labelledby="h-grid">
            <h2 id="h-grid" className="mb-2 px-1 text-[16px] text-ink">Week by project</h2>
            <Card className="overflow-x-auto">
              <table className="w-full">
                <thead><tr><th className="th">Project</th>{days.map((d) => <th key={d} className="th px-1 text-right">{fmtDay(d, { weekday: 'narrow' })}</th>)}<th className="th text-right">Total</th></tr></thead>
                <tbody>
                  {grid.map(([id, r]) => (
                    <tr key={id} className="row">
                      <td className="td max-w-28 truncate pr-1 text-[14px] font-semibold" title={r.name}>{r.name}</td>
                      {r.cells.map((m, i) => <td key={i} className="td num px-1 text-right text-[13px]">{m ? fmtHours(m) : <span className="text-rule">·</span>}</td>)}
                      <td className="td num text-right text-[14px] font-semibold">{fmtHours(r.cells.reduce((a, b) => a + b, 0))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          </section>
        </div>
      )}
    </>
  );
}

function Row({ e, onDelete, onPatch }: { e: Entry; onDelete: () => void; onPatch: (p: { DurationMinutes?: number; Description?: string | null }) => void }) {
  const locked = e.Status === 'Locked';
  return (
    <div className={cx('group flex items-center gap-3 px-4 py-2.5 transition-opacity', e.pending && 'opacity-60')}>
      <input aria-label="Duration" defaultValue={fmtHours(e.DurationMinutes)} key={e.DurationMinutes} disabled={locked || e.pending}
        onBlur={(ev) => { const m = parseDuration(ev.target.value); if (m && m !== e.DurationMinutes) onPatch({ DurationMinutes: m }); else ev.target.value = fmtHours(e.DurationMinutes); }}
        onKeyDown={(ev) => { if (ev.key === 'Enter') ev.currentTarget.blur(); }}
        className="num w-16 rounded-md border border-transparent bg-transparent px-2 py-1 text-right font-display text-[17px] font-extrabold text-ink hover:border-rule focus:border-ink focus:bg-surface focus:outline-none" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[15px]">
          <Link href={`/projects/${e.ProjectId}`} className="truncate font-semibold hover:underline">{e.ProjectName}</Link>
          {e.TaskName && <span className="truncate text-ink-soft">{e.TaskName}</span>}
          {e.Source === 'Agent' && <ViaAgent />}
        </div>
        <input aria-label="Note" defaultValue={e.Description ?? ''} placeholder="Add a note" disabled={locked || e.pending}
          onBlur={(ev) => { if (ev.target.value !== (e.Description ?? '')) onPatch({ Description: ev.target.value || null }); }}
          onKeyDown={(ev) => { if (ev.key === 'Enter') ev.currentTarget.blur(); }}
          className="-ml-1.5 w-full rounded border border-transparent bg-transparent px-1.5 py-0.5 text-[14px] text-ink-soft placeholder:text-ink-soft/50 hover:border-rule focus:border-ink focus:bg-surface focus:text-ink focus:outline-none" />
      </div>
      {e.CategoryName && <span className="hidden whitespace-nowrap rounded-full bg-cloud-deep px-2.5 py-0.5 text-[13px] font-semibold text-ink-soft sm:block">{e.CategoryName}</span>}
      {!e.IsBillable && <span className="hidden whitespace-nowrap text-[13px] text-ink-soft md:block">Not billable</span>}
      {locked
        ? <Lock className="size-4 text-ink-soft" aria-label="Locked by a closed period" />
        : <button onClick={onDelete} disabled={e.pending} aria-label={`Delete ${fmtHours(e.DurationMinutes)} on ${e.ProjectName}`} className="rounded p-1.5 text-ink-soft opacity-0 transition-opacity hover:bg-signal-wash hover:text-signal focus:opacity-100 group-hover:opacity-100"><Trash2 className="size-4" /></button>}
    </div>
  );
}


function ProjectSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { projects } = usePalette();
  return (
    <div><label className="label" htmlFor="q-project">Project</label>
      <select id="q-project" name="project" className="field" value={value} onChange={(e) => onChange(e.target.value)} required>
        <option value="" disabled>Choose a project</option>{projects.map((p) => <option key={p.Id} value={p.Id}>{p.Name}</option>)}
      </select>
    </div>
  );
}
function CategorySelect({ required }: { required: boolean }) {
  const { categories } = usePalette();
  return (
    <div><label className="label" htmlFor="q-cat">Category</label>
      <select id="q-cat" name="category" className="field" required={required} defaultValue={categories[0]?.Id ?? ''}>
        {!required && <option value="">None</option>}{categories.map((c) => <option key={c.Id} value={c.Id}>{c.Name}</option>)}
      </select>
    </div>
  );
}
