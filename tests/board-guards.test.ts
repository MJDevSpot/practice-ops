import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import * as board from '../src/domain/board';
import { create, query } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

let w: World;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

beforeAll(async () => { w = await world(); });

describe('board guards found in review', () => {
  it('never stores a linked record\'s name where a board reader could query it', async () => {
    const { ctx: contributor } = await addUser(w, 'Corin', 'Contributor');
    const { card } = await board.createCard(w.owner, { title: 'Chase the renewal' });
    await board.linkCard(w.owner, { card: card.Id, targetType: 'Project', target: 'Business development' }); // Corin is not assigned to it
    // The generic record verbs return the raw link row. It must not name the project.
    const raw = await query(contributor, 'CardLink', { where: [{ field: 'CardId', value: card.Id }] });
    expect(raw.records).toHaveLength(1);
    expect(JSON.stringify(raw.records)).not.toContain('Business development');
    // And a link cannot be made around the board service, which is what checks the caller can see the target.
    expect(await code(create(contributor, 'CardLink', { Name: 'x', CardId: card.Id, TargetType: 'Project', TargetId: 'prj_anything' }))).toBe('UNSUPPORTED');
  });

  it('gives a restored done card a fresh done date, so the archive job does not take it straight back', async () => {
    const view = await board.boardView(w.owner);
    const done = view.columns.find((c) => c.IsDoneColumn)!;
    const { card } = await board.createCard(w.owner, { title: 'Send the wrap-up note', column: done.Id });
    await w.handle.db.execute(sql`update "card" set "completed_date" = now() - interval '60 days' where "id" = ${card.Id}`);
    expect((await board.archiveStaleDoneCards(w.owner)).archived).toContain(card.Id);
    await board.archiveCard(w.owner, { card: card.Id, restore: true });
    expect((await board.archiveStaleDoneCards(w.owner)).archived).not.toContain(card.Id);
  });
});
