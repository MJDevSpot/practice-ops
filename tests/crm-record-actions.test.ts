import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { contactDeals, logInput } from '../src/components/crm/record-logic';
import { rows } from '../src/db/client';
import { grantPermission } from '../src/domain/access';
import type { Ctx } from '../src/platform/context';
import { crm, records } from '../src/services';
import { makeAccount, uniq } from './fixtures';
import { world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
beforeAll(async () => { w = await world(); });

async function seller(name: string): Promise<Ctx> {
  const email = `${name.toLowerCase()}@example.test`;
  const u = await records.create(w.owner, 'User', { FirstName: name, Email: email, UserType: 'Employee' });
  for (const permission of ['crm.view', 'crm.manage', 'crm.manageDeals']) await grantPermission(w.owner, { user: u.Id as string, permission });
  return w.as(email);
}
async function makeDeal(ctx: Ctx, over: Record<string, unknown> = {}) {
  const [r] = await rows<{ pid: string; sid: string }>(w.handle.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p join "pipeline_stage" s on s."pipeline_id" = p."id" where p."is_default" and s."name" = 'Qualification'`);
  const account = (await makeAccount(w)).Id as string;
  return records.create(ctx, 'Deal', { Name: uniq('Deal'), PipelineId: r!.pid, StageId: r!.sid, CloseDate: '2026-12-31', AccountId: account, ...over });
}

describe('log activity from a contact page', () => {
  it('logs a call against a contact with no account and shows it on the contact timeline', async () => {
    const ann = await seller('Ann');
    const contact = await records.create(ann, 'Contact', { LastName: uniq('Solo') });
    expect(contact.AccountId ?? null).toBeNull();
    const subject = uniq('Called back');
    const a = await crm.activity.logActivity(ann, logInput({ type: 'Contact', id: contact.Id as string }, { type: 'Call', subject, body: 'Wants a quote' }));
    expect(a.Status).toBe('Completed');
    const t = await crm.timeline.timeline(ann, { type: 'Contact', id: contact.Id as string });
    expect(t.items.map((i) => i.record.Name)).toContain(subject);
  });

  it('a task gets its due date and starts open; a blank subject is refused before any call', async () => {
    const ann = await seller('Tess');
    const contact = await records.create(ann, 'Contact', { LastName: uniq('Task person') });
    const input = logInput({ type: 'Contact', id: contact.Id as string }, { type: 'Task', subject: '  Send deck ', dueDate: '2026-11-20' });
    expect(input.subject).toBe('Send deck');
    const a = await crm.activity.logActivity(ann, input);
    expect(a.Status).toBe('Open');
    expect(a.DueDate).toBe('2026-11-20');
    expect(() => logInput({ type: 'Contact', id: contact.Id as string }, { type: 'Note', subject: '   ' })).toThrow(/subject/i);
  });
});

describe('visibility', () => {
  it('a hidden deal is NOT_FOUND for another seller on every page read', async () => {
    const ann = await seller('Hal');
    const bob = await seller('Hank');
    const theirs = await makeDeal(bob);
    const id = theirs.Id as string;
    expect(await code(records.get(ann, 'Deal', id))).toBe('NOT_FOUND');
    expect(await code(crm.timeline.timeline(ann, { type: 'Deal', id }))).toBe('NOT_FOUND');
    expect(await code(crm.quotes.dealRelated(ann, id))).toBe('NOT_FOUND');
    expect(await code(crm.activity.logActivity(ann, logInput({ type: 'Deal', id }, { type: 'Note', subject: uniq('Sneak') })))).toBe('NOT_FOUND');
  });

  it('markPrivate by a non-owner is refused; the owner can', async () => {
    const ann = await seller('Mia');
    const bob = await seller('Max');
    const contact = await records.create(w.owner, 'Contact', { LastName: uniq('Shared') });
    const a = await crm.activity.logActivity(ann, logInput({ type: 'Contact', id: contact.Id as string }, { type: 'Note', subject: uniq('Secret'), body: 'x' }));
    expect(await code(crm.activity.markPrivate(bob, a.Id as string))).not.toBe('OK');
    const done = await crm.activity.markPrivate(ann, a.Id as string);
    expect(done.Name).toBe('Private');
  });
});

describe('contact related deals', () => {
  it('lists deals through PrimaryContactId and DealContact, each once, and skips deals the caller cannot see', async () => {
    const ann = await seller('Cleo');
    const bob = await seller('Cal');
    const contact = await records.create(w.owner, 'Contact', { LastName: uniq('Buyer') });
    const cid = contact.Id as string;
    const primary = await makeDeal(ann, { PrimaryContactId: cid });
    const linked = await makeDeal(ann);
    await crm.quotes.addDealContact(ann, { deal: linked.Id as string, contact: cid, role: 'Champion' });
    await crm.quotes.addDealContact(ann, { deal: primary.Id as string, contact: cid });
    const hidden = await makeDeal(bob, { PrimaryContactId: cid });
    const ids = (await contactDeals(ann, cid)).map((d) => d.Id);
    expect(ids.sort()).toEqual([primary.Id, linked.Id].sort());
    expect(ids).not.toContain(hidden.Id);
  });
});
