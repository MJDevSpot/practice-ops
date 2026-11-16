/** Package 2.4: segment rule tree, SQL compiler, lists, CSV list import, snapshot to static list. */
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { addToList, importListCsv, removeFromList, snapshotSegment } from '../src/marketing/lists';
import { audienceContactIds, compileSegment, previewSegment, refreshDueSegments, refreshSegment, validateRules } from '../src/marketing/segments';
import type { SegmentRule } from '../src/marketing/types';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { OBJECTS } from '../src/platform/objects';
import { create, get, query, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const sync = (fn: () => unknown) => { try { fn(); return 'OK'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };
const syncErr = (fn: () => unknown) => { try { fn(); } catch (e) { return e as { code?: string; details?: Record<string, unknown> }; } throw new Error('expected a throw'); };

let w: World;
let mkt: Ctx;
let viewer: Ctx;
let plain: Ctx;
let n = 0;
const tag = () => `T${++n}-${Math.random().toString(36).slice(2, 8)}`;

beforeAll(async () => {
  w = await world();
  mkt = (await addUser(w, 'Marta', 'Marketing')).ctx;
  viewer = (await addUser(w, 'Sam', 'Sales')).ctx;
  plain = (await addUser(w, 'Cora', 'Contributor')).ctx;
});

async function contact(input: Row): Promise<Row> {
  return create(w.owner, 'Contact', { LastName: 'Person', ...input });
}
async function ids(ctx: Ctx, rules: SegmentRule): Promise<string[]> {
  return (await rows<{ id: string }>(ctx.db, compileSegment(ctx, rules))).map((r) => r.id).sort();
}
async function members(table: 'list_member' | 'segment_member', key: string, id: string): Promise<string[]> {
  const live = table === 'list_member' ? sql`"removed_at" is null` : sql`"exited_at" is null`;
  const col = sql.raw(`"${key}"`);
  return (await rows<{ contact_id: string }>(w.owner.db, sql`select "contact_id" from ${sql.raw(`"${table}"`)} where ${col} = ${id} and ${live}`))
    .map((r) => r.contact_id).sort();
}

describe('rule validation', () => {
  it('names the path of the bad node', () => {
    const e = syncErr(() => validateRules({ all: [{ field: 'Email', op: 'eq', value: 'a@x.test' }, { any: [{ field: 'Title', op: 'bogus', value: 1 }] }] }));
    expect(e.code).toBe('VALIDATION');
    expect(e.details?.path).toBe('all[1].any[0].op');
    expect(syncErr(() => validateRules({ not: { engagement: { kind: 'opened', days: -1 } } })).details?.path).toBe('not.engagement.days');
    expect(syncErr(() => validateRules({ all: [] })).details?.path).toBe('all');
    expect(syncErr(() => validateRules({ field: 'Email', op: 'eq', value: 'x', inList: 'lst_1' })).code).toBe('VALIDATION');
    expect(syncErr(() => validateRules('nope')).details?.path).toBe('');
    expect(syncErr(() => validateRules({ field: 'email; drop', op: 'eq', value: 1 })).details?.path).toBe('field');
  });

  it('limits depth to 6 and size to 50 nodes', () => {
    let deep: SegmentRule = { field: 'Email', op: 'notNull' };
    for (let i = 0; i < 5; i++) deep = { not: deep };
    expect(sync(() => validateRules(deep))).toBe('OK');
    expect(sync(() => validateRules({ not: deep }))).toBe('VALIDATION');
    const many = { any: Array.from({ length: 50 }, () => ({ field: 'Email', op: 'notNull' })) };
    expect(sync(() => validateRules(many))).toBe('VALIDATION');
    expect(sync(() => validateRules({ any: many.any.slice(0, 49) }))).toBe('OK');
  });

  it('refuses a segment saved with bad rules, whichever door', async () => {
    expect(await code(create(mkt, 'Segment', { Name: `Bad ${tag()}`, Rules: { any: [{ field: 'Title' }] } }))).toBe('VALIDATION');
    const ok = await create(mkt, 'Segment', { Name: `Good ${tag()}`, Rules: { field: 'Email', op: 'notNull' } });
    expect(await code(update(mkt, 'Segment', ok.Id, { Rules: { inList: 42 } }))).toBe('VALIDATION');
  });
});

describe('compiler', () => {
  it('keeps an injection string as a bound value', async () => {
    const evil = `x'); drop table "contact"; --`;
    const c = await contact({ Title: evil });
    const q = new PgDialect().sqlToQuery(compileSegment(w.owner, { field: 'Title', op: 'eq', value: evil }));
    expect(q.sql).not.toContain('drop table');
    expect(q.params).toContain(evil);
    expect(await ids(w.owner, { field: 'Title', op: 'eq', value: evil })).toEqual([c.Id]);
    expect(await ids(w.owner, { field: 'Title', op: 'contains', value: `%'; --` })).toEqual([]);
    expect((await rows(w.owner.db, sql`select count(*)::int as n from "contact"`))[0]!.n).toBeGreaterThan(0);
  });

  it('refuses a field the caller cannot see, and unknown fields', async () => {
    const fd = OBJECTS.Contact!.fields.Title!;
    const before = fd.readPerm;
    fd.readPerm = 'money.viewRevenue';
    try {
      const rule: SegmentRule = { field: 'Title', op: 'eq', value: 'CEO' };
      expect(sync(() => compileSegment(mkt, rule))).toBe('VALIDATION');
      expect(sync(() => compileSegment(mkt, { not: { all: [{ field: 'Email', op: 'notNull' }, rule] } }))).toBe('VALIDATION');
      expect(await code(previewSegment(mkt, { rules: rule }))).toBe('VALIDATION');
      expect(sync(() => compileSegment(w.owner, rule))).toBe('OK');
    } finally {
      fd.readPerm = before;
    }
    expect(sync(() => compileSegment(mkt, { field: 'Nope', op: 'eq', value: 1 }))).toBe('VALIDATION');
    expect(sync(() => compileSegment(mkt, { field: 'Account.Nope', op: 'eq', value: 1 }))).toBe('VALIDATION');
    expect(await code(previewSegment(mkt, { rules: { field: 'Custom.Missing', op: 'eq', value: 1 } }))).toBe('VALIDATION');
    expect(await code(previewSegment(plain, { rules: { field: 'Email', op: 'notNull' } }))).toBe('PERMISSION_DENIED');
  });

  it('filters on contact, account and custom fields with all, any and not', async () => {
    const t = tag();
    await create(w.owner, 'CustomField', { Name: `Score${n}`, ObjectName: 'Contact', ApiName: `Score${n}`, Label: 'Score', Kind: 'Integer' });
    const api = `Score${n}`;
    const acc = await create(w.owner, 'Account', { Name: `Acme ${t}`, BillingCity: 'Austin' });
    const a = await contact({ Title: t, AccountId: acc.Id, Custom: { [api]: 10 } });
    const b = await contact({ Title: t, Custom: { [api]: 3 } });
    const c = await contact({ Title: t, LifecycleStage: 'Customer' });
    expect(await ids(w.owner, { all: [{ field: 'Title', op: 'eq', value: t }, { field: 'Account.BillingCity', op: 'eq', value: 'Austin' }] })).toEqual([a.Id]);
    expect(await ids(w.owner, { all: [{ field: 'Title', op: 'eq', value: t }, { not: { field: 'Account.BillingCity', op: 'eq', value: 'Austin' } }] }))
      .toEqual([b.Id, c.Id].sort());
    expect(await ids(w.owner, { all: [{ field: 'Title', op: 'eq', value: t }, { field: `Custom.${api}`, op: 'gte', value: 5 }] })).toEqual([a.Id]);
    expect(await ids(w.owner, { all: [{ field: 'Title', op: 'eq', value: t },
      { any: [{ field: 'LifecycleStage', op: 'in', value: ['Customer'] }, { field: `Custom.${api}`, op: 'lt', value: 5 }] }] })).toEqual([b.Id, c.Id].sort());
    const p = await previewSegment(mkt, { rules: { all: [{ field: 'Title', op: 'eq', value: t }, { field: `Custom.${api}`, op: 'gt', value: 1 }] }, sample: 1 });
    expect(p.count).toBe(2);
    expect(p.sample).toHaveLength(1);
    expect(await code(previewSegment(mkt, { rules: { all: [{ field: `Custom.${api}`, op: 'gt', value: 'many' }] } }))).toBe('VALIDATION');
  });

  it('applies engagement rules from sends and human events', async () => {
    const t = tag();
    const [a, b, c, d] = await Promise.all([1, 2, 3, 4].map(() => contact({ Title: t })));
    const now = w.owner.now.getTime();
    const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
    const send = (con: Row, days: number, emailId: string) => ({
      ContactId: con.Id, ToAddress: 'p@x.test', Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent', SentAt: ago(days),
      EmailId: emailId, DedupeKey: `${t}-${con.Id}-${days}`,
    });
    const [sa, sb, sc] = await ledger.append(w.owner, 'Send', [send(a!, 3, 'eml_one'), send(b!, 40, 'eml_one'), send(c!, 2, 'eml_two')]);
    const ev = (sendId: string, con: Row, type: string, days: number, extra: Row = {}) => ({
      SendId: sendId, ContactId: con.Id, Type: type, Source: 'Own', ProviderEventId: `${t}-${sendId}-${type}-${days}`, OccurredAt: ago(days), ...extra,
    });
    await ledger.append(w.owner, 'MessageEvent', [
      ev(sa!, a!, 'Opened', 2), ev(sa!, a!, 'Clicked', 2),
      ev(sb!, b!, 'Opened', 39),
      ev(sc!, c!, 'Opened', 1, { IsMachineOpen: true }), ev(sc!, c!, 'Clicked', 1, { IsBot: true }),
    ]);
    const within = (r: SegmentRule) => ids(w.owner, { all: [{ field: 'Title', op: 'eq', value: t }, r] });
    expect(await within({ engagement: { kind: 'opened', days: 30 } })).toEqual([a!.Id]);
    expect(await within({ engagement: { kind: 'clicked', days: 30 } })).toEqual([a!.Id]);
    expect(await within({ engagement: { kind: 'opened', days: 60 } })).toEqual([a!.Id, b!.Id].sort());
    expect(await within({ engagement: { kind: 'sent', days: 30 } })).toEqual([a!.Id, c!.Id].sort());
    expect(await within({ engagement: { kind: 'sent', days: 30, emailId: 'eml_two' } })).toEqual([c!.Id]);
    expect(await within({ engagement: { kind: 'opened', days: 30, emailId: 'eml_two' } })).toEqual([]);
    expect(await within({ engagement: { kind: 'none', days: 30 } })).toEqual([b!.Id, c!.Id, d!.Id].sort());
    expect(await within({ engagement: { kind: 'none', days: 60 } })).toEqual([c!.Id, d!.Id].sort());
  });
});

describe('segment membership', () => {
  it('enters and exits members on refresh and keeps the counts', async () => {
    const t = tag();
    const a = await contact({ Title: t });
    const b = await contact({ Title: t });
    const seg = await create(mkt, 'Segment', { Name: `Seg ${t}`, Rules: { field: 'Title', op: 'eq', value: t } });
    expect(await refreshSegment(mkt, seg.Id)).toEqual({ entered: 2, exited: 0, total: 2 });
    expect(await refreshSegment(mkt, seg.Id)).toEqual({ entered: 0, exited: 0, total: 2 });
    await update(w.owner, 'Contact', b.Id, { Title: `${t}-moved` });
    expect(await refreshSegment(mkt, seg.Id)).toEqual({ entered: 0, exited: 1, total: 1 });
    expect(await members('segment_member', 'segment_id', seg.Id)).toEqual([a.Id]);
    await update(w.owner, 'Contact', b.Id, { Title: t });
    const later = new Date(w.owner.now.getTime() + 60_000);
    expect(await refreshSegment(mkt, seg.Id, later)).toEqual({ entered: 1, exited: 0, total: 2 });
    const stored = await get(mkt, 'Segment', seg.Id);
    expect(stored.MemberCount).toBe(2);
    expect(stored.LastRefreshedAt).toBe(later.toISOString());
    const history = await rows(w.owner.db, sql`select count(*)::int as n from "segment_member" where "segment_id" = ${seg.Id} and "contact_id" = ${b.Id}`);
    expect(history[0]!.n).toBe(2);
    await w.owner.db.execute(sql`update "contact" set "is_deleted" = true where "id" = ${a.Id}`);
    expect(await audienceContactIds(mkt, { segmentId: seg.Id })).toEqual([b.Id]);
    expect(await code(refreshSegment(viewer, seg.Id))).toBe('PERMISSION_DENIED');
  });

  it('refreshes only segments that are due', async () => {
    const t = tag();
    await contact({ Title: t });
    const seg = await create(mkt, 'Segment', { Name: `Due ${t}`, Rules: { field: 'Title', op: 'eq', value: t }, RefreshMinutes: 30 });
    const first = await refreshDueSegments(w.owner, w.owner.now);
    expect(first).toContain(seg.Id);
    expect(await refreshDueSegments(w.owner, new Date(w.owner.now.getTime() + 10 * 60_000))).not.toContain(seg.Id);
    expect(await refreshDueSegments(w.owner, new Date(w.owner.now.getTime() + 31 * 60_000))).toContain(seg.Id);
  });

  it('uses list membership and excludes lists in the audience', async () => {
    const t = tag();
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => contact({ Title: t })));
    const list = await create(mkt, 'List', { Name: `In ${t}`, Kind: 'Static' });
    const excl = await create(mkt, 'List', { Name: `Out ${t}`, Kind: 'Static' });
    await addToList(mkt, list.Id, [a!.Id, b!.Id]);
    await addToList(mkt, excl.Id, [b!.Id]);
    expect(await ids(w.owner, { all: [{ field: 'Title', op: 'eq', value: t }, { inList: list.Id }] })).toEqual([a!.Id, b!.Id].sort());
    expect(await ids(w.owner, { all: [{ field: 'Title', op: 'eq', value: t }, { not: { inList: list.Id } }] })).toEqual([c!.Id]);
    expect(await audienceContactIds(mkt, { listId: list.Id, excludeListIds: [excl.Id] })).toEqual([a!.Id]);
    expect(await code(audienceContactIds(mkt, {}))).toBe('VALIDATION');
    expect(await code(audienceContactIds(mkt, { listId: 'lst_missing' }))).toBe('NOT_FOUND');
  });

  it('freezes members into a snapshot list', async () => {
    const t = tag();
    const a = await contact({ Title: t });
    const b = await contact({ Title: t });
    const seg = await create(mkt, 'Segment', { Name: `Snap ${t}`, Rules: { field: 'Title', op: 'eq', value: t } });
    const snap = await snapshotSegment(mkt, { segmentId: seg.Id, name: `Snapshot ${t}` });
    expect(snap.Kind).toBe('Snapshot');
    expect(snap.SourceSegmentId).toBe(seg.Id);
    expect(snap.MemberCount).toBe(2);
    expect(await members('list_member', 'list_id', snap.Id)).toEqual([a.Id, b.Id].sort());
    await update(w.owner, 'Contact', a.Id, { Title: `${t}-gone` });
    await contact({ Title: t });
    await refreshSegment(mkt, seg.Id);
    expect(await members('list_member', 'list_id', snap.Id)).toEqual([a.Id, b.Id].sort());
    expect(await code(addToList(mkt, snap.Id, [a.Id]))).toBe('VALIDATION');
  });
});

describe('static lists', () => {
  it('adds, re-adds and removes members with counts', async () => {
    const t = tag();
    const [a, b] = await Promise.all([1, 2].map(() => contact({ Title: t })));
    const list = await create(mkt, 'List', { Name: `List ${t}`, Kind: 'Static' });
    expect(await addToList(mkt, list.Id, [a!.Id, b!.Id, a!.Id])).toEqual({ added: 2, already: 0 });
    expect(await addToList(mkt, list.Id, [a!.Id])).toEqual({ added: 0, already: 1 });
    expect(await removeFromList(mkt, list.Id, [a!.Id])).toEqual({ removed: 1 });
    expect(await removeFromList(mkt, list.Id, [a!.Id])).toEqual({ removed: 0 });
    expect((await get(mkt, 'List', list.Id)).MemberCount).toBe(1);
    expect(await addToList(mkt, list.Id, [a!.Id], 'Agent')).toEqual({ added: 1, already: 0 });
    const rowsA = await rows(w.owner.db, sql`select "removed_at", "source" from "list_member" where "list_id" = ${list.Id} and "contact_id" = ${a!.Id}`);
    expect(rowsA).toHaveLength(1);
    expect(rowsA[0]!.removed_at).toBeNull();
    expect((await get(mkt, 'List', list.Id)).MemberCount).toBe(2);
    expect(await code(addToList(viewer, list.Id, [a!.Id]))).toBe('PERMISSION_DENIED');
    expect(await code(addToList(mkt, list.Id, ['con_missing']))).toBe('VALIDATION');
  });
});

describe('CSV list import', () => {
  it('dedupes against existing contacts, records Import consent, and dry-runs without changes', async () => {
    const t = tag().toLowerCase();
    const existing = await contact({ FirstName: 'Ex', LastName: 'Isting', Email: `Existing.${t}@x.test` });
    const acc = await create(w.owner, 'Account', { Name: `Globex ${t}` });
    const list = await create(mkt, 'List', { Name: `Import ${t}`, Kind: 'Static' });
    const csv = [
      'email,First Name,Last_Name,Company',
      `EXISTING.${t}@X.test,,,`,
      `new1.${t}@x.test,Nia,One,Globex ${t}`,
      `New1.${t}@x.test,Nia,Again,`,
      'not-an-email,Bad,Row,',
      '',
      `new2.${t}@x.test,,,`,
    ].join('\r\n');
    const expected = { matched: 1, created: 2, duplicates: 1, optedOut: 0, errors: [{ row: 5, message: expect.any(String) }], skipped: [] };
    const count = async () => (await rows(w.owner.db, sql`select count(*)::int as n from "contact" where lower("email") like ${`%.${t}@x.test`}`))[0]!.n;
    const consent = () => rows(w.owner.db, sql`select * from "consent_event" where "email_address" like ${`%.${t}@x.test`}`);

    expect(await importListCsv(mkt, { listId: list.Id, csv, dryRun: true })).toEqual(expected);
    expect(await count()).toBe(1);
    expect(await consent()).toHaveLength(0);
    expect(await members('list_member', 'list_id', list.Id)).toEqual([]);

    expect(await code(importListCsv(mkt, { listId: list.Id, csv }))).toBe('VALIDATION');
    expect(await importListCsv(mkt, { listId: list.Id, csv, consentWording: 'Opted in at the Nov webinar.' })).toEqual(expected);
    expect(await count()).toBe(3);
    const ev = await consent();
    expect(ev).toHaveLength(3);
    for (const e of ev) {
      expect(e).toMatchObject({ source: 'Import', action: 'OptIn', wording: 'Opted in at the Nov webinar.', actor_id: mkt.actor.userId });
      expect(e.email_address).toBe(String(e.email_address).toLowerCase());
    }
    expect(ev.find((e) => e.email_address === `existing.${t}@x.test`)!.contact_id).toBe(existing.Id);
    const created = (await query(w.owner, 'Contact', { where: [{ field: 'Email', op: 'eq', value: `new1.${t}@x.test` }] })).records;
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ FirstName: 'Nia', LastName: 'One', AccountId: acc.Id });
    expect(await members('list_member', 'list_id', list.Id)).toHaveLength(3);
    expect((await get(mkt, 'List', list.Id)).MemberCount).toBe(3);

    // Running it again matches everything that now exists.
    const again = await importListCsv(mkt, { listId: list.Id, csv, consentWording: 'Opted in at the Nov webinar.' });
    expect(again).toMatchObject({ matched: 3, created: 0, duplicates: 1 });
    expect(await count()).toBe(3);
  });

  it('reports opted-out addresses and records no Import opt-in for them', async () => {
    const t = tag().toLowerCase();
    const outAll = await contact({ LastName: 'OutAll', Email: `outall.${t}@x.test` });
    await contact({ LastName: 'OutType', Email: `outtype.${t}@x.test` });
    await contact({ LastName: 'Back', Email: `back.${t}@x.test` });
    const type = (await query(w.owner, 'SubscriptionType', { where: [{ field: 'Name', op: 'eq', value: 'Events' }] })).records[0]!;
    const ago = (m: number) => new Date(w.owner.now.getTime() - m * 60_000).toISOString();
    const ev = (email: string, action: string, minutes: number, typeId?: string) =>
      ({ EmailAddress: email, Action: action, Source: 'PreferenceCentre', Wording: 'Person chose this.', OccurredAt: ago(minutes), SubscriptionTypeId: typeId });
    await ledger.append(w.owner, 'ConsentEvent', [
      ev(`outall.${t}@x.test`, 'OptIn', 60), ev(`outall.${t}@x.test`, 'OptOut', 30), ev(`outall.${t}@x.test`, 'OptIn', 10, type.Id),
      ev(`outtype.${t}@x.test`, 'OptOut', 30, type.Id),
      ev(`back.${t}@x.test`, 'OptOut', 30), ev(`back.${t}@x.test`, 'Resubscribe', 10),
    ]);
    const list = await create(mkt, 'List', { Name: `ImportOut ${t}`, Kind: 'Static' });
    const csv = `Email
OUTALL.${t}@x.test
outtype.${t}@x.test
back.${t}@x.test
fresh.${t}@x.test
`;
    const res = await importListCsv(mkt, { listId: list.Id, csv, consentWording: 'Imported from the webinar list.' });
    expect(res).toMatchObject({ matched: 3, created: 1, optedOut: 2, errors: [] });
    expect(res.skipped.map((s) => s.row)).toEqual([2, 3]);
    expect(res.skipped[0]!.message).toContain('all marketing email');
    const imports = await rows(w.owner.db, sql`select "email_address" from "consent_event" where "source" = 'Import' and "email_address" like ${`%.${t}@x.test`} order by 1`);
    expect(imports.map((r) => r.email_address)).toEqual([`back.${t}@x.test`, `fresh.${t}@x.test`]);
    expect(await members('list_member', 'list_id', list.Id)).toContain(outAll.Id);
    expect(await members('list_member', 'list_id', list.Id)).toHaveLength(4);
  });

  it('needs an Email column and marketing.import', async () => {
    const list = await create(mkt, 'List', { Name: `Import2 ${tag()}`, Kind: 'Static' });
    expect(await code(importListCsv(mkt, { listId: list.Id, csv: 'Name\nBob', dryRun: true }))).toBe('VALIDATION');
    expect(await code(importListCsv(viewer, { listId: list.Id, csv: 'Email\na@x.test', consentWording: 'x' }))).toBe('PERMISSION_DENIED');
  });
});
