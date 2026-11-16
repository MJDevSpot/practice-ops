import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { periodFor, setSetting } from '../src/domain/core';
import { listExpenses } from '../src/domain/expenses';
import { approvalQueue, approveTime, logTime, setWeekCell, weekGrid } from '../src/domain/time';
import { create, resolve } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

let w: World;
let admin: string;
let cat: string;
let review: string;
beforeAll(async () => {
  w = await world();
  admin = (await resolve(w.owner, 'Project', 'Admin')).Id;
  cat = (await resolve(w.owner, 'TimeCategory', 'Admin')).Id;
  review = (await create(w.owner, 'TimeCategory', { Name: 'Grid review', IsBillableDefault: false, IsActive: true })).Id;
});
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const closeMonth = async (ym: string) => {
  await periodFor(w.owner, `${ym}-01`);
  await w.handle.db.execute(sql`update "financial_period" set "status" = 'Closed' where "name" = ${ym}`);
};

describe('week grid', () => {
  it('puts each project, task and category on its own row in workspace week order, with totals that add up', async () => {
    const { ctx } = await addUser(w, 'Rowena', 'Delivery lead');
    await logTime(ctx, { project: 'Admin', category: 'Admin', minutes: 60, date: '2026-11-09', billable: true });
    await logTime(ctx, { project: 'Admin', category: 'Admin', minutes: 30, date: '2026-11-11', billable: false });
    await logTime(ctx, { project: 'Admin', category: 'Grid review', minutes: 45, date: '2026-11-11' });
    const g = await weekGrid(ctx, { weekOf: '2026-11-12' });
    expect(g.from).toBe('2026-11-09');
    expect(g.days.map((d) => d.date)).toEqual(['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14', '2026-11-15']);
    expect(g.rows.map((r) => [r.categoryName, r.totalMinutes, r.billableMinutes])).toEqual([['Admin', 90, 60], ['Grid review', 45, 0]]);
    expect(g.rows[0]!.cells.map((c) => c.minutes)).toEqual([60, 0, 30, 0, 0, 0, 0]);
    expect(g.days.map((d) => d.totalMinutes)).toEqual([60, 0, 75, 0, 0, 0, 0]);
    expect([g.totalMinutes, g.billableMinutes]).toEqual([135, 60]);

    await setSetting(w.owner, 'weekStart', 'Sunday');
    try {
      const sunday = await weekGrid(ctx, { weekOf: '2026-11-12' });
      expect([sunday.from, sunday.to]).toEqual(['2026-11-08', '2026-11-14']);
      expect(sunday.rows[0]!.cells.map((c) => c.minutes)).toEqual([0, 60, 0, 30, 0, 0, 0]);
    } finally {
      await setSetting(w.owner, 'weekStart', 'Monday');
    }
  });

  it('saves a cell through the time services, so rounding applies and zero removes the entry', async () => {
    const { ctx } = await addUser(w, 'Cellia', 'Delivery lead');
    const cell = { date: '2026-11-10', project: admin, category: cat };
    expect((await setWeekCell(ctx, { ...cell, minutes: 7 })).entry?.DurationMinutes).toBe(15);
    expect((await setWeekCell(ctx, { ...cell, minutes: 50 })).entry?.DurationMinutes).toBe(45);
    let g = await weekGrid(ctx, { weekOf: '2026-11-10' });
    expect(g.rows).toHaveLength(1);
    expect(g.rows[0]!.cells[1]).toMatchObject({ minutes: 45, entryIds: [expect.any(String)], locked: false });
    expect((await setWeekCell(ctx, { ...cell, minutes: 0 })).removed).toBe(true);
    g = await weekGrid(ctx, { weekOf: '2026-11-10' });
    expect(g.totalMinutes).toBe(0);
    expect(await code(setWeekCell(ctx, { ...cell, minutes: -30 }))).toBe('VALIDATION');
  });

  it('sums a cell holding several entries and refuses to edit it there', async () => {
    const { ctx } = await addUser(w, 'Multa', 'Delivery lead');
    await logTime(ctx, { project: 'Admin', category: 'Admin', minutes: 30, date: '2026-11-09' });
    await logTime(ctx, { project: 'Admin', category: 'Admin', minutes: 45, date: '2026-11-09' });
    const g = await weekGrid(ctx, { weekOf: '2026-11-09' });
    expect(g.rows[0]!.cells[0]).toMatchObject({ minutes: 75, entryIds: [expect.any(String), expect.any(String)] });
    expect(await code(setWeekCell(ctx, { date: '2026-11-09', project: admin, category: cat, minutes: 60 }))).toBe('CONFLICT');
  });

  it('marks cells in a closed period, or holding a Locked entry, as locked and refuses to change them', async () => {
    const { ctx, user } = await addUser(w, 'Lockett', 'Delivery lead');
    await logTime(ctx, { project: 'Admin', category: 'Admin', minutes: 60, date: '2026-10-27' });
    const nov = await logTime(ctx, { project: 'Admin', category: 'Admin', minutes: 30, date: '2026-11-01' });
    await closeMonth('2026-10');
    let g = await weekGrid(ctx, { weekOf: '2026-10-28' });
    expect(g.from).toBe('2026-10-26');
    expect(g.days.map((d) => d.locked)).toEqual([true, true, true, true, true, true, false]);
    expect(g.rows[0]!.cells.map((c) => c.locked)).toEqual([true, true, true, true, true, true, false]);
    expect(await code(setWeekCell(ctx, { date: '2026-10-27', project: admin, category: cat, minutes: 120 }))).toBe('PERIOD_CLOSED');

    await w.handle.db.execute(sql`update "time_entry" set "status" = 'Locked' where "id" = ${nov.entry.Id} and "user_id" = ${user.Id}`);
    g = await weekGrid(ctx, { weekOf: '2026-10-28' });
    expect(g.rows[0]!.cells[6]!.locked).toBe(true);
    expect(await code(setWeekCell(ctx, { date: '2026-11-01', project: admin, category: cat, minutes: 120 }))).toBe('PERIOD_CLOSED');
  });
});

describe('time approval queue', () => {
  it('is empty with a reason while time is approved automatically', async () => {
    expect(await approvalQueue(w.owner)).toEqual({ autoApprove: true, groups: [] });
  });

  it('groups Draft time by person and week for people who may approve, and approving clears it', async () => {
    await setSetting(w.owner, 'autoApprove', false);
    try {
      const a = await addUser(w, 'Aster', 'Delivery lead');
      const b = await addUser(w, 'Bram', 'Delivery lead');
      await logTime(a.ctx, { project: 'Admin', category: 'Admin', minutes: 60, date: '2026-11-03' });
      await logTime(a.ctx, { project: 'Admin', category: 'Admin', minutes: 30, date: '2026-11-10' });
      await logTime(a.ctx, { project: 'Admin', category: 'Admin', minutes: 15, date: '2026-11-11' });
      await logTime(b.ctx, { project: 'Admin', category: 'Admin', minutes: 45, date: '2026-11-10' });

      const q = await approvalQueue(w.owner);
      expect(q.autoApprove).toBe(false);
      const mine = q.groups.filter((g) => g.userName === 'Aster' || g.userName === 'Bram');
      expect(mine.map((g) => [g.userName, g.weekOf, g.totalMinutes, g.entries.length])).toEqual([
        ['Aster', '2026-11-09', 45, 2], ['Bram', '2026-11-09', 45, 1], ['Aster', '2026-11-02', 60, 1],
      ]);
      expect(mine[0]!.entries[0]).toMatchObject({ ProjectName: 'Admin', CategoryName: 'Admin', Status: 'Draft' });

      const { ctx: contributor } = await addUser(w, 'Corin', 'Contributor');
      expect(await code(approvalQueue(contributor))).toBe('PERMISSION_DENIED');

      await approveTime(w.owner, mine[0]!.entries.map((e) => e.Id as string));
      const after = (await approvalQueue(w.owner)).groups.filter((g) => g.userName === 'Aster');
      expect(after.map((g) => g.weekOf)).toEqual(['2026-11-02']);
    } finally {
      await setSetting(w.owner, 'autoApprove', true);
    }
  });
});

describe('expenses by month', () => {
  it('totals by project and category, and hides every amount without View cost and margin', async () => {
    await create(w.owner, 'ProjectExpense', { ProjectId: admin, UserId: w.owner.actor.userId, ExpenseDate: '2026-11-05', Amount: 12345, Category: 'Software', Vendor: 'Fictional Seats Inc' });
    await create(w.owner, 'ProjectExpense', { ProjectId: admin, UserId: w.owner.actor.userId, ExpenseDate: '2026-11-06', Amount: 5000, Category: 'Travel', IsBillable: true });

    const full = await listExpenses(w.owner, { month: '2026-11' });
    expect(full.canSeeAmount).toBe(true);
    expect(full.total).toBe(17345);
    expect(full.byCategory.map((t) => [t.name, t.count, t.amount])).toEqual([['Software', 1, 12345], ['Travel', 1, 5000]]);
    expect(full.byProject).toEqual([{ key: admin, name: 'Admin', count: 2, amount: 17345 }]);
    expect(full.rows[0]).toMatchObject({ ExpenseDate: '2026-11-06', ProjectName: 'Admin', Amount: 5000, locked: false });

    const { ctx: lead } = await addUser(w, 'Nocost', 'Delivery lead');
    const hidden = await listExpenses(lead, { month: '2026-11' });
    expect(hidden.canSeeAmount).toBe(false);
    expect(hidden.rows).toHaveLength(2);
    expect(hidden.rows.every((r) => !('Amount' in r))).toBe(true);
    expect([hidden.total, ...hidden.byProject.map((t) => t.amount), ...hidden.byCategory.map((t) => t.amount)]).toEqual([null, null, null, null]);
    expect(await code(listExpenses(lead, { month: 'November' }))).toBe('VALIDATION');
  });

  it('marks rows in a closed month as locked', async () => {
    await create(w.owner, 'ProjectExpense', { ProjectId: admin, UserId: w.owner.actor.userId, ExpenseDate: '2026-09-15', Amount: 2500, Category: 'Other' });
    await closeMonth('2026-09');
    const sep = await listExpenses(w.owner, { month: '2026-09' });
    expect(sep.closed).toBe(true);
    expect(sep.rows.map((r) => r.locked)).toEqual([true]);
  });
});
