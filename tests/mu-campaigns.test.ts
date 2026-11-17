import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows, type Db, type Row } from '../src/db/client';
import { createDraftFor } from '../src/app/(app)/marketing/broadcasts/ops';
import { campaignMembers, createCampaign, noteCampaignActivity, updateCampaign } from '../src/marketing/campaigns';
import { addToCampaign, removeFromCampaign } from '../src/marketing/memberships';
import { markTextReadyFor, createTextTemplateFor } from '../src/app/(app)/marketing/texts/templates/ops';
import { withTx, type Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, get } from '../src/platform/records';
import { makeAccount, makeContact, uniq } from './fixtures';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let acct: string;
beforeAll(async () => { w = await world(); acct = (await makeAccount(w)).Id as string; });

const people = async (n: number) => Promise.all(Array.from({ length: n }, async () => (await makeContact(w, acct)).Id as string));
const campaign = async (extra: Record<string, unknown> = {}) => (await createCampaign(w.owner, { name: uniq('MU'), ...extra })).Id as string;

describe('#40 update a campaign', () => {
  it('changes name, status, dates, budget and goal', async () => {
    const id = await campaign();
    const row = await updateCampaign(w.owner, { campaignId: id, name: '  Autumn push ', status: 'Active', startDate: '2026-11-01', endDate: '2026-12-01', budget: 150000, goalMetric: 'Meetings', goalTarget: 12 });
    expect(row).toMatchObject({ Name: 'Autumn push', Status: 'Active', Budget: 150000, GoalMetric: 'Meetings', GoalTarget: 12 });
    expect(String(row.StartDate).slice(0, 10)).toBe('2026-11-01');
    const cleared = await updateCampaign(w.owner, { campaignId: id, endDate: null, budget: null, goalMetric: null, goalTarget: null });
    expect(cleared).toMatchObject({ EndDate: null, Budget: null, GoalMetric: null, GoalTarget: null });
    expect(cleared.Name).toBe('Autumn push');
  });

  it('refuses an end before the start (against the stored start too), a bad status, a blank name and a bad amount', async () => {
    const id = await campaign({ startDate: '2026-11-10' });
    expect(await code(updateCampaign(w.owner, { campaignId: id, endDate: '2026-11-09' }))).toBe('VALIDATION');
    expect(await code(updateCampaign(w.owner, { campaignId: id, startDate: '2026-12-01', endDate: '2026-11-30' }))).toBe('VALIDATION');
    expect(await code(updateCampaign(w.owner, { campaignId: id, status: 'Paused' as never }))).toBe('VALIDATION');
    expect(await code(updateCampaign(w.owner, { campaignId: id, name: '   ' }))).toBe('VALIDATION');
    expect(await code(updateCampaign(w.owner, { campaignId: id, budget: -5 }))).toBe('VALIDATION');
    expect(await code(updateCampaign(w.owner, { campaignId: id, startDate: 'next week' }))).toBe('VALIDATION');
    expect(await code(updateCampaign(w.owner, { campaignId: id, goalMetric: 'Likes' }))).toBe('VALIDATION');
    expect(await code(updateCampaign(w.owner, { campaignId: id, endDate: '2026-11-10' }))).toBe('OK');
    expect((await get(w.owner, 'Campaign', id)).Status).toBe('Planned');
  });

  it('needs marketing.edit and a real campaign', async () => {
    const id = await campaign();
    const { ctx } = await addUser(w, 'Mucampro', 'Contributor');
    expect(await code(updateCampaign(ctx, { campaignId: id, name: 'x' }))).toBe('PERMISSION_DENIED');
    expect(await code(updateCampaign(w.owner, { campaignId: 'cmp_missing', name: 'x' }))).toBe('NOT_FOUND');
  });
});

describe('#40 members', () => {
  it('lists members in pages with counts by status', async () => {
    const id = await campaign();
    const [a, b, c, d, e] = await people(5);
    await noteCampaignActivity(w.owner, { campaignId: id, contactIds: [a!, b!, c!], status: 'Targeted' });
    await noteCampaignActivity(w.owner, { campaignId: id, contactIds: [d!], status: 'Sent' });
    await noteCampaignActivity(w.owner, { campaignId: id, contactIds: [e!], status: 'Responded' });
    const first = await campaignMembers(w.owner, { campaignId: id, limit: 2 });
    expect(first.members).toHaveLength(2);
    expect(first.next).toBeTruthy();
    expect(first.counts).toEqual({ Targeted: 3, Sent: 1, Responded: 1 });
    const seen = new Set(first.members.map((m) => m.ContactId));
    let next = first.next;
    while (next) {
      const page = await campaignMembers(w.owner, { campaignId: id, limit: 2, cursor: next });
      for (const m of page.members) { expect(seen.has(m.ContactId)).toBe(false); seen.add(m.ContactId); }
      next = page.next;
    }
    expect(seen.size).toBe(5);
    const targeted = await campaignMembers(w.owner, { campaignId: id, status: 'Targeted' });
    expect(targeted.members).toHaveLength(3);
    expect(targeted.counts).toEqual({ Targeted: 3, Sent: 1, Responded: 1 });
    expect(first.members[0]).toMatchObject({ ContactName: expect.any(String), Status: expect.any(String) });
    expect(await code(campaignMembers(w.owner, { campaignId: id, status: 'Lurking' }))).toBe('VALIDATION');
  });

  it('is empty for a campaign nobody is in, and needs marketing.view', async () => {
    const id = await campaign();
    expect(await campaignMembers(w.owner, { campaignId: id })).toEqual({ members: [], next: null, counts: {} });
    const { ctx } = await addUser(w, 'Mucamview', 'Contributor');
    expect(await code(campaignMembers(ctx, { campaignId: id }))).toBe('PERMISSION_DENIED');
  });

  it('adds by hand with Source Manual, idempotently, and sends nothing', async () => {
    const id = await campaign();
    const [a, b] = await people(2);
    const sends = async () => (await rows<{ n: number }>(w.owner.db, sql`select count(*)::int as n from "send"`))[0]!.n;
    const before = await sends();
    expect(await addToCampaign(w.owner, { campaignId: id, contactIds: [a!, b!] })).toEqual({ added: 2, already: 0 });
    expect(await addToCampaign(w.owner, { campaignId: id, contactIds: [a!, b!] })).toEqual({ added: 0, already: 2 });
    const m = await campaignMembers(w.owner, { campaignId: id });
    expect(m.members.map((x) => [x.Source, x.Status])).toEqual([['Manual', 'Targeted'], ['Manual', 'Targeted']]);
    expect(await sends()).toBe(before);
  });

  it('does not change a member who is already further along or came from a send', async () => {
    const id = await campaign();
    const [a] = await people(1);
    await noteCampaignActivity(w.owner, { campaignId: id, contactIds: [a!], status: 'Responded', source: 'Send' });
    expect(await addToCampaign(w.owner, { campaignId: id, contactIds: [a!] })).toEqual({ added: 0, already: 1 });
    const m = await campaignMembers(w.owner, { campaignId: id });
    expect(m.members[0]).toMatchObject({ Status: 'Responded', Source: 'Send' });
  });

  it('removes a Manual member only; a send, an old row with no source, and a stranger are refused', async () => {
    const id = await campaign();
    const [man, sent, old, none] = await people(4);
    await addToCampaign(w.owner, { campaignId: id, contactIds: [man!] });
    await noteCampaignActivity(w.owner, { campaignId: id, contactIds: [sent!], status: 'Sent', source: 'Send' });
    await noteCampaignActivity(w.owner, { campaignId: id, contactIds: [old!], status: 'Targeted' }); // no source: a row from before Phase 7
    expect(await code(removeFromCampaign(w.owner, { campaignId: id, contactId: sent! }))).toBe('VALIDATION');
    expect(await code(removeFromCampaign(w.owner, { campaignId: id, contactId: old! }))).toBe('VALIDATION');
    expect(await code(removeFromCampaign(w.owner, { campaignId: id, contactId: none! }))).toBe('NOT_FOUND');
    await removeFromCampaign(w.owner, { campaignId: id, contactId: man! });
    const m = await campaignMembers(w.owner, { campaignId: id });
    expect(m.members.map((x) => x.ContactId).sort()).toEqual([sent!, old!].sort());
    expect(m.counts).toEqual({ Sent: 1, Targeted: 1 });
    const { ctx } = await addUser(w, 'Mucamrm', 'Contributor');
    expect(await code(removeFromCampaign(ctx, { campaignId: id, contactId: sent! }))).toBe('PERMISSION_DENIED');
  });
});

describe('#40 limits, stubs and the broadcast picker', () => {
  it('refuses an add of more than 2,000 people with a plain message, adding nobody (R4)', async () => {
    const id = await campaign();
    const many = Array.from({ length: 2001 }, (_, i) => `con_fake${i}`);
    const err = await addToCampaign(w.owner, { campaignId: id, contactIds: many }).then(() => null, (e) => e);
    expect(err.code).toBe('VALIDATION');
    expect(err.message).toMatch(/2,000/);
    expect((await campaignMembers(w.owner, { campaignId: id })).counts).toEqual({});
  });

  it('passes campaignId from the new-broadcast action path to the created broadcast', async () => {
    const id = await campaign();
    const tpl = (await markTextReadyFor(w.owner, (await createTextTemplateFor(w.owner, { name: uniq('Tpl'), body: 'Hello {{contact.FirstName}}.' })).Id as string)).Id as string;
    const list = (await create(w.owner, 'List', { Name: uniq('L'), Kind: 'Static' })).Id as string;
    const b = await createDraftFor(w.owner, { name: uniq('B'), medium: 'Text', textTemplateId: tpl, audience: { kind: 'list', id: list }, campaignId: id });
    expect(b.CampaignId).toBe(id);
    const none = await createDraftFor(w.owner, { name: uniq('B'), medium: 'Text', textTemplateId: tpl, audience: { kind: 'list', id: list }, campaignId: '' });
    expect(none.CampaignId).toBeNull();
  });
});

describe('#40 remove only while untouched', () => {
  const advance = async (id: string, contactId: string, status: string) => {
    await noteCampaignActivity(w.owner, { campaignId: id, contactIds: [contactId], status });
  };

  it('removes an untouched manual member', async () => {
    const id = await campaign();
    const [a] = await people(1);
    await addToCampaign(w.owner, { campaignId: id, contactIds: [a!] });
    await removeFromCampaign(w.owner, { campaignId: id, contactId: a! });
    expect((await campaignMembers(w.owner, { campaignId: id })).counts).toEqual({});
  });

  it.each(['Sent', 'Responded'])('refuses a manual member who has moved to %s, with a plain message', async (status) => {
    const id = await campaign();
    const [a] = await people(1);
    await addToCampaign(w.owner, { campaignId: id, contactIds: [a!] });
    await advance(id, a!, status);
    const err = await removeFromCampaign(w.owner, { campaignId: id, contactId: a! }).then(() => null, (e) => e);
    expect(err.code).toBe('VALIDATION');
    expect(err.message).toMatch(/history|activity|already/i);
    expect((await campaignMembers(w.owner, { campaignId: id })).counts).toEqual({ [status]: 1 });
  });

  it('re-checks Source and Status inside the same transaction as the delete', async () => {
    const id = await campaign();
    const [a] = await people(1);
    await addToCampaign(w.owner, { campaignId: id, contactIds: [a!] });
    const err = await withTx(w.owner, async (tx) => {
      const [m] = (await campaignMembers(tx, { campaignId: id })).members;
      await ledger.update(tx, 'CampaignMember', [m!.Id as string], { Status: 'Sent' }); // changes after a read, before the delete
      return removeFromCampaign(tx, { campaignId: id, contactId: a! }).then(() => null, (e) => e);
    });
    expect(err.code).toBe('VALIDATION');
    expect((await campaignMembers(w.owner, { campaignId: id })).counts).toEqual({ Sent: 1 });
  });
});

describe('#40 remove: transaction, audit and refusals', () => {
  /**
   * Logs every statement the service sends, tagged 'outer' (plain connection) or 'tx' (inside a transaction the service
   * opened itself). PGlite has one connection, so a second session cannot race the remove; instead this proves the
   * order: the member row is read `for update` inside the service's own transaction, before the delete in that same
   * transaction, and the member row is never read outside it. A version that read Source and Status first and opened a
   * transaction only for the delete has no locked read inside the transaction and fails here.
   */
  const spy = (base: Ctx) => {
    const log: { scope: 'outer' | 'tx'; tx: number; sql: string }[] = [];
    const dialect = new PgDialect();
    let txs = 0;
    const wrap = (db: Db, scope: 'outer' | 'tx', tx: number): Db => new Proxy(db, {
      get(t, p) {
        if (p === 'execute') return (q: SQL) => { log.push({ scope, tx, sql: dialect.sqlToQuery(q).sql.replace(/\s+/g, ' ').trim() }); return t.execute(q); };
        if (p === 'transaction') return (fn: (tx: Db) => Promise<unknown>, cfg?: unknown) => (t.transaction as (f: unknown, c?: unknown) => Promise<unknown>)((inner: Db) => fn(wrap(inner, 'tx', scope === 'tx' ? tx : ++txs)), cfg);
        const v = Reflect.get(t, p);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    return { ctx: { ...base, db: wrap(base.db, 'outer', 0), inTx: false } as Ctx, log };
  };
  const removeAudits = (campaignId: string) => rows<Row>(w.handle.db, sql`select "action", "object_type", "record_id", "record_name", "before", "after", "actor_user_id" from "audit_event" where "record_id" = ${campaignId} and "action" = 'RemoveMember'`);
  const memberRows = (campaignId: string) => rows<{ id: string; contact_id: string; status: string; source: string | null }>(w.handle.db, sql`select "id", "contact_id", "status", "source" from "campaign_member" where "campaign_id" = ${campaignId} order by "contact_id"`);

  it('locks the member row inside its own transaction, then deletes and audits in that same transaction, in that order', async () => {
    const id = await campaign();
    const [a] = await people(1);
    await addToCampaign(w.owner, { campaignId: id, contactIds: [a!] });
    const { ctx, log } = spy(w.owner);
    await removeFromCampaign(ctx, { campaignId: id, contactId: a! });
    expect(await memberRows(id)).toEqual([]);

    const touchesMember = log.filter((s) => /"campaign_member"/.test(s.sql));
    expect(touchesMember.filter((s) => s.scope === 'outer')).toEqual([]); // nothing reads Source or Status before the transaction
    const lock = log.findIndex((s) => s.scope === 'tx' && /^select\b.*"campaign_member".*\bfor update\b/i.test(s.sql));
    const del = log.findIndex((s) => s.scope === 'tx' && /^delete from "campaign_member"/i.test(s.sql));
    const aud = log.findIndex((s) => s.scope === 'tx' && /^insert into "audit_event"/i.test(s.sql));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(del).toBeGreaterThan(lock);
    expect(aud).toBeGreaterThan(del);
    expect(new Set([log[lock]!.tx, log[del]!.tx, log[aud]!.tx]).size).toBe(1); // one transaction, not three
    expect(touchesMember.map((s) => s.sql.split(' ')[0]!.toLowerCase())).toEqual(['select', 'delete']);
  });

  it('writes one RemoveMember event on the campaign holding only ids, nothing that names the person', async () => {
    const id = await campaign();
    const contact = await create(w.owner, 'Contact', { FirstName: 'Wilhelmina', LastName: uniq('Quarrington'), Email: `wilhelmina.q${Date.now()}@example.test`, AccountId: acct });
    const cid = contact.Id as string;
    await addToCampaign(w.owner, { campaignId: id, contactIds: [cid] });
    await removeFromCampaign(w.owner, { campaignId: id, contactId: cid });
    const events = await removeAudits(id);
    expect(events).toHaveLength(1);
    const [e] = events;
    expect(e).toMatchObject({ action: 'RemoveMember', object_type: 'Campaign', record_id: id, record_name: (await get(w.owner, 'Campaign', id)).Name, before: null, actor_user_id: w.owner.actor.userId });
    expect(e!.after).toEqual({ ContactId: cid });
    const text = JSON.stringify(e);
    for (const v of [contact.FirstName, contact.LastName, contact.Email, contact.Name]) {
      if (typeof v === 'string' && v !== '') expect(text).not.toContain(v);
    }
    // No second event for the same removal on any other record.
    const others = await rows<Row>(w.handle.db, sql`select "action" from "audit_event" where "action" = 'RemoveMember' and "record_id" <> ${id} and "after"->>'ContactId' = ${cid}`);
    expect(others).toEqual([]);
  });

  it.each([
    { label: 'came from a send', manual: false, status: 'Sent', source: 'Send' as const },
    { label: 'was added by hand and is already Sent', manual: true, status: 'Sent', source: undefined },
    { label: 'has no source (a row from before Phase 7)', manual: false, status: 'Targeted', source: undefined },
  ])('a refused removal (member $label) deletes nothing and writes no audit event', async ({ manual, status, source }) => {
    const id = await campaign();
    const [a, b] = await people(2);
    if (manual) {
      await addToCampaign(w.owner, { campaignId: id, contactIds: [a!] });
      await noteCampaignActivity(w.owner, { campaignId: id, contactIds: [a!], status });
    } else {
      await noteCampaignActivity(w.owner, { campaignId: id, contactIds: [a!], status, ...(source ? { source } : {}) });
    }
    await addToCampaign(w.owner, { campaignId: id, contactIds: [b!] }); // a bystander who could be removed
    const before = await memberRows(id);
    const auditCount = async () => Number((await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from "audit_event" where "record_id" = ${id} or "after"->>'ContactId' = ${a!}`))[0]!.n);
    const n0 = await auditCount();
    expect(await code(removeFromCampaign(w.owner, { campaignId: id, contactId: a! }))).toBe('VALIDATION');
    expect(await memberRows(id)).toEqual(before);
    expect(await auditCount()).toBe(n0);
    expect(await removeAudits(id)).toEqual([]);
  });

  it('a removal for someone not in the campaign deletes nothing and writes no audit event', async () => {
    const id = await campaign();
    const [a, stranger] = await people(2);
    await addToCampaign(w.owner, { campaignId: id, contactIds: [a!] });
    const before = await memberRows(id);
    expect(await code(removeFromCampaign(w.owner, { campaignId: id, contactId: stranger! }))).toBe('NOT_FOUND');
    expect(await memberRows(id)).toEqual(before);
    expect(await removeAudits(id)).toEqual([]);
  });
});
