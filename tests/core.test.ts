import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { revokePermission } from '../src/domain/access';
import { contractSummary, createContract, projectFinancials, recordDelivery } from '../src/domain/contracts';
import { logTime, setCostRate, startTimer, stopTimer } from '../src/domain/time';
import { dryRun } from '../src/platform/context';
import { col } from '../src/platform/fields';
import { divRound, laborCost, lineTotal, parseDuration, spreadEven } from '../src/platform/money';
import { OBJECT_LIST } from '../src/platform/objects';
import { create, get, query, remove, resolve, undelete, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

let w: World;
beforeAll(async () => { w = await world(); });
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

describe('integer money math', () => {
  it('rounds half up and mirrors negatives', () => {
    expect(divRound(5, 2)).toBe(3);
    expect(divRound(-5, 2)).toBe(-3);
    expect(laborCost(50, 10000)).toBe(8333);
    expect(laborCost(20, 12345)).toBe(4115);
    expect(lineTotal(150, 9999)).toBe(14999);
  });
  it('spreads a total so the parts always sum to it', () => {
    expect(spreadEven(1000, 3)).toEqual([333, 333, 334]);
    expect(spreadEven(1800000, 7).reduce((a, b) => a + b)).toBe(1800000);
  });
  it('parses durations the way people type them', () => {
    expect([parseDuration('1:30'), parseDuration('1.5'), parseDuration('1h 30m'), parseDuration('90m'), parseDuration('90'), parseDuration('2')]).toEqual([90, 90, 90, 90, 90, 120]);
  });
});

describe('schema', () => {
  it('matches the object registry column for column', async () => {
    const found = await rows<{ table_name: string; column_name: string }>(w.handle.db, sql`select table_name, column_name from information_schema.columns where table_schema = 'public'`);
    for (const o of OBJECT_LIST) {
      const actual = found.filter((c) => c.table_name === o.table).map((c) => c.column_name).sort();
      expect(actual, o.name).toEqual(Object.keys(o.fields).map(col).sort());
    }
  });
});

describe('the spec illustration, as a golden case', () => {
  it('earns $6,500, costs $2,350 and leaves a 63.8% margin', async () => {
    await create(w.owner, 'Account', { Name: 'Golden Co' });
    const { contract, project } = await createContract(w.owner, {
      account: 'Golden Co', name: 'Golden engagement', startDate: '2026-11-01', endDate: '2027-04-30',
      lines: [
        { name: 'Retainer', unit: 'Month', quantity: 600, unitPrice: 400000 },
        { name: 'Workshops', unit: 'Session', quantity: 300, unitPrice: 250000, revenueSchedule: 'As delivered' },
      ],
    });
    const summary = await contractSummary(w.owner, contract.Id);
    expect(summary.totalContractValue).toBe(3150000);
    expect(summary.schedule.map((s) => s.amount)).toEqual([400000, 400000, 400000, 400000, 400000, 400000]);
    const workshops = summary.lines.find((l) => l.Name === 'Workshops')!;
    const delivered = await recordDelivery(w.owner, { line: workshops.Id, quantity: 100, date: '2026-11-10' });
    expect(delivered.quantityRemaining).toBe(200);
    await logTime(w.owner, { project: 'Golden engagement', category: 'Build', minutes: 22 * 60, date: '2026-11-05' });
    await create(w.owner, 'ProjectExpense', { ProjectId: project.Id, UserId: w.owner.actor.userId, ExpenseDate: '2026-11-06', Amount: 15000, Category: 'Materials' });
    const nov = (await projectFinancials(w.owner, { projectIds: [project.Id], from: '2026-11-01', to: '2026-11-30' })).projects[0]!;
    expect(nov).toMatchObject({ revenue: 650000, laborCost: 220000, expenseCost: 15000, totalCost: 235000, margin: 415000, marginPercent: 63.8, minutes: 1320 });
  });
});

describe('time and cost', () => {
  it('freezes cost at the rate on the work date; a later rate change does not touch it', async () => {
    const { entry } = await logTime(w.owner, { project: 'Admin', category: 'Admin', minutes: 90, date: '2026-11-03' });
    expect(entry).toMatchObject({ CostRateSnapshot: 10000, CostAmount: 15000, Status: 'Approved', IsBillable: false, Source: 'Screen' });
    await setCostRate(w.owner, { user: w.owner.actor.userId, hourlyCost: 12500, effectiveStartDate: '2026-11-10' });
    expect((await get(w.owner, 'TimeEntry', entry.Id)).CostAmount).toBe(15000);
    const later = await logTime(w.owner, { project: 'Admin', category: 'Admin', minutes: 60, date: '2026-11-11' });
    expect(later.entry.CostAmount).toBe(12500);
    const edited = await update(w.owner, 'TimeEntry', entry.Id, { DurationMinutes: 120 });
    expect(edited.CostAmount).toBe(20000); // same frozen rate, new duration
  });
  it('refuses future dates, missing categories and computed fields', async () => {
    expect(await code(logTime(w.owner, { project: 'Admin', category: 'Admin', minutes: 30, date: '2026-12-25' }))).toBe('VALIDATION');
    expect(await code(logTime(w.owner, { project: 'Admin', minutes: 30 }))).toBe('VALIDATION');
    expect(await code(create(w.owner, 'TimeEntry', { UserId: w.owner.actor.userId, ProjectId: 'x', WorkDate: '2026-11-01', DurationMinutes: 5, CostAmount: 1 }))).toBe('VALIDATION');
  });
  it('marks agent-created entries and runs one timer per user', async () => {
    const agent = await w.as('owner@example.test', 'MCP');
    const { entry } = await logTime(agent, { project: 'Admin', category: 'Admin', minutes: 15 });
    expect(entry.Source).toBe('Agent');
    await startTimer(w.owner, { project: 'Admin', category: 'Admin' });
    expect(await code(startTimer(w.owner, { project: 'Admin' }))).toBe('CONFLICT');
    const later = { ...w.owner, now: new Date(w.owner.now.getTime() + 42 * 60000) };
    const stopped = await stopTimer(later);
    expect(stopped.entry).toMatchObject({ DurationMinutes: 45, Source: 'Timer' });
  });
});

describe('access', () => {
  it('hides money by field on every door, including filters and the audit trail', async () => {
    const { ctx: sam, user } = await addUser(w, 'Sam', 'Contributor');
    await setCostRate(w.owner, { user: user.Id, hourlyCost: 6000, effectiveStartDate: '2026-01-01' });
    const admin = await resolve(w.owner, 'Project', 'Admin');
    await create(w.owner, 'ProjectTeamMember', { Name: 'Sam on Admin', ProjectId: admin.Id, UserId: user.Id });
    const { entry } = await logTime(sam, { project: 'Admin', category: 'Admin', minutes: 60, date: '2026-11-04' });
    expect(entry).not.toHaveProperty('CostAmount');
    expect(entry).not.toHaveProperty('CostRateSnapshot');
    expect((await get(w.owner, 'TimeEntry', entry.Id)).CostAmount).toBe(6000);
    expect(await code(query(sam, 'TimeEntry', { where: [{ field: 'CostAmount', op: 'gt', value: 1 }] }))).toBe('VALIDATION');
    expect(await code(query(sam, 'TimeEntry', { orderBy: [{ field: 'CostAmount' }] }))).toBe('VALIDATION');
    expect(await code(query(sam, 'CostRate'))).toBe('PERMISSION_DENIED');
    expect(await code(query(sam, 'AuditEvent'))).toBe('PERMISSION_DENIED');
    const mine = await query(sam, 'TimeEntry');
    expect(mine.records.every((r) => r.UserId === user.Id)).toBe(true); // own time only
    const visible = await query(sam, 'Project');
    expect(visible.records.map((p) => p.Name)).toEqual(['Admin']); // assigned projects only
    const fin = await projectFinancials(sam);
    expect(fin.total).toMatchObject({ revenue: null, laborCost: null, margin: null });
    // A bookkeeper sees the audit trail; one without the cost permission would see it redacted.
    const { ctx: pat } = await addUser(w, 'Pat', 'Contributor');
    pat.actor.grants.set('admin.viewAudit', 'All');
    pat.actor.grants.set('time.viewAll', 'All');
    const events = await query(pat, 'AuditEvent', { where: [{ field: 'RecordId', value: entry.Id }] });
    expect(events.records[0]!.After).toHaveProperty('DurationMinutes', 60);
    expect(events.records[0]!.After).not.toHaveProperty('CostAmount');
  });
  it('never leaves the practice without someone who can manage users', async () => {
    expect(await code(revokePermission(w.owner, { user: w.owner.actor.userId, permission: 'admin.manageUsers' }))).toBe('CONFLICT');
  });
  it('keeps cost rates, grants and audit out of the generic record verbs', async () => {
    expect(await code(create(w.owner, 'CostRate', { UserId: w.owner.actor.userId, HourlyCost: 1, EffectiveStartDate: '2026-01-01' }))).toBe('UNSUPPORTED');
    expect(await code(create(w.owner, 'PermissionGrant', { UserId: w.owner.actor.userId, Permission: 'x' }))).toBe('UNSUPPORTED');
    expect(await code(create(w.owner, 'AuditEvent', { Name: 'x' }))).toBe('UNSUPPORTED');
  });
});

describe('records', () => {
  it('writes an audit event for every change and the database refuses to edit the trail', async () => {
    const acc = await create(w.owner, 'Account', { Name: 'Audit Co', Website: 'https://audit.example' });
    await update(w.owner, 'Account', acc.Id, { Phone: '555-0100' });
    await remove(w.owner, 'Account', acc.Id);
    await undelete(w.owner, 'Account', acc.Id);
    const { records } = await query(w.owner, 'AuditEvent', { where: [{ field: 'RecordId', value: acc.Id }], orderBy: [{ field: 'EventDate' }, { field: 'Id' }] });
    expect(records.map((r) => r.Action)).toEqual(['Create', 'Update', 'Delete', 'Undelete']);
    expect(records[1]).toMatchObject({ Before: { Phone: null }, After: { Phone: '555-0100' }, Channel: 'Screen' });
    await expect(w.handle.db.execute(sql`update "audit_event" set "action" = 'Hacked'`)).rejects.toThrow();
    await expect(w.handle.db.execute(sql`delete from "audit_event"`)).rejects.toThrow();
  });
  it('allows one project per contract and blocks deleting a record still in use', async () => {
    const admin = await resolve(w.owner, 'Project', 'Admin');
    expect(await code(create(w.owner, 'Project', { Name: 'Second', ContractId: admin.ContractId }))).toBe('CONFLICT');
    expect(await code(remove(w.owner, 'Contract', admin.ContractId))).toBe('CONFLICT');
  });
  it('resolves names, and returns candidates instead of guessing', async () => {
    await create(w.owner, 'Account', { Name: 'Twin Pines North' });
    await create(w.owner, 'Account', { Name: 'Twin Pines South' });
    expect((await resolve(w.owner, 'Account', 'twin pines north')).Name).toBe('Twin Pines North');
    const err = await resolve(w.owner, 'Account', 'Twin Pines').catch((e) => e);
    expect(err.code).toBe('AMBIGUOUS');
    expect(err.details.candidates).toHaveLength(2);
  });
  it('dry run reports exactly what would change and changes nothing', async () => {
    const preview = await dryRun(w.owner, (tx) => create(tx, 'Account', { Name: 'Phantom Co' }));
    expect(preview.Name).toBe('Phantom Co');
    expect(await code(resolve(w.owner, 'Account', 'Phantom Co'))).toBe('NOT_FOUND');
  });
  it('validates types, picklists and lookups at the boundary', async () => {
    expect(await code(create(w.owner, 'Account', { Name: 'Bad', Website: 'javascript:alert(1)' }))).toBe('VALIDATION');
    expect(await code(create(w.owner, 'Account', { Name: 'Bad', Industry: 'Space' }))).toBe('VALIDATION');
    expect(await code(create(w.owner, 'Contact', { LastName: 'X', AccountId: 'acc_missing' }))).toBe('VALIDATION');
    expect(await code(create(w.owner, 'Account', { Name: 'Bad', Nope: 1 }))).toBe('VALIDATION');
    expect(await code(query(w.owner, 'Account', { where: [{ field: 'Name"; drop table account; --', value: 1 }] }))).toBe('VALIDATION');
  });
});
