'use client';

import { Trash2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { addCardCommentAction, archiveCardAction, cardDetailAction, linkCardAction, unlinkCardAction, updateCardAction } from '@/app/actions';
import { useAct } from '@/components/shell';
import { Button, cx, RecordLink, ViaAgent } from '@/components/ui';
import { Modal } from './modal';
import { type BoardViewData, type CardData, type ChecklistEntry, FIELD, FOCUS, type LinkItem, PRIORITIES, type Priority } from './shared';

interface Comment { Id: string; Body: string; CreatedDate: string; AuthorName: string | null }
const LINK_TYPES = [
  { value: 'Account', label: 'Account' },
  { value: 'Contract', label: 'Contract' },
  { value: 'Project', label: 'Project' },
  { value: 'ProjectTask', label: 'Task' },
  { value: 'Url', label: 'Web address' },
] as const;
type LinkType = (typeof LINK_TYPES)[number]['value'];

const labelText = 'mb-1 block text-[13px] font-semibold text-ink-soft';

export function CardDialog({ card, view, canEdit, onClose, onChanged }: { card: CardData; view: BoardViewData; canEdit: boolean; onClose: () => void; onChanged: () => void }) {
  const act = useAct();
  const router = useRouter();
  const [title, setTitle] = useState(card.Name);
  const [description, setDescription] = useState(card.Description ?? '');
  const [assignee, setAssignee] = useState(card.AssigneeId ?? '');
  const [due, setDue] = useState(card.DueDate ? card.DueDate.slice(0, 10) : '');
  const [priority, setPriority] = useState<Priority>(card.Priority);
  const [labels, setLabels] = useState<string[]>(card.Labels ?? []);
  const [checklist, setChecklist] = useState<ChecklistEntry[]>(card.Checklist ?? []);
  const [newLabel, setNewLabel] = useState('');
  const [newItem, setNewItem] = useState('');
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  const [comments, setComments] = useState<Comment[]>([]);
  const [links, setLinks] = useState<LinkItem[]>(card.links);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [commentBody, setCommentBody] = useState('');
  const [linkType, setLinkType] = useState<LinkType>('Account');
  const [linkTarget, setLinkTarget] = useState('');

  const cardId = card.Id;
  const reload = useCallback(async () => {
    const r = await cardDetailAction(cardId);
    if (r.ok) { setComments(r.data.comments as unknown as Comment[]); setLinks(r.data.links as unknown as LinkItem[]); setLoadError(null); }
    else setLoadError([r.error.message, r.error.hint].filter(Boolean).join(' '));
  }, [cardId]);
  useEffect(() => {
    let live = true;
    void cardDetailAction(cardId).then((r) => {
      if (!live) return;
      if (r.ok) { setComments(r.data.comments as unknown as Comment[]); setLinks(r.data.links as unknown as LinkItem[]); }
      else setLoadError([r.error.message, r.error.hint].filter(Boolean).join(' '));
    });
    return () => { live = false; };
  }, [cardId]);

  const edit = <T,>(set: (v: T) => void) => (v: T) => { set(v); setDirty(true); };
  const labelChoices = [...new Set([...view.labelOptions, ...labels])];

  async function save() {
    if (!title.trim()) return;
    setSaving(true);
    const d = await act(updateCardAction({
      card: cardId, title: title.trim(), description, assignee: assignee || null, dueDate: due || null, priority,
      labels, checklist,
    }), 'Card saved');
    setSaving(false);
    if (d) { setDirty(false); onChanged(); }
  }

  async function archive() {
    const d = await act(archiveCardAction({ card: cardId }), () => ({
      title: 'Card archived',
      action: { label: 'Undo', run: () => { void act(archiveCardAction({ card: cardId, restore: true }), 'Card restored').then(() => router.refresh()); } },
    }));
    if (d) { onChanged(); onClose(); }
  }

  async function addComment(e: React.FormEvent) {
    e.preventDefault();
    const body = commentBody.trim();
    if (!body) return;
    const d = await act(addCardCommentAction({ card: cardId, body }));
    if (d) { setCommentBody(''); await reload(); onChanged(); }
  }

  async function addLink(e: React.FormEvent) {
    e.preventDefault();
    const v = linkTarget.trim();
    if (!v) return;
    const d = await act(linkCardAction({ card: cardId, targetType: linkType, ...(linkType === 'Url' ? { url: v } : { target: v }) }));
    if (d) { setLinkTarget(''); await reload(); onChanged(); }
  }

  async function removeLink(id: string) {
    const d = await act(unlinkCardAction({ card: cardId, link: id }));
    if (d) { await reload(); onChanged(); }
  }

  return (
    <Modal title={`#${card.CardNumber} ${card.Name}`} onClose={onClose} wide>
      <div className="space-y-5">
        {card.Source === 'Agent' && <div><ViaAgent /></div>}
        {!canEdit && <p className="text-[14px] text-ink-soft">You can read this card but not change it.</p>}

        <div>
          <label htmlFor="card-title" className={labelText}>Title</label>
          <input id="card-title" value={title} disabled={!canEdit} onChange={(e) => edit(setTitle)(e.target.value)} className={cx(FIELD, 'w-full')} />
        </div>
        <div>
          <label htmlFor="card-desc" className={labelText}>Description</label>
          <textarea id="card-desc" rows={4} value={description} disabled={!canEdit} onChange={(e) => edit(setDescription)(e.target.value)} className={cx(FIELD, 'h-auto w-full py-2')} />
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <div>
            <label htmlFor="card-assignee" className={labelText}>Assignee</label>
            <select id="card-assignee" value={assignee} disabled={!canEdit} onChange={(e) => edit(setAssignee)(e.target.value)} className={cx(FIELD, 'w-full')}>
              <option value="">Unassigned</option>
              {view.people.map((p) => <option key={p.Id} value={p.Id}>{p.Name}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="card-due" className={labelText}>Due date</label>
            <input id="card-due" type="date" value={due} disabled={!canEdit} onChange={(e) => edit(setDue)(e.target.value)} className={cx(FIELD, 'w-full')} />
          </div>
          <div>
            <label htmlFor="card-priority" className={labelText}>Priority</label>
            <select id="card-priority" value={priority} disabled={!canEdit} onChange={(e) => edit(setPriority)(e.target.value as Priority)} className={cx(FIELD, 'w-full')}>
              {PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </div>
        </div>

        <fieldset>
          <legend className={labelText}>Labels</legend>
          <div className="flex flex-wrap gap-2">
            {labelChoices.map((l) => {
              const on = labels.includes(l);
              return (
                <button
                  key={l}
                  type="button"
                  aria-pressed={on}
                  disabled={!canEdit}
                  onClick={() => edit(setLabels)(on ? labels.filter((x) => x !== l) : [...labels, l])}
                  className={cx('rounded-full border px-3 py-1 text-[13px] disabled:opacity-60', FOCUS, on ? 'border-ink bg-ink/[0.08] font-semibold text-ink' : 'border-rule bg-surface text-ink-soft')}
                >{on ? `${l} (on)` : l}</button>
              );
            })}
            {labelChoices.length === 0 && <span className="text-[14px] text-ink-soft">No labels yet.</span>}
          </div>
          {canEdit && (
            <div className="mt-2 flex gap-2">
              <input aria-label="New label" placeholder="New label" value={newLabel} onChange={(e) => setNewLabel(e.target.value)} className={cx(FIELD, 'w-48')}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); document.getElementById('add-label')?.click(); } }} />
              <Button id="add-label" size="sm" type="button" onClick={() => { const v = newLabel.trim(); if (v && !labels.includes(v)) edit(setLabels)([...labels, v]); setNewLabel(''); }}>Add label</Button>
            </div>
          )}
        </fieldset>

        <fieldset>
          <legend className={labelText}>Checklist{checklist.length > 0 && ` (${checklist.filter((i) => i.done).length}/${checklist.length} done)`}</legend>
          <ul className="space-y-1.5">
            {checklist.map((item, i) => (
              <li key={i} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  id={`ck-${i}`}
                  checked={item.done}
                  disabled={!canEdit}
                  onChange={() => edit(setChecklist)(checklist.map((x, j) => (j === i ? { ...x, done: !x.done } : x)))}
                  className={cx('size-4', FOCUS)}
                />
                <label htmlFor={`ck-${i}`} className={cx('min-w-0 flex-1 break-words text-[15px]', item.done && 'text-ink-soft line-through')}>{item.text}{item.done ? ' (done)' : ''}</label>
                {canEdit && <Button variant="ghost" size="sm" aria-label={`Remove checklist item ${item.text}`} onClick={() => edit(setChecklist)(checklist.filter((_, j) => j !== i))}><Trash2 className="size-4" aria-hidden /></Button>}
              </li>
            ))}
          </ul>
          {canEdit && (
            <div className="mt-2 flex gap-2">
              <input aria-label="New checklist item" placeholder="Add a checklist item" value={newItem} onChange={(e) => setNewItem(e.target.value)} className={cx(FIELD, 'flex-1')}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); document.getElementById('add-item')?.click(); } }} />
              <Button id="add-item" size="sm" type="button" onClick={() => { const v = newItem.trim(); if (v) edit(setChecklist)([...checklist, { text: v, done: false }]); setNewItem(''); }}>Add item</Button>
            </div>
          )}
        </fieldset>

        {canEdit && (
          <div className="flex flex-wrap items-center gap-2 border-t border-rule pt-4">
            <Button variant="primary" disabled={saving || !dirty || !title.trim()} onClick={() => void save()}>{saving ? 'Saving' : 'Save changes'}</Button>
            {dirty && <span className="text-[14px] text-ink-soft">You have unsaved changes.</span>}
            <Button variant="danger" className="ml-auto" onClick={() => void archive()}>Archive card</Button>
          </div>
        )}

        <section aria-label="Links" className="border-t border-rule pt-4">
          <h3 className="mb-2 text-[16px] text-ink">Links</h3>
          {loadError && <p role="alert" className="mb-2 text-[14px] text-signal">{loadError}</p>}
          {links.length === 0 && <p className="text-[14px] text-ink-soft">Nothing linked yet.</p>}
          <ul className="space-y-1.5">
            {links.map((l) => (
              <li key={l.Id} className="flex items-center gap-2 text-[15px]">
                <span className="w-24 shrink-0 text-[13px] text-ink-soft">{LINK_TYPES.find((t) => t.value === l.TargetType)?.label ?? l.TargetType}</span>
                <span className="min-w-0 flex-1 break-words">
                  {!l.visible ? <span className="text-ink-soft">A record you cannot see</span>
                    : l.href && l.TargetType === 'Url' ? <a href={l.href} target="_blank" rel="noopener noreferrer" className="font-semibold text-ink underline underline-offset-4">{l.Title ?? l.href}</a>
                    : l.href ? <RecordLink href={l.href}>{l.Title ?? l.href}</RecordLink>
                    : <span>{l.Title}</span>}
                </span>
                {canEdit && <Button variant="ghost" size="sm" aria-label={`Remove link ${l.visible ? (l.Title ?? '') : 'to a record you cannot see'}`} onClick={() => void removeLink(l.Id)}><Trash2 className="size-4" aria-hidden /></Button>}
              </li>
            ))}
          </ul>
          {canEdit && (
            <form onSubmit={addLink} className="mt-3 flex flex-wrap gap-2">
              <select aria-label="Link type" value={linkType} onChange={(e) => setLinkType(e.target.value as LinkType)} className={FIELD}>
                {LINK_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
              <input
                aria-label={linkType === 'Url' ? 'Web address' : 'Name or ID of the record'}
                placeholder={linkType === 'Url' ? 'https://…' : 'Name or ID'}
                value={linkTarget}
                onChange={(e) => setLinkTarget(e.target.value)}
                className={cx(FIELD, 'min-w-48 flex-1')}
              />
              <Button size="sm" type="submit" className="h-9">Add link</Button>
            </form>
          )}
        </section>

        <section aria-label="Comments" className="border-t border-rule pt-4">
          <h3 className="mb-2 text-[16px] text-ink">Comments</h3>
          {comments.length === 0 && <p className="text-[14px] text-ink-soft">No comments yet.</p>}
          <ul className="space-y-3">
            {comments.map((c) => (
              <li key={c.Id} className="rounded-lg bg-cloud-deep px-3 py-2">
                <div className="text-[13px] text-ink-soft">{c.AuthorName ?? 'Someone'} · {new Date(c.CreatedDate).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</div>
                <p className="mt-0.5 whitespace-pre-wrap break-words text-[15px] text-ink">{c.Body}</p>
              </li>
            ))}
          </ul>
          {canEdit && (
            <form onSubmit={addComment} className="mt-3 space-y-2">
              <textarea aria-label="Add a comment" rows={2} placeholder="Add a comment" value={commentBody} onChange={(e) => setCommentBody(e.target.value)} className={cx(FIELD, 'h-auto w-full py-2')} />
              <Button size="sm" type="submit" disabled={!commentBody.trim()}>Add comment</Button>
            </form>
          )}
        </section>
      </div>
    </Modal>
  );
}
