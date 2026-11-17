/**
 * The internal kanban (spec phase 5). Cards sit in columns ordered by a text Rank; moves never renumber a column.
 * Rules on the board's `Rules` json: doneOnTaskDone, archiveDoneAfterDays, cardOnBasecampAssign and
 * doneOnBasecampComplete all act here. The Basecamp rules only read mirrored ExternalItem rows; nothing is sent to Basecamp.
 */
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import { has, need, withTx, type Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import { enqueue, register, schedule } from '../platform/jobs';
import { OBJECTS } from '../platform/objects';
import { canRead, create, loadRaw, query, registerHooks, registerWriteListener, remove, resolve, update } from '../platform/records';

// â”€â”€ Ranking â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
const DIGITS = '0123456789abcdefghijklmnopqrstuvwxyz';
const RANK = /^[0-9a-z]*[1-9a-z]$/;

function mid(a: string, b: string | null): string {
  if (b != null) {
    let n = 0;
    while ((a[n] ?? '0') === b[n]) n++;
    if (n > 0) return b.slice(0, n) + mid(a.slice(n), b.slice(n));
  }
  const da = a ? DIGITS.indexOf(a[0]!) : 0;
  const db = b != null ? DIGITS.indexOf(b[0]!) : DIGITS.length;
  if (db - da > 1) return DIGITS[Math.round((da + db) / 2)]!;
  if (b != null && b.length > 1) return b[0]!;
  return DIGITS[da]! + mid(a.slice(1), null);
}

/**
 * A rank strictly between `a` and `b` (null: no bound), compared as plain strings. Ranks use 0-9a-z and never end in 0,
 * so there is always room on both sides.
 */
export function rankBetween(a: string | null, b: string | null): string {
  const lo = a ?? '';
  if ((lo && !RANK.test(lo)) || (b != null && !RANK.test(b)) || (b != null && lo >= b)) throw new Error(`No rank between "${lo}" and "${b}".`);
  return mid(lo, b);
}

const byRank = (x: { rank: string | null; created: string; id: string }, y: { rank: string | null; created: string; id: string }) =>
  (x.rank ?? '~') < (y.rank ?? '~') ? -1 : (x.rank ?? '~') > (y.rank ?? '~') ? 1 : x.created < y.created ? -1 : x.created > y.created ? 1 : x.id < y.id ? -1 : 1;

interface Slot { id: string; rank: string | null; created: string }

/** Live, unarchived cards of a column in board order. */
async function columnCards(ctx: Ctx, columnId: string): Promise<Slot[]> {
  const found = await rows<Slot>(ctx.db, sql`select "id", "rank", to_char("created_date" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS') as "created"
    from "card" where "column_id" = ${columnId} and not "is_deleted" and not "is_archived"`);
  return found.sort(byRank);
}

/** The rank for position `i` among `slots`. A column with missing or out-of-order ranks is re-ranked first. */
async function rankAt(ctx: Ctx, slots: Slot[], i: number): Promise<string> {
  const sound = slots.every((s, k) => s.rank && RANK.test(s.rank) && (k === 0 || slots[k - 1]!.rank! < s.rank));
  if (!sound) {
    let r: string | null = null;
    for (const s of slots) {
      r = rankBetween(r, null);
      s.rank = r;
      await update(ctx, 'Card', s.id, { Rank: r }, { system: true });
    }
  }
  return rankBetween(slots[i - 1]?.rank ?? null, slots[i]?.rank ?? null);
}

// â”€â”€ Card rules that hold for every door â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function cleanLabels(v: unknown): string[] | null {
  if (v == null) return null;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw invalid('Labels must be a list of words.', 'Pass labels like ["Client", "Sales"].');
  const out = [...new Set(v.map((x: string) => x.trim()).filter(Boolean))];
  if (out.length > 20 || out.some((x) => x.length > 40)) throw invalid('A card can have up to 20 labels of up to 40 characters each.');
  return out;
}

export interface ChecklistItem { text: string; done: boolean }

function cleanChecklist(v: unknown): ChecklistItem[] | null {
  if (v == null) return null;
  const bad = () => invalid('A checklist is a list of items, each with text and done.', 'Pass [{ "text": "Send the draft", "done": false }].');
  if (!Array.isArray(v)) throw bad();
  const out = v.map((x: unknown) => {
    const item = x as Partial<ChecklistItem> | null;
    if (!item || typeof item.text !== 'string' || !item.text.trim()) throw bad();
    return { text: item.text.trim().slice(0, 500), done: item.done === true };
  });
  if (out.length > 100) throw invalid('A checklist can have up to 100 items.');
  return out;
}

registerHooks('Card', {
  async beforeSave(ctx, next, prev) {
    const column = await loadRaw(ctx, OBJECTS.BoardColumn!, next.ColumnId, { unscoped: true });
    if (!column) throw invalid('That column does not exist.', 'Call get_board to list the columns.');
    if (column.BoardId !== next.BoardId) throw invalid(`${column.Name} is a column on another board.`, "Pick a column on the card's own board.");
    if (!prev) next.Source ??= ctx.channel === 'MCP' || ctx.channel === 'API' ? 'Agent' : ctx.channel === 'Job' ? 'Rule' : 'Screen';
    // CompletedDate follows the column: set on entering a done column, kept while it stays in one, cleared on leaving.
    if (column.IsDoneColumn) {
      if (prev?.IsArchived && !next.IsArchived) next.CompletedDate = ctx.now.toISOString(); // restored: the archive clock starts again
      else next.CompletedDate ??= ctx.now.toISOString();
    }
    else next.CompletedDate = null;
    if (next.Rank == null || (prev && prev.ColumnId !== next.ColumnId && next.Rank === prev.Rank)) {
      const slots = (await columnCards(ctx, next.ColumnId)).filter((s) => s.id !== next.Id);
      next.Rank = await rankAt(ctx, slots, slots.length);
    }
    next.Labels = cleanLabels(next.Labels);
    next.Checklist = cleanChecklist(next.Checklist);
  },
});

// â”€â”€ Lookups â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
/** The named board, or the default board when no name is given. */
async function boardFor(ctx: Ctx, ref?: string): Promise<Row> {
  if (ref) return resolve(ctx, 'Board', ref);
  const { records } = await query(ctx, 'Board', { where: [{ field: 'IsArchived', value: false }], orderBy: [{ field: 'IsDefault', dir: 'desc' }, { field: 'CreatedDate' }], limit: 1 });
  if (!records[0]) throw new OpsError('NOT_FOUND', 'There is no board yet.', 'Ask someone who can configure boards to create one.');
  return records[0];
}

async function columnsOf(ctx: Ctx, boardId: string): Promise<Row[]> {
  const { records } = await query(ctx, 'BoardColumn', { where: [{ field: 'BoardId', value: boardId }], orderBy: [{ field: 'SortOrder' }, { field: 'CreatedDate' }], limit: 100 });
  return records;
}

async function columnFor(ctx: Ctx, boardId: string, ref: string): Promise<Row> {
  return resolve(ctx, 'BoardColumn', ref, [{ field: 'BoardId', value: boardId }]);
}

const cardRef = (ctx: Ctx, ref: string) => resolve(ctx, 'Card', ref);

async function namesOf(ctx: Ctx, ids: unknown[]): Promise<Map<string, string>> {
  const list = [...new Set(ids.filter(Boolean))] as string[];
  if (!list.length) return new Map();
  const found = await rows<{ id: string; name: string }>(ctx.db, sql`select "id", "name" from "app_user" where "id" in (${sql.join(list.map((i) => sql`${i}`), sql`, `)})`);
  return new Map(found.map((r) => [r.id, r.name]));
}

async function wipWarnings(ctx: Ctx, column: Row): Promise<string[]> {
  if (!column.WipLimit) return [];
  const n = (await columnCards(ctx, column.Id)).length;
  return n > column.WipLimit ? [`${column.Name} now has ${n} cards, above its limit of ${column.WipLimit}. The card was still placed; consider finishing work before starting more.`] : [];
}

// â”€â”€ Links â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export const LINK_TARGETS = ['Account', 'Contract', 'Project', 'ProjectTask', 'ExternalItem'] as const;
export type LinkTarget = (typeof LINK_TARGETS)[number] | 'Url';

/** `projectId` is set on a link to a project, or to a task or Basecamp item inside one, when the caller can see it. */
export interface LinkSummary { Id: string; CardId: string; TargetType: string; TargetId: string | null; Title: string | null; Url: string | null; href: string | null; visible: boolean; projectId?: string | null }

/** Link rows with titles the caller may read. A target the caller cannot see shows no title and no address. */
async function summarizeLinks(ctx: Ctx, cardIds: string[]): Promise<LinkSummary[]> {
  if (!cardIds.length) return [];
  const { records } = await query(ctx, 'CardLink', { where: [{ field: 'CardId', op: 'in', value: cardIds }], orderBy: [{ field: 'CreatedDate' }], limit: 500 });
  const seen = new Map<string, Row>();
  for (const t of LINK_TARGETS) {
    const ids = records.filter((l) => l.TargetType === t && l.TargetId).map((l) => l.TargetId);
    if (!ids.length || !canRead(ctx, OBJECTS[t]!)) continue;
    // query applies the reader's own row scope: a Basecamp item or task in a project they cannot see comes back empty.
    const fields = t === 'ProjectTask' || t === 'ExternalItem' ? ['Name', 'ProjectId'] : ['Name'];
    const found = await query(ctx, t, { fields, where: [{ field: 'Id', op: 'in', value: ids }], limit: 500 });
    for (const r of found.records) seen.set(r.Id, r);
  }
  return records.map((l): LinkSummary => {
    const base = { Id: l.Id, CardId: l.CardId, TargetType: l.TargetType, TargetId: l.TargetId ?? null };
    if (l.TargetType === 'Url') return { ...base, Title: l.Title ?? l.Url, Url: l.Url, href: l.Url, visible: true };
    const t = l.TargetId ? seen.get(l.TargetId) : undefined;
    if (!t) return { ...base, Title: null, Url: null, href: null, visible: false };
    const href = l.TargetType === 'Account' ? `/accounts/${t.Id}` : l.TargetType === 'Contract' ? `/contracts/${t.Id}`
      : l.TargetType === 'Project' ? `/projects/${t.Id}` : `/projects/${t.ProjectId}`;
    const projectId = l.TargetType === 'Project' ? t.Id : l.TargetType === 'ProjectTask' || l.TargetType === 'ExternalItem' ? (t.ProjectId ?? null) : null;
    return { ...base, Title: t.Name, Url: null, href, visible: true, projectId };
  });
}

// â”€â”€ Reads â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export interface BoardCard extends Row {
  AssigneeName: string | null;
  links: LinkSummary[];
  commentCount: number;
}
export interface BoardColumnView extends Row { cards: BoardCard[]; count: number; overLimit: boolean }

/**
 * One board as a screen or an agent reads it: columns in order, each with its unarchived cards in rank order, assignee
 * names, link summaries (only targets the caller can see are named) and comment counts. Also the boards, the people
 * cards can be assigned to, the label options, and what the caller may do.
 */
export async function boardView(ctx: Ctx, board?: string) {
  need(ctx, 'board.view', 'view the board');
  const b = await boardFor(ctx, board);
  const columns = await columnsOf(ctx, b.Id);
  const { records } = await query(ctx, 'Card', { where: [{ field: 'BoardId', value: b.Id }, { field: 'IsArchived', value: false }], limit: 500 });
  const cards = records.sort((x, y) => byRank({ rank: x.Rank, created: x.CreatedDate, id: x.Id }, { rank: y.Rank, created: y.CreatedDate, id: y.Id }));
  const ids = cards.map((c) => c.Id);
  const counts = ids.length
    ? new Map((await rows<{ card_id: string; n: string }>(ctx.db, sql`select "card_id", count(*) as n from "card_comment" where not "is_deleted"
        and "card_id" in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}) group by "card_id"`)).map((r) => [r.card_id, Number(r.n)]))
    : new Map<string, number>();
  const [names, links, boards, people, labels] = await Promise.all([
    namesOf(ctx, cards.map((c) => c.AssigneeId)), summarizeLinks(ctx, ids),
    query(ctx, 'Board', { fields: ['Name', 'IsDefault'], where: [{ field: 'IsArchived', value: false }], orderBy: [{ field: 'Name' }], limit: 50 }),
    rows<{ Id: string; Name: string }>(ctx.db, sql`select "id" as "Id", "name" as "Name" from "app_user" where "is_active" and not "is_deleted" and "user_type" <> 'System' order by "name"`),
    rows<{ name: string }>(ctx.db, sql`select "name" from "picklist_value" where "object_name" = 'Card' and "field_name" = 'Labels' and "is_active" and not "is_deleted" order by "sort_order"`),
  ]);
  const view: BoardColumnView[] = columns.map((c) => {
    const mine = cards.filter((k) => k.ColumnId === c.Id).map((k): BoardCard => ({
      ...k, AssigneeName: names.get(k.AssigneeId) ?? null, links: links.filter((l) => l.CardId === k.Id), commentCount: counts.get(k.Id) ?? 0,
    }));
    return { ...c, cards: mine, count: mine.length, overLimit: !!c.WipLimit && mine.length > c.WipLimit };
  });
  const used = cards.flatMap((c) => (Array.isArray(c.Labels) ? (c.Labels as string[]) : []));
  // Projects that at least one card on this board points at, for the project filter.
  const projectIds = [...new Set(links.map((l) => l.projectId).filter((p): p is string => typeof p === 'string' && p !== ''))];
  const projects = projectIds.length && canRead(ctx, OBJECTS.Project!)
    ? (await query(ctx, 'Project', { fields: ['Name'], where: [{ field: 'Id', op: 'in', value: projectIds }], orderBy: [{ field: 'Name' }], limit: 500 })).records.map((p) => ({ Id: p.Id as string, Name: String(p.Name) }))
    : [];
  return {
    board: { Id: b.Id, Name: b.Name, Description: b.Description ?? null, Rules: b.Rules ?? {} },
    boards: boards.records.map((r) => ({ Id: r.Id, Name: r.Name, IsDefault: r.IsDefault })),
    columns: view, people, projects, labelOptions: [...new Set([...labels.map((l) => l.name), ...used])],
    can: { editCards: has(ctx, 'board.editCards'), configure: has(ctx, 'board.configure') },
  };
}

/** One card with its comments (oldest first, with author names) and links. */
export async function cardDetail(ctx: Ctx, card: string) {
  need(ctx, 'board.view', 'view the board');
  const c = await cardRef(ctx, card);
  const { records: comments } = await query(ctx, 'CardComment', { where: [{ field: 'CardId', value: c.Id }], orderBy: [{ field: 'CreatedDate' }], limit: 500 });
  const names = await namesOf(ctx, [c.AssigneeId, ...comments.map((m) => m.CreatedById)]);
  const enriched: Row = { ...c, AssigneeName: names.get(c.AssigneeId) ?? null };
  return {
    card: enriched,
    comments: comments.map((m) => ({ Id: m.Id, Body: m.Body, CreatedDate: m.CreatedDate, AuthorId: m.CreatedById, AuthorName: names.get(m.CreatedById) ?? null })),
    links: await summarizeLinks(ctx, [c.Id]),
  };
}

// â”€â”€ Card writes â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export interface CardFields {
  title?: string; description?: string | null; assignee?: string | null; dueDate?: string | null;
  priority?: 'Low' | 'Normal' | 'High' | 'Urgent'; labels?: string[] | null; checklist?: ChecklistItem[] | null;
}

async function cardValues(ctx: Ctx, input: CardFields): Promise<Row> {
  const v: Row = {};
  if (input.title !== undefined) {
    if (!input.title?.trim()) throw invalid('A card needs a title.', 'Give it a short title such as "Send the proposal".');
    v.Name = input.title.trim();
  }
  if (input.description !== undefined) v.Description = input.description;
  if (input.assignee !== undefined) v.AssigneeId = input.assignee ? (await resolve(ctx, 'User', input.assignee)).Id : null;
  if (input.dueDate !== undefined) v.DueDate = input.dueDate;
  if (input.priority !== undefined) v.Priority = input.priority;
  if (input.labels !== undefined) v.Labels = input.labels;
  if (input.checklist !== undefined) v.Checklist = input.checklist;
  return v;
}

/** Creates a card, at the top of the column by default. A WIP limit over the line is a warning, never a refusal. */
export async function createCard(ctx: Ctx, input: CardFields & { title: string; board?: string; column?: string; position?: 'top' | 'bottom' }) {
  need(ctx, 'board.editCards', 'add cards');
  return withTx(ctx, async (tx) => {
    const b = await boardFor(tx, input.board);
    const column = input.column ? await columnFor(tx, b.Id, input.column) : (await columnsOf(tx, b.Id))[0];
    if (!column) throw invalid(`${b.Name} has no columns yet.`, 'Add a column in the board settings first.');
    const slots = await columnCards(tx, column.Id);
    const Rank = await rankAt(tx, slots, input.position === 'bottom' ? slots.length : 0);
    const card = await create(tx, 'Card', { ...(await cardValues(tx, input)), BoardId: b.Id, ColumnId: column.Id, Rank }, { system: true });
    return { card, board: b.Name, column: column.Name, warnings: await wipWarnings(tx, column) };
  });
}

/** Changes the fields given; everything else stays. Pass null to clear assignee, due date, labels or checklist. */
export async function updateCard(ctx: Ctx, input: CardFields & { card: string }) {
  need(ctx, 'board.editCards', 'edit cards');
  return withTx(ctx, async (tx) => {
    const c = await cardRef(tx, input.card);
    return { card: await update(tx, 'Card', c.Id, await cardValues(tx, input), { system: true }) };
  });
}

/**
 * Moves a card to a column, directly below `afterCard` and/or directly above `beforeCard` (both must be in that column);
 * with neither, to the bottom. Only the moved card's rank changes. Entering a done column sets CompletedDate.
 */
export async function moveCard(ctx: Ctx, input: { card: string; column: string; beforeCard?: string; afterCard?: string }) {
  need(ctx, 'board.editCards', 'move cards');
  return withTx(ctx, async (tx) => {
    const c = await cardRef(tx, input.card);
    const column = await columnFor(tx, c.BoardId, input.column);
    const slots = (await columnCards(tx, column.Id)).filter((s) => s.id !== c.Id);
    const indexOf = async (ref: string) => {
      const other = await cardRef(tx, ref);
      const i = slots.findIndex((s) => s.id === other.Id);
      if (i < 0) throw invalid(`${other.Name} is not in ${column.Name}.`, 'Pass a card from the column you are moving to, or omit it to move to the bottom.');
      return i;
    };
    const after = input.afterCard ? await indexOf(input.afterCard) : null;
    const before = input.beforeCard ? await indexOf(input.beforeCard) : null;
    if (after != null && before != null && before !== after + 1) throw invalid('Those two cards are not next to each other.', 'Pass only one of beforeCard and afterCard.');
    const i = after != null ? after + 1 : before ?? slots.length;
    const Rank = await rankAt(tx, slots, i);
    const card = await update(tx, 'Card', c.Id, { ColumnId: column.Id, Rank }, { system: true });
    return { card, column: column.Name, warnings: await wipWarnings(tx, column) };
  });
}

/** Archives a card (it leaves the board but keeps its history), or restores it with restore: true. */
export async function archiveCard(ctx: Ctx, input: { card: string; restore?: boolean }) {
  need(ctx, 'board.editCards', 'archive cards');
  return withTx(ctx, async (tx) => {
    const c = await cardRef(tx, input.card);
    return { card: await update(tx, 'Card', c.Id, { IsArchived: !input.restore }, { system: true }) };
  });
}

/** Adds a comment to a card. The body is stored as written and shown as text. */
export async function addCardComment(ctx: Ctx, input: { card: string; body: string }) {
  need(ctx, 'board.editCards', 'comment on cards');
  if (!input.body?.trim()) throw invalid('A comment needs some text.');
  return withTx(ctx, async (tx) => {
    const c = await cardRef(tx, input.card);
    const comment = await create(tx, 'CardComment', { Name: `Comment on ${c.CardNumber ?? c.Name}`, CardId: c.Id, Body: input.body.trim() }, { system: true });
    return { comment: { Id: comment.Id, Body: comment.Body, CreatedDate: comment.CreatedDate }, card: c.Name };
  });
}

/**
 * Links a card to an account, contract, project or task the caller can see, or to a web address. A target the caller
 * cannot see is reported as not found. Linking the same record twice returns the existing link.
 */
export async function linkCard(ctx: Ctx, input: { card: string; targetType: LinkTarget; target?: string; url?: string; title?: string }) {
  need(ctx, 'board.editCards', 'link cards');
  return withTx(ctx, async (tx) => {
    const c = await cardRef(tx, input.card);
    if (input.targetType === 'Url') {
      if (!input.url) throw invalid('A web link needs an address.', 'Pass url starting with https://.');
      const title = input.title?.trim() || null;
      const link = await create(tx, 'CardLink', { Name: (title ?? input.url).slice(0, 200), CardId: c.Id, TargetType: 'Url', Url: input.url, Title: title }, { system: true });
      return { link, created: true };
    }
    if (!(LINK_TARGETS as readonly string[]).includes(input.targetType)) {
      throw invalid(`Cards cannot link to a ${String(input.targetType)}.`, 'Link to an Account, Contract, Project, ProjectTask, ExternalItem (a Basecamp item) or Url.');
    }
    if (!input.target) throw invalid(`Say which ${input.targetType} to link.`, 'Pass target as an Id or a name.');
    let t: Row;
    try {
      t = await resolve(tx, input.targetType, input.target);
    } catch (e) {
      if (e instanceof OpsError && e.code === 'PERMISSION_DENIED') throw notFound(OBJECTS[input.targetType]!.label.toLowerCase(), input.target);
      throw e;
    }
    const { records: existing } = await query(tx, 'CardLink', { where: [{ field: 'CardId', value: c.Id }, { field: 'TargetType', value: input.targetType }, { field: 'TargetId', value: t.Id }], limit: 1 });
    if (existing[0]) return { link: existing[0], created: false };
    const link = await create(tx, 'CardLink', {
      // The link row is readable by anyone who can see the board, so it never stores the target's name:
      // the name is read live, with the reader's own permissions, when the card is shown.
      Name: `Link to ${OBJECTS[input.targetType]!.label.toLowerCase()}`, CardId: c.Id, TargetType: input.targetType, TargetId: t.Id, Title: null,
    }, { system: true });
    return { link, created: true };
  });
}

/** Removes one link from a card. The linked record itself is untouched. */
export async function unlinkCard(ctx: Ctx, input: { card: string; link: string }) {
  need(ctx, 'board.editCards', 'unlink cards');
  return withTx(ctx, async (tx) => {
    const c = await cardRef(tx, input.card);
    const { records } = await query(tx, 'CardLink', { where: [{ field: 'Id', value: input.link }, { field: 'CardId', value: c.Id }], limit: 1 });
    if (!records[0]) throw notFound('link on this card', input.link);
    await remove(tx, 'CardLink', records[0].Id, { system: true });
    return { removed: records[0].Id };
  });
}

// â”€â”€ Columns (board.configure) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
function wipValue(v: number | null | undefined): number | null | undefined {
  if (v === undefined || v === null) return v;
  if (!Number.isInteger(v) || v < 1 || v > 999) throw invalid('A WIP limit is a whole number from 1 to 999.', 'Pass null to remove the limit.');
  return v;
}

/** Adds a column at the right-hand end of the board. */
export async function addColumn(ctx: Ctx, input: { board?: string; name: string; wipLimit?: number | null; done?: boolean }) {
  need(ctx, 'board.configure', 'configure the board');
  if (!input.name?.trim()) throw invalid('A column needs a name.', 'For example "Review".');
  return withTx(ctx, async (tx) => {
    const b = await boardFor(tx, input.board);
    const columns = await columnsOf(tx, b.Id);
    const column = await create(tx, 'BoardColumn', {
      Name: input.name.trim(), BoardId: b.Id, SortOrder: Math.max(-1, ...columns.map((c) => c.SortOrder ?? 0)) + 1,
      WipLimit: wipValue(input.wipLimit) ?? null, IsDoneColumn: input.done ?? false,
    }, { system: true });
    return { column };
  });
}

/** Renames a column, sets or clears its WIP limit, or marks it as a done column. Cards in it follow the done flag. */
export async function updateColumn(ctx: Ctx, input: { column: string; board?: string; name?: string; wipLimit?: number | null; done?: boolean }) {
  need(ctx, 'board.configure', 'configure the board');
  return withTx(ctx, async (tx) => {
    const b = await boardFor(tx, input.board);
    const prev = await columnFor(tx, b.Id, input.column);
    const patch: Row = {};
    if (input.name !== undefined) {
      if (!input.name.trim()) throw invalid('A column needs a name.');
      patch.Name = input.name.trim();
    }
    if (input.wipLimit !== undefined) patch.WipLimit = wipValue(input.wipLimit);
    if (input.done !== undefined) patch.IsDoneColumn = input.done;
    const column = await update(tx, 'BoardColumn', prev.Id, patch, { system: true });
    if (input.done !== undefined && input.done !== prev.IsDoneColumn) {
      for (const s of await columnCards(tx, prev.Id)) await update(tx, 'Card', s.id, {}, { system: true }); // the hook re-derives CompletedDate
    }
    return { column };
  });
}

/** Puts the board's columns in the given order. The list must name every column once. */
export async function reorderColumns(ctx: Ctx, input: { board?: string; columns: string[] }) {
  need(ctx, 'board.configure', 'configure the board');
  return withTx(ctx, async (tx) => {
    const b = await boardFor(tx, input.board);
    const current = await columnsOf(tx, b.Id);
    const ids = await Promise.all(input.columns.map(async (r) => (await columnFor(tx, b.Id, r)).Id));
    if (new Set(ids).size !== ids.length || ids.length !== current.length) {
      throw invalid('List every column of the board exactly once.', `${b.Name} has ${current.length} columns.`);
    }
    for (const [i, id] of ids.entries()) await update(tx, 'BoardColumn', id, { SortOrder: i }, { system: true });
    return { columns: ids };
  });
}

// â”€â”€ Rules â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
export interface BoardRules { cardOnBasecampAssign?: boolean; doneOnBasecampComplete?: boolean; doneOnTaskDone?: boolean; archiveDoneAfterDays?: number | null }
const rulesOf = (b: Row): BoardRules => (b.Rules && typeof b.Rules === 'object' ? (b.Rules as BoardRules) : {});

export const TASK_DONE_JOB = 'board.taskDone';
export const ARCHIVE_DONE_JOB = 'board.archiveDone';

// A task reaching Done queues the card move; the move itself runs as a job so a board problem never blocks the task.
registerWriteListener(async (ctx, e) => {
  if (e.object !== 'ProjectTask' || e.action !== 'Update' || e.after?.StatusGroup !== 'Done' || e.before?.StatusGroup === 'Done') return;
  const [linked] = await rows(ctx.db, sql`select 1 from "card_link" where "target_type" = 'ProjectTask' and "target_id" = ${e.id} and not "is_deleted" limit 1`);
  if (linked) await enqueue(ctx, TASK_DONE_JOB, { taskId: e.id }, { dedupeKey: `${TASK_DONE_JOB}:${e.id}:${e.after.SystemModstamp}` });
});

/** doneOnTaskDone: moves unarchived cards linked to a Done task into their board's first done column. Idempotent. */
export async function moveCardsForDoneTask(ctx: Ctx, taskId: string): Promise<{ moved: string[] }> {
  const task = await loadRaw(ctx, OBJECTS.ProjectTask!, taskId, { unscoped: true });
  if (task?.StatusGroup !== 'Done') return { moved: [] };
  return moveLinkedCardsToDone(ctx, 'ProjectTask', taskId, 'doneOnTaskDone');
}

/** Moves unarchived cards linked to the target into their board's first done column, on boards whose rule is on. */
async function moveLinkedCardsToDone(ctx: Ctx, targetType: 'ProjectTask' | 'ExternalItem', targetId: string, rule: 'doneOnTaskDone' | 'doneOnBasecampComplete') {
  const cards = await rows<{ id: string; board_id: string; column_id: string }>(ctx.db, sql`select c."id", c."board_id", c."column_id" from "card" c
    join "card_link" l on l."card_id" = c."id" and l."target_type" = ${targetType} and l."target_id" = ${targetId} and not l."is_deleted"
    where not c."is_deleted" and not c."is_archived" order by c."created_date", c."id"`);
  const moved: string[] = [];
  for (const c of cards) {
    const b = await loadRaw(ctx, OBJECTS.Board!, c.board_id, { unscoped: true });
    if (!b || !rulesOf(b)[rule]) continue;
    const cols = await rows<{ id: string; is_done_column: boolean }>(ctx.db, sql`select "id", "is_done_column" from "board_column"
      where "board_id" = ${c.board_id} and not "is_deleted" order by "sort_order", "created_date"`);
    const done = cols.find((x) => x.is_done_column);
    if (!done || cols.find((x) => x.id === c.column_id)?.is_done_column) continue;
    const slots = await columnCards(ctx, done.id);
    await update(ctx, 'Card', c.id, { ColumnId: done.id, Rank: await rankAt(ctx, slots, 0) }, { system: true });
    moved.push(c.id);
  }
  return { moved };
}

// ── Basecamp rules (read-only: they read mirrored ExternalItem rows and never call Basecamp) ─────────
export const BASECAMP_ASSIGN_JOB = 'board.basecampAssign';
export const BASECAMP_COMPLETE_JOB = 'board.basecampComplete';

const isOpenAssigned = (r: Row | null) => !!r && r.Status === 'Active' && !r.IsCompleted && !!r.AssigneeUserId;

// A Basecamp sync writing an item queues the board work; the work runs as a job. The listener does only cheap reads and
// an enqueue inside a savepoint, and swallows its own failure, so a board problem can never roll back a sync.
registerWriteListener(async (ctx, e) => {
  if (e.object !== 'ExternalItem' || !e.after || e.action === 'Delete') return;
  const a = e.after;
  const b = e.action === 'Update' ? e.before : null;
  const assigned = isOpenAssigned(a) && !(isOpenAssigned(b) && b!.AssigneeUserId === a.AssigneeUserId);
  const completed = a.Status === 'Active' && !!a.IsCompleted && !b?.IsCompleted;
  if (!assigned && !completed) return;
  try {
    await (ctx.db as unknown as { transaction: <T>(f: (t: unknown) => Promise<T>) => Promise<T> }).transaction(async (t) => {
      const c: Ctx = { ...ctx, db: t as Db, inTx: true };
      // The key carries the request, so each transition queues once and a later one (reassigned, reopened then
      // completed again, or the rule switched on since) is never swallowed by an earlier finished job.
      const [linked] = await rows(c.db, sql`select 1 from "card_link" where "target_type" = 'ExternalItem' and "target_id" = ${e.id} and not "is_deleted" limit 1`);
      if (assigned && !linked) await enqueue(c, BASECAMP_ASSIGN_JOB, { itemId: e.id }, { dedupeKey: `${BASECAMP_ASSIGN_JOB}:${e.id}:assigned:${String(a.AssigneeUserId)}:${ctx.requestId}` });
      if (completed && linked) {
        await enqueue(c, BASECAMP_COMPLETE_JOB, { itemId: e.id }, { dedupeKey: `${BASECAMP_COMPLETE_JOB}:${e.id}:completed:${ctx.requestId}` });
      }
    });
  } catch (err) {
    console.error(`[board ${ctx.requestId}] could not queue the Basecamp board rule for ${e.id}`, err instanceof Error ? err.message : err);
  }
});

/** The default board (or the oldest unarchived board when none is marked default), read without the caller's scope. */
async function defaultBoard(ctx: Ctx): Promise<{ id: string; name: string; rules: BoardRules | null } | null> {
  const [b] = await rows<{ id: string; name: string; rules: BoardRules | null }>(ctx.db, sql`select "id", "name", "rules" from "board"
    where not "is_deleted" and not "is_archived" order by coalesce("is_default", false) desc, "created_date", "id" limit 1`);
  return b ?? null;
}

/**
 * cardOnBasecampAssign: for an active, open Basecamp item assigned to a Practice Ops user, creates one card on the default
 * board's first column (title, assignee and due date from the item; linked to the item and its project; Source Rule).
 * Never makes a second card for an item, even after the first was archived, moved or put on another board. Idempotent.
 */
export async function cardForAssignedItem(ctx: Ctx, itemId: string): Promise<{ card: string | null }> {
  // Serialises overlapping runs for the same item, so two jobs cannot both pass the "no card yet" check.
  await ctx.db.execute(sql`select pg_advisory_xact_lock(hashtext(${`board-basecamp-item:${itemId}`}))`);
  const item = await loadRaw(ctx, OBJECTS.ExternalItem!, itemId, { unscoped: true });
  if (!isOpenAssigned(item)) return { card: null };
  // The assignee was active when the item was mirrored; they may not be by the time the job runs.
  const [who] = await rows(ctx.db, sql`select 1 from "app_user" where "id" = ${item!.AssigneeUserId as string} and "is_active" and not "is_deleted" and "user_type" <> 'System'`);
  if (!who) return { card: null };
  const [linked] = await rows(ctx.db, sql`select 1 from "card_link" where "target_type" = 'ExternalItem' and "target_id" = ${itemId} limit 1`);
  if (linked) return { card: null };
  const b = await defaultBoard(ctx);
  if (!b || !b.rules?.cardOnBasecampAssign) return { card: null };
  const [first] = await rows<{ id: string }>(ctx.db, sql`select "id" from "board_column" where "board_id" = ${b.id} and not "is_deleted"
    order by "sort_order", "created_date", "id" limit 1`);
  if (!first) throw new OpsError('CONFLICT', `${b.name} has no columns, so the card for a Basecamp item could not be added.`, 'Add a column to the board; the rule tries again.');
  const Rank = await rankAt(ctx, await columnCards(ctx, first.id), 0);
  const card = await create(ctx, 'Card', {
    Name: String(item!.Name).slice(0, 200), BoardId: b.id, ColumnId: first.id, Rank, AssigneeId: item!.AssigneeUserId, DueDate: item!.DueDate ?? null, Source: 'Rule',
  }, { system: true });
  // Links never store the target's name: it is read live, with the reader's permissions, when the card is shown.
  await create(ctx, 'CardLink', { Name: 'Link to basecamp item', CardId: card.Id, TargetType: 'ExternalItem', TargetId: itemId, Title: null }, { system: true });
  if (item!.ProjectId) await create(ctx, 'CardLink', { Name: 'Link to project', CardId: card.Id, TargetType: 'Project', TargetId: item!.ProjectId, Title: null }, { system: true });
  return { card: card.Id as string };
}

/** doneOnBasecampComplete: moves unarchived cards linked to a completed Basecamp item into their board's done column. Idempotent. */
export async function moveCardsForCompletedItem(ctx: Ctx, itemId: string): Promise<{ moved: string[] }> {
  const item = await loadRaw(ctx, OBJECTS.ExternalItem!, itemId, { unscoped: true });
  if (!item?.IsCompleted) return { moved: [] };
  return moveLinkedCardsToDone(ctx, 'ExternalItem', itemId, 'doneOnBasecampComplete');
}

/** archiveDoneAfterDays: archives cards that have sat in a done column longer than the board allows. Idempotent. */
export async function archiveStaleDoneCards(ctx: Ctx): Promise<{ archived: string[] }> {
  const boards = await rows<{ id: string; rules: BoardRules | null }>(ctx.db, sql`select "id", "rules" from "board" where not "is_deleted" and not "is_archived"`);
  const archived: string[] = [];
  for (const b of boards) {
    const days = b.rules?.archiveDoneAfterDays;
    if (typeof days !== 'number' || !(days > 0)) continue;
    const cutoff = new Date(ctx.now.getTime() - days * 864e5).toISOString();
    const stale = await rows<{ id: string }>(ctx.db, sql`select c."id" from "card" c join "board_column" k on k."id" = c."column_id"
      where c."board_id" = ${b.id} and k."is_done_column" and not c."is_deleted" and not c."is_archived" and c."completed_date" < ${cutoff}::timestamptz`);
    for (const s of stale) {
      await update(ctx, 'Card', s.id, { IsArchived: true }, { system: true });
      archived.push(s.id);
    }
  }
  return { archived };
}

register<{ taskId: string }>(TASK_DONE_JOB, async (ctx, p) => { await moveCardsForDoneTask(ctx, p.taskId); });
register(ARCHIVE_DONE_JOB, async (ctx) => { await archiveStaleDoneCards(ctx); });
register<{ itemId: string }>(BASECAMP_ASSIGN_JOB, async (ctx, p) => { await cardForAssignedItem(ctx, p.itemId); });
register<{ itemId: string }>(BASECAMP_COMPLETE_JOB, async (ctx, p) => { await moveCardsForCompletedItem(ctx, p.itemId); });
schedule('board-archive-done', 1440, ARCHIVE_DONE_JOB);
