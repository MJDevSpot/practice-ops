'use client';

import {
  closestCenter, DndContext, DragOverlay, KeyboardSensor, PointerSensor, pointerWithin, useDraggable, useDroppable, useSensor, useSensors,
  type CollisionDetection, type DragEndEvent, type DragStartEvent,
} from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { ArrowDown, ArrowUp, GripVertical, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { Block, BlockDocument } from '@/marketing/types';
import {
  containerKey, containerOf, defaultBlock, idsOf, insertBlock, moveBlock, nudge, PALETTE_TYPES, parseContainerKey, removeBlock, setProps, type Container,
} from './model';
import { TextBlock } from './text-block';

/** A saved section the palette can offer. */
export interface SectionRef { id: string; name: string }

const DROP = 'c|';
const PAL = 'pal:';
const SEC = 'sec:';

/** The pointer decides: of everything under it, the smallest box wins, so a column beats the columns block that holds it. */
const innermost: CollisionDetection = (args) => {
  const hits = pointerWithin(args).filter((h) => h.id !== args.active.id);
  if (!hits.length) return closestCenter(args);
  const area = (id: string | number) => {
    const r = args.droppableRects.get(id);
    return r ? r.width * r.height : Infinity;
  };
  return [...hits].sort((a, b) => area(a.id) - area(b.id));
};

/**
 * Wraps the palette and the canvas so a block can be dragged from one onto the other, and reordered within the canvas.
 * `onChange` receives the new document and the id to select (the new block, or the one that moved).
 */
export function EditorDnd({ doc, enabled, sections, onChange, children }: {
  doc: BlockDocument; enabled: boolean; sections: SectionRef[]; onChange: (doc: BlockDocument, select: string) => void; children: React.ReactNode;
}) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const [label, setLabel] = useState<string | null>(null);

  const nameOf = (id: string): string => {
    if (id.startsWith(PAL)) return PALETTE_TYPES.find((p) => p.type === id.slice(PAL.length))?.label ?? 'Block';
    if (id.startsWith(SEC)) return sections.find((s) => s.id === id.slice(SEC.length))?.name ?? 'Section';
    return doc.blocks[id]?.type ?? 'Block';
  };
  const onStart = (e: DragStartEvent) => setLabel(nameOf(String(e.active.id)));
  const onEnd = (e: DragEndEvent) => {
    setLabel(null);
    if (!e.over) return;
    const activeId = String(e.active.id);
    const overId = String(e.over.id);
    if (activeId === overId) return;
    let target: Container | null;
    let index: number | undefined;
    if (overId.startsWith(DROP)) {
      target = parseContainerKey(overId.slice(DROP.length));
    } else {
      target = containerOf(doc, overId);
      index = target ? idsOf(doc, target).indexOf(overId) : undefined;
    }
    if (!target) return;
    if (activeId.startsWith(PAL) || activeId.startsWith(SEC)) {
      const block: Block = activeId.startsWith(PAL)
        ? defaultBlock(activeId.slice(PAL.length) as Block['type'])
        : defaultBlock('section', { savedSectionId: activeId.slice(SEC.length) });
      const r = insertBlock(doc, block, target, index);
      if (r.id) onChange(r.doc, r.id);
    } else {
      const next = moveBlock(doc, activeId, target, index);
      if (next !== doc) onChange(next, activeId);
    }
  };

  return (
    <DndContext sensors={enabled ? sensors : []} collisionDetection={innermost} onDragStart={onStart} onDragEnd={onEnd} onDragCancel={() => setLabel(null)}>
      {children}
      <DragOverlay dropAnimation={null}>
        {label ? <div className="rounded-md border border-navy bg-surface px-3 py-1.5 text-[13px] font-semibold capitalize shadow-card">{label}</div> : null}
      </DragOverlay>
    </DndContext>
  );
}

/* ------------------------------------------------------------------ palette */

function PaletteItem({ id, label, hint, enabled, onAdd }: { id: string; label: string; hint?: string; enabled: boolean; onAdd: () => void }) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id, disabled: !enabled });
  return (
    <div ref={setNodeRef} {...attributes} {...listeners} onDoubleClick={enabled ? onAdd : undefined}
      className={`flex min-w-0 cursor-grab items-center gap-2 rounded-md border border-rule bg-surface px-2.5 py-2 text-left shadow-card ${isDragging ? 'opacity-40' : 'hover:border-ink/40'} ${enabled ? '' : 'cursor-not-allowed opacity-50'}`}>
      <GripVertical className="size-4 shrink-0 text-ink-soft" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14px] font-semibold" title={label}>{label}</span>
        {hint && <span className="block truncate text-[12px] text-ink-soft" title={hint}>{hint}</span>}
      </span>
      <button type="button" disabled={!enabled} onClick={onAdd} onPointerDown={(e) => e.stopPropagation()} aria-label={`Add ${label} to the end`}
        className="h-7 shrink-0 rounded border border-rule px-2 text-[12px] font-semibold hover:border-ink/40 disabled:opacity-50">Add</button>
    </div>
  );
}

/** Every block type except section, then the saved sections. Drag onto the canvas, or press Add. */
export function Palette({ enabled, sections, onAdd }: { enabled: boolean; sections: SectionRef[]; onAdd: (block: Block) => void }) {
  return (
    <nav aria-label="Block palette" className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-2">
      <h2 className="text-[13px] font-semibold uppercase tracking-wide text-ink-soft">Blocks</h2>
      {PALETTE_TYPES.map((p) => <PaletteItem key={p.type} id={`${PAL}${p.type}`} label={p.label} hint={p.hint} enabled={enabled} onAdd={() => onAdd(defaultBlock(p.type))} />)}
      <h2 className="mt-3 text-[13px] font-semibold uppercase tracking-wide text-ink-soft">Saved sections</h2>
      {sections.length === 0 && <p className="text-[13px] text-ink-soft">None yet. Save a group of blocks as a section to reuse it.</p>}
      {sections.map((s) => <PaletteItem key={s.id} id={`${SEC}${s.id}`} label={s.name} enabled={enabled} onAdd={() => onAdd(defaultBlock('section', { savedSectionId: s.id }))} />)}
    </nav>
  );
}

/* ------------------------------------------------------------------ canvas */

interface CanvasProps {
  doc: BlockDocument; selected: string | null; editable: boolean; sections: SectionRef[];
  onSelect: (id: string | null) => void; onChange: (doc: BlockDocument) => void;
}

/** The email as it is built: every block in order, columns holding their own blocks. */
export function Canvas(p: CanvasProps) {
  return (
    <div className="paper mx-auto w-full max-w-[640px] rounded-lg border border-rule bg-white p-3 shadow-card" onClick={() => p.onSelect(null)}>
      <ContainerView {...p} container={{ kind: 'root' }} empty="Drag a block here, or press Add on a block in the palette." />
    </div>
  );
}

function ContainerView(p: CanvasProps & { container: Container; empty: string }) {
  const key = containerKey(p.container);
  const ids = idsOf(p.doc, p.container);
  const { setNodeRef, isOver } = useDroppable({ id: `${DROP}${key}`, disabled: !p.editable });
  return (
    <SortableContext items={ids} strategy={verticalListSortingStrategy}>
      <div ref={setNodeRef} role="list" aria-label={p.container.kind === 'root' ? 'Email blocks' : `Column ${p.container.column + 1}`}
        className={`grid min-h-12 content-start gap-2 rounded ${isOver ? 'bg-sky/10 outline outline-1 outline-dashed outline-navy/40' : ''}`}>
        {ids.length === 0 && <p className="px-2 py-3 text-center text-[13px] text-ink-soft">{p.empty}</p>}
        {ids.map((id) => <BlockItem key={id} {...p} id={id} />)}
      </div>
    </SortableContext>
  );
}

function BlockItem(p: CanvasProps & { id: string }) {
  const block = p.doc.blocks[p.id];
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: p.id, disabled: !p.editable });
  if (!block) return null;
  const on = p.selected === p.id;
  const style = { transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined, transition };
  return (
    <div ref={setNodeRef} style={style} role="listitem" tabIndex={0} aria-label={`${block.type} block${on ? ', selected' : ''}`}
      onClick={(e) => { e.stopPropagation(); p.onSelect(p.id); }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); p.onSelect(p.id); }
        if (p.editable && (e.key === 'Delete' || e.key === 'Backspace')) { e.preventDefault(); p.onChange(removeBlock(p.doc, p.id)); p.onSelect(null); }
      }}
      className={`group relative rounded border-2 bg-white p-2 outline-none ${on ? 'border-navy' : 'border-transparent hover:border-rule focus-visible:border-navy/60'} ${isDragging ? 'opacity-40' : ''}`}>
      {p.editable && (
        <div className={`absolute -top-3 right-1 z-10 flex gap-0.5 rounded-md border border-rule bg-surface p-0.5 shadow-card ${on ? 'flex' : 'hidden group-hover:flex'}`}>
          <button ref={setActivatorNodeRef} {...attributes} {...listeners} type="button" aria-label="Drag to reorder" className="flex size-7 cursor-grab items-center justify-center rounded hover:bg-ink/[0.08]"><GripVertical className="size-4" aria-hidden /></button>
          <button type="button" aria-label="Move up" onClick={(e) => { e.stopPropagation(); p.onChange(nudge(p.doc, p.id, -1)); }} className="flex size-7 items-center justify-center rounded hover:bg-ink/[0.08]"><ArrowUp className="size-4" aria-hidden /></button>
          <button type="button" aria-label="Move down" onClick={(e) => { e.stopPropagation(); p.onChange(nudge(p.doc, p.id, 1)); }} className="flex size-7 items-center justify-center rounded hover:bg-ink/[0.08]"><ArrowDown className="size-4" aria-hidden /></button>
          <button type="button" aria-label="Delete block" onClick={(e) => { e.stopPropagation(); p.onChange(removeBlock(p.doc, p.id)); p.onSelect(null); }} className="flex size-7 items-center justify-center rounded text-signal hover:bg-signal-wash"><Trash2 className="size-4" aria-hidden /></button>
        </div>
      )}
      <BlockBody {...p} block={block} />
    </div>
  );
}

const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);

function BlockBody(p: CanvasProps & { id: string; block: Block }) {
  const { block } = p;
  const pr = block.props;
  switch (block.type) {
    case 'heading': {
      const level = Number(pr.level);
      const size = level === 1 ? 'text-[28px]' : level === 2 ? 'text-[22px]' : 'text-[18px]';
      return <div className={`${size} font-bold leading-tight`} style={{ textAlign: (pr.align as 'left') ?? 'left' }}>{str(pr.text) || 'Heading'}</div>;
    }
    case 'text':
      return <TextBlock html={str(pr.html)} editable={p.editable && p.selected === p.id} onChange={(html) => p.onChange(setProps(p.doc, p.id, { html }))} />;
    case 'image': {
      const src = str(pr.src);
      // eslint-disable-next-line @next/next/no-img-element
      return src.startsWith('https://') ? <img src={src} alt={str(pr.alt)} className="mx-auto max-h-64 max-w-full" /> : <Note>Image from the asset library{str(pr.alt) ? `: ${str(pr.alt)}` : ''}</Note>;
    }
    case 'button':
      return <div style={{ textAlign: (pr.align as 'left') ?? 'center' }}><span className="inline-block rounded bg-navy px-5 py-2.5 text-[15px] font-semibold text-white">{str(pr.label) || 'Button'}</span></div>;
    case 'columns':
      return (
        <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${block.columns?.length ?? 2}, minmax(0, 1fr))` }}>
          {(block.columns ?? []).map((_, i) => (
            <div key={i} className="rounded border border-dashed border-rule p-1">
              <ContainerView {...p} container={{ kind: 'column', parentId: p.id, column: i }} empty="Drop blocks here" />
            </div>
          ))}
        </div>
      );
    case 'divider': return <hr className="my-2 border-rule" />;
    case 'spacer': return <div className="rounded bg-ink/[0.04] text-center text-[12px] text-ink-soft" style={{ height: Math.max(12, Math.min(120, Number(pr.height) || 24)) }}>Spacer {Number(pr.height) || 0}px</div>;
    case 'social': {
      const links = Array.isArray(pr.links) ? (pr.links as { network?: string }[]) : [];
      return <Note>{links.length ? `Social: ${links.map((l) => l.network).join(', ')}` : 'Social links (none added yet)'}</Note>;
    }
    case 'video': return <Note>Video: {str(pr.alt) || str(pr.href)}</Note>;
    case 'section': return <Note>Saved section: {p.sections.find((s) => s.id === pr.savedSectionId)?.name ?? 'missing section'}</Note>;
    case 'html': return <Note>Custom HTML (flagged for review)</Note>;
    case 'footer': return <Note>Footer: postal address and unsubscribe link are added when the email is saved</Note>;
  }
}

const Note = ({ children }: { children: React.ReactNode }) => <div className="rounded bg-ink/[0.04] px-3 py-2 text-center text-[13px] text-ink-soft">{children}</div>;
