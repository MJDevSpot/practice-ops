import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { answerCloseItem, closePeriod, closeStatus, listPeriods, myCloseQuestions, periodReport, reopenPeriod, runCloseChecks, waiveCloseItem } from '../src/domain/close';
import { logTime } from '../src/domain/time';
import { update } from '../src/platform/records';
import { loadRetainerClient } from './fixtures/retainer-client';
import { addUser, world, type World } from './helpers';

let w: World;
const openItems = async (ym: string) => (await closeStatus(w.owner, ym)).steps.flatMap((s) => s.items).filter((i) => i.Status === 'Open');
const answerAll = async (ym: string) => {
  for (const i of await openItems(ym)) await answerCloseItem(w.owner, { id: i.Id, answer: i.Options.choices[0], note: i.Options.noteRequired ? 'No time was tracked before Practice Ops went live.' : undefined });
};

beforeAll(async () => { w = await world(); await loadRetainerClient(w.owner); });

describe('time increments', () => {
  it('rounds every entry to 15 minutes, never to zero', async () => {
    const a = await logTime(w.owner, { project: 'Admin', category: 'Admin', minutes: 38, date: '2026-11-10' });
    const b = await logTime(w.owner, { project: 'Admin', category: 'Admin', minutes: 7, date: '2026-11-10' });
    expect([a.entry.DurationMinutes, b.entry.DurationMinutes]).toEqual([45, 15]);
  });
});

describe('monthly close', () => {
  it('asks its questions and refuses to close while any is open', async () => {
    await logTime(w.owner, { project: 'Harbor Pools', category: 'Build', minutes: 90, date: '2026-10-15' });
    await runCloseChecks(w.owner, '2026-09');
    const st = await closeStatus(w.owner, '2026-09');
    expect(st.period.Status).toBe('In review');
    const keys = (await openItems('2026-09')).map((i) => i.Key);
    expect(keys).toEqual(expect.arrayContaining(['cash.invoices', 'books.closed']));
    expect(keys.some((k) => k.startsWith('review.margin.'))).toBe(true); // revenue with no cost: is that expected?
    expect((await myCloseQuestions(w.owner)).length).toBe(keys.length);
    await expect(closePeriod(w.owner, '2026-09')).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it('takes answers only from the right person, and needs a reason where one is asked for', async () => {
    const { ctx: contributor } = await addUser(w, 'Riley', 'Contributor');
    const items = await openItems('2026-09');
    const margin = items.find((i) => i.Key.startsWith('review.margin.'))!;
    await expect(answerCloseItem(contributor, { id: margin.Id, answer: 'Expected', note: 'x' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(answerCloseItem(w.owner, { id: margin.Id, answer: 'Expected' })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(answerCloseItem(w.owner, { id: margin.Id, answer: 'Sure' , note: 'x' })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(waiveCloseItem(contributor, { id: margin.Id, reason: 'because' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await answerAll('2026-09');
    expect((await closeStatus(w.owner, '2026-09')).readyToClose).toBe(true);
  });

  it('closes in order, freezes the month and keeps a snapshot', async () => {
    await runCloseChecks(w.owner, '2026-10');
    await answerAll('2026-10');
    await expect(closePeriod(w.owner, '2026-10')).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('September') });
    await expect(closePeriod(w.owner, '2026-11')).rejects.toMatchObject({ code: 'VALIDATION' }); // not over yet
    expect(await closePeriod(w.owner, '2026-09')).toMatchObject({ version: 1, projects: 1 });
    expect(await closePeriod(w.owner, '2026-10')).toMatchObject({ version: 1 });

    const oct = await periodReport(w.owner, '2026-10');
    expect(oct).toMatchObject({ status: 'Closed', total: { revenue: 600000, laborCost: 15000, margin: 585000, minutes: 90 } });
    const [entry] = await rows<{ id: string; status: string }>(w.handle.db, sql`select "id", "status" from "time_entry" where "work_date" = '2026-10-15'`);
    expect(entry!.status).toBe('Locked');
    await expect(update(w.owner, 'TimeEntry', entry!.id, { DurationMinutes: 120 })).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    await expect(logTime(w.owner, { project: 'Harbor Pools', category: 'Build', minutes: 60, date: '2026-10-20' })).rejects.toMatchObject({ code: 'PERIOD_CLOSED' });
    const periods = await listPeriods(w.owner);
    expect(periods.find((p) => p.period === '2026-10')).toMatchObject({ status: 'Closed', revenue: 600000, openItems: 0 });
  });

  it('reopens with a reason and closes again as version 2, keeping version 1', async () => {
    await expect(reopenPeriod(w.owner, { period: '2026-10', reason: '' })).rejects.toMatchObject({ code: 'VALIDATION' });
    await reopenPeriod(w.owner, { period: '2026-10', reason: 'Missed an hour of build time' });
    await logTime(w.owner, { project: 'Harbor Pools', category: 'Build', minutes: 60, date: '2026-10-20' });
    await runCloseChecks(w.owner, '2026-10');
    expect((await openItems('2026-10')).map((i) => i.Key)).toEqual(expect.arrayContaining(['books.closed'])); // attested again after a reopen
    await answerAll('2026-10');
    expect(await closePeriod(w.owner, '2026-10')).toMatchObject({ version: 2 });
    const snaps = await rows<{ v: number; current: boolean; minutes: string }>(w.handle.db, sql`select f."period_version" as v, f."is_current" as current, f."minutes" from "project_financials" f
      join "financial_period" p on p."id" = f."financial_period_id" where p."name" = '2026-10' order by 1`);
    expect(snaps.map((s) => [s.v, s.current, Number(s.minutes)])).toEqual([[1, false, 90], [2, true, 150]]);
    const audit = await rows<{ action: string }>(w.handle.db, sql`select "action" from "audit_event" where "object_type" = 'FinancialPeriod' and "action" in ('Close', 'Reopen') order by "event_date", "id"`);
    expect(audit.map((a) => a.action).sort()).toEqual(['Close', 'Close', 'Close', 'Reopen']);
  });
});
