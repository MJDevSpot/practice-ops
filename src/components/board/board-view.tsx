'use client';

import { CheckSquare, Link2, MessageSquare, Settings2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { createCardAction, moveCardAction } from '@/app/actions';
import { useAct, useToast } from '@/components/shell';
import { Button, cx, PageHeader, ViaAgent } from '@/components/ui';
import { CardDialog } from './card-dialog';
import { ColumnSettings } from './column-settings';
import { type BoardViewData, type CardData, type ColumnData, FIELD, FOCUS, fmtDue, useToday } from './shared';

interface Anchor { after?: string; before?: string }

function recount(col: ColumnData, cards: CardData[]): ColumnData {
  return { ...col, cards, count: cards.length, overLimit: !!col.WipLimit && cards.length > col.WipLimit };
}

/** Put a card in a column next to an anchor card (or at the bottom when there is no anchor). */
function place(list: ColumnData[], cardId: string, colId: string, anchor: Anchor): ColumnData[] {
  const card = list.flatMap((c) => c.cards).find((c) => c.Id === cardId);
  if (!card) return list;
  return list.map((col) => {
    const rest = col.cards.filter((c) => c.Id !== cardId);
    if (col.Id !== colId) return recount(col, rest);
    let idx = rest.length;
    if (anchor.after) { const i = rest.findIndex((c) => c.Id === anchor.after); if (i >= 0) idx = i + 1; }
    else if (anchor.before) { const i = rest.findIndex((c) => c.Id === anchor.before); if (i >= 0) idx = i; }
    const next = [...rest];
    next.splice(idx, 0, { ...card, ColumnId: colId });
    return recount(col, next);
  });
}

export function BoardView({ view }: { view: BoardViewData }) {
  const router = useRouter();
  const act = useAct();
  const toast = useToast();
  const today = useToday();
  const canEdit = view.can.editCards;

  const [seen, setSeen] = useState(view.columns);
  const [cols, setCols] = useState(view.columns);
  if (seen !== view.columns) { setSeen(view.columns); setCols(view.columns); }

  const [assignee, setAssignee] = useState('');
  const [label, setLabel] = useState('');
  const [project, setProject] = useState('');
  const [active, setActive] = useState(view.columns[0]?.Id ?? '');
  const [openId, setOpenId] = useState<string | null>(null);
  const [showColumns, setShowColumns] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ col: string; index: number } | null>(null);
  const activeId = cols.some((c) => c.Id === active) ? active : (cols[0]?.Id ?? '');

  const filtering = !!assignee || !!label || !!project;
  const visible = (col: ColumnData) => col.cards.filter((c) => {
    if (assignee === '__none' ? c.AssigneeId : assignee && c.AssigneeId !== assignee) return false;
    if (label && !(c.Labels ?? []).includes(label)) return false;
    if (project === '__none' ? c.links.some((l) => l.projectId) : project && !c.links.some((l) => l.projectId === project)) return false;
    return true;
  });
  const openCard = cols.flatMap((c) => c.cards).find((c) => c.Id === openId) ?? null;

  async function move(cardId: string, colId: string, anchor: Anchor) {
    const before = cols;
    setCols(place(before, cardId, colId, anchor));
    const r = await moveCardAction({ card: cardId, column: colId, ...(anchor.after ? { afterCard: anchor.after } : {}), ...(anchor.before && !anchor.after ? { beforeCard: anchor.before } : {}) });
    if (!r.ok) {
      setCols(before);
      toast({ tone: 'error', title: r.error.message, body: r.error.hint });
      return;
    }
    if (r.data.warnings.length) toast({ title: 'Moved, with a notice', body: r.data.warnings.join(' ') });
    router.refresh();
  }

  function indexFromPointer(list: HTMLElement, y: number): number {
    const items = [...list.querySelectorAll<HTMLElement>('[data-card-id]')].filter((el) => el.dataset.cardId !== dragId);
    const i = items.findIndex((el) => { const r = el.getBoundingClientRect(); return y < r.top + r.height / 2; });
    return i < 0 ? items.length : i;
  }

  function onDrop(col: ColumnData, e: React.DragEvent<HTMLElement>) {
    e.preventDefault();
    const id = dragId;
    setDragId(null);
    setDropAt(null);
    if (!id) return;
    const vis = visible(col).filter((c) => c.Id !== id);
    const index = indexFromPointer(e.currentTarget, e.clientY);
    const anchor: Anchor = index > 0 ? { after: vis[index - 1]?.Id } : vis[0] ? { before: vis[0].Id } : {};
    void move(id, col.Id, anchor);
  }

  return (
    <>
      <PageHeader
        title={view.board.Name}
        lead={view.board.Description ?? 'Cards that link to projects, tasks, accounts and web pages.'}
        actions={
          <>
            {view.boards.length > 1 && (
              <select aria-label="Board" value={view.board.Id} onChange={(e) => router.push(`/board?board=${e.target.value}`)} className={FIELD}>
                {view.boards.map((b) => <option key={b.Id} value={b.Id}>{b.Name}</option>)}
              </select>
            )}
            {view.can.configure && <Button size="sm" onClick={() => setShowColumns(true)}><Settings2 className="size-4" aria-hidden />Columns</Button>}
          </>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-3 text-[14px] text-ink-soft">
        <label className="flex items-center gap-2">Person
          <select value={assignee} onChange={(e) => setAssignee(e.target.value)} className={FIELD}>
            <option value="">All</option>
            <option value="__none">Unassigned</option>
            {view.people.map((p) => <option key={p.Id} value={p.Id}>{p.Name}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2">Label
          <select value={label} onChange={(e) => setLabel(e.target.value)} className={FIELD}>
            <option value="">All</option>
            {view.labelOptions.map((l) => <option key={l} value={l}>{l}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2">Project
          <select value={project} onChange={(e) => setProject(e.target.value)} className={cx(FIELD, 'max-w-56')}>
            <option value="">All</option>
            <option value="__none">No project</option>
            {view.projects.map((p) => <option key={p.Id} value={p.Id}>{p.Name}</option>)}
          </select>
        </label>
        {filtering && <Button variant="ghost" size="sm" onClick={() => { setAssignee(''); setLabel(''); setProject(''); }}>Clear filters</Button>}
        {!canEdit && <span>You can look but not change cards.</span>}
      </div>

      <label className="mb-3 flex items-center gap-2 text-[14px] text-ink-soft md:hidden">Column
        <select value={activeId} onChange={(e) => setActive(e.target.value)} className={cx(FIELD, 'flex-1')}>
          {cols.map((c) => <option key={c.Id} value={c.Id}>{c.Name} ({c.count})</option>)}
        </select>
      </label>

      <div className="flex gap-4 md:overflow-x-auto md:pb-4">
        {cols.map((col) => {
          const vis = visible(col);
          return (
            <section
              key={col.Id}
              aria-label={col.Name}
              className={cx('min-w-0 flex-col rounded-xl border border-rule bg-cloud-deep p-3 md:flex md:min-w-56 md:flex-1 md:basis-64', col.Id === activeId ? 'flex w-full' : 'hidden')}
            >
              <header className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
                <h2 className="text-[16px] text-ink">{col.Name}</h2>
                <span className="num text-[13px] text-ink-soft">{col.WipLimit ? `${col.count} / ${col.WipLimit}` : col.count}</span>
                {col.IsDoneColumn && <span className="rounded-full bg-surface px-2 py-0.5 text-[12px] font-semibold text-ink ring-1 ring-inset ring-rule">Done</span>}
                {col.overLimit && <span className="rounded-full bg-signal-wash px-2 py-0.5 text-[12px] font-semibold text-signal">Over limit</span>}
              </header>
              {canEdit && <QuickAdd column={col} onAdded={() => router.refresh()} />}
              <ul
                className="min-h-16 flex-1 space-y-2"
                onDragOver={(e) => {
                  if (!dragId) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  const index = indexFromPointer(e.currentTarget, e.clientY);
                  if (dropAt?.col !== col.Id || dropAt.index !== index) setDropAt({ col: col.Id, index });
                }}
                onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropAt(null); }}
                onDrop={(e) => onDrop(col, e)}
              >
                {vis.length === 0 && <li className="px-1 py-4 text-center text-[14px] text-ink-soft">{filtering ? 'No matching cards' : 'No cards'}</li>}
                {(() => {
                  const shown = vis.filter((c) => c.Id !== dragId);
                  return vis.map((card) => {
                    const i = vis.indexOf(card);
                    const marker = dropAt?.col === col.Id && card.Id !== dragId && shown.indexOf(card) === dropAt.index;
                    return (
                      <li key={card.Id} className="list-none">
                        {marker && <div aria-hidden className="mb-2 h-1 rounded bg-ink" />}
                        <CardFace
                          card={card}
                          column={col}
                          columns={cols}
                          today={today}
                          canEdit={canEdit}
                          dragging={dragId === card.Id}
                          prev={vis[i - 1]}
                          next={vis[i + 1]}
                          onOpen={() => setOpenId(card.Id)}
                          onDragStart={() => setDragId(card.Id)}
                          onDragEnd={() => { setDragId(null); setDropAt(null); }}
                          onMove={(colId, anchor) => void move(card.Id, colId, anchor)}
                        />
                      </li>
                    );
                  });
                })()}
                {dropAt?.col === col.Id && dropAt.index >= vis.filter((c) => c.Id !== dragId).length && <li aria-hidden className="h-1 list-none rounded bg-ink" />}
              </ul>
            </section>
          );
        })}
      </div>

      {openCard && (
        <CardDialog
          key={openCard.Id}
          card={openCard}
          view={view}
          canEdit={canEdit}
          onClose={() => setOpenId(null)}
          onChanged={() => router.refresh()}
        />
      )}
      {showColumns && <ColumnSettings boardId={view.board.Id} columns={cols} onClose={() => setShowColumns(false)} onChanged={() => router.refresh()} />}
    </>
  );
}

function QuickAdd({ column, onAdded }: { column: ColumnData; onAdded: () => void }) {
  const act = useAct();
  const toast = useToast();
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const t = title.trim();
    if (!t || busy) return;
    setBusy(true);
    const d = await act(createCardAction({ title: t, column: column.Id, position: 'top' }));
    setBusy(false);
    if (!d) return;
    setTitle('');
    if (d.warnings.length) toast({ title: 'Card added, with a notice', body: d.warnings.join(' ') });
    onAdded();
  }
  return (
    <form onSubmit={submit} className="mb-3">
      <input
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        disabled={busy}
        placeholder="Add a card and press Enter"
        aria-label={`Add a card to ${column.Name}`}
        className={cx(FIELD, 'w-full')}
      />
    </form>
  );
}

function CardFace({ card, column, columns, today, canEdit, dragging, prev, next, onOpen, onDragStart, onDragEnd, onMove }: {
  card: CardData; column: ColumnData; columns: ColumnData[]; today: string; canEdit: boolean; dragging: boolean; prev?: CardData; next?: CardData;
  onOpen: () => void; onDragStart: () => void; onDragEnd: () => void; onMove: (colId: string, anchor: Anchor) => void;
}) {
  const checklist = card.Checklist ?? [];
  const doneItems = checklist.filter((i) => i.done).length;
  const overdue = !!card.DueDate && !!today && card.DueDate.slice(0, 10) < today && !column.IsDoneColumn && !card.CompletedDate;
  return (
    <div
      data-card-id={card.Id}
      draggable={canEdit}
      onDragStart={(e) => { e.dataTransfer.setData('text/plain', card.Id); e.dataTransfer.effectAllowed = 'move'; onDragStart(); }}
      onDragEnd={onDragEnd}
      className={cx('rounded-lg border border-rule bg-surface p-3 shadow-card', canEdit && 'cursor-grab', dragging && 'opacity-50')}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="num text-[12px] text-ink-soft">#{card.CardNumber}</span>
        {card.Source === 'Agent' && <ViaAgent />}
      </div>
      <button type="button" onClick={onOpen} aria-label={`Open card ${card.Name}`} className={cx('mt-0.5 block w-full rounded text-left text-[15px] font-semibold text-ink hover:underline', FOCUS)}>{card.Name}</button>
      {(card.Labels?.length ?? 0) > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {card.Labels!.map((l) => <span key={l} className="rounded-full bg-cloud-deep px-2 py-0.5 text-[12px] text-ink">{l}</span>)}
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ink-soft">
        {card.AssigneeName && <span>{card.AssigneeName}</span>}
        {card.DueDate && <span>{overdue ? <strong className="font-semibold text-signal">Overdue, </strong> : 'Due '}{fmtDue(card.DueDate)}</span>}
        {(card.Priority === 'High' || card.Priority === 'Urgent') && <span className="font-semibold text-ink">{card.Priority} priority</span>}
        {checklist.length > 0 && <span className="inline-flex items-center gap-1" aria-label={`${doneItems} of ${checklist.length} checklist items done`}><CheckSquare className="size-3.5" aria-hidden />{doneItems}/{checklist.length}</span>}
        {card.commentCount > 0 && <span className="inline-flex items-center gap-1" aria-label={`${card.commentCount} comments`}><MessageSquare className="size-3.5" aria-hidden />{card.commentCount}</span>}
        {card.links.length > 0 && <span className="inline-flex items-center gap-1" aria-label={`${card.links.length} links`}><Link2 className="size-3.5" aria-hidden />{card.links.length}</span>}
      </div>
      {canEdit && (
        <details className="mt-2 text-[13px]">
          <summary className={cx('inline-block cursor-pointer rounded px-1 text-ink-soft hover:text-ink', FOCUS)} aria-label={`Move options for ${card.Name}`}>Move</summary>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5">Move to
              <select
                aria-label={`Move ${card.Name} to column`}
                value={column.Id}
                onChange={(e) => { if (e.target.value !== column.Id) onMove(e.target.value, {}); }}
                className={cx(FIELD, 'h-8 text-[13px]')}
              >
                {columns.map((c) => <option key={c.Id} value={c.Id}>{c.Name}</option>)}
              </select>
            </label>
            <Button size="sm" aria-label={`Move ${card.Name} up`} disabled={!prev} onClick={() => prev && onMove(column.Id, { before: prev.Id })}>Move up</Button>
            <Button size="sm" aria-label={`Move ${card.Name} down`} disabled={!next} onClick={() => next && onMove(column.Id, { after: next.Id })}>Move down</Button>
          </div>
        </details>
      )}
    </div>
  );
}
