import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { boardDeals, createPipeline, dealHistory, moveDeal, pipelineSummary } from '../src/crm/deals';
import { forecast } from '../src/crm/forecast';
import { rows } from '../src/db/client';
import { grantPermission } from '../src/domain/access';
import type { Ctx } from '../src/platform/context';
import { create, get, query, registerWriteListener, remove, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

type Row = Record<string, unknown>;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const details = (p: Promise<unknown>) => p.then(() => null, (e) => e.details ?? null);

let w: World;
let accountId: string;
let contactId: string;
beforeAll(async () => {
  w = await world();
  accountId = (await create(w.owner, 'Account', { Name: 'Deal Client' })).Id as string;
  contactId = (await create(w.owner, 'Contact', { LastName: 'Buyer', AccountId: accountId })).Id as string;
});

async function userWith(name: string, perms: string[]): Promise<Ctx> {
  const email = `${name.toLowerCase()}@example.test`;
  const u = await create(w.owner, 'User', { FirstName: name, Email: email, UserType: 'Employee' });
  for (const permission of perms) await grantPermission(w.owner, { user: u.Id as string, permission });
  return w.as(email);
}
async function stage(name: string, pipeline = 'Sales'): Promise<{ pipelineId: string; stageId: string }> {
  const [r] = await rows<{ pid: string; sid: string }>(w.handle.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p
    join "pipeline_stage" s on s."pipeline_id" = p."id" where p."name" = ${pipeline} and s."name" = ${name} and not s."is_deleted"`);
  return { pipelineId: r!.pid, stageId: r!.sid };
}
async function newDeal(ctx: Ctx, name: string, values: Row = {}, at = 'Qualification', pipeline = 'Sales'): Promise<Row> {
  const s = await stage(at, pipeline);
  return create(ctx, 'Deal', { Name: name, AccountId: accountId, PipelineId: s.pipelineId, StageId: s.stageId, CloseDate: '2026-12-15', ...values });
}
const later = (ctx: Ctx, iso: string): Ctx => ({ ...ctx, now: new Date(iso) });
const STD = [
  { name: 'Open A', probability: 20, group: 'Open', forecastCategory: 'Pipeline' },
  { name: 'Open B', probability: 60, group: 'Open', forecastCategory: 'Commit' },
  { name: 'Won', probability: 100, group: 'Won', forecastCategory: 'Closed' },
  { name: 'Lost', probability: 0, group: 'Lost', forecastCategory: 'Omitted' },
] as const;

describe('createPipeline', () => {
  it('creates a pipeline with ordered stages and needs crm.configure', async () => {
    const { pipeline, stages } = await createPipeline(w.owner, { name: 'Renewals', stages: [...STD, { name: 'Review', probability: 40, group: 'Open', forecastCategory: 'Best case', requiredFields: ['NextStep'] }] });
    expect(pipeline.Name).toBe('Renewals');
    expect(stages.map((s) => [s.Name, s.SortOrder, s.PipelineId])).toEqual([
      ['Open A', 0, pipeline.Id], ['Open B', 1, pipeline.Id], ['Won', 2, pipeline.Id], ['Lost', 3, pipeline.Id], ['Review', 4, pipeline.Id],
    ]);
    const { ctx: sam } = await addUser(w, 'Sam', 'Sales');
    expect(await code(createPipeline(sam, { name: 'Nope', stages: [...STD] }))).toBe('PERMISSION_DENIED');
    expect(await code(createPipeline(w.owner, { name: 'Bad', stages: [{ name: 'X', probability: 120, group: 'Open', forecastCategory: 'Pipeline' }] }))).toBe('VALIDATION');
  });
});

describe('Deal hooks: stage requirements and computed fields', () => {
  it('expected revenue is amount times the stage probability, and follows both', async () => {
    const d = await newDeal(w.owner, 'Expected revenue deal', { Amount: 200_000, Type: 'New business' });
    const at = await get(w.owner, 'PipelineStage', d.StageId as string);
    expect(d.ExpectedRevenue).toBe(Math.round((200_000 * Number(at.Probability)) / 100));
    expect(d.Type).toBe('New business');
    const more = await update(w.owner, 'Deal', d.Id as string, { Amount: 400_000 });
    expect(more.ExpectedRevenue).toBe(Math.round((400_000 * Number(at.Probability)) / 100));
    const none = await newDeal(w.owner, 'No amount deal');
    expect(none.ExpectedRevenue ?? null).toBeNull();
    expect(await code(update(w.owner, 'Deal', d.Id as string, { ExpectedRevenue: 1 }))).not.toBe('OK');
  });

  it('accounts and contacts take the standard fields', async () => {
    const a = await create(w.owner, 'Account', { Name: 'Standard Fields Co', AnnualRevenue: 250_000_000, NumberOfEmployees: 40, Rating: 'Hot', Ownership: 'Private',
      AccountSource: 'Referral', AccountNumber: 'A-100', Site: 'Headquarters', ShippingCity: 'Austin', ShippingState: 'TX' });
    expect(a).toMatchObject({ AnnualRevenue: 250_000_000, NumberOfEmployees: 40, Rating: 'Hot', Ownership: 'Private', ShippingCity: 'Austin' });
    const boss = await create(w.owner, 'Contact', { LastName: 'Boss', AccountId: a.Id });
    const c = await create(w.owner, 'Contact', { LastName: 'Report', AccountId: a.Id, Salutation: 'Dr.', ReportsToId: boss.Id, MailingCity: 'Austin',
      Birthdate: '1980-04-02', AssistantName: 'Sam', DoNotCall: true });
    expect(c).toMatchObject({ Salutation: 'Dr.', ReportsToId: boss.Id, MailingCity: 'Austin', Birthdate: '1980-04-02', DoNotCall: true });
    expect(await code(create(w.owner, 'Account', { Name: 'Bad rating co', Rating: 'Lukewarm' }))).not.toBe('OK');
  });

  it('required fields block entering a stage and name the missing ones', async () => {
    const d = await newDeal(w.owner, 'Req block');
    expect(d.Status).toBe('Open');
    expect(d.Probability).toBe(10);
    expect(d.ForecastCategory).toBe('Pipeline');
    const p = moveDeal(w.owner, { deal: d.Id as string, stage: 'Proposal' });
    expect(await code(p)).toBe('VALIDATION');
    expect((await details(moveDeal(w.owner, { deal: d.Id as string, stage: 'Proposal' })))?.missing).toEqual(['Amount', 'PrimaryContactId']);
    expect((await get(w.owner, 'Deal', d.Id as string)).StageId).toBe(d.StageId);
  });

  it('supplying the missing fields in moveDeal passes in one write', async () => {
    const d = await newDeal(w.owner, 'Req supplied');
    const moved = await moveDeal(w.owner, { deal: d.Id as string, stage: 'Proposal', values: { Amount: 500000, PrimaryContactId: contactId } });
    expect(moved.StageId).toBe((await stage('Proposal')).stageId);
    expect(moved.Amount).toBe(500000);
    expect(moved.Probability).toBe(50);
    expect(moved.ForecastCategory).toBe('Best case');
    expect(moved.StageEnteredAt).toBe(w.owner.now.toISOString());
  });

  it('generic records.update is equally blocked', async () => {
    const d = await newDeal(w.owner, 'Req generic');
    const neg = await stage('Negotiation');
    const e = await details(update(w.owner, 'Deal', d.Id as string, { StageId: neg.stageId, Amount: 1000 }));
    expect(e?.missing).toEqual(['PrimaryContactId']);
    expect(await code(update(w.owner, 'Deal', d.Id as string, { StageId: neg.stageId, Amount: 1000 }))).toBe('VALIDATION');
    expect(await code(update(w.owner, 'Deal', d.Id as string, { StageId: neg.stageId, Amount: 1000, PrimaryContactId: contactId }))).toBe('OK');
  });

  it('a custom pipeline stage requirement is enforced', async () => {
    const d = await newDeal(w.owner, 'Req custom', {}, 'Open A', 'Renewals');
    expect((await details(moveDeal(w.owner, { deal: d.Id as string, stage: 'Review' })))?.missing).toEqual(['NextStep']);
    expect((await moveDeal(w.owner, { deal: d.Id as string, stage: 'Review', values: { NextStep: 'Call CFO' } })).Probability).toBe(40);
  });

  it('Won needs Amount and CloseDate; Won and Lost fill Status, ClosedDate and category', async () => {
    const d = await newDeal(w.owner, 'Win me');
    expect((await details(moveDeal(w.owner, { deal: d.Id as string, stage: 'Won' })))?.missing).toEqual(['Amount']);
    const won = await moveDeal(w.owner, { deal: d.Id as string, stage: 'Won', values: { Amount: 250000, ForecastCategory: 'Pipeline' } });
    expect(won.Status).toBe('Won');
    expect(won.ClosedDate).toBe('2026-11-12');
    expect(won.ForecastCategory).toBe('Closed');
    expect(won.Probability).toBe(100);

    const l = await newDeal(w.owner, 'Lose me');
    expect((await details(moveDeal(w.owner, { deal: l.Id as string, stage: 'Lost' })))?.missing).toEqual(['LostReason']);
    const lost = await moveDeal(w.owner, { deal: l.Id as string, stage: 'Lost', values: { LostReason: 'Price' } });
    expect(lost.Status).toBe('Lost');
    expect(lost.ClosedDate).toBe('2026-11-12');
    expect(lost.ForecastCategory).toBe('Omitted');
    expect(lost.Probability).toBe(0);

    // Reopening clears ClosedDate.
    const back = await moveDeal(w.owner, { deal: l.Id as string, stage: 'Discovery' });
    expect(back.Status).toBe('Open');
    expect(back.ClosedDate ?? null).toBeNull();
  });

  it('on Open stages a caller may override the forecast category', async () => {
    const d = await newDeal(w.owner, 'Override', { ForecastCategory: 'Commit' });
    expect(d.ForecastCategory).toBe('Commit');
    const u = await update(w.owner, 'Deal', d.Id as string, { ForecastCategory: 'Best case' });
    expect(u.ForecastCategory).toBe('Best case');
  });

  it('stage must belong to the deal pipeline; an account or primary contact is required', async () => {
    const other = await stage('Open A', 'Renewals');
    const sales = await stage('Qualification');
    expect(await code(create(w.owner, 'Deal', { Name: 'Mismatch', AccountId: accountId, PipelineId: sales.pipelineId, StageId: other.stageId, CloseDate: '2026-12-01' }))).toBe('VALIDATION');
    expect(await code(create(w.owner, 'Deal', { Name: 'Orphan', PipelineId: sales.pipelineId, StageId: sales.stageId, CloseDate: '2026-12-01' }))).toBe('VALIDATION');
    expect(await code(create(w.owner, 'Deal', { Name: 'Contact only', PrimaryContactId: contactId, PipelineId: sales.pipelineId, StageId: sales.stageId, CloseDate: '2026-12-01' }))).toBe('OK');
  });

  it('a converted deal cannot move out of Won', async () => {
    const d = await newDeal(w.owner, 'Converted', { Amount: 100000 }, 'Won');
    const contract = await create(w.owner, 'Contract', { Name: 'From deal', AccountId: accountId, StartDate: '2026-12-01', Status: 'Active' });
    await update(w.owner, 'Deal', d.Id as string, { ConvertedContractId: contract.Id }, { system: true });
    expect(await code(moveDeal(w.owner, { deal: d.Id as string, stage: 'Negotiation', values: { PrimaryContactId: contactId } }))).toBe('CONFLICT');
    expect(await code(update(w.owner, 'Deal', d.Id as string, { StageId: (await stage('Lost')).stageId, LostReason: 'Price' }, { system: true }))).toBe('CONFLICT');
    expect(await code(update(w.owner, 'Deal', d.Id as string, { NextStep: 'Kickoff' }))).toBe('OK');
  });
});

describe('Stage history', () => {
  it('writes a row on create and on each stage change, oldest first, with minutes in the previous stage', async () => {
    const d = await newDeal(w.owner, 'History', { Amount: 90000 });
    await moveDeal(later(w.owner, '2026-11-12T17:00:00Z'), { deal: d.Id as string, stage: 'Discovery' });
    await update(later(w.owner, '2026-11-12T17:30:00Z'), 'Deal', d.Id as string, { NextStep: 'no stage change' });
    await moveDeal(later(w.owner, '2026-11-13T17:00:00Z'), { deal: d.Id as string, stage: 'Proposal', values: { PrimaryContactId: contactId } });
    const h = await dealHistory(w.owner, d.Id as string);
    expect(h.map((r) => [r.FromStageId ?? null, r.ToStageId, r.MinutesInFromStage ?? null])).toEqual([
      [null, (await stage('Qualification')).stageId, null],
      [(await stage('Qualification')).stageId, (await stage('Discovery')).stageId, 120],
      [(await stage('Discovery')).stageId, (await stage('Proposal')).stageId, 1440],
    ]);
    expect(h[2]!.Amount).toBe(90000);
    expect(h[2]!.ForecastCategory).toBe('Best case');
    expect(h[2]!.ChangedById).toBe(w.owner.actor.userId);
    expect(h[2]!.ChangedAt).toBe('2026-11-13T17:00:00.000Z');
  });

  it('is append-only: UPDATE and DELETE raise', async () => {
    await newDeal(w.owner, 'Append only');
    await expect(w.handle.db.execute(sql`update "deal_stage_history" set "minutes_in_from_stage" = 1`)).rejects.toThrow();
    await expect(w.handle.db.execute(sql`delete from "deal_stage_history"`)).rejects.toThrow();
  });

  it('is rolled back with the write', async () => {
    const d = await newDeal(w.owner, 'Rollback');
    const off = registerWriteListener(async (_ctx, e) => { if (e.object === 'Deal' && e.id === d.Id && e.action === 'Update') throw new Error('boom'); });
    try {
      expect(await code(moveDeal(w.owner, { deal: d.Id as string, stage: 'Discovery' }))).toBe('Error: boom');
    } finally { off(); }
    const [n] = await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as n from "deal_stage_history" where "deal_id" = ${d.Id}`);
    expect(n!.n).toBe(1);
    expect((await get(w.owner, 'Deal', d.Id as string)).StageId).toBe((await stage('Qualification')).stageId);
  });

  it('is readable only for a readable deal and redacts Amount without revenue', async () => {
    const d = await newDeal(w.owner, 'History secret', { Amount: 777 });
    const nora = await userWith('Hana', ['crm.view', 'crm.manageDeals', 'money.viewRevenue']);
    expect(await code(dealHistory(nora, d.Id as string))).toBe('NOT_FOUND');
    const rex = await userWith('Hex', ['crm.view', 'crm.viewAll']);
    const h = await dealHistory(rex, d.Id as string);
    expect(h).toHaveLength(1);
    expect('Amount' in h[0]!).toBe(false);
  });
});

describe('Row scope and revenue', () => {
  it('a Sales user without viewAll sees only own deals and own totals', async () => {
    await createPipeline(w.owner, { name: 'Scoped', stages: [...STD] });
    const nora = await userWith('Nora', ['crm.view', 'crm.manageDeals', 'money.viewRevenue']);
    const mine = await newDeal(nora, 'Nora deal', { Amount: 10000 }, 'Open A', 'Scoped');
    const theirs = await newDeal(w.owner, 'Owner deal', { Amount: 990000 }, 'Open A', 'Scoped');
    const seen = (await query(nora, 'Deal', { limit: 500 })).records.map((r) => r.Id);
    expect(seen).toContain(mine.Id);
    expect(seen).not.toContain(theirs.Id);
    expect(await code(get(nora, 'Deal', theirs.Id as string))).toBe('NOT_FOUND');
    expect(await code(moveDeal(nora, { deal: theirs.Id as string, stage: 'Open B' }))).toBe('NOT_FOUND');

    const s = await pipelineSummary(nora, { pipeline: 'Scoped' });
    const a = s.stages.find((x) => x.name === 'Open A')!;
    expect([a.count, a.amount, a.weighted]).toEqual([1, 10000, 2000]);
    const all = (await pipelineSummary(w.owner, { pipeline: 'Scoped' })).stages.find((x) => x.name === 'Open A')!;
    expect([all.count, all.amount]).toEqual([2, 1000000]);

    const f = await forecast(nora, { from: '2026-12-01', to: '2026-12-31', pipeline: 'Scoped' });
    expect(f.rows.map((r) => r.ownerId)).toEqual([nora.actor.userId]);
    expect(f.rows[0]!.pipeline).toBe(10000);
  });

  it('amounts are null without money.viewRevenue and forecast is denied', async () => {
    const rex = await userWith('Rex', ['crm.view', 'crm.viewAll', 'crm.manageDeals']);
    const d = await newDeal(w.owner, 'Rex visible', { Amount: 5000 });
    expect('Amount' in (await get(rex, 'Deal', d.Id as string))).toBe(false);
    const s = await pipelineSummary(rex, {});
    expect(s.stages.length).toBe(6);
    expect(s.stages.every((x) => x.amount === null && x.weighted === null)).toBe(true);
    expect(s.stages.find((x) => x.name === 'Qualification')!.count).toBeGreaterThan(0);
    expect(await code(forecast(rex, { from: '2026-01-01', to: '2026-12-31' }))).toBe('PERMISSION_DENIED');
  });
});

describe('forecast', () => {
  it('buckets by owner and calendar month of CloseDate, with weighted rounded to cents', async () => {
    await createPipeline(w.owner, { name: 'Forecast', stages: [...STD] });
    const { user: sam } = await addUser(w, 'Sue', 'Sales');
    const me = w.owner.actor.userId;
    await newDeal(w.owner, 'F1', { Amount: 10001, CloseDate: '2027-01-05' }, 'Open A', 'Forecast'); // weighted 2000.2 -> 2000
    await newDeal(w.owner, 'F2', { Amount: 30000, CloseDate: '2027-01-28' }, 'Open B', 'Forecast'); // commit, weighted 18000
    await newDeal(w.owner, 'F3', { Amount: 40000, CloseDate: '2027-02-10' }, 'Won', 'Forecast'); // closed
    await newDeal(w.owner, 'F4', { Amount: 50000, CloseDate: '2027-01-15', OwnerId: sam.Id }, 'Open B', 'Forecast');
    await newDeal(w.owner, 'F5', { Amount: 60000, CloseDate: '2027-01-20', ForecastCategory: 'Best case' }, 'Open A', 'Forecast');
    await newDeal(w.owner, 'F6', { Amount: 70000, CloseDate: '2027-03-01' }, 'Open A', 'Forecast'); // outside range
    const { rows: out } = await forecast(w.owner, { from: '2027-01-01', to: '2027-02-28', pipeline: 'Forecast' });
    const by = (o: string, p: string) => out.find((r) => r.ownerId === o && r.period === p);
    expect(out).toHaveLength(3);
    expect(by(me, '2027-01')).toEqual({ ownerId: me, period: '2027-01', pipeline: 10001, bestCase: 60000, commit: 30000, closed: 0, weighted: 2000 + 18000 + 12000, count: 3 });
    expect(by(me, '2027-02')).toMatchObject({ closed: 40000, weighted: 40000, count: 1 });
    expect(by(sam.Id as string, '2027-01')).toMatchObject({ commit: 50000, weighted: 30000, count: 1 });
    const only = await forecast(w.owner, { from: '2027-01-01', to: '2027-02-28', pipeline: 'Forecast', owners: [sam.Id as string] });
    expect(only.rows.map((r) => r.ownerId)).toEqual([sam.Id]);
    expect(await code(forecast(w.owner, { from: 'soon', to: '2027-02-28' }))).toBe('VALIDATION');
  });
});

describe('PipelineStage hook', () => {
  it('a stage in use cannot be deleted; an unused one can', async () => {
    const { stages } = await createPipeline(w.owner, { name: 'Deletable', stages: [...STD] });
    await newDeal(w.owner, 'Uses Open A', {}, 'Open A', 'Deletable');
    expect(await code(remove(w.owner, 'PipelineStage', stages[0]!.Id as string))).toBe('CONFLICT');
    expect(await code(remove(w.owner, 'PipelineStage', stages[1]!.Id as string))).toBe('OK');
  });
});

describe('Required fields on an unchanged stage', () => {
  it('refuses clearing Amount or CloseDate on a Won deal and LostReason on a Lost deal', async () => {
    const won = await newDeal(w.owner, 'Won stays filled', { Amount: 70000 }, 'Won');
    expect((await details(update(w.owner, 'Deal', won.Id as string, { Amount: null })))?.missing).toEqual(['Amount']);
    expect((await details(update(w.owner, 'Deal', won.Id as string, { CloseDate: null })))?.missing).toEqual(['CloseDate']);
    expect(await code(update(w.owner, 'Deal', won.Id as string, { Amount: null }))).toBe('VALIDATION');
    expect((await update(w.owner, 'Deal', won.Id as string, { Amount: 80000 })).Amount).toBe(80000);
    const lost = await newDeal(w.owner, 'Lost stays filled', { LostReason: 'Price' }, 'Lost');
    expect((await details(update(w.owner, 'Deal', lost.Id as string, { LostReason: null })))?.missing).toEqual(['LostReason']);
    expect(await code(update(w.owner, 'Deal', lost.Id as string, { Name: 'Lost renamed' }))).toBe('OK');
  });
  it('refuses clearing a field the current stage lists in RequiredFields', async () => {
    await createPipeline(w.owner, { name: 'Req unchanged', stages: [{ name: 'Review', probability: 40, group: 'Open', forecastCategory: 'Pipeline', requiredFields: ['NextStep'] }, ...STD] });
    const d = await newDeal(w.owner, 'Needs next step', { NextStep: 'Call' }, 'Review', 'Req unchanged');
    expect((await details(update(w.owner, 'Deal', d.Id as string, { NextStep: '' })))?.missing).toEqual(['NextStep']);
    expect((await update(w.owner, 'Deal', d.Id as string, { NextStep: 'Email' })).NextStep).toBe('Email');
  });
});

describe('ForecastCategory on Open stages', () => {
  it('a caller may not set Closed on an Open stage, on create or update; omitted is fine', async () => {
    const s = await stage('Qualification');
    expect(await code(create(w.owner, 'Deal', { Name: 'Closed cat', AccountId: accountId, PipelineId: s.pipelineId, StageId: s.stageId, CloseDate: '2026-12-15', ForecastCategory: 'Closed' }))).toBe('VALIDATION');
    const d = await newDeal(w.owner, 'Open cat');
    expect(d.ForecastCategory).not.toBe('Closed');
    expect(await code(update(w.owner, 'Deal', d.Id as string, { ForecastCategory: 'Closed' }))).toBe('VALIDATION');
    expect(await code(update(w.owner, 'Deal', d.Id as string, { Name: 'Open cat 2' }))).toBe('OK');
    // Reopening a Won deal brings the stage default, it is not refused.
    const won = await newDeal(w.owner, 'Reopen', { Amount: 1000 }, 'Won');
    expect((await moveDeal(w.owner, { deal: won.Id as string, stage: 'Discovery' })).ForecastCategory).not.toBe('Closed');
  });
});

describe('closedWithinDays', () => {
  it('pipelineSummary and boardDeals count Won and Lost deals only when closed inside the window; Open always', async () => {
    await createPipeline(w.owner, { name: 'Window', stages: [...STD] });
    const open = await newDeal(w.owner, 'W open', { Amount: 1000 }, 'Open A', 'Window');
    const recent = await newDeal(later(w.owner, '2026-11-01T12:00:00Z'), 'W recent won', { Amount: 2000 }, 'Won', 'Window'); // 11 days ago
    const old = await newDeal(later(w.owner, '2026-06-01T12:00:00Z'), 'W old won', { Amount: 4000 }, 'Won', 'Window'); // 164 days ago
    const oldLost = await newDeal(later(w.owner, '2026-06-01T12:00:00Z'), 'W old lost', { LostReason: 'Price' }, 'Lost', 'Window');
    const counts = (s: Awaited<ReturnType<typeof pipelineSummary>>) => Object.fromEntries(s.stages.map((x) => [x.name, x.count]));
    expect(counts(await pipelineSummary(w.owner, { pipeline: 'Window' }))).toMatchObject({ 'Open A': 1, Won: 1, Lost: 0 });
    expect(counts(await pipelineSummary(w.owner, { pipeline: 'Window', closedWithinDays: 365 }))).toMatchObject({ Won: 2, Lost: 1 });
    expect(counts(await pipelineSummary(w.owner, { pipeline: 'Window', closedWithinDays: 5 }))).toMatchObject({ 'Open A': 1, Won: 0, Lost: 0 });
    const ids = async (days?: number) => (await boardDeals(w.owner, { pipeline: 'Window', closedWithinDays: days })).map((r) => r.Id).sort();
    expect(await ids()).toEqual([open.Id, recent.Id].sort());
    expect(await ids(365)).toEqual([open.Id, recent.Id, old.Id, oldLost.Id].sort());
    expect(await ids(5)).toEqual([open.Id]);
    const card = (await boardDeals(w.owner, { pipeline: 'Window' })).find((r) => r.Id === open.Id)!;
    expect(card).toMatchObject({ Name: 'W open', StageId: open.StageId, Amount: 1000, AccountId: accountId, ForecastCategory: open.ForecastCategory, Probability: open.Probability });
    expect(await code(pipelineSummary(w.owner, { pipeline: 'Window', closedWithinDays: -1 }))).toBe('VALIDATION');
  });
  it('boardDeals respects row scope and hides Amount without money.viewRevenue', async () => {
    const nora = await userWith('Nora2', ['crm.view', 'crm.manageDeals']);
    const mine = await newDeal(nora, 'Board mine', {}, 'Open A', 'Window');
    const theirs = await newDeal(w.owner, 'Board theirs', {}, 'Open A', 'Window');
    const seen = await boardDeals(nora, { pipeline: 'Window' });
    expect(seen.map((r) => r.Id)).toContain(mine.Id);
    expect(seen.map((r) => r.Id)).not.toContain(theirs.Id);
    expect('Amount' in seen[0]!).toBe(false);
  });
});

describe('stage requirements added later (PM)', () => {
  it('do not freeze deals already in the stage; only clearing a filled required field is refused', async () => {
    const p = await createPipeline(w.owner, { name: 'Later reqs', stages: [
      { name: 'Open A', probability: 10, group: 'Open', forecastCategory: 'Pipeline' },
      { name: 'Won A', probability: 100, group: 'Won', forecastCategory: 'Closed' },
    ] });
    const openA = p.stages.find((s) => s.Name === 'Open A')!;
    const d = await create(w.owner, 'Deal', { Name: 'Older deal', AccountId: accountId, PipelineId: p.pipeline.Id, StageId: openA.Id, CloseDate: '2026-12-31' });
    // The stage now requires NextStep and Amount; the deal has neither, yet other edits still save.
    await update(w.owner, 'PipelineStage', openA.Id as string, { RequiredFields: ['NextStep', 'Amount'] });
    expect(await code(update(w.owner, 'Deal', d.Id as string, { Description: 'still editable' }))).toBe('OK');
    await update(w.owner, 'Deal', d.Id as string, { NextStep: 'Call' });
    expect(await details(update(w.owner, 'Deal', d.Id as string, { NextStep: null }))).toEqual(expect.objectContaining({ missing: ['NextStep'] }));
  });
});

describe('CloseDate is optional while open (advisor, real Twenty data)', () => {
  it('an Open deal saves without a close date; Won without one is refused with details.missing', async () => {
    const d = await newDeal(w.owner, `Undated ${Date.now()}`, { CloseDate: null, Amount: 500000 });
    expect(d.CloseDate ?? null).toBeNull();
    const won = await stage('Won');
    expect(await details(moveDeal(w.owner, { deal: d.Id as string, stage: won.stageId }))).toEqual(expect.objectContaining({ missing: ['CloseDate'] }));
    expect(await code(moveDeal(w.owner, { deal: d.Id as string, stage: won.stageId, values: { CloseDate: '2026-11-20' } }))).toBe('OK');
  });
  it('the forecast puts undated deals in one "No close date" row per owner, never in a month', async () => {
    const owner = await userWith(`Undated${Date.now()}`, ['crm.view', 'crm.manageDeals', 'money.viewRevenue']);
    await newDeal(owner, `U1 ${Date.now()}`, { CloseDate: null, Amount: 100000 });
    await newDeal(owner, `U2 ${Date.now()}`, { CloseDate: null, Amount: 200000 });
    await newDeal(owner, `D1 ${Date.now()}`, { CloseDate: '2026-12-10', Amount: 300000 });
    const { rows: r } = await forecast(owner, { from: '2026-12-01', to: '2026-12-31' });
    expect(r.map((x) => x.period)).toEqual(['2026-12', 'No close date']);
    expect(r.find((x) => x.period === 'No close date')).toMatchObject({ count: 2, pipeline: 300000 });
    expect(r.find((x) => x.period === '2026-12')).toMatchObject({ count: 1, pipeline: 300000 });
  });
});
