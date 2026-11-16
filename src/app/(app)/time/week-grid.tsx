'use client';

import { ChevronLeft, ChevronRight, Lock, Plus } from 'lucide-react';
import Link from 'next/link';
import { useRef, useState, useTransition } from 'react';
import { setWeekCellAction } from '@/app/actions';
import { usePalette } from '@/components/palette-data';
import { useAct, useToast } from '@/components/shell';
import { Button, Card, cx, PageHeader } from '@/components/ui';
import { fmtHours, parseDuration } from '@/platform/money';

interface Cell { date: string; minutes: number; billableMinutes: number; entryIds: string[]; locked: boolean }
interface GridRow {
  key: string; projectId: string; projectName: string | null; taskId: string | null; taskName: string | null;
  categoryId: string | null; categoryName: string | null; cells: Cell[];
}
export interface WeekGridData {
  from: string; to: string; days: { date: string; locked: boolean; totalMinutes: number }[]; rows: GridRow[]; totalMinutes: number; billableMinutes: number;
}
interface Props {
  grid: WeekGridData; today: string; prevWeek: string; nextWeek: string; allowFuture: boolean;
  tasks: { Id: string; Name: string; ProjectId: string }[];
}

const fmtDay = (d: string, o: Intl.DateTimeFormatOptions) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', ...o });
const rowLabel = (r: GridRow) => [r.projectName, r.taskName, r.categoryName].filter(Boolean).join(', ');
const navBtn = 'flex size-10 items-center justify-center rounded-md border border-rule bg-surface shadow-card hover:border-ink/40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink';

/** A week of time as a spreadsheet: type a duration in a cell and it saves on blur or Enter. Arrow keys move between cells. */
export function WeekGrid({ grid, today, prevWeek, nextWeek, allowFuture, tasks }: Props) {
  const act = useAct();
  const toast = useToast();
  const [, start] = useTransition();
  const tableRef = useRef<HTMLTableElement>(null);
  const [extra, setExtra] = useState<GridRow[]>([]);
  const [overrides, setOverrides] = useState<Record<string, number>>({});
  // New server data replaces every optimistic value (rounding may have changed what was typed).
  const [seen, setSeen] = useState(grid);
  if (seen !== grid) { setSeen(grid); setOverrides({}); }

  const known = new Set(grid.rows.map((r) => r.key));
  const rows = [...grid.rows, ...extra.filter((r) => !known.has(r.key))];
  const value = (r: GridRow, i: number) => overrides[`${r.key}|${i}`] ?? r.cells[i]!.minutes;
  const rowTotal = (r: GridRow) => r.cells.reduce((n, _, i) => n + value(r, i), 0);
  const dayTotal = (i: number) => rows.reduce((n, r) => n + value(r, i), 0);
  const total = grid.days.reduce((n, _, i) => n + dayTotal(i), 0);

  function save(r: GridRow, i: number, raw: string, input: HTMLInputElement) {
    const text = raw.trim();
    const minutes = text === '' ? 0 : parseDuration(text);
    const current = value(r, i);
    if (minutes == null) {
      toast({ tone: 'error', title: `"${text}" is not a duration.`, body: 'Type 1:30, 1.5 or 90m, or clear the cell to remove the time.' });
      input.value = current ? fmtHours(current) : '';
      return;
    }
    if (minutes === current) { input.value = current ? fmtHours(current) : ''; return; }
    const cellKey = `${r.key}|${i}`;
    setOverrides((o) => ({ ...o, [cellKey]: minutes }));
    start(async () => {
      const res = await act(setWeekCellAction({ date: grid.days[i]!.date, project: r.projectId, task: r.taskId, category: r.categoryId, minutes }));
      if (!res) setOverrides((o) => { const n = { ...o }; delete n[cellKey]; return n; });
      else if (res.warnings.length) toast({ title: 'Long day', body: res.warnings[0] });
    });
  }

  function move(ev: React.KeyboardEvent<HTMLElement>, r: number, c: number) {
    const el = ev.currentTarget;
    const isInput = el instanceof HTMLInputElement;
    const atStart = !isInput || (el.selectionStart === 0 && el.selectionEnd === 0);
    const atEnd = !isInput || el.selectionStart === el.value.length;
    const to = ev.key === 'ArrowUp' ? [r - 1, c] : ev.key === 'ArrowDown' ? [r + 1, c]
      : ev.key === 'ArrowLeft' && atStart ? [r, c - 1] : ev.key === 'ArrowRight' && atEnd ? [r, c + 1] : null;
    if (!to) return;
    const next = tableRef.current?.querySelector<HTMLElement>(`[data-cell="${to[0]}:${to[1]}"]`);
    if (!next) return;
    ev.preventDefault();
    next.focus();
    if (next instanceof HTMLInputElement) next.select();
  }

  return (
    <>
      <PageHeader title="Time" lead={<>Week of {fmtDay(grid.from, { month: 'long', day: 'numeric' })}. <strong className="num text-ink">{fmtHours(total)}</strong> logged, <strong className="num text-ink">{fmtHours(grid.billableMinutes)}</strong> billable.</>}
        actions={<>
          <Link href={`/time?view=week&week=${prevWeek}`} aria-label="Previous week" className={navBtn}><ChevronLeft className="size-4" /></Link>
          <Link href="/time?view=week" className="flex h-10 items-center rounded-md border border-rule bg-surface px-3.5 text-[15px] font-semibold shadow-card hover:border-ink/40">This week</Link>
          <Link href={`/time?view=week&week=${nextWeek}`} aria-label="Next week" className={navBtn}><ChevronRight className="size-4" /></Link>
        </>} />

      <Card className="overflow-x-auto">
        <table ref={tableRef} className="w-full min-w-[760px]" aria-label={`Time for the week of ${fmtDay(grid.from, { month: 'long', day: 'numeric' })}`}>
          <thead>
            <tr>
              <th className="th">Project, task and category</th>
              {grid.days.map((d) => (
                <th key={d.date} className={cx('th px-1 text-right', d.date === today && 'text-ink')}>
                  {fmtDay(d.date, { weekday: 'short' })} <span className="num font-normal">{fmtDay(d.date, { day: 'numeric' })}</span>
                  {d.locked && <Lock className="ml-1 inline size-3" aria-label="Closed period" />}
                </th>
              ))}
              <th className="th text-right">Total</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr><td colSpan={9} className="td py-8 text-center text-ink-soft">No time this week yet. Add a row below, then type a duration in a day.</td></tr>
            )}
            {rows.map((r, ri) => (
              <tr key={r.key} className="row">
                <th scope="row" className="td max-w-64 text-left font-normal">
                  <div className="truncate text-[14px] font-semibold text-ink" title={r.projectName ?? ''}>{r.projectName}</div>
                  <div className="truncate text-[13px] text-ink-soft">{[r.taskName, r.categoryName].filter(Boolean).join(' · ') || 'No task or category'}</div>
                </th>
                {r.cells.map((c, ci) => {
                  const day = fmtDay(c.date, { weekday: 'long', month: 'short', day: 'numeric' });
                  const label = `${rowLabel(r)}, ${day}`;
                  const shown = value(r, ci);
                  const cellCls = 'num h-9 w-full rounded-md border px-2 text-right text-[14px] focus:outline-none focus-visible:border-ink focus-visible:ring-2 focus-visible:ring-ink/30';
                  return (
                    <td key={c.date} className="td px-1 py-1.5">
                      {c.locked ? (
                        <span data-cell={`${ri}:${ci}`} tabIndex={0} onKeyDown={(e) => move(e, ri, ci)} aria-label={`${label}: ${fmtHours(shown)}, locked by a closed period`}
                          className={cx(cellCls, 'flex items-center justify-end gap-1 border-transparent bg-cloud-deep text-ink-soft')}>
                          <Lock className="size-3" aria-hidden />{shown ? fmtHours(shown) : ''}
                        </span>
                      ) : c.entryIds.length > 1 ? (
                        <Link data-cell={`${ri}:${ci}`} href={`/time?week=${grid.from}&day=${c.date}`} onKeyDown={(e) => move(e, ri, ci)}
                          aria-label={`${label}: ${fmtHours(shown)} in ${c.entryIds.length} entries. Open the day view to edit.`} title={`${c.entryIds.length} entries: edit in the day view`}
                          className={cx(cellCls, 'flex items-center justify-end border-rule bg-surface font-semibold text-ink underline decoration-rule underline-offset-4 hover:border-ink/40')}>
                          {fmtHours(shown)}
                        </Link>
                      ) : (
                        <input key={`${r.key}|${ci}|${shown}`} data-cell={`${ri}:${ci}`} aria-label={label} defaultValue={shown ? fmtHours(shown) : ''}
                          disabled={!allowFuture && c.date > today} placeholder={!allowFuture && c.date > today ? '' : '·'} autoComplete="off" inputMode="text"
                          onFocus={(e) => e.currentTarget.select()}
                          onBlur={(e) => save(r, ci, e.currentTarget.value, e.currentTarget)}
                          onKeyDown={(e) => {
                            if (e.key !== 'Enter') return move(e, ri, ci);
                            // Enter saves and moves down a row, as in a spreadsheet; on the last row it just saves.
                            e.preventDefault();
                            const below = tableRef.current?.querySelector<HTMLElement>(`[data-cell="${ri + 1}:${ci}"]`);
                            if (below) { below.focus(); if (below instanceof HTMLInputElement) below.select(); } else e.currentTarget.blur();
                          }}
                          className={cx(cellCls, 'border-transparent bg-transparent text-ink placeholder:text-ink-soft/40 hover:border-rule focus:bg-surface disabled:opacity-40')} />
                      )}
                    </td>
                  );
                })}
                <td className="td num text-right text-[14px] font-semibold">{fmtHours(rowTotal(r))}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-rule">
              <th scope="row" className="td text-left text-[14px] font-semibold text-ink">Day total</th>
              {grid.days.map((d, i) => <td key={d.date} className="td num px-1 text-right text-[14px] font-semibold">{fmtHours(dayTotal(i))}</td>)}
              <td className="td num text-right text-[15px] font-extrabold text-ink">{fmtHours(total)}</td>
            </tr>
            <tr>
              <th scope="row" className="td text-left text-[14px] text-ink-soft">Billable</th>
              <td colSpan={7} />
              <td className="td num text-right text-[14px] text-ink-soft">{fmtHours(grid.billableMinutes)}</td>
            </tr>
          </tfoot>
        </table>
      </Card>
      <p className="mt-2.5 px-1 text-[13px] text-ink-soft">Type 1:30, 1.5 or 90m. Enter or leaving the cell saves; clearing a cell removes the time. A cell with several entries opens the day view.</p>

      <AddRow tasks={tasks} onAdd={(r) => setExtra((x) => (x.some((e) => e.key === r.key) || known.has(r.key) ? x : [...x, r]))} days={grid.days} />
    </>
  );
}

function AddRow({ tasks, days, onAdd }: { tasks: Props['tasks']; days: WeekGridData['days']; onAdd: (r: GridRow) => void }) {
  const { projects, categories } = usePalette();
  const [project, setProject] = useState('');
  const [task, setTask] = useState('');
  const [category, setCategory] = useState(categories[0]?.Id ?? '');
  const projectTasks = tasks.filter((t) => t.ProjectId === project);
  function add(e: React.FormEvent) {
    e.preventDefault();
    const p = projects.find((x) => x.Id === project);
    if (!p) return;
    onAdd({
      key: [project, task, category].join('|'), projectId: project, projectName: p.Name, taskId: task || null,
      taskName: projectTasks.find((t) => t.Id === task)?.Name ?? null, categoryId: category || null,
      categoryName: categories.find((c) => c.Id === category)?.Name ?? null,
      cells: days.map((d) => ({ date: d.date, minutes: 0, billableMinutes: 0, entryIds: [], locked: d.locked })),
    });
    setTask('');
  }
  return (
    <Card className="mt-6 p-4">
      <form onSubmit={add} className="grid items-end gap-3 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)_auto]" aria-label="Add a row">
        <div><label className="label" htmlFor="wg-project">Project</label>
          <select id="wg-project" className="field" value={project} onChange={(e) => { setProject(e.target.value); setTask(''); }} required>
            <option value="" disabled>Choose a project</option>{projects.map((p) => <option key={p.Id} value={p.Id}>{p.Name}</option>)}
          </select>
        </div>
        <div><label className="label" htmlFor="wg-task">Task</label>
          <select id="wg-task" className="field" value={task} onChange={(e) => setTask(e.target.value)} disabled={!projectTasks.length}>
            <option value="">{projectTasks.length ? 'No task' : '—'}</option>{projectTasks.map((t) => <option key={t.Id} value={t.Id}>{t.Name}</option>)}
          </select>
        </div>
        <div><label className="label" htmlFor="wg-cat">Category</label>
          <select id="wg-cat" className="field" value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">None</option>{categories.map((c) => <option key={c.Id} value={c.Id}>{c.Name}</option>)}
          </select>
        </div>
        <Button variant="secondary" disabled={!project}><Plus className="size-4" aria-hidden />Add row</Button>
      </form>
    </Card>
  );
}
