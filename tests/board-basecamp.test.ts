/** The two Basecamp board rules: a card for an assigned Basecamp item, and done when the item is completed. No network. */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import * as board from '../src/domain/board';
import { tick } from '../src/platform/jobs';
import { create, get, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

let w: World;
let boardId: string;
let col: Record<string, string>;
let admin: string;
let bizdev: string;
let linkAdmin: string;
let linkBizdev: string;
let assignee: string;
let other: string;
let n = 0;
let minute = 0;
const ALL_ON = { cardOnBasecampAssign: true, doneOnBasecampComplete: true, doneOnTaskDone: true, archiveDoneAfterDays: 14 };

/** Runs the queue a minute later each time, so every job enqueued so far is due. */
const run = () => tick(w.handle.db, { now: new Date(Date.parse('2026-11-12T15:00:00Z') + ++minute * 60_000) });

/** Writes a mirrored item exactly as a sync would (a system write on ExternalItem). */
async function item(values: Record<string, unknown>, project: 'admin' | 'bizdev' = 'admin') {
  n++;
  return create(w.owner, 'ExternalItem', {
    Name: `Basecamp item ${n}`, ProjectExternalLinkId: project === 'admin' ? linkAdmin : linkBizdev, ProjectId: project === 'admin' ? admin : bizdev,
    ItemType: 'To-do', ExternalSource: 'Basecamp', ExternalId: String(9000 + n), Status: 'Active', IsCompleted: false, ...values,
  }, { system: true });
}

const cardsFor = (itemId: string) => rows<{ id: string; name: string; column_id: string; assignee_id: string | null; due_date: string | null; source: string; is_archived: boolean }>(
  w.handle.db, sql`select c."id", c."name", c."column_id", c."assignee_id", to_char(c."due_date", 'YYYY-MM-DD') as due_date, c."source", c."is_archived" from "card" c
    join "card_link" l on l."card_id" = c."id" and l."target_type" = 'ExternalItem' and l."target_id" = ${itemId} and not l."is_deleted" where not c."is_deleted"`);

beforeAll(async () => {
  w = await world();
  const v = await board.boardView(w.owner);
  boardId = v.board.Id;
  col = Object.fromEntries(v.columns.map((c) => [c.Name as string, c.Id as string]));
  const projects = await rows<{ id: string; name: string }>(w.handle.db, sql`select "id", "name" from "project"`);
  admin = projects.find((p) => p.name === 'Admin')!.id;
  bizdev = projects.find((p) => p.name === 'Business development')!.id;
  const conn = await create(w.owner, 'ExternalConnection', { Name: 'Basecamp', Provider: 'Basecamp', ExternalAccountId: '1', Status: 'Connected' }, { system: true });
  linkAdmin = (await create(w.owner, 'ProjectExternalLink', { Name: 'Admin / Ops', ProjectId: admin, ConnectionId: conn.Id, ExternalProjectId: '100' }, { system: true })).Id;
  linkBizdev = (await create(w.owner, 'ProjectExternalLink', { Name: 'Biz / Deals', ProjectId: bizdev, ConnectionId: conn.Id, ExternalProjectId: '200' }, { system: true })).Id;
  assignee = (await addUser(w, 'Avery', 'Contributor')).user.Id;
  other = (await addUser(w, 'Blair', 'Contributor')).user.Id;
  await update(w.owner, 'Board', boardId, { Rules: ALL_ON });
});

describe('cardOnBasecampAssign', () => {
  it('creates one card for an assigned item, linked to the item and its project', async () => {
    const it1 = await item({ Name: 'Draft the onboarding guide', AssigneeUserId: assignee, DueDate: '2026-11-30' });
    expect(await cardsFor(it1.Id)).toHaveLength(0); // nothing until the job runs
    await run();
    const [card, ...more] = await cardsFor(it1.Id);
    expect(more).toHaveLength(0);
    expect(card).toMatchObject({ name: 'Draft the onboarding guide', column_id: col.Inbox, assignee_id: assignee, due_date: '2026-11-30', source: 'Rule' });
    const { links } = await board.cardDetail(w.owner, card!.id);
    expect(links.map((l) => [l.TargetType, l.TargetId, l.Title, l.visible])).toEqual([
      ['ExternalItem', it1.Id, 'Draft the onboarding guide', true], ['Project', admin, 'Admin', true],
    ]);
  });

  it('never makes a second card: not on re-sync, after a move, after archiving, or on reassignment', async () => {
    const it2 = await item({ Name: 'Review the brief', AssigneeUserId: assignee });
    await run();
    const [card] = await cardsFor(it2.Id);
    await update(w.owner, 'ExternalItem', it2.Id, { Notes: 'Updated in Basecamp' }, { system: true }); // a re-sync with changes
    await run();
    expect(await board.cardForAssignedItem(w.owner, it2.Id)).toEqual({ card: null }); // the job itself is idempotent
    await board.moveCard(w.owner, { card: card!.id, column: 'This week' });
    await update(w.owner, 'ExternalItem', it2.Id, { AssigneeUserId: other }, { system: true });
    await run();
    await board.archiveCard(w.owner, { card: card!.id });
    await update(w.owner, 'ExternalItem', it2.Id, { AssigneeUserId: assignee }, { system: true });
    await update(w.owner, 'ExternalItem', it2.Id, { AssigneeUserId: null }, { system: true });
    await update(w.owner, 'ExternalItem', it2.Id, { AssigneeUserId: other, Name: 'Review the brief again' }, { system: true });
    await run();
    const all = await cardsFor(it2.Id);
    expect(all.map((c) => c.id)).toEqual([card!.id]);
    expect(all[0]!.is_archived).toBe(true);
  });

  it('makes no card for an unassigned or already completed item', async () => {
    const loose = await item({ Name: 'Nobody owns this' });
    const finished = await item({ Name: 'Already finished', AssigneeUserId: assignee, IsCompleted: true, CompletedDate: '2026-11-10T10:00:00Z' });
    const removed = await item({ Name: 'Gone from Basecamp', AssigneeUserId: assignee, Status: 'Removed' });
    await run();
    for (const x of [loose, finished, removed]) expect(await cardsFor(x.Id)).toHaveLength(0);
  });

  it('makes no card when the rule is off', async () => {
    await update(w.owner, 'Board', boardId, { Rules: { ...ALL_ON, cardOnBasecampAssign: false } });
    const off = await item({ Name: 'Rule is off', AssigneeUserId: assignee });
    await run();
    expect(await cardsFor(off.Id)).toHaveLength(0);
    await update(w.owner, 'Board', boardId, { Rules: ALL_ON });
  });
});

describe('doneOnBasecampComplete', () => {
  it('moves every unarchived linked card to Done when the item completes, once', async () => {
    const it3 = await item({ Name: 'Send the invoice pack', AssigneeUserId: assignee });
    await run();
    const [ruleCard] = await cardsFor(it3.Id);
    const { card: manual } = await board.createCard(w.owner, { title: 'Hand-made card', column: 'In progress' });
    await board.linkCard(w.owner, { card: manual.Id, targetType: 'ExternalItem', target: it3.Id });
    const { card: archived } = await board.createCard(w.owner, { title: 'Archived linked card', column: 'In progress' });
    await board.linkCard(w.owner, { card: archived.Id, targetType: 'ExternalItem', target: it3.Id });
    await board.archiveCard(w.owner, { card: archived.Id });
    await update(w.owner, 'ExternalItem', it3.Id, { IsCompleted: true, CompletedDate: '2026-11-12T16:00:00Z' }, { system: true });
    expect((await get(w.owner, 'Card', ruleCard!.id)).ColumnId).toBe(col.Inbox); // nothing until the job runs
    await run();
    const done = await get(w.owner, 'Card', ruleCard!.id);
    expect(done.ColumnId).toBe(col.Done);
    expect((await get(w.owner, 'Card', manual.Id)).ColumnId).toBe(col.Done);
    expect((await get(w.owner, 'Card', archived.Id)).ColumnId).toBe(col['In progress']);
    // Running again (a crash and retry) and another write to the completed item change nothing.
    expect(await board.moveCardsForCompletedItem(w.owner, it3.Id)).toEqual({ moved: [] });
    await update(w.owner, 'ExternalItem', it3.Id, { Notes: 'Closed out' }, { system: true });
    await run();
    expect((await get(w.owner, 'Card', ruleCard!.id))).toMatchObject({ ColumnId: col.Done, Rank: done.Rank, CompletedDate: done.CompletedDate });
  });

  it('leaves cards alone when the rule is off', async () => {
    const it4 = await item({ Name: 'Book the venue', AssigneeUserId: assignee });
    await run();
    const [card] = await cardsFor(it4.Id);
    await update(w.owner, 'Board', boardId, { Rules: { ...ALL_ON, doneOnBasecampComplete: false } });
    await update(w.owner, 'ExternalItem', it4.Id, { IsCompleted: true }, { system: true });
    await run();
    expect((await get(w.owner, 'Card', card!.id)).ColumnId).toBe(col.Inbox);
    await update(w.owner, 'Board', boardId, { Rules: ALL_ON });
  });
});

describe('isolation and visibility', () => {
  it('a failing board rule does not fail the write to ExternalItem', async () => {
    // A default board with no columns: the rule cannot place a card, so its job fails and is retried.
    const empty = await create(w.owner, 'Board', { Name: 'Empty board', IsDefault: true, Rules: ALL_ON }, { system: true });
    await update(w.owner, 'Board', boardId, { IsDefault: false });
    try {
      const it5 = await item({ Name: 'Survives a board problem', AssigneeUserId: assignee });
      expect((await get(w.owner, 'ExternalItem', it5.Id)).Name).toBe('Survives a board problem');
      const r = await run();
      expect(r.retried).toBeGreaterThanOrEqual(1);
      expect(await cardsFor(it5.Id)).toHaveLength(0);
      const [job] = await rows<{ status: string; last_error: string }>(w.handle.db, sql`select "status", "last_error" from "job"
        where "dedupe_key" like ${`${board.BASECAMP_ASSIGN_JOB}:${it5.Id}:assigned:${assignee}:%`}`);
      expect(job).toMatchObject({ status: 'Failed', last_error: expect.stringMatching(/has no columns/) });
      // Later writes to the item still succeed while the board is broken.
      await update(w.owner, 'ExternalItem', it5.Id, { IsCompleted: true }, { system: true });
      expect((await get(w.owner, 'ExternalItem', it5.Id)).IsCompleted).toBe(true);
    } finally {
      await update(w.owner, 'Board', empty.Id, { IsDefault: false, IsArchived: true });
      await update(w.owner, 'Board', boardId, { IsDefault: true });
    }
  });

  it('the link does not reveal the item name to someone who cannot see its project', async () => {
    const secret = await item({ Name: 'Confidential pitch for Northwind', AssigneeUserId: assignee }, 'bizdev');
    await run();
    const [card] = await cardsFor(secret.Id);
    const { ctx: lane } = await addUser(w, 'Lane', 'Contributor'); // not on the Business development team
    const links = (await board.cardDetail(lane, card!.id)).links;
    expect(links.map((l) => [l.TargetType, l.Title, l.href, l.visible])).toEqual([['ExternalItem', null, null, false], ['Project', null, null, false]]);
    expect(JSON.stringify((await board.boardView(lane)).columns.flatMap((c) => c.cards.flatMap((k) => k.links)))).not.toContain('Northwind');
    const stored = await rows<{ name: string; title: string | null }>(w.handle.db, sql`select "name", "title" from "card_link" where "card_id" = ${card!.id}`);
    expect(JSON.stringify(stored)).not.toContain('Northwind');
    // The owner, who can see the project, gets the name read live.
    expect((await board.cardDetail(w.owner, card!.id)).links[0]).toMatchObject({ Title: 'Confidential pitch for Northwind', visible: true });
  });
});

describe('guards found in review', () => {
  it('makes no card for an assignee who is no longer active', async () => {
    const gone = (await addUser(w, 'Devon', 'Contributor')).user.Id;
    const mirrored = await item({ AssigneeUserId: gone });
    await w.handle.db.execute(sql`update "app_user" set "is_active" = false where "id" = ${gone}`);
    expect(await board.cardForAssignedItem(w.owner, mirrored.Id)).toEqual({ card: null });
    expect(await cardsFor(mirrored.Id)).toEqual([]);
  });

  it('queues a later assignment again instead of swallowing it behind a finished job', async () => {
    const mirrored = await item({ AssigneeUserId: null });
    const queued = () => rows<{ n: string }>(w.handle.db, sql`select count(*) as n from "job" where "kind" = ${board.BASECAMP_ASSIGN_JOB} and "payload"::text like ${`%${mirrored.Id}%`}`).then((r) => Number(r[0]!.n));
    // Two separate requests, as two syncs would be: assigned, unassigned, assigned to the same person again.
    const request = () => ({ ...w.owner, requestId: crypto.randomUUID() });
    await update(request(), 'ExternalItem', mirrored.Id, { AssigneeUserId: assignee }, { system: true });
    await update(request(), 'ExternalItem', mirrored.Id, { AssigneeUserId: null }, { system: true });
    await update(request(), 'ExternalItem', mirrored.Id, { AssigneeUserId: assignee }, { system: true });
    expect(await queued()).toBe(2);
  });
});
