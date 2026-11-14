import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { createContract } from '../src/domain/contracts';
import { OBJECT_LIST } from '../src/platform/objects';
import { create, remove } from '../src/platform/records';
import { search, searchExpr, toPrefixQuery } from '../src/platform/search';
import { addUser, world, type World } from './helpers';

let w: World;
let projectA: string;
let projectB: string;
let taskA: string;
let taskB: string;
let contractId: string;
let accountId: string;
let contributor: Awaited<ReturnType<typeof addUser>>;

beforeAll(async () => {
  w = await world();
  const acc = await create(w.owner, 'Account', { Name: 'Zephyrine Widgets' });
  accountId = acc.Id;
  const a = await createContract(w.owner, {
    account: 'Zephyrine Widgets', name: 'Zephyrine master agreement', startDate: '2026-11-01', endDate: '2027-04-30', projectName: 'Zephyrine rollout',
  });
  contractId = a.contract.Id;
  projectA = a.project.Id;
  await create(w.owner, 'Account', { Name: 'Quillfeather Corp' });
  const b = await createContract(w.owner, {
    account: 'Quillfeather Corp', name: 'Quillfeather master agreement', startDate: '2026-11-01', endDate: '2027-04-30', projectName: 'Quillfeather rollout',
  });
  projectB = b.project.Id;
  taskA = (await create(w.owner, 'ProjectTask', { Name: 'Zephyrine kickoff', ProjectId: projectA })).Id;
  taskB = (await create(w.owner, 'ProjectTask', { Name: 'Quillfeather kickoff', ProjectId: projectB })).Id;
  contributor = await addUser(w, 'Searcher', 'Contributor');
  await create(w.owner, 'ProjectTeamMember', { Name: 'Searcher on A', ProjectId: projectA, UserId: contributor.user.Id });
});

const ids = (r: { results: { Id: string }[] }) => r.results.map((h) => h.Id);

describe('toPrefixQuery', () => {
  it('turns words into prefix terms joined with and', () => {
    expect(toPrefixQuery('acme corp')).toBe('acme:* & corp:*');
    expect(toPrefixQuery('  acme  ')).toBe('acme:*');
  });
  it('returns null when nothing is left', () => {
    expect(toPrefixQuery('')).toBeNull();
    expect(toPrefixQuery('   ')).toBeNull();
    expect(toPrefixQuery('&|!:*()')).toBeNull();
  });
  it('strips operator characters from terms', () => {
    const q = toPrefixQuery("a&b | !c:d (e) 'f' \"g\"")!;
    expect(q).toBeTruthy();
    expect(q.replace(/:\*/g, '').replace(/ & /g, ' ')).not.toMatch(/[|!:*()'"]/);
  });
});

describe('searchExpr', () => {
  it('builds a simple-configuration tsvector over the searchable fields', () => {
    for (const o of OBJECT_LIST.filter((x) => x.searchable?.length)) expect(searchExpr(o)).toContain("to_tsvector('simple'");
  });
});

describe('registry', () => {
  const searchable = OBJECT_LIST.filter((o) => o.searchable?.length);
  it('has searchable objects', () => { expect(searchable.length).toBeGreaterThanOrEqual(5); });
  it('only lists fields that exist and have no readPerm', () => {
    for (const o of searchable) {
      for (const f of o.searchable!) {
        expect(o.fields[f], `${o.name}.${f}`).toBeDefined();
        expect(o.fields[f]!.readPerm, `${o.name}.${f}`).toBeUndefined();
      }
    }
  });
  it('has a GIN index ix_<table>_search for each searchable object', async () => {
    const found = await rows<{ indexname: string; indexdef: string }>(w.handle.db, sql`select indexname, indexdef from pg_indexes where schemaname = 'public'`);
    for (const o of searchable) {
      const hit = found.find((i) => i.indexname === `ix_${o.table}_search`);
      expect(hit, o.name).toBeDefined();
      expect(hit!.indexdef.toLowerCase()).toContain('using gin');
    }
  });
});

describe('search', () => {
  it('matches by prefix across objects and returns object, Id, Name and rank', async () => {
    const r = await search(w.owner, 'zeph');
    const byObject = (o: string) => r.results.filter((h) => h.object === o).map((h) => h.Id);
    expect(byObject('Account')).toContain(accountId);
    expect(byObject('Contract')).toContain(contractId);
    expect(byObject('Project')).toContain(projectA);
    expect(byObject('ProjectTask')).toContain(taskA);
    const hit = r.results.find((h) => h.Id === accountId)!;
    expect(hit).toMatchObject({ object: 'Account', Id: accountId, Name: 'Zephyrine Widgets' });
    expect(typeof hit.rank).toBe('number');
    expect(ids(r)).not.toContain(projectB);
    expect(r.query).toBeTypeOf('string');
  });
  it('is case-insensitive and ANDs the words', async () => {
    expect(ids(await search(w.owner, 'ZEPHYRINE widg'))).toContain(accountId);
    expect(ids(await search(w.owner, 'zephyrine quillfeather')).length).toBe(0);
  });
  it('orders results by rank (highest first), then Name', async () => {
    const r = await search(w.owner, 'zephyrine');
    expect(r.results.length).toBeGreaterThan(3);
    for (let i = 1; i < r.results.length; i++) {
      const p = r.results[i - 1]!;
      const c = r.results[i]!;
      expect(p.rank).toBeGreaterThanOrEqual(c.rank);
      if (p.rank === c.rank) expect(p.Name.localeCompare(c.Name)).toBeLessThanOrEqual(0);
    }
  });
  it('restricts to the objects filter', async () => {
    const r = await search(w.owner, 'zephyrine', { objects: ['Account', 'Project'] });
    expect(new Set(r.results.map((h) => h.object))).toEqual(new Set(['Account', 'Project']));
  });
  it('honours limit', async () => {
    const r = await search(w.owner, 'zephyrine', { limit: 2 });
    expect(r.results).toHaveLength(2);
  });
  it('excludes deleted rows', async () => {
    const acc = await create(w.owner, 'Account', { Name: 'Vanishing Xylophone' });
    expect(ids(await search(w.owner, 'xylophone'))).toContain(acc.Id);
    await remove(w.owner, 'Account', acc.Id);
    expect(ids(await search(w.owner, 'xylophone'))).not.toContain(acc.Id);
  });
  it('applies row scope: a Contributor only sees projects and tasks they are on', async () => {
    const r = await search(contributor.ctx, 'zephyrine');
    expect(ids(r)).toContain(projectA);
    expect(ids(r)).toContain(taskA);
    const other = await search(contributor.ctx, 'quillfeather');
    expect(ids(other)).not.toContain(projectB);
    expect(ids(other)).not.toContain(taskB);
    expect(other.results.some((h) => h.object === 'Project' || h.object === 'ProjectTask')).toBe(false);
  });
  it('skips objects the caller cannot read, such as Contracts without contracts.view', async () => {
    const r = await search(contributor.ctx, 'zephyrine');
    expect(r.results.some((h) => h.object === 'Contract')).toBe(false);
    expect(ids(r)).not.toContain(contractId);
    expect(ids(await search(contributor.ctx, 'zephyrine', { objects: ['Contract'] }))).toEqual([]);
  });
  it('does not throw on punctuation and operator characters', async () => {
    for (const q of ['&', '|', '!', ':', '*', '(', ')', "'", '"', "o'brien", 'a & b', '!zephyrine', 'zephyrine:*', '(zephyrine', "zephyrine'", '"zephyrine widgets"', 'a|b&c!d', ':*:*', '\\']) {
      const r = await search(w.owner, q);
      expect(Array.isArray(r.results), q).toBe(true);
    }
    expect(ids(await search(w.owner, '"zephyrine" (widgets)'))).toContain(accountId);
  });
  it('returns no results for an empty or blank query', async () => {
    expect((await search(w.owner, '')).results).toEqual([]);
    expect((await search(w.owner, '   ')).results).toEqual([]);
    expect((await search(w.owner, '&|!')).results).toEqual([]);
  });
});
