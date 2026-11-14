import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { completeTask, linkActivity, logActivity, markPrivate, myTasks } from '../src/crm/activity';
import { timeline } from '../src/crm/timeline';
import { rows } from '../src/db/client';
import { grantPermission } from '../src/domain/access';
import type { Ctx } from '../src/platform/context';
import { append } from '../src/platform/ledger';
import { create, get, query, update } from '../src/platform/records';
import { makeAccount, makeContact, uniq } from './fixtures';
import { world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
beforeAll(async () => { w = await world(); });

async function seller(name: string): Promise<Ctx> {
  const email = `${name.toLowerCase()}@example.test`;
  const u = await create(w.owner, 'User', { FirstName: name, Email: email, UserType: 'Employee' });
  for (const permission of ['crm.view', 'crm.manage', 'crm.manageDeals']) await grantPermission(w.owner, { user: u.Id as string, permission });
  return w.as(email);
}
async function makeDeal(ctx: Ctx, accountId: string | null, name = uniq('Deal')) {
  const [r] = await rows<{ pid: string; sid: string }>(w.handle.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p join "pipeline_stage" s on s."pipeline_id" = p."id" where p."is_default" and s."name" = 'Qualification'`);
  // A deal needs an account or a primary contact (1.1); a null account gets a fresh one owned by the owner.
  const account = accountId ?? ((await create(w.owner, 'Account', { Name: uniq('Deal account') })).Id as string);
  return create(ctx, 'Deal', { Name: name, PipelineId: r!.pid, StageId: r!.sid, CloseDate: '2026-12-31', AccountId: account });
}
const linksOf = async (activityId: string) => (await rows<{ target_type: string; target_id: string }>(w.handle.db,
  sql`select "target_type", "target_id" from "activity_link" where "activity_id" = ${activityId} and not "is_deleted" order by "target_type"`));

describe('links', () => {
  it('links readable targets, adds the contact account once, ignores duplicates, defaults Source to Manual', async () => {
    const acct = await makeAccount(w);
    const contact = await makeContact(w, acct.Id as string);
    const deal = await makeDeal(w.owner, acct.Id as string);
    const a = await logActivity(w.owner, { type: 'Call', subject: uniq('Call'), links: [{ type: 'Contact', ref: contact.Id as string }, { type: 'Deal', ref: deal.Id as string }] });
    expect(a.Source).toBe('Manual');
    expect(a.OwnerId).toBe(w.owner.actor.userId);
    expect((await linksOf(a.Id as string)).map((l) => l.target_type)).toEqual(['Account', 'Contact', 'Deal']);
    expect(await linkActivity(w.owner, { activity: a.Id as string, links: [{ type: 'Account', id: acct.Id as string }, { type: 'Contact', id: contact.Id as string }] })).toBe(0);
    const other = await makeAccount(w);
    expect(await linkActivity(w.owner, { activity: a.Id as string, links: [{ type: 'Account', id: other.Id as string }, { type: 'Account', id: other.Id as string }] })).toBe(1);
    expect(await linksOf(a.Id as string)).toHaveLength(4);
  });

  it('resolves a target by name', async () => {
    const acct = await makeAccount(w, uniq('Named Co'));
    const a = await logActivity(w.owner, { type: 'Note', subject: uniq('Note'), links: [{ type: 'Account', ref: acct.Name as string }] });
    expect((await linksOf(a.Id as string))[0]!.target_id).toBe(acct.Id);
  });

  it('an unreadable target is NOT_FOUND; system skips the target check but not the write check', async () => {
    const ann = await seller('Ann');
    const bob = await seller('Bob');
    const bobsDeal = await makeDeal(bob, null);
    expect(await code(logActivity(ann, { type: 'Note', subject: uniq('Note'), links: [{ type: 'Deal', ref: bobsDeal.Id as string }] }))).toBe('NOT_FOUND');
    const mine = await logActivity(ann, { type: 'Note', subject: uniq('Note'), links: [] });
    expect(await code(linkActivity(ann, { activity: mine.Id as string, links: [{ type: 'Deal', id: bobsDeal.Id as string }] }))).toBe('NOT_FOUND');
    expect(await code(linkActivity(ann, { activity: mine.Id as string, links: [{ type: 'Deal', id: 'dea_missing' }] }))).toBe('NOT_FOUND');
    expect(await linkActivity(ann, { activity: mine.Id as string, links: [{ type: 'Deal', id: bobsDeal.Id as string }] }, { system: true })).toBe(1);
    // Another seller cannot link to someone else's activity, even as system.
    expect(await code(linkActivity(bob, { activity: mine.Id as string, links: [] }, { system: true }))).toBe('NOT_FOUND');
  });

  it("a failed log leaves nothing behind, and another seller's activity is hidden without viewAll", async () => {
    const cat = await seller('Cat');
    const dan = await seller('Dan');
    const dansDeal = await makeDeal(dan, null);
    const subject = uniq('Rolled back');
    expect(await code(logActivity(cat, { type: 'Note', subject, links: [{ type: 'Deal', ref: dansDeal.Id as string }] }))).toBe('NOT_FOUND');
    const { records } = await query(w.owner, 'Activity', { where: [{ field: 'Name', value: subject }] });
    expect(records).toHaveLength(0);

    const acct = await makeAccount(w);
    const a = await logActivity(cat, { type: 'Call', subject: uniq('Cat call'), links: [{ type: 'Account', ref: acct.Id as string }] });
    expect(await code(get(dan, 'Activity', a.Id as string))).toBe('NOT_FOUND');
    expect((await timeline(dan, { type: 'Account', id: acct.Id as string })).items).toHaveLength(0);
    expect((await timeline(cat, { type: 'Account', id: acct.Id as string })).items.map((i) => i.id)).toEqual([a.Id]);
    expect((await timeline(w.owner, { type: 'Account', id: acct.Id as string })).items.map((i) => i.id)).toEqual([a.Id]);
    expect(await code(timeline(dan, { type: 'Deal', id: (await makeDeal(cat, null)).Id as string }))).toBe('NOT_FOUND');
  });
});

describe('timeline', () => {
  it('an account feed gathers its own, its contacts and its visible deals; a deal feed adds stage history', async () => {
    const eve = await seller('Eve');
    const fay = await seller('Fay');
    const acct = await makeAccount(w);
    const contact = await makeContact(w, acct.Id as string);
    const evesDeal = await makeDeal(eve, acct.Id as string);
    const faysDeal = await makeDeal(fay, acct.Id as string);
    const onAcct = await logActivity(eve, { type: 'Note', subject: uniq('a'), startAt: '2026-11-01T10:00:00Z', links: [{ type: 'Account', ref: acct.Id as string }] });
    const onContact = await logActivity(eve, { type: 'Call', subject: uniq('c'), startAt: '2026-11-02T10:00:00Z', links: [{ type: 'Contact', ref: contact.Id as string }] });
    const onDeal = await logActivity(eve, { type: 'Meeting', subject: uniq('d'), startAt: '2026-11-03T10:00:00Z', links: [{ type: 'Deal', ref: evesDeal.Id as string }] });
    const hidden = await logActivity(fay, { type: 'Meeting', subject: uniq('f'), startAt: '2026-11-04T10:00:00Z', links: [{ type: 'Deal', ref: faysDeal.Id as string }] });
    const t = await timeline(eve, { type: 'Account', id: acct.Id as string });
    expect(t.items.map((i) => i.id)).toEqual([onDeal.Id, onContact.Id, onAcct.Id]);
    expect(t.items.every((i) => i.kind === 'activity')).toBe(true);
    expect(t.next).toBeNull();
    // The owner sees everything, once, even though the contact's activity also links to the account.
    const all = await timeline(w.owner, { type: 'Account', id: acct.Id as string });
    expect(all.items.map((i) => i.id)).toEqual([hidden.Id, onDeal.Id, onContact.Id, onAcct.Id]);
    // The contact feed is just its own.
    expect((await timeline(eve, { type: 'Contact', id: contact.Id as string })).items.map((i) => i.id)).toEqual([onContact.Id]);

    await append(w.owner, 'DealStageHistory', [{ DealId: evesDeal.Id, PipelineId: evesDeal.PipelineId, ToStageId: evesDeal.StageId, ChangedById: eve.actor.userId, ChangedAt: '2026-11-05T09:00:00Z', Amount: 500000 }]);
    const d = await timeline(eve, { type: 'Deal', id: evesDeal.Id as string });
    // The creation row (1.1 hook, at the world's date) plus the appended one, then the activity.
    expect(d.items.map((i) => i.kind)).toEqual(['stage', 'stage', 'activity']);
    expect(d.items[0]!.at).toBe('2026-11-12T15:00:00.000Z');
    expect(d.items[1]!.at).toBe('2026-11-05T09:00:00.000Z');
    expect(d.items[2]!.id).toBe(onDeal.Id);
    // Revenue stays hidden from someone without money.viewRevenue.
    expect('Amount' in d.items[0]!.record).toBe(false);
  });

  it('pages are stable: no gaps or repeats, including activities that share a time, and limit is capped', async () => {
    const acct = await makeAccount(w);
    const deal = await makeDeal(w.owner, acct.Id as string);
    for (let i = 0; i < 7; i++) {
      await logActivity(w.owner, { type: 'Note', subject: uniq('p'), startAt: i < 4 ? '2026-10-01T10:00:00Z' : `2026-10-0${i}T10:00:00Z`, links: [{ type: 'Deal', ref: deal.Id as string }] });
    }
    await append(w.owner, 'DealStageHistory', [
      { DealId: deal.Id, ToStageId: deal.StageId, ChangedAt: '2026-10-01T10:00:00Z' },
      { DealId: deal.Id, ToStageId: deal.StageId, ChangedAt: '2026-10-03T10:00:00Z' },
    ]);
    const full = await timeline(w.owner, { type: 'Deal', id: deal.Id as string, limit: 100 });
    expect(full.items).toHaveLength(10); // 7 activities, 2 appended stage rows, 1 creation row from the Deal hook
    const seen: string[] = [];
    let before: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const page = await timeline(w.owner, { type: 'Deal', id: deal.Id as string, limit: 2, before });
      seen.push(...page.items.map((i) => i.id));
      if (!page.next) break;
      before = page.next;
    }
    expect(seen).toEqual(full.items.map((i) => i.id));
    expect(new Set(seen).size).toBe(10);
    const times = full.items.map((i) => i.at);
    expect([...times].sort().reverse()).toEqual(times);
    const big = await timeline(w.owner, { type: 'Deal', id: deal.Id as string, limit: 5000 });
    expect(big.items).toHaveLength(10);
    expect(await code(timeline(w.owner, { type: 'Deal', id: deal.Id as string, before: 'not-a-cursor' }))).toBe('VALIDATION');
  });
});

describe('tasks', () => {
  it('completeTask sets CompletedAt and the outcome; leaving Completed clears it', async () => {
    const acct = await makeAccount(w);
    const task = await logActivity(w.owner, { type: 'Task', subject: uniq('Task'), dueDate: '2026-11-10', links: [{ type: 'Account', ref: acct.Id as string }] });
    expect(task.Status).toBe('Open');
    expect(task.CompletedAt).toBeNull();
    const done = await completeTask(w.owner, { activity: task.Id as string, outcome: 'Connected' });
    expect(done.Status).toBe('Completed');
    expect(done.Outcome).toBe('Connected');
    expect(done.CompletedAt).toBe('2026-11-12T15:00:00.000Z');
    const again = await completeTask(w.owner, { activity: task.Id as string });
    expect(again.CompletedAt).toBe('2026-11-12T15:00:00.000Z');
    const logged = await logActivity(w.owner, { type: 'Call', subject: uniq('Done call'), status: 'Completed', links: [] });
    expect(logged.CompletedAt).toBe('2026-11-12T15:00:00.000Z');
    const reopened = await update(w.owner, 'Activity', task.Id as string, { Status: 'Open' });
    expect(reopened.CompletedAt).toBeNull();
  });

  it('myTasks lists only my open tasks by due window', async () => {
    const gus = await seller('Gus');
    const mk = (subject: string, dueDate?: string) => logActivity(gus, { type: 'Task', subject, dueDate, links: [] });
    const overdue = await mk(uniq('overdue'), '2026-11-10');
    const today = await mk(uniq('today'), '2026-11-12');
    const soon = await mk(uniq('soon'), '2026-11-17');
    const later = await mk(uniq('later'), '2026-12-25');
    const none = await mk(uniq('nodate'));
    const finished = await mk(uniq('finished'), '2026-11-11');
    await completeTask(gus, { activity: finished.Id as string });
    await logActivity(w.owner, { type: 'Task', subject: uniq('not mine'), dueDate: '2026-11-11', links: [] });
    await logActivity(gus, { type: 'Call', subject: uniq('not a task'), links: [] });
    const ids = async (due?: 'overdue' | 'today' | 'week' | 'all') => (await myTasks(gus, { due })).map((r) => r.Id);
    expect(await ids('overdue')).toEqual([overdue.Id]);
    expect(await ids('today')).toEqual([today.Id]);
    expect(await ids('week')).toEqual([overdue.Id, today.Id, soon.Id]);
    expect(await ids('all')).toEqual([overdue.Id, today.Id, soon.Id, later.Id, none.Id]);
    expect(await ids()).toEqual(await ids('all'));
  });
});

describe('markPrivate', () => {
  it('blanks exactly Name, Snippet, Body, FromAddress and Participants; keeps links and dates; only the owner may', async () => {
    const hal = await seller('Hal');
    const ivy = await seller('Ivy');
    const acct = await makeAccount(w);
    const a = await logActivity(hal, { type: 'Email', subject: uniq('Secret pricing'), body: 'the body', startAt: '2026-11-03T10:00:00Z', outcome: 'Connected', links: [{ type: 'Account', ref: acct.Id as string }] });
    await w.handle.db.execute(sql`update "activity" set "snippet" = 'snip', "from_address" = 'x@y.test', "participants" = '["x@y.test"]'::jsonb, "direction" = 'Inbound' where "id" = ${a.Id}`);
    expect(await code(markPrivate(ivy, a.Id as string))).toBe('NOT_FOUND');
    expect(await code(markPrivate(w.owner, a.Id as string))).toBe('PERMISSION_DENIED'); // viewAll sees it, but it is not theirs
    const p = await markPrivate(hal, a.Id as string);
    expect(p).toMatchObject({ Name: 'Private', Snippet: null, Body: null, FromAddress: null, Participants: null });
    expect(p).toMatchObject({ Type: 'Email', Direction: 'Inbound', Outcome: 'Connected', StartAt: '2026-11-03T10:00:00.000Z', OwnerId: hal.actor.userId });
    expect(await linksOf(a.Id as string)).toHaveLength(1);
    expect((await markPrivate(hal, a.Id as string)).Name).toBe('Private'); // again is harmless
  });

  it("a mailbox activity's thread joins the connection's excluded threads, once", async () => {
    const jo = await seller('Jo');
    const mbx = await create(w.owner, 'MailboxConnection', { Name: 'Jo mailbox', UserId: jo.actor.userId, Provider: 'Google', EmailAddress: 'jo@example.test', ExcludedThreadIds: ['t-old'] }, { system: true });
    const a = await create(jo, 'Activity', { Name: 'Re: deal', Type: 'Email', Body: 'text', MailboxConnectionId: mbx.Id, ExternalId: 'm1', ExternalThreadId: 't-new' }, { system: true });
    await markPrivate(jo, a.Id as string);
    await markPrivate(jo, a.Id as string);
    const [r] = await rows<{ ids: string[] }>(w.handle.db, sql`select "excluded_thread_ids" as ids from "mailbox_connection" where "id" = ${mbx.Id}`);
    expect(r!.ids).toEqual(['t-old', 't-new']);
  });
});

describe('linkActivity system path (1.5F)', () => {
  it('links for a user without crm.manage on their own activity; the non-system path still refuses', async () => {
    const email = `${uniq('mbx').toLowerCase().replace(/[^a-z0-9]/g, '')}@example.test`;
    const u = await create(w.owner, 'User', { FirstName: 'Mbx', Email: email, UserType: 'Contractor' });
    for (const permission of ['crm.view', 'crm.connectMailbox']) await grantPermission(w.owner, { user: u.Id as string, permission });
    const ctx = await w.as(email);
    const acct = await makeAccount(w);
    const contact = await makeContact(w, acct.Id as string);
    const a = await create(w.owner, 'Activity', { Type: 'Email', Name: uniq('Synced'), Status: 'Completed', OwnerId: u.Id, Source: 'Mailbox' }, { system: true });
    const links = [{ type: 'Contact' as const, id: contact.Id as string }];
    expect(await code(linkActivity(ctx, { activity: a.Id as string, links }))).toBe('PERMISSION_DENIED');
    expect(await linkActivity(ctx, { activity: a.Id as string, links }, { system: true })).toBe(2); // the contact and its account
    expect((await linksOf(a.Id as string)).map((l) => l.target_type)).toEqual(['Account', 'Contact']);
    const [audit] = await rows<{ actor_user_id: string; record_name: string }>(w.handle.db,
      sql`select "actor_user_id", "record_name" from "audit_event" where "object_type" = 'ActivityLink' and "after"->>'ActivityId' = ${a.Id} limit 1`);
    expect(audit).toMatchObject({ actor_user_id: u.Id, record_name: `Contact:${contact.Id}` }); // the caller is the audit actor; no content
    expect(await code(linkActivity(ctx, { activity: 'act_missing', links }, { system: true }))).toBe('NOT_FOUND');
  });
});
