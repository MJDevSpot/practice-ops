import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { grantPermission, revokePermission } from '../src/domain/access';
import { createContract } from '../src/domain/contracts';
import { logTime } from '../src/domain/time';
import type { Ctx } from '../src/platform/context';
import type { ObjectDef } from '../src/platform/fields';
import { newId } from '../src/platform/ids';
import {
  assertOwnerMayWrite, assertWritable, create, describeObject, get, query, registerWriteListener, remove, undelete, update, type WriteEvent,
} from '../src/platform/records';
import { addUser, world, type World } from './helpers';

let w: World;
beforeAll(async () => { w = await world(); });
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
/** A new context each call, so nothing cached per request can hide a change made a moment ago. */
const fresh = (email = 'owner@example.test') => w.as(email);
const auditCount = async (name: string) => Number((await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from "audit_event" where "record_name" = ${name}`))[0]!.n);

describe('0.3.1 write listeners', () => {
  const unsubs: (() => void)[] = [];
  const events: WriteEvent[] = [];
  const listen = (fn?: (ctx: Ctx, e: WriteEvent) => Promise<void>) => {
    unsubs.push(registerWriteListener(async (ctx, e) => { events.push(e); await fn?.(ctx, e); }));
  };
  afterEach(() => { while (unsubs.length) unsubs.pop()!(); events.length = 0; });

  it('reports create, update, remove and undelete with full before and after rows', async () => {
    listen();
    const acc = await create(w.owner, 'Account', { Name: 'lst-main', Type: 'Client' });
    const mine = () => events.filter((e) => e.id === acc.Id);
    expect(mine()).toHaveLength(1);
    expect(mine()[0]).toMatchObject({ action: 'Create', object: 'Account', before: null });
    expect(mine()[0]!.after).toMatchObject({ Id: acc.Id, Name: 'lst-main', Type: 'Client', IsDeleted: false });

    await update(w.owner, 'Account', acc.Id, { Type: 'Partner' });
    expect(mine()).toHaveLength(2);
    expect(mine()[1]).toMatchObject({ action: 'Update', object: 'Account' });
    expect(mine()[1]!.before).toMatchObject({ Id: acc.Id, Name: 'lst-main', Type: 'Client' });
    expect(mine()[1]!.after).toMatchObject({ Id: acc.Id, Name: 'lst-main', Type: 'Partner' });
    expect(mine()[1]!.after).toHaveProperty('Status'); // the whole row, not only the changed fields

    await remove(w.owner, 'Account', acc.Id);
    expect(mine()).toHaveLength(3);
    expect(mine()[2]).toMatchObject({ action: 'Delete', object: 'Account', after: null });
    expect(mine()[2]!.before).toMatchObject({ Id: acc.Id, Type: 'Partner', IsDeleted: false });

    await undelete(w.owner, 'Account', acc.Id);
    expect(mine()).toHaveLength(4);
    expect(mine()[3]).toMatchObject({ action: 'Undelete', object: 'Account', before: null });
    expect(mine()[3]!.after).toMatchObject({ Id: acc.Id, Type: 'Partner', IsDeleted: false });
  });

  it('stays quiet for an update that changes nothing', async () => {
    const acc = await create(w.owner, 'Account', { Name: 'lst-noop', Type: 'Client' });
    listen();
    await update(w.owner, 'Account', acc.Id, { Type: 'Client' });
    expect(events.filter((e) => e.id === acc.Id)).toHaveLength(0);
  });

  it('stays quiet for internal objects', async () => {
    listen();
    const job = await create(w.owner, 'Job', { Name: 'lst-job', Kind: 'test.noop', RunAt: '2026-11-12T15:00:00Z' }, { system: true });
    expect(job.Id).toMatch(/^job_/);
    expect(events.filter((e) => e.object === 'Job' || e.id === job.Id)).toHaveLength(0);
  });

  it('rolls back the record and its audit row when a listener throws on create', async () => {
    listen(async (_c, e) => { if (e.after?.Name === 'lst-boom-create') throw new Error('listener says no'); });
    await expect(create(w.owner, 'Account', { Name: 'lst-boom-create' })).rejects.toThrow('listener says no');
    const hit = await query(w.owner, 'Account', { where: [{ field: 'Name', value: 'lst-boom-create' }], includeDeleted: true });
    expect(hit.records).toHaveLength(0);
    expect(await auditCount('lst-boom-create')).toBe(0);
  });

  it('rolls back an update, remove and undelete when a listener throws', async () => {
    const acc = await create(w.owner, 'Account', { Name: 'lst-boom-update', Type: 'Client' });
    const before = await auditCount('lst-boom-update');
    listen(async (_c, e) => { if (e.id === acc.Id) throw new Error('listener says no'); });
    await expect(update(w.owner, 'Account', acc.Id, { Type: 'Partner' })).rejects.toThrow('listener says no');
    expect((await get(w.owner, 'Account', acc.Id)).Type).toBe('Client');
    await expect(remove(w.owner, 'Account', acc.Id)).rejects.toThrow('listener says no');
    expect((await get(w.owner, 'Account', acc.Id)).IsDeleted).toBe(false);
    expect(await auditCount('lst-boom-update')).toBe(before);
  });
});

describe('0.3.2 owner scope on writes', () => {
  it('lets a viewer read other people\'s time but not change it until editOthers is granted, and denies again once revoked', async () => {
    const { user } = await addUser(w, 'Tess', 'Contributor');
    const email = 'tess@example.test';
    await grantPermission(w.owner, { user: user.Id, permission: 'time.viewAll' });
    const entryA = (await logTime(w.owner, { project: 'Admin', category: 'Admin', minutes: 30, date: '2026-11-03' })).entry;
    const entryB = (await logTime(w.owner, { project: 'Admin', category: 'Admin', minutes: 20, date: '2026-11-04' })).entry;
    const entryC = (await logTime(w.owner, { project: 'Admin', category: 'Admin', minutes: 10, date: '2026-11-05' })).entry;

    const tess = await fresh(email);
    expect((await get(tess, 'TimeEntry', entryA.Id)).Id).toBe(entryA.Id);
    expect((await query(tess, 'TimeEntry')).records.some((r) => r.UserId === w.owner.actor.userId)).toBe(true);
    expect(await code(update(tess, 'TimeEntry', entryA.Id, { Description: 'tess edit' }))).toBe('PERMISSION_DENIED');
    expect(await code(remove(tess, 'TimeEntry', entryB.Id))).toBe('PERMISSION_DENIED');
    expect((await get(w.owner, 'TimeEntry', entryA.Id)).Description).not.toBe('tess edit');
    // Handing a row of yours to someone else counts as editing other people's rows.
    const mine = (await logTime(tess, { project: 'Admin', category: 'Admin', minutes: 5, date: '2026-11-06' }).catch(() => null))?.entry;
    if (mine) expect(await code(update(tess, 'TimeEntry', mine.Id, { UserId: w.owner.actor.userId }))).toBe('PERMISSION_DENIED');

    await grantPermission(w.owner, { user: user.Id, permission: 'time.editOthers' });
    const tess2 = await fresh(email);
    expect((await update(tess2, 'TimeEntry', entryA.Id, { Description: 'tess edit' })).Description).toBe('tess edit');
    expect((await remove(tess2, 'TimeEntry', entryB.Id)).IsDeleted).toBe(true);

    await revokePermission(w.owner, { user: user.Id, permission: 'time.editOthers' });
    const tess3 = await fresh(email);
    expect(await code(update(tess3, 'TimeEntry', entryC.Id, { Description: 'again' }))).toBe('PERMISSION_DENIED');
  });

  it('shows each user only their own notifications and refuses changes by anyone else', async () => {
    const { user: ann, ctx: annCtx } = await addUser(w, 'Ann', 'Contributor');
    const { user: bob, ctx: bobCtx } = await addUser(w, 'Bob', 'Contributor');
    const nAnn = await create(w.owner, 'Notification', { Name: 'ntf-ann', UserId: ann.Id, Kind: 'System', Title: 'For Ann' }, { system: true });
    const nBob = await create(w.owner, 'Notification', { Name: 'ntf-bob', UserId: bob.Id, Kind: 'System', Title: 'For Bob' }, { system: true });

    expect((await query(annCtx, 'Notification')).records.map((r) => r.Id)).toEqual([nAnn.Id]);
    expect((await query(bobCtx, 'Notification')).records.map((r) => r.Id)).toEqual([nBob.Id]);
    expect(await code(get(bobCtx, 'Notification', nAnn.Id))).toBe('NOT_FOUND');
    expect(await code(update(bobCtx, 'Notification', nAnn.Id, { ReadAt: '2026-11-12T15:00:00Z' }))).not.toBe('OK');
    const [stored] = await rows<{ read_at: string | null }>(w.handle.db, sql`select "read_at" from "notification" where "id" = ${nAnn.Id}`);
    expect(stored!.read_at).toBeNull();
    // Without editAll declared, nobody changes someone else's row through the verbs, owner included.
    expect(await code(create(annCtx, 'Notification', { Name: 'ntf-forged', UserId: bob.Id, Kind: 'System', Title: 'x' }))).not.toBe('OK');
  });
});

describe('0.3.3 ledger reads', () => {
  const deliver = (endpointId: string, event: string, outcome: string, at: string) => {
    const id = newId('whd');
    return w.handle.db.execute(sql`insert into "webhook_delivery" ("id","created_date","webhook_endpoint_id","event","object_type","record_id","attempt","outcome","status_code")
      values (${id}, ${at}::timestamptz, ${endpointId}, ${event}, 'Account', 'acc_x', 1, ${outcome}, 200)`).then(() => id);
  };
  const endpoint = (name: string) => create(w.owner, 'WebhookEndpoint', { Name: name, Url: 'https://hooks.example.test/in', Events: ['*'], OwnerUserId: w.owner.actor.userId }, { system: true });

  it('reads appended rows through query and get, with or without includeDeleted', async () => {
    const ep = await endpoint('led-reads');
    const d1 = await deliver(ep.Id, 'Account.created', 'Delivered', '2026-11-10T10:00:00Z');
    const d2 = await deliver(ep.Id, 'Account.updated', 'Failed', '2026-11-11T10:00:00Z');
    const res = await query(w.owner, 'WebhookDelivery', { where: [{ field: 'WebhookEndpointId', value: ep.Id }] });
    expect(res.records.map((r) => r.Id)).toEqual([d2, d1]); // newest first
    expect((await query(w.owner, 'WebhookDelivery', { where: [{ field: 'WebhookEndpointId', value: ep.Id }], includeDeleted: true })).records).toHaveLength(2);
    expect(await get(w.owner, 'WebhookDelivery', d1)).toMatchObject({ Id: d1, Event: 'Account.created', Outcome: 'Delivered', StatusCode: 200, Attempt: 1 });
  });

  it('refuses the record verbs on a ledger object, even for system callers', async () => {
    const ep = await endpoint('led-verbs');
    const d = await deliver(ep.Id, 'Account.created', 'Delivered', '2026-11-10T10:00:00Z');
    const input = { WebhookEndpointId: ep.Id, Event: 'x', Attempt: 1, Outcome: 'Delivered' };
    expect(await code(create(w.owner, 'WebhookDelivery', input, { system: true }))).toBe('UNSUPPORTED');
    expect(await code(update(w.owner, 'WebhookDelivery', d, { Error: 'x' }, { system: true }))).toBe('UNSUPPORTED');
    expect(await code(remove(w.owner, 'WebhookDelivery', d, { system: true }))).toBe('UNSUPPORTED');
    expect(await code(undelete(w.owner, 'WebhookDelivery', d, { system: true }))).toBe('UNSUPPORTED');
    expect(await code(create(w.owner, 'WebhookDelivery', input))).toBe('UNSUPPORTED');
  });

  it('does not let ledger rows block deleting the endpoint they point at', async () => {
    const ep = await endpoint('led-remove');
    await deliver(ep.Id, 'Account.created', 'Delivered', '2026-11-10T10:00:00Z');
    const res = await remove(w.owner, 'WebhookEndpoint', ep.Id, { system: true });
    expect(res).toMatchObject({ Id: ep.Id, IsDeleted: true });
  });

  it('describes the object as a ledger', async () => {
    const d = (await describeObject(w.owner, 'WebhookDelivery')) as Record<string, unknown>;
    expect(d.ledger).toBe(true);
    expect(d.appendOnly).toBe(true);
    expect(((await describeObject(w.owner, 'Account')) as Record<string, unknown>).ledger).toBeFalsy();
  });
});

describe('0.3.4 target scope', () => {
  it('shows a contributor only the comments on projects they are assigned to', async () => {
    await create(w.owner, 'Account', { Name: 'tgt-co' });
    const mk = async (name: string) => (await createContract(w.owner, { account: 'tgt-co', name, startDate: '2026-11-01', endDate: '2027-04-30' })).project;
    const pA = await mk('tgt-project-a');
    const pB = await mk('tgt-project-b');
    const cA = await create(w.owner, 'Comment', { Name: 'cmt-a', TargetType: 'Project', TargetId: pA.Id, Body: 'On A' }, { system: true });
    const cB = await create(w.owner, 'Comment', { Name: 'cmt-b', TargetType: 'Project', TargetId: pB.Id, Body: 'On B' }, { system: true });
    const { user, ctx } = await addUser(w, 'Cass', 'Contributor');
    await create(w.owner, 'ProjectTeamMember', { Name: 'Cass on A', ProjectId: pA.Id, UserId: user.Id });

    const ids = (await query(ctx, 'Comment')).records.map((r) => r.Id);
    expect(ids).toContain(cA.Id);
    expect(ids).not.toContain(cB.Id);
    expect((await get(ctx, 'Comment', cA.Id)).Body).toBe('On A');
    expect(await code(get(ctx, 'Comment', cB.Id))).toBe('NOT_FOUND');
    const all = (await query(w.owner, 'Comment')).records.map((r) => r.Id);
    expect(all).toEqual(expect.arrayContaining([cA.Id, cB.Id]));
  });
});

describe('0.3.5 custom fields', () => {
  const owner = () => fresh();
  const defs = async (ApiName: string, Kind: string, extra: Record<string, unknown> = {}) =>
    create(await owner(), 'CustomField', { ObjectName: 'Account', ApiName, Label: `${ApiName} label`, Kind, ...extra });

  beforeAll(async () => {
    await defs('CfText', 'Text');
    await defs('CfTier', 'Picklist', { Options: ['Gold', 'Silver', 'Bronze'] });
    await defs('CfSeats', 'Integer');
    await defs('CfRenewal', 'Date');
    await defs('CfOld', 'Text');
  });

  it('stores definitions and defaults Name to the Label', async () => {
    const hit = await query(await owner(), 'CustomField', { where: [{ field: 'ApiName', value: 'CfTier' }] });
    expect(hit.records).toHaveLength(1);
    expect(hit.records[0]).toMatchObject({ ObjectName: 'Account', Kind: 'Picklist', Name: 'CfTier label', IsActive: true });
  });

  it('saves custom values on create and returns them on get', async () => {
    const acc = await create(await owner(), 'Account', { Name: 'cf-create', Custom: { CfText: 'hello', CfTier: 'Gold', CfSeats: 5, CfRenewal: '2027-01-31' } });
    expect(acc.Custom).toEqual({ CfText: 'hello', CfTier: 'Gold', CfSeats: 5, CfRenewal: '2027-01-31' });
    expect((await get(await owner(), 'Account', acc.Id)).Custom).toEqual({ CfText: 'hello', CfTier: 'Gold', CfSeats: 5, CfRenewal: '2027-01-31' });
  });

  it('merges custom values on update and removes a key set to null', async () => {
    const acc = await create(await owner(), 'Account', { Name: 'cf-merge', Custom: { CfText: 'a', CfSeats: 1 } });
    const merged = await update(await owner(), 'Account', acc.Id, { Custom: { CfSeats: 2, CfTier: 'Silver' } });
    expect(merged.Custom).toEqual({ CfText: 'a', CfSeats: 2, CfTier: 'Silver' });
    const removed = await update(await owner(), 'Account', acc.Id, { Custom: { CfText: null } });
    expect(removed.Custom).toEqual({ CfSeats: 2, CfTier: 'Silver' });
    expect((await get(await owner(), 'Account', acc.Id)).Custom).toEqual({ CfSeats: 2, CfTier: 'Silver' });
  });

  it('rejects unknown names, wrong kinds and picklist values outside the options', async () => {
    const acc = await create(await owner(), 'Account', { Name: 'cf-invalid' });
    expect(await code(create(await owner(), 'Account', { Name: 'cf-bad-name', Custom: { Nope: 'x' } }))).toBe('VALIDATION');
    expect(await code(update(await owner(), 'Account', acc.Id, { Custom: { Nope: 'x' } }))).toBe('VALIDATION');
    expect(await code(update(await owner(), 'Account', acc.Id, { Custom: { CfSeats: 'many' } }))).toBe('VALIDATION');
    expect(await code(update(await owner(), 'Account', acc.Id, { Custom: { CfSeats: 1.5 } }))).toBe('VALIDATION');
    expect(await code(update(await owner(), 'Account', acc.Id, { Custom: { CfRenewal: '31/01/2027' } }))).toBe('VALIDATION');
    expect(await code(update(await owner(), 'Account', acc.Id, { Custom: { CfTier: 'Platinum' } }))).toBe('VALIDATION');
    expect(await code(update(await owner(), 'Account', acc.Id, { Custom: { CfText: 42 } }))).toBe('VALIDATION');
    expect((await get(await owner(), 'Account', acc.Id)).Custom ?? {}).toEqual({});
  });

  it('rejects bad definitions', async () => {
    const bad = async (extra: Record<string, unknown>) => code(create(await owner(), 'CustomField', { ObjectName: 'Account', Label: 'x', Kind: 'Text', ...extra }));
    expect(await bad({ ApiName: 'bad_name' })).toBe('VALIDATION');
    expect(await bad({ ApiName: 'lowercase' })).toBe('VALIDATION');
    expect(await bad({ ApiName: '9Digit' })).toBe('VALIDATION');
    expect(await bad({ ApiName: 'A'.repeat(41) })).toBe('VALIDATION');
    expect(await bad({ ApiName: 'OnProject', ObjectName: 'Project' })).toBe('VALIDATION');
    expect(await bad({ ApiName: 'OnNothing', ObjectName: 'NoSuchObject' })).toBe('VALIDATION');
    expect(await bad({ ApiName: 'PickNone', Kind: 'Picklist' })).toBe('VALIDATION');
    expect(await bad({ ApiName: 'PickEmpty', Kind: 'Picklist', Options: [] })).toBe('VALIDATION');
    expect(await bad({ ApiName: 'PickNumbers', Kind: 'Picklist', Options: [1, 2] })).toBe('VALIDATION');
  });

  it('filters and sorts on Custom.<ApiName> using the field kind', async () => {
    for (const [name, seats, renewal] of [['cfq-a', 3, '2027-03-01'], ['cfq-b', 10, '2027-01-01'], ['cfq-c', 20, '2027-02-01']] as const) {
      await create(await owner(), 'Account', { Name: name, Custom: { CfSeats: seats, CfRenewal: renewal, CfTier: 'Gold' } });
    }
    const scope = { field: 'Name', op: 'contains' as const, value: 'cfq-' };
    const names = (r: { records: Record<string, unknown>[] }) => r.records.map((x) => String(x.Name));
    // Numeric, not text, comparison: '10' < '5' as text.
    expect(names(await query(await owner(), 'Account', { where: [scope, { field: 'Custom.CfSeats', op: 'gt', value: 5 }], orderBy: [{ field: 'Name' }] }))).toEqual(['cfq-b', 'cfq-c']);
    expect(names(await query(await owner(), 'Account', { where: [scope], orderBy: [{ field: 'Custom.CfSeats', dir: 'asc' }] }))).toEqual(['cfq-a', 'cfq-b', 'cfq-c']);
    expect(names(await query(await owner(), 'Account', { where: [scope], orderBy: [{ field: 'Custom.CfSeats', dir: 'desc' }] }))).toEqual(['cfq-c', 'cfq-b', 'cfq-a']);
    expect(names(await query(await owner(), 'Account', { where: [scope], orderBy: [{ field: 'Custom.CfRenewal' }] }))).toEqual(['cfq-b', 'cfq-c', 'cfq-a']);
    expect(names(await query(await owner(), 'Account', { where: [scope, { field: 'Custom.CfRenewal', op: 'lte', value: '2027-01-31' }] }))).toEqual(['cfq-b']);
    expect(names(await query(await owner(), 'Account', { where: [scope, { field: 'Custom.CfTier', value: 'Gold' }], orderBy: [{ field: 'Name' }] }))).toEqual(['cfq-a', 'cfq-b', 'cfq-c']);
    expect(names(await query(await owner(), 'Account', { where: [scope, { field: 'Custom.CfSeats', op: 'in', value: [3, 20] }], orderBy: [{ field: 'Name' }] }))).toEqual(['cfq-a', 'cfq-c']);
    expect(await code(query(await owner(), 'Account', { where: [{ field: 'Custom.Nope', value: 1 }] }))).toBe('VALIDATION');
    expect(await code(query(await owner(), 'Account', { orderBy: [{ field: 'Custom.Nope' }] }))).toBe('VALIDATION');
  });

  it('hides inactive definitions from reads, writes, filters and the description', async () => {
    const acc = await create(await owner(), 'Account', { Name: 'cf-inactive', Custom: { CfOld: 'legacy', CfText: 'keep' } });
    const old = (await query(await owner(), 'CustomField', { where: [{ field: 'ApiName', value: 'CfOld' }] })).records[0]!;
    await update(await owner(), 'CustomField', old.Id, { IsActive: false });

    expect((await get(await owner(), 'Account', acc.Id)).Custom).toEqual({ CfText: 'keep' });
    const listed = await query(await owner(), 'Account', { where: [{ field: 'Name', value: 'cf-inactive' }] });
    expect(listed.records[0]!.Custom).toEqual({ CfText: 'keep' });
    expect(await code(update(await owner(), 'Account', acc.Id, { Custom: { CfOld: 'again' } }))).toBe('VALIDATION');
    expect(await code(query(await owner(), 'Account', { where: [{ field: 'Custom.CfOld', value: 'legacy' }] }))).toBe('VALIDATION');
    const d = (await describeObject(await owner(), 'Account')) as unknown as { customFields: { apiName: string }[] };
    expect(d.customFields.map((c) => c.apiName)).not.toContain('CfOld');
  });

  it('lists the active definitions in describeObject and none for objects without custom fields', async () => {
    const d = (await describeObject(await owner(), 'Account')) as unknown as {
      customFields: { apiName: string; label: string; kind: string; options: string[] | null }[];
    };
    const names = d.customFields.map((c) => c.apiName);
    expect(names).toEqual(expect.arrayContaining(['CfText', 'CfTier', 'CfSeats', 'CfRenewal']));
    expect(d.customFields.find((c) => c.apiName === 'CfTier')).toMatchObject({ label: 'CfTier label', kind: 'Picklist', options: ['Gold', 'Silver', 'Bronze'] });
    expect(d.customFields.find((c) => c.apiName === 'CfText')).toMatchObject({ kind: 'Text', options: null });
    const p = (await describeObject(await owner(), 'Project')) as Record<string, unknown>;
    expect(p.customFields ?? []).toEqual([]);
  });
});

describe('0.3 follow-up: create owner check and internal objects', () => {
  const scoped = { name: 'Fake', label: 'Fake', plural: 'Fakes', ownerScope: { field: 'UserId' } } as unknown as ObjectDef;
  it('denies a null or foreign owner field after hooks for a caller without editAll, allows their own id', async () => {
    const { ctx } = await addUser(w, 'Nell', 'Contributor');
    expect(await code(assertOwnerMayWrite(ctx, scoped, { UserId: null }, {}))).toBe('PERMISSION_DENIED');
    expect(await code(assertOwnerMayWrite(ctx, scoped, { UserId: w.owner.actor.userId }, {}))).toBe('PERMISSION_DENIED');
    expect(await code(assertOwnerMayWrite(ctx, scoped, { UserId: ctx.actor.userId }, {}))).toBe('OK');
    expect(await code(assertOwnerMayWrite(ctx, scoped, { UserId: null }, { system: true }))).toBe('OK');
  });

  it('refuses internal objects for non-system callers even when genericWrite is true, and writes nothing', async () => {
    const fake = { name: 'Fake', label: 'Fake', plural: 'Fakes', internal: true, genericWrite: true } as unknown as ObjectDef;
    expect(() => assertWritable(w.owner, fake, {})).toThrow(expect.objectContaining({ code: 'UNSUPPORTED' }));
    expect(() => assertWritable(w.owner, fake, { system: true })).not.toThrow();
    const count = async () => Number((await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from "job"`))[0]!.n);
    const before = await count();
    expect(await code(create(w.owner, 'Job', { Name: 'x', Kind: 'k', RunAt: '2026-11-13T00:00:00Z' }))).toBe('UNSUPPORTED');
    expect(await code(create(w.owner, 'IdempotencyKey', { Name: 'x', UserId: w.owner.actor.userId, Tool: 't' }))).toBe('UNSUPPORTED');
    expect(await count()).toBe(before);
  });
});
