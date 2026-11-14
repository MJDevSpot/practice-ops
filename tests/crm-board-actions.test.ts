import { beforeAll, describe, expect, it } from 'vitest';
import { boardFor, moveDealFor } from '../src/app/(app)/crm/pipeline/board';
import { forecastFor } from '../src/app/(app)/crm/forecast/data';
import { createPipeline } from '../src/crm/deals';
import { grantPermission } from '../src/domain/access';
import type { Ctx } from '../src/platform/context';
import { create, query } from '../src/platform/records';
import { world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const details = (p: Promise<unknown>) => p.then(() => null, (e) => e.details ?? null);

let w: World;
let accountId: string;
beforeAll(async () => {
  w = await world();
  accountId = (await create(w.owner, 'Account', { Name: 'Board Client' })).Id as string;
  await createPipeline(w.owner, {
    name: 'Board',
    stages: [
      { name: 'New', probability: 10, group: 'Open', forecastCategory: 'Pipeline' },
      { name: 'Proposal', probability: 50, group: 'Open', forecastCategory: 'Best case', requiredFields: ['NextStep', 'Amount'] },
      { name: 'Won', probability: 100, group: 'Won', forecastCategory: 'Closed' },
    ],
  });
});

async function userWith(name: string, perms: string[]): Promise<Ctx> {
  const email = `${name.toLowerCase()}@example.test`;
  const u = await create(w.owner, 'User', { FirstName: name, Email: email, UserType: 'Employee' });
  for (const permission of perms) await grantPermission(w.owner, { user: u.Id as string, permission });
  return w.as(email);
}
async function newStage(name: string): Promise<{ pipelineId: string; stageId: string }> {
  const pipes = await query(w.owner, 'Pipeline', { where: [{ field: 'Name', value: 'Board' }] });
  const pipelineId = pipes.records[0]!.Id as string;
  const st = await query(w.owner, 'PipelineStage', { where: [{ field: 'PipelineId', value: pipelineId }, { field: 'Name', value: name }] });
  return { pipelineId, stageId: st.records[0]!.Id as string };
}
async function newDeal(ctx: Ctx, name: string, values: Record<string, unknown> = {}) {
  const s = await newStage('New');
  return create(ctx, 'Deal', { Name: name, AccountId: accountId, PipelineId: s.pipelineId, StageId: s.stageId, CloseDate: '2026-11-30', ...values });
}

describe('pipeline board actions', () => {
  it('a move with missing fields returns them, and the same move with values succeeds', async () => {
    const d = await newDeal(w.owner, 'Needs fields');
    const miss = await details(moveDealFor(w.owner, { deal: d.Id as string, stage: 'Proposal' }));
    expect((miss as { missing: string[] }).missing.sort()).toEqual(['Amount', 'NextStep']);
    const moved = await moveDealFor(w.owner, { deal: d.Id as string, stage: 'Proposal', values: { Amount: 250000, NextStep: 'Send proposal' } });
    expect(moved.Amount).toBe(250000);
    expect(moved.Probability).toBe(50);
    const board = await boardFor(w.owner, 'Board');
    const col = board.columns.find((c) => c.stage.Name === 'Proposal')!;
    expect(col.deals.map((x) => x.Id)).toContain(d.Id);
    expect([col.count, col.amount, col.weighted]).toEqual([1, 250000, 125000]);
    expect(board.columns.map((c) => c.stage.Name)).toEqual(['New', 'Proposal', 'Won']);
  });

  it("another seller's deal is NOT_FOUND", async () => {
    const nora = await userWith('Nora', ['crm.view', 'crm.manageDeals']);
    const theirs = await newDeal(w.owner, 'Owner only');
    expect(await code(moveDealFor(nora, { deal: theirs.Id as string, stage: 'Proposal' }))).toBe('NOT_FOUND');
    const board = await boardFor(nora, 'Board');
    expect(board.columns.flatMap((c) => c.deals.map((x) => x.Id))).not.toContain(theirs.Id);
    expect(board.columns.every((c) => c.amount === null && c.weighted === null)).toBe(true);
  });

  it('forecast is refused without money.viewRevenue', async () => {
    const lee = await userWith('Lee', ['crm.view', 'crm.manageDeals']);
    expect(await code(forecastFor(lee, { from: '2026-10-01', to: '2026-12-31' }))).toBe('PERMISSION_DENIED');
    const ok = await forecastFor(w.owner, { from: '2026-10-01', to: '2026-12-31' });
    expect(ok.rows.length).toBeGreaterThan(0);
  });
});
