'use client';

import { useState } from 'react';
import { addColumnAction, reorderColumnsAction, updateColumnAction } from '@/app/actions';
import { useAct } from '@/components/shell';
import { Button, cx } from '@/components/ui';
import { Modal } from './modal';
import { type ColumnData, FIELD, FOCUS } from './shared';

export function ColumnSettings({ boardId, columns, onClose, onChanged }: { boardId: string; columns: ColumnData[]; onClose: () => void; onChanged: () => void }) {
  const act = useAct();
  const [name, setName] = useState('');
  const [limit, setLimit] = useState('');
  const [done, setDone] = useState(false);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    const n = name.trim();
    if (!n) return;
    const wip = limit.trim() ? Number(limit) : null;
    const d = await act(addColumnAction({ board: boardId, name: n, wipLimit: wip, done }), 'Column added');
    if (d) { setName(''); setLimit(''); setDone(false); onChanged(); }
  }

  async function reorder(from: number, to: number) {
    const ids = columns.map((c) => c.Id);
    const [m] = ids.splice(from, 1);
    if (!m) return;
    ids.splice(to, 0, m);
    const d = await act(reorderColumnsAction({ board: boardId, columns: ids }));
    if (d) onChanged();
  }

  return (
    <Modal title="Columns" onClose={onClose} wide>
      <p className="mb-4 text-[14px] text-ink-soft">A work-in-progress limit shows a warning when a column holds more cards than it. It never blocks a move.</p>
      <ul className="space-y-3">
        {columns.map((c, i) => (
          <ColumnRow key={`${c.Id}-${c.Name}-${c.WipLimit}-${c.IsDoneColumn}`} column={c} boardId={boardId} first={i === 0} last={i === columns.length - 1}
            onUp={() => void reorder(i, i - 1)} onDown={() => void reorder(i, i + 1)} onChanged={onChanged} />
        ))}
      </ul>
      <form onSubmit={add} className="mt-5 border-t border-rule pt-4">
        <h3 className="mb-2 text-[16px] text-ink">Add a column</h3>
        <div className="flex flex-wrap items-end gap-2">
          <label className="block text-[13px] font-semibold text-ink-soft">Name
            <input value={name} onChange={(e) => setName(e.target.value)} className={cx(FIELD, 'mt-1 block w-48')} />
          </label>
          <label className="block text-[13px] font-semibold text-ink-soft">Card limit
            <input type="number" min={1} inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value)} placeholder="None" className={cx(FIELD, 'mt-1 block w-24')} />
          </label>
          <label className="flex h-9 items-center gap-2 text-[14px] text-ink"><input type="checkbox" checked={done} onChange={(e) => setDone(e.target.checked)} className={cx('size-4', FOCUS)} />Done column</label>
          <Button type="submit" size="sm" className="h-9" disabled={!name.trim()}>Add column</Button>
        </div>
      </form>
    </Modal>
  );
}

function ColumnRow({ column, boardId, first, last, onUp, onDown, onChanged }: {
  column: ColumnData; boardId: string; first: boolean; last: boolean; onUp: () => void; onDown: () => void; onChanged: () => void;
}) {
  const act = useAct();
  const [name, setName] = useState(column.Name);
  const [limit, setLimit] = useState(column.WipLimit ? String(column.WipLimit) : '');
  const [done, setDone] = useState(column.IsDoneColumn);
  const wip = limit.trim() ? Number(limit) : null;
  const dirty = name.trim() !== column.Name || (wip ?? null) !== (column.WipLimit ?? null) || done !== column.IsDoneColumn;

  async function save() {
    const d = await act(updateColumnAction({ board: boardId, column: column.Id, name: name.trim(), wipLimit: wip, done }), 'Column saved');
    if (d) onChanged();
  }

  return (
    <li className="flex flex-wrap items-end gap-2 rounded-lg border border-rule p-3">
      <label className="block text-[13px] font-semibold text-ink-soft">Name
        <input value={name} onChange={(e) => setName(e.target.value)} aria-label={`Name of column ${column.Name}`} className={cx(FIELD, 'mt-1 block w-44')} />
      </label>
      <label className="block text-[13px] font-semibold text-ink-soft">Card limit
        <input type="number" min={1} inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value)} placeholder="None" aria-label={`Card limit for ${column.Name}`} className={cx(FIELD, 'mt-1 block w-24')} />
      </label>
      <label className="flex h-9 items-center gap-2 text-[14px] text-ink"><input type="checkbox" checked={done} onChange={(e) => setDone(e.target.checked)} className={cx('size-4', FOCUS)} />Done column</label>
      <Button size="sm" className="h-9" disabled={!dirty || !name.trim()} onClick={() => void save()} aria-label={`Save column ${column.Name}`}>Save</Button>
      <div className="ml-auto flex gap-1">
        <Button size="sm" className="h-9" disabled={first} onClick={onUp} aria-label={`Move column ${column.Name} left`}>Move up</Button>
        <Button size="sm" className="h-9" disabled={last} onClick={onDown} aria-label={`Move column ${column.Name} right`}>Move down</Button>
      </div>
    </li>
  );
}
