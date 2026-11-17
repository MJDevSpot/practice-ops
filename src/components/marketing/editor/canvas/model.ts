import type { Block, BlockDocument, BlockType } from '@/marketing/types';

/** Pure document edits for the canvas. Every function returns a new document; none mutates its input. */

/** Where a block goes: the top level, or one column of a columns block. */
export type Container = { kind: 'root' } | { kind: 'column'; parentId: string; column: number };

export const containerKey = (c: Container): string => (c.kind === 'root' ? 'root' : `col:${c.parentId}:${c.column}`);
export const parseContainerKey = (k: string): Container | null => {
  if (k === 'root') return { kind: 'root' };
  const m = /^col:(.+):(\d+)$/.exec(k);
  return m ? { kind: 'column', parentId: m[1]!, column: Number(m[2]) } : null;
};

/** Every block type a person can add by hand: all of them except section, which comes from saved sections. */
export const PALETTE_TYPES: { type: Exclude<BlockType, 'section'>; label: string; hint: string }[] = [
  { type: 'heading', label: 'Heading', hint: 'A title' },
  { type: 'text', label: 'Text', hint: 'Paragraphs and lists' },
  { type: 'image', label: 'Image', hint: 'A picture, optionally linked' },
  { type: 'button', label: 'Button', hint: 'A call to action' },
  { type: 'columns', label: 'Columns', hint: 'Two or three side by side' },
  { type: 'divider', label: 'Divider', hint: 'A thin line' },
  { type: 'spacer', label: 'Spacer', hint: 'Empty space' },
  { type: 'social', label: 'Social', hint: 'Links to your profiles' },
  { type: 'video', label: 'Video', hint: 'A thumbnail that links out' },
  { type: 'html', label: 'HTML', hint: 'Custom code, flagged for review' },
  { type: 'footer', label: 'Footer', hint: 'Address and unsubscribe' },
];

/** Props a new block starts with, chosen so the document stays valid until the person fills in the rest. */
export function defaultBlock(type: BlockType, extra?: Record<string, unknown>): Block {
  switch (type) {
    case 'heading': return { type, props: { text: 'Heading', level: 2 } };
    case 'text': return { type, props: { html: '<p>Write something.</p>' } };
    case 'image': return { type, props: { src: 'https://placehold.co/600x300', alt: 'Describe the image' } };
    case 'button': return { type, props: { label: 'Click here', href: 'https://example.com' } };
    case 'columns': return { type, props: {}, columns: [[], []] };
    case 'divider': return { type, props: {} };
    case 'spacer': return { type, props: { height: 24 } };
    case 'social': return { type, props: { links: [] } };
    case 'video': return { type, props: { thumbnail: 'https://placehold.co/600x340', href: 'https://example.com', alt: 'Watch the video' } };
    case 'section': return { type, props: { savedSectionId: String(extra?.savedSectionId ?? '') } };
    case 'html': return { type, props: { html: '<p>Custom HTML</p>' } };
    case 'footer': return { type, props: {} };
  }
}

export const emptyDocument = (): BlockDocument => ({ version: 1, root: [], blocks: {} });

export function newId(doc: BlockDocument): string {
  let id: string;
  do id = `b${Math.random().toString(36).slice(2, 9)}`; while (doc.blocks[id]);
  return id;
}

/** The ids held by a container, in order. An unknown container is empty. */
export function idsOf(doc: BlockDocument, c: Container): string[] {
  if (c.kind === 'root') return doc.root;
  return doc.blocks[c.parentId]?.columns?.[c.column] ?? [];
}

function withIds(doc: BlockDocument, c: Container, ids: string[]): BlockDocument {
  if (c.kind === 'root') return { ...doc, root: ids };
  const parent = doc.blocks[c.parentId];
  if (!parent?.columns) return doc;
  const columns = parent.columns.map((col, i) => (i === c.column ? ids : col));
  return { ...doc, blocks: { ...doc.blocks, [c.parentId]: { ...parent, columns } } };
}

/** The container that holds a block, or null when it is not in the document. */
export function containerOf(doc: BlockDocument, id: string): Container | null {
  if (doc.root.includes(id)) return { kind: 'root' };
  for (const [pid, b] of Object.entries(doc.blocks)) {
    const column = b.columns?.findIndex((col) => col.includes(id)) ?? -1;
    if (column >= 0) return { kind: 'column', parentId: pid, column };
  }
  return null;
}

/** Columns cannot hold columns. */
export const canHold = (c: Container, type: BlockType): boolean => !(c.kind === 'column' && type === 'columns');

/** Inserts a new block at an index of a container. Returns the new document and the new block's id ('' when refused). */
export function insertBlock(doc: BlockDocument, block: Block, c: Container, index?: number): { doc: BlockDocument; id: string } {
  if (!canHold(c, block.type)) return { doc, id: '' };
  const id = newId(doc);
  const ids = [...idsOf(doc, c)];
  ids.splice(index === undefined ? ids.length : Math.max(0, Math.min(index, ids.length)), 0, id);
  return { doc: withIds({ ...doc, blocks: { ...doc.blocks, [id]: block } }, c, ids), id };
}

/** Moves a block to an index of a container (the index counts the container as it is before the move). */
export function moveBlock(doc: BlockDocument, id: string, to: Container, index?: number): BlockDocument {
  const block = doc.blocks[id];
  const from = containerOf(doc, id);
  if (!block || !from || !canHold(to, block.type)) return doc;
  const fromIds = idsOf(doc, from);
  const fromIdx = fromIds.indexOf(id);
  const same = containerKey(from) === containerKey(to);
  let at = index === undefined ? idsOf(doc, to).length : index;
  if (same && fromIdx < at) at -= 1;
  const without = withIds(doc, from, fromIds.filter((x) => x !== id));
  const dest = [...idsOf(without, to)];
  dest.splice(Math.max(0, Math.min(at, dest.length)), 0, id);
  return withIds(without, to, dest);
}

/** Shifts a block one place up or down inside its container. */
export function nudge(doc: BlockDocument, id: string, delta: -1 | 1): BlockDocument {
  const c = containerOf(doc, id);
  if (!c) return doc;
  const ids = idsOf(doc, c);
  const i = ids.indexOf(id);
  const j = i + delta;
  if (j < 0 || j >= ids.length) return doc;
  const next = [...ids];
  [next[i], next[j]] = [next[j]!, next[i]!];
  return withIds(doc, c, next);
}

/** Removes a block and every block inside its columns. */
export function removeBlock(doc: BlockDocument, id: string): BlockDocument {
  const c = containerOf(doc, id);
  if (!c) return doc;
  const gone = new Set<string>();
  const collect = (x: string) => { gone.add(x); for (const col of doc.blocks[x]?.columns ?? []) col.forEach(collect); };
  collect(id);
  const cleared = withIds(doc, c, idsOf(doc, c).filter((x) => x !== id));
  const blocks = Object.fromEntries(Object.entries(cleared.blocks).filter(([k]) => !gone.has(k)));
  return { ...cleared, blocks };
}

/** Replaces a block. */
export function replaceBlock(doc: BlockDocument, id: string, block: Block): BlockDocument {
  return doc.blocks[id] ? { ...doc, blocks: { ...doc.blocks, [id]: block } } : doc;
}

/** Merges new props into a block. */
export function setProps(doc: BlockDocument, id: string, props: Record<string, unknown>): BlockDocument {
  const b = doc.blocks[id];
  return b ? replaceBlock(doc, id, { ...b, props: { ...b.props, ...props } }) : doc;
}

/** The plain-email document: one text block with id `body` holding the text as typed. */
export const plainDocument = (body: string): BlockDocument => ({ version: 1, root: ['body'], blocks: { body: { type: 'text', props: { html: body } } } });
export const plainBodyOf = (doc: BlockDocument): string => {
  const id = doc.root.find((r) => doc.blocks[r]?.type === 'text');
  return id ? String(doc.blocks[id]!.props.html ?? '') : '';
};

/**
 * The block `id` and every block inside its columns, as `{ root, blocks }` for "Save selection as section".
 * Returns null when the id is not in the document.
 */
export function extractSelection(doc: BlockDocument, id: string): { root: string[]; blocks: Record<string, Block> } | null {
  if (!doc.blocks[id]) return null;
  const blocks: Record<string, Block> = {};
  const visit = (bid: string, depth: number): void => {
    const b = doc.blocks[bid];
    if (!b || blocks[bid] || depth > 4) return;
    blocks[bid] = structuredClone(b);
    for (const col of b.columns ?? []) for (const c of col) visit(c, depth + 1);
  };
  visit(id, 0);
  return { root: [id], blocks };
}
