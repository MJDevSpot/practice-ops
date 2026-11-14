import { randomUUID } from 'node:crypto';
import type { Row } from '../src/db/client';
import { createContract } from '../src/domain/contracts';
import { create } from '../src/platform/records';
import type { World } from './helpers';

/** A name that will not collide with any other name a test creates: the prefix plus a short random suffix. */
export const uniq = (prefix: string): string => `${prefix} ${randomUUID().slice(0, 8)}`;

export function makeAccount(w: World, name: string = uniq('Account')): Promise<Row> {
  return create(w.owner, 'Account', { Name: name });
}

export function makeContact(w: World, accountId: string, lastName: string = uniq('Contact')): Promise<Row> {
  return create(w.owner, 'Contact', { LastName: lastName, AccountId: accountId });
}

/** An account, a contract with one fixed-price line, and the contract's one project. */
export async function makeProject(w: World, name: string = uniq('Project')): Promise<{ account: Row; contract: Row; project: Row }> {
  const account = await makeAccount(w, uniq('Account'));
  const { contract, project } = await createContract(w.owner, {
    account: account.Name as string,
    name,
    startDate: '2026-11-01',
    endDate: '2027-04-30',
    lines: [{ name: 'Fixed fee', unit: 'Fixed', quantity: 1, unitPrice: 100000 }],
  });
  return { account, contract, project };
}

export function makeTask(w: World, projectId: string, name: string = uniq('Task')): Promise<Row> {
  return create(w.owner, 'ProjectTask', { Name: name, ProjectId: projectId });
}

export function assignToProject(w: World, userId: string, projectId: string): Promise<Row> {
  return create(w.owner, 'ProjectTeamMember', { Name: uniq('Team member'), ProjectId: projectId, UserId: userId });
}
