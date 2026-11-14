import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { ensureCrmSetup } from '../src/crm/grants';
import { normalizeDomain } from '../src/crm/hooks';
import { childRows, redact, writeChild } from '../src/crm/scope';
import { migrate, openPglite, rows } from '../src/db/client';
import { grantPermission, loadActor } from '../src/domain/access';
import { bootstrap } from '../src/domain/seed';
import { makeCtx, type Ctx } from '../src/platform/context';
import { create, get, query, remove, update } from '../src/platform/records';
import { PRESETS } from '../src/platform/permissions';
import { world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
beforeAll(async () => { w = await world(); });

async function userWith(name: string, perms: string[]): Promise<Ctx> {
  const email = `${name.toLowerCase()}@example.test`;
  const u = await create(w.owner, 'User', { FirstName: name, Email: email, UserType: 'Employee' });
  for (const permission of perms) await grantPermission(w.owner, { user: u.Id as string, permission });
  return w.as(email);
}
async function defaultStage(name: string): Promise<{ pipelineId: string; stageId: string }> {
  const [r] = await rows<{ pid: string; sid: string }>(w.handle.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p join "pipeline_stage" s on s."pipeline_id" = p."id" where p."is_default" and s."name" = ${name}`);
  return { pipelineId: r!.pid, stageId: r!.sid };
}

describe('ensureCrmSetup', () => {
  it('copies grants once so nobody loses accounts or contacts, and seeds defaults once', async () => {
    const h = await openPglite();
    await migrate(h);
    const boot = await bootstrap(h.db, { firstName: 'Morgan', email: 'owner@example.test' });
    const owner = makeCtx(h.db, boot!.actor, 'Screen');
    const viewer = await create(owner, 'User', { FirstName: 'Vee', Email: 'vee@example.test', UserType: 'Employee' });
    const manager = await create(owner, 'User', { FirstName: 'Max', Email: 'max@example.test', UserType: 'Employee' });
    await grantPermission(owner, { user: viewer.Id as string, permission: 'projects.view' });
    await grantPermission(owner, { user: manager.Id as string, permission: 'contracts.manage' });
    const acct = await create(owner, 'Account', { Name: 'Client Co' });
    await create(owner, 'Contract', { Name: 'Retainer', AccountId: acct.Id, StartDate: '2026-01-01', Status: 'Active' });
    const customer = await create(owner, 'Contact', { LastName: 'Buyer', AccountId: acct.Id });
    await h.db.execute(sql`update "contact" set "lifecycle_stage" = null`);

    const first = await ensureCrmSetup(h.db);
    expect(first.granted).toBe(3); // viewer: crm.view; manager: crm.view, crm.manage
    expect(first.pipeline).toBe(true);
    const v = (await loadActor(h.db, { userId: viewer.Id as string }))!;
    const m = (await loadActor(h.db, { userId: manager.Id as string }))!;
    expect(v.grants.has('crm.view')).toBe(true);
    expect(v.grants.has('crm.manage')).toBe(false);
    expect(m.grants.has('crm.view') && m.grants.has('crm.manage')).toBe(true);
    const [c] = await rows<{ lifecycle_stage: string }>(h.db, sql`select "lifecycle_stage" from "contact" where "id" = ${customer.Id}`);
    expect(c!.lifecycle_stage).toBe('Customer');
    const stages = await rows<{ name: string }>(h.db, sql`select s."name" from "pipeline_stage" s join "pipeline" p on p."id" = s."pipeline_id" where p."name" = 'Sales' order by s."sort_order"`);
    expect(stages.map((s) => s.name)).toEqual(['Qualification', 'Discovery', 'Proposal', 'Negotiation', 'Won', 'Lost']);

    // Guarded: a revoked crm.view stays revoked, and the defaults are not re-created.
    await h.db.execute(sql`update "permission_grant" set "is_deleted" = true where "user_id" = ${viewer.Id} and "permission" = 'crm.view'`);
    await h.db.execute(sql`update "pipeline" set "is_deleted" = true`);
    expect(await ensureCrmSetup(h.db)).toEqual({ granted: 0, pipeline: false, contacts: 0, domains: 0 });
    const log = await rows(h.db, sql`select 1 from "audit_event" where "object_type" = 'PermissionGrant' and "channel" = 'Job' and "after"->>'Permission' like 'crm.%'`);
    expect(log.length).toBeGreaterThanOrEqual(3);
    await h.close();
  });

  it('presets: Sales exists; Delivery lead, Contributor and Bookkeeper can view CRM records', () => {
    expect(PRESETS.Sales!.permissions).toEqual(expect.arrayContaining(['crm.view', 'crm.viewAll', 'crm.manageDeals', 'money.viewRevenue']));
    expect(PRESETS.Sales!.permissions).not.toContain('crm.merge');
    for (const p of ['Delivery lead', 'Contributor', 'Bookkeeper']) expect(PRESETS[p]!.permissions).toContain('crm.view');
  });
});

describe('Account and Contact changes', () => {
  it('Contact.AccountId is optional, email is lower-cased, lifecycle defaults to Lead', async () => {
    const c = await create(w.owner, 'Contact', { LastName: 'Solo', Email: '  Pat@Example.COM ' });
    expect(c.AccountId ?? null).toBeNull();
    expect(c.Email).toBe('pat@example.com');
    expect(c.LifecycleStage).toBe('Lead');
  });
  it('Account.Domain is normalized', async () => {
    expect(normalizeDomain('https://WWW.Example.com/about?x=1')).toBe('example.com');
    expect(normalizeDomain('  ')).toBeNull();
    const a = await create(w.owner, 'Account', { Name: 'Domain Co', Domain: 'http://www.Domain.CO/' });
    expect(a.Domain).toBe('domain.co');
  });
  it('accounts and contacts need crm.view', async () => {
    const none = await userWith('Nobody', []);
    expect(await code(query(none, 'Contact'))).toBe('PERMISSION_DENIED');
    const sales = await userWith('Sal', PRESETS.Sales!.permissions);
    expect(await code(query(sales, 'Account'))).toBe('OK');
    expect(await code(query(sales, 'Project'))).toBe('PERMISSION_DENIED');
  });
});

describe('scope helper (parent-scoped children)', () => {
  it('checks the parent, redacts hidden fields, refuses hidden or computed writes, keeps the caller as actor', async () => {
    const { pipelineId, stageId } = await defaultStage('Qualification');
    const ann = await userWith('Ann', ['crm.view', 'crm.manageDeals', 'money.viewRevenue']);
    const bob = await userWith('Bob', ['crm.view', 'crm.manageDeals', 'money.viewRevenue']);
    const cat = await userWith('Cat', ['crm.view', 'crm.viewAll', 'crm.manageDeals']); // no revenue, no editOthers
    const acct = await create(w.owner, 'Account', { Name: 'Scope Co' });
    const deal = await create(ann, 'Deal', { Name: 'Big deal', AccountId: acct.Id, PipelineId: pipelineId, StageId: stageId, CloseDate: '2026-12-31' });
    expect(deal.OwnerId).toBe(ann.actor.userId);

    const line = await writeChild(ann, 'DealLineItem', { op: 'create', values: { DealId: deal.Id, Name: 'Build', Unit: 'Hour', Quantity: 1000, UnitPrice: 15000 }, computed: { LineNumber: 1, TotalPrice: 150000 } });
    expect(line.TotalPrice).toBe(150000);
    const [a] = await rows<{ actor_user_id: string }>(w.handle.db, sql`select "actor_user_id" from "audit_event" where "record_id" = ${line.Id} and "action" = 'Create'`);
    expect(a!.actor_user_id).toBe(ann.actor.userId);

    // Another seller without viewAll cannot see or touch it.
    expect(await code(childRows(bob, 'DealLineItem', deal.Id as string))).toBe('NOT_FOUND');
    expect(await code(writeChild(bob, 'DealLineItem', { op: 'update', id: line.Id as string, values: { Quantity: 1 } }))).toBe('NOT_FOUND');

    // viewAll without money.viewRevenue: rows visible, revenue fields gone; cannot change another's deal.
    const seen = await childRows(cat, 'DealLineItem', deal.Id as string);
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toHaveProperty('UnitPrice');
    expect(seen[0]).not.toHaveProperty('TotalPrice');
    expect(await code(writeChild(cat, 'DealLineItem', { op: 'update', id: line.Id as string, values: { Quantity: 1 } }))).toBe('PERMISSION_DENIED');

    // Even on own deals, a hidden field cannot be written, and computed fields never come from the caller.
    const catDeal = await create(cat, 'Deal', { Name: 'Cat deal', AccountId: acct.Id, PipelineId: pipelineId, StageId: stageId, CloseDate: '2026-12-31' });
    expect(await code(writeChild(cat, 'DealLineItem', { op: 'create', values: { DealId: catDeal.Id, Unit: 'Hour', Quantity: 100, UnitPrice: 1 } }))).toBe('PERMISSION_DENIED');
    expect(await code(writeChild(ann, 'DealLineItem', { op: 'update', id: line.Id as string, values: { TotalPrice: 1 } }))).toBe('VALIDATION');

    // Generic record verbs stay closed for children.
    expect(await code(create(ann, 'DealLineItem', { DealId: deal.Id, Unit: 'Hour', Quantity: 1, UnitPrice: 1 }))).toBe('UNSUPPORTED');
    expect(await code(update(ann, 'DealLineItem', line.Id as string, { Quantity: 1 }))).toBe('UNSUPPORTED');
    // Generic read of children needs crm.viewAll.
    expect(await code(query(ann, 'DealLineItem'))).toBe('PERMISSION_DENIED');

    // Quote lines reach the deal through the quote.
    const quote = await writeChild(ann, 'Quote', { op: 'create', values: { DealId: deal.Id } });
    await writeChild(ann, 'QuoteLineItem', { op: 'create', values: { QuoteId: quote.Id, Name: 'Build', Unit: 'Hour', Quantity: 100, UnitPrice: 100 }, computed: { LineNumber: 1, TotalPrice: 100 } });
    expect(await childRows(ann, 'QuoteLineItem', quote.Id as string)).toHaveLength(1);
    expect(await code(childRows(bob, 'QuoteLineItem', quote.Id as string))).toBe('NOT_FOUND');
    expect(redact(cat, 'Quote', { Id: 'x', TotalAmount: 5, Status: 'Draft' })).toEqual({ Id: 'x', Status: 'Draft' });
    expect(await get(ann, 'Deal', deal.Id as string)).toBeTruthy();
  });
});

describe('audit omits mailbox-derived content (auditOmit)', () => {
  it('no audit row holds the subject, snippet, body or addresses of a mailbox activity', async () => {
    const secret = 'Zebra-quarterly-pricing-7781';
    const a = await create(w.owner, 'Activity', {
      Type: 'Email', Name: `Re: ${secret}`, Snippet: `snippet ${secret}`, Body: `body ${secret}`, FromAddress: 'dana@zebra.test',
      Participants: ['dana@zebra.test'], Source: 'Mailbox', StartAt: '2026-11-01T10:00:00Z',
    }, { system: true });
    await update(w.owner, 'Activity', a.Id as string, { Name: 'Private', Snippet: null, Body: null, FromAddress: null, Participants: null }, { system: true });
    await remove(w.owner, 'Activity', a.Id as string, { system: true });
    const log = await rows<{ record_name: string | null; before: unknown; after: unknown }>(w.handle.db, sql`select "record_name", "before", "after" from "audit_event" where "record_id" = ${a.Id}`);
    expect(log).toHaveLength(3);
    const text = JSON.stringify(log);
    expect(text).not.toContain(secret);
    expect(text).not.toContain('dana@zebra.test');
    expect(log.every((r) => r.record_name === null)).toBe(true);
    // A manual activity is audited as before.
    const m = await create(w.owner, 'Activity', { Type: 'Note', Name: 'Manual note', Source: 'Manual' }, { system: true });
    const [row] = await rows<{ record_name: string }>(w.handle.db, sql`select "record_name" from "audit_event" where "record_id" = ${m.Id}`);
    expect(row!.record_name).toBe('Manual note');
  });
});
