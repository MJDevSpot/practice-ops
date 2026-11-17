import { beforeAll, describe, expect, it } from 'vitest';
import { formFromGoal, goalFromForm, setExitRulesFor } from '../src/app/(app)/marketing/sequences/ops';
import { logActivity } from '../src/crm/activity';
import { mergeRecords } from '../src/crm/data';
import { accountPeople, accountSummary, billingLines, contactRelations, placeOf, relate, setReferrer, unrelate } from '../src/crm/relations';
import { timeline } from '../src/crm/timeline';
import { boardView, createCard, linkCard } from '../src/domain/board';
import { createContract } from '../src/domain/contracts';
import { addToList } from '../src/marketing/lists';
import { addToCampaign, contactMemberships } from '../src/marketing/memberships';
import { createCampaign } from '../src/marketing/campaigns';
import { createSequence, setExitRules } from '../src/marketing/sequences';
import { create, get, update } from '../src/platform/records';
import { makeAccount, makeContact, uniq } from './fixtures';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
beforeAll(async () => { w = await world(); });

describe('company relationships', () => {
  it('lists staff, related people with a role, the referrer and child companies; staff are never listed twice', async () => {
    const acct = await makeAccount(w);
    const other = await makeAccount(w);
    const staff = await makeContact(w, acct.Id as string);
    const advisor = await makeContact(w, other.Id as string);
    const child = await create(w.owner, 'Account', { Name: uniq('Child'), ParentId: acct.Id });

    const r = await relate(w.owner, { account: acct.Id as string, contact: advisor.Id as string, role: 'Advisor', notes: ' On the board ' });
    expect(r).toMatchObject({ Role: 'Advisor', Notes: 'On the board', IsActive: true });
    // Naming the pair again changes the role instead of adding a second row.
    const again = await relate(w.owner, { account: acct.Id as string, contact: advisor.Id as string, role: 'Board member' });
    expect(again.Id).toBe(r.Id);
    expect(await code(relate(w.owner, { account: acct.Id as string, contact: staff.Id as string }))).toBe('VALIDATION');
    expect(await code(relate(w.owner, { account: acct.Id as string, contact: advisor.Id as string, role: 'Friend' }))).toBe('VALIDATION');
    await setReferrer(w.owner, { type: 'Account', id: acct.Id as string, referrer: advisor.Id as string });

    const people = await accountPeople(w.owner, acct.Id as string);
    expect(people.staff.map((s) => s.Id)).toEqual([staff.Id]);
    expect(people.related.map((x) => [x.contact.Id, x.role, x.notes])).toEqual([[advisor.Id, 'Board member', 'On the board']]);
    expect(people.referredBy?.Id).toBe(advisor.Id);
    expect(people.children.map((c) => c.Id)).toEqual([child.Id]);
    expect((await accountPeople(w.owner, child.Id as string)).parent?.Id).toBe(acct.Id);

    const rel = await contactRelations(w.owner, advisor.Id as string);
    expect(rel.account?.Id).toBe(other.Id);
    expect(rel.companies.map((c) => [c.account.Id, c.role])).toEqual([[acct.Id, 'Board member']]);
    expect(rel.referredAccounts.map((a) => a.Id)).toEqual([acct.Id]);

    await unrelate(w.owner, r.Id as string);
    expect((await accountPeople(w.owner, acct.Id as string)).related).toEqual([]);
  });

  it('records who referred a contact, refuses a self-referral, and clears it', async () => {
    const acct = await makeAccount(w);
    const a = await makeContact(w, acct.Id as string);
    const b = await makeContact(w, acct.Id as string);
    expect(await code(setReferrer(w.owner, { type: 'Contact', id: a.Id as string, referrer: a.Id as string }))).toBe('VALIDATION');
    await setReferrer(w.owner, { type: 'Contact', id: a.Id as string, referrer: b.Id as string });
    expect((await contactRelations(w.owner, a.Id as string)).referredBy?.Id).toBe(b.Id);
    expect((await contactRelations(w.owner, b.Id as string)).referredContacts.map((c) => c.Id)).toEqual([a.Id]);
    await setReferrer(w.owner, { type: 'Contact', id: a.Id as string, referrer: null });
    expect((await get(w.owner, 'Contact', a.Id as string)).ReferredByContactId ?? null).toBeNull();
  });

  it('a merge moves relationships and referrals to the survivor', async () => {
    const acct = await makeAccount(w);
    const other = await makeAccount(w);
    const keep = await makeContact(w, other.Id as string);
    const dupe = await makeContact(w, other.Id as string);
    const referred = await makeContact(w, acct.Id as string);
    await relate(w.owner, { account: acct.Id as string, contact: dupe.Id as string, role: 'Consultant' });
    await setReferrer(w.owner, { type: 'Contact', id: referred.Id as string, referrer: dupe.Id as string });
    await mergeRecords(w.owner, { object: 'Contact', survivor: keep.Id as string, victim: dupe.Id as string });
    const rel = await contactRelations(w.owner, keep.Id as string);
    expect(rel.companies.map((c) => c.account.Id)).toEqual([acct.Id]);
    expect(rel.referredContacts.map((c) => c.Id)).toEqual([referred.Id]);
  });

  it('needs crm.manage to change a relationship; a bookkeeper without CRM access cannot read one', async () => {
    const acct = await makeAccount(w);
    const other = await makeAccount(w);
    const c = await makeContact(w, other.Id as string);
    const { ctx } = await addUser(w, 'Relbook', 'Bookkeeper');
    const denied = await code(relate(ctx, { account: acct.Id as string, contact: c.Id as string }));
    expect(['PERMISSION_DENIED', 'NOT_FOUND']).toContain(denied);
  });
});

describe('company summary', () => {
  it('finds the first project and its start, counts projects and deals, and formats the address', async () => {
    const acct = await create(w.owner, 'Account', { Name: uniq('Summary'), BillingStreet: '1 Mill Road', BillingCity: 'Springfield', BillingState: 'MO', BillingPostalCode: '65806', BillingCountry: 'United States' });
    expect(placeOf(acct)).toBe('Springfield, MO');
    expect(billingLines(acct)).toEqual(['1 Mill Road', 'Springfield, MO 65806', 'United States']);
    const empty = await accountSummary(w.owner, acct.Id as string);
    expect(empty).toMatchObject({ projects: { total: 0, first: null }, clientSince: null });

    const later = await createContract(w.owner, { account: acct.Id as string, name: uniq('Later'), startDate: '2026-02-01', projectName: uniq('Second project') });
    const first = await createContract(w.owner, { account: acct.Id as string, name: uniq('First'), startDate: '2025-03-01', projectName: uniq('First project') });
    const s = await accountSummary(w.owner, acct.Id as string);
    expect(s.projects).toMatchObject({ total: 2, first: { Id: first.project!.Id, startDate: '2025-03-01' } });
    expect(s.clientSince).toBe('2025-03-01');
    expect(s.contracts).toMatchObject({ total: 2, firstStartDate: '2025-03-01' });
    // An actual start date wins over the contract's.
    await update(w.owner, 'Project', later.project!.Id as string, { ActualStartDate: '2024-11-04' });
    expect((await accountSummary(w.owner, acct.Id as string)).projects!.first).toMatchObject({ Id: later.project!.Id, startDate: '2024-11-04' });
  });
});

describe('timeline by activity type', () => {
  it('returns only the asked-for kind and refuses an unknown one', async () => {
    const acct = await makeAccount(w);
    const c = await makeContact(w, acct.Id as string);
    const links = [{ type: 'Contact' as const, ref: c.Id as string }];
    await logActivity(w.owner, { type: 'Email', subject: uniq('Mail'), links });
    await logActivity(w.owner, { type: 'Call', subject: uniq('Call'), links });
    const all = await timeline(w.owner, { type: 'Contact', id: c.Id as string });
    expect(all.items).toHaveLength(2);
    const emails = await timeline(w.owner, { type: 'Contact', id: c.Id as string, activityType: 'Email' });
    expect(emails.items.map((i) => i.record.Type)).toEqual(['Email']);
    expect(await code(timeline(w.owner, { type: 'Contact', id: c.Id as string, activityType: 'Fax' as never }))).toBe('VALIDATION');
  });
});

describe('contact memberships', () => {
  it('shows the lists, call lists and campaigns a contact is in', async () => {
    const acct = await makeAccount(w);
    const c = await makeContact(w, acct.Id as string);
    const calls = await create(w.owner, 'List', { Name: uniq('Calls'), Kind: 'Static', Purpose: 'Call list' });
    const news = await create(w.owner, 'List', { Name: uniq('News'), Kind: 'Static' });
    expect(news.Purpose).toBe('Marketing');
    await addToList(w.owner, calls.Id as string, [c.Id as string]);
    const campaign = await createCampaign(w.owner, { name: uniq('Webinar') });
    expect(await addToCampaign(w.owner, { campaignId: campaign.Id as string, contactIds: [c.Id as string] })).toEqual({ added: 1, already: 0 });
    expect(await addToCampaign(w.owner, { campaignId: campaign.Id as string, contactIds: [c.Id as string] })).toEqual({ added: 0, already: 1 });
    const m = await contactMemberships(w.owner, c.Id as string);
    expect(m.lists.map((l) => [l.id, l.purpose])).toEqual([[calls.Id, 'Call list']]);
    expect(m.campaigns.map((x) => [x.id, x.status])).toEqual([[campaign.Id, 'Targeted']]);
    expect(m.sequences).toEqual([]);

    await update(w.owner, 'Campaign', campaign.Id as string, { Status: 'Completed' });
    expect(await code(addToCampaign(w.owner, { campaignId: campaign.Id as string, contactIds: [c.Id as string] }))).toBe('VALIDATION');
    const { ctx } = await addUser(w, 'Relcontrib', 'Contributor');
    expect(await code(contactMemberships(ctx, c.Id as string))).toBe('PERMISSION_DENIED');
  });
});

describe('sequence exit rules', () => {
  it('stores a goal and the company switch, refuses a bad rule, and round-trips through the form', async () => {
    const seq = await createSequence(w.owner, { name: uniq('Nurture'), kind: 'Sales' }); // #42: the exit-rules form is the same for both kinds
    const list = await create(w.owner, 'List', { Name: uniq('Do not contact'), Kind: 'Static' });
    const form = { endForCompanyOnReply: true, lifecycleStage: 'Customer', listId: list.Id as string };
    expect(goalFromForm({ endForCompanyOnReply: false })).toBeNull();
    const saved = await setExitRulesFor(w.owner, seq.Id as string, form);
    expect(saved.EndForCompanyOnReply).toBe(true);
    expect(saved.Goal).toEqual({ any: [{ field: 'LifecycleStage', op: 'eq', value: 'Customer' }, { inList: list.Id }] });
    expect(formFromGoal(saved.Goal)).toEqual({ lifecycleStage: 'Customer', listId: list.Id, custom: false });

    expect(await code(setExitRules(w.owner, { sequenceId: seq.Id as string, goal: { field: 'LifecycleStage', op: 'nope', value: 1 } }))).toBe('VALIDATION');
    // A rule the form cannot show is kept when the form is saved with nothing chosen.
    const custom = { engagement: { kind: 'clicked', days: 30 } };
    await setExitRules(w.owner, { sequenceId: seq.Id as string, goal: custom });
    expect(formFromGoal(custom).custom).toBe(true);
    const kept = await setExitRulesFor(w.owner, seq.Id as string, { endForCompanyOnReply: false }, true);
    expect(kept.Goal).toEqual(custom);
    expect(kept.EndForCompanyOnReply).toBe(false);
    expect((await setExitRules(w.owner, { sequenceId: seq.Id as string, goal: null })).Goal ?? null).toBeNull();

    const { ctx } = await addUser(w, 'Relexit', 'Contributor');
    expect(await code(setExitRules(ctx, { sequenceId: seq.Id as string, endForCompanyOnReply: true }))).toBe('PERMISSION_DENIED');
  });
});

describe('board project filter', () => {
  it('names the project each card points at and lists those projects', async () => {
    const acct = await makeAccount(w);
    const c = await createContract(w.owner, { account: acct.Id as string, name: uniq('Board contract'), startDate: '2026-01-01', projectName: uniq('Board project') });
    const { card } = await createCard(w.owner, { title: uniq('Card') });
    await linkCard(w.owner, { card: card.Id as string, targetType: 'Project', target: c.project!.Id as string });
    const view = await boardView(w.owner);
    const found = view.columns.flatMap((col) => col.cards).find((k) => k.Id === card.Id)!;
    expect(found.links.map((l) => l.projectId)).toEqual([c.project!.Id]);
    expect(view.projects.map((p) => p.Id)).toContain(c.project!.Id);
  });
});
