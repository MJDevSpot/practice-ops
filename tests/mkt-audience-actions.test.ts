/** Package 2.13a: the audience, segment and campaign screen operations (the code behind the server actions). */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { createCampaignDollars } from '../src/app/(app)/marketing/campaigns/ops';
import { addContactsFor, createList, importConfirm, importDryRun, listMembersFor, previewRules, removeContactsFor, saveSegment, searchContactsFor } from '../src/app/(app)/marketing/audiences/ops';
import { fromRule, ownsError } from '../src/app/(app)/marketing/audiences/segments/rule-logic';
import { rows } from '../src/db/client';
import type { Ctx } from '../src/platform/context';
import { create, get } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let plain: Ctx;
let n = 0;
const tag = () => `T${++n}${Math.random().toString(36).slice(2, 7)}`;
const count = async (table: string) => Number((await rows<{ n: number }>(w.handle.db, sql.raw(`select count(*)::int as n from "${table}"`)))[0]!.n);

beforeAll(async () => {
  w = await world();
  plain = (await addUser(w, 'Cora', 'Contributor')).ctx;
});

describe('CSV import screens', () => {
  it('a dry run writes nothing and reports what would happen; confirm imports', async () => {
    const list = await createList(w.owner, { name: `Import ${tag()}` });
    const a = `${tag()}@import.test`;
    const b = `${tag()}@import.test`;
    const csv = `Email,FirstName,LastName\n${a},Ann,Able\n${b},Bo,Baker\n${a},Ann,Again\n`;
    const contactsBefore = await count('contact');
    const membersBefore = await count('list_member');
    const consentBefore = await count('consent_event');

    const dry = await importDryRun(w.owner, { listId: list.Id as string, csv });
    expect(dry.created).toBe(2);
    expect(dry.duplicates).toBe(1);
    expect(await count('contact')).toBe(contactsBefore);
    expect(await count('list_member')).toBe(membersBefore);
    expect(await count('consent_event')).toBe(consentBefore);

    const done = await importConfirm(w.owner, { listId: list.Id as string, csv, consentWording: 'I agree to receive Example Co news.' });
    expect(done.created).toBe(2);
    expect(await count('contact')).toBe(contactsBefore + 2);
    expect((await get(w.owner, 'List', list.Id as string)).MemberCount).toBe(2);
  });

  it('confirm without marketing.import is denied, and so is a confirm with no consent wording', async () => {
    const list = await createList(w.owner, { name: `Denied ${tag()}` });
    const csv = `Email\n${tag()}@denied.test\n`;
    const before = await count('contact');
    expect(await code(importConfirm(plain, { listId: list.Id as string, csv, consentWording: 'ok' }))).toBe('PERMISSION_DENIED');
    expect(await code(importConfirm(w.owner, { listId: list.Id as string, csv, consentWording: '  ' }))).toBe('VALIDATION');
    expect(await count('contact')).toBe(before);
  });
});

describe('segment screens', () => {
  it('saving an invalid rule tree names the node that is wrong', async () => {
    const rules = { all: [{ field: 'LastName', op: 'eq', value: 'x' }, { any: [{ field: 'Email', op: 'bogus', value: 1 }] }] };
    const err = await saveSegment(w.owner, { name: `Bad ${tag()}`, rules }).then(() => null, (e) => e);
    expect(err.code).toBe('VALIDATION');
    expect(err.details.path).toBe('all[1].any[0].op');
  });

  it('preview returns a count and a sample, and a valid tree saves', async () => {
    const last = tag();
    await create(w.owner, 'Contact', { LastName: last, Email: `${last}@seg.test` });
    const rules = { field: 'LastName', op: 'eq', value: last };
    const p = await previewRules(w.owner, rules);
    expect(p.count).toBe(1);
    expect(p.sample).toHaveLength(1);
    const seg = await saveSegment(w.owner, { name: `Good ${tag()}`, rules });
    expect((await get(w.owner, 'Segment', seg.Id as string)).Rules).toEqual(rules);
  });
});

describe('campaign screens', () => {
  it('stores the budget in cents', async () => {
    const c = await createCampaignDollars(w.owner, { name: `Camp ${tag()}`, goal: 'Reach new buyers', budgetDollars: '1234.56', startDate: '2026-12-01', endDate: '2026-12-31' });
    expect((await get(w.owner, 'Campaign', c.Id as string)).Budget).toBe(123456);
    expect(await code(createCampaignDollars(w.owner, { name: `Camp ${tag()}`, budgetDollars: 'lots' }))).toBe('VALIDATION');
  });
});

describe('list members', () => {
  it('adds by search, pages the members, and removes', async () => {
    const list = await createList(w.owner, { name: `Members ${tag()}` });
    const last = tag();
    const c = await create(w.owner, 'Contact', { LastName: last, Email: `${last}@member.test` });
    const found = await searchContactsFor(w.owner, last);
    expect(found.map((f) => f.id)).toEqual([c.Id]);
    expect((await addContactsFor(w.owner, list.Id as string, [c.Id as string])).added).toBe(1);
    const page = await listMembersFor(w.owner, list.Id as string, 1);
    expect(page.rows.map((r) => r.Email)).toEqual([`${last}@member.test`.toLowerCase()]);
    expect((await removeContactsFor(w.owner, list.Id as string, [c.Id as string])).removed).toBe(1);
    expect((await listMembersFor(w.owner, list.Id as string, 1)).rows).toHaveLength(0);
  });
});

describe('rule builder logic', () => {
  it('places a server path error on the node it names, not its parents', () => {
    const tree = fromRule({ all: [{ field: 'LastName', op: 'eq', value: 'x' }, { any: [{ field: 'Email', op: 'bogus', value: 1 }] }] });
    if (tree.k !== 'all' || tree.items[1]!.k !== 'any') throw new Error('shape');
    const any = tree.items[1]!;
    const leaf = any.items[0]!;
    const path = 'all[1].any[0].op';
    expect(ownsError(leaf, 'all[1].any[0]', path)).toBe(true);
    expect(ownsError(any, 'all[1]', path)).toBe(false);
    expect(ownsError(tree, '', path)).toBe(false);
    expect(ownsError(tree, '', 'all')).toBe(true);
  });
});
