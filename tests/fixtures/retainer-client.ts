import { createContract } from '../../src/domain/contracts';
import { withTx, type Ctx } from '../../src/platform/context';
import { create, update } from '../../src/platform/records';

/**
 * A fictional retainer client for tests: $6,000 a month for up to 20 hours, September 14 through December 2026,
 * with its own task stages. Tests must not lean on a real client's import (that lives in src/site).
 */
export async function loadRetainerClient(outer: Ctx) {
  return withTx(outer, async (ctx) => {
    const account = await create(ctx, 'Account', { Name: 'Harbor Pools', Type: 'Client', Industry: 'Trade and field service' });
    await create(ctx, 'Contact', { AccountId: account.Id, FirstName: 'Dana', LastName: 'Reyes' });
    const { contract, project } = await createContract(ctx, {
      account: account.Id, name: 'Harbor Pools capacity engagement', projectName: 'Harbor Pools', billingModel: 'Retainer',
      startDate: '2026-09-14', endDate: '2026-12-31',
      lines: [{ name: 'Monthly engagement fee (up to 20 hours)', unit: 'Month', quantity: 400, unitPrice: 600000, revenueSchedule: 'Even over term' }],
    });
    await update(ctx, 'Project', project.Id, { ProjectManagerId: ctx.actor.userId, MonthlyCapacityMinutes: 20 * 60 });
    for (const [i, [name, group]] of ([['Backlog', 'Not started'], ['In progress', 'Active'], ['Done', 'Done']] as const).entries()) {
      await create(ctx, 'PicklistValue', { Name: name, ObjectName: 'ProjectTask', FieldName: 'Status', ProjectId: project.Id, SortOrder: i, StatusGroup: group, IsDefault: i === 0 });
    }
    return { account, contract, project };
  });
}
