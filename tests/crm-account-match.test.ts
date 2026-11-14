import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { SHARED_HOSTS } from '../src/crm/hooks';
import { ensureCrmSetup } from '../src/crm/grants';
import { importTwenty, type TwentyCompany, type TwentyPerson, type TwentySource } from '../src/crm/import-twenty';
import { rows } from '../src/db/client';
import { create, get, update } from '../src/platform/records';
import { uniq } from './fixtures';
import { world, type World } from './helpers';

let w: World;
beforeAll(async () => { w = await world(); });

function memSource(d: { companies?: TwentyCompany[]; people?: TwentyPerson[] }): TwentySource {
  const it = <T>(xs: T[] = []): AsyncIterable<T> => (async function* () { yield* xs; })();
  return { companies: () => it(d.companies), people: () => it(d.people), opportunities: () => it([]), notes: () => it([]), tasks: () => it([]) };
}
const run = (d: Parameters<typeof memSource>[0]) => importTwenty(w.owner, { source: memSource(d), dryRun: false });
const host = () => `${uniq('acme').toLowerCase().replace(/[^a-z0-9]/g, '')}.test`;

describe('Account Domain from Website', () => {
  it('the hook fills Domain on create and when Website changes, and an explicit Domain wins', async () => {
    const h = host();
    const a = await create(w.owner, 'Account', { Name: uniq('A'), Website: `https://www.${h}/about` });
    expect(a.Domain).toBe(h);
    const h2 = host();
    expect((await update(w.owner, 'Account', a.Id as string, { Website: `http://${h2}` })).Domain).toBe(h); // Domain was set: left alone
    const s = await create(w.owner, 'Account', { Name: uniq('A'), Website: 'https://linkedin.com/company/q' });
    expect(s.Domain ?? null).toBeNull();
    expect((await update(w.owner, 'Account', s.Id as string, { Website: `http://${h2}` })).Domain).toBe(h2); // Website changed, Domain empty
    const h3 = host();
    const c = await create(w.owner, 'Account', { Name: uniq('A'), Website: `https://${host()}`, Domain: h3 });
    expect(c.Domain).toBe(h3);
    // An unrelated edit does not touch a Domain that was cleared on purpose.
    await w.handle.db.execute(sql`update "account" set "domain" = null where "id" = ${c.Id}`);
    expect((await update(w.owner, 'Account', c.Id as string, { Name: uniq('Renamed') })).Domain ?? null).toBeNull();
  });

  it('skips shared hosts and their subdomains', async () => {
    expect(SHARED_HOSTS).toContain('linkedin.com');
    for (const site of ['https://www.linkedin.com/company/x', 'https://x.sites.google.com/view/y', 'https://shop.wixsite.com/z', 'https://linktr.ee/q']) {
      const a = await create(w.owner, 'Account', { Name: uniq('Shared'), Website: site });
      expect(a.Domain ?? null).toBeNull();
    }
    const ok = await create(w.owner, 'Account', { Name: uniq('NotShared'), Website: 'https://notlinkedin.com' });
    expect(ok.Domain).toBe('notlinkedin.com');
  });

  it('the backfill fills accounts with a Website and no Domain, once', async () => {
    const h = host();
    const a = await create(w.owner, 'Account', { Name: uniq('Old'), Website: `https://${h}` });
    const shared = await create(w.owner, 'Account', { Name: uniq('OldShared'), Website: 'https://facebook.com/x' });
    await w.handle.db.execute(sql`update "account" set "domain" = null where "id" = ${a.Id}`);
    await w.handle.db.execute(sql`update "setting" set "is_deleted" = true where "name" = 'crm.domainsBackfilled'`);
    const r = await ensureCrmSetup(w.handle.db);
    expect(r.domains).toBeGreaterThanOrEqual(1);
    expect((await get(w.owner, 'Account', a.Id as string)).Domain).toBe(h);
    expect((await get(w.owner, 'Account', shared.Id as string)).Domain ?? null).toBeNull();
    expect((await ensureCrmSetup(w.handle.db)).domains).toBe(0);
  });
});

describe('Twenty import matching', () => {
  it('matches a company by the domain derived from Website, attaches its people, matches a same-name person and keeps existing values', async () => {
    const h = host();
    const acct = await create(w.owner, 'Account', { Name: 'Existing Name', Website: `https://www.${h}` });
    const dana = await create(w.owner, 'Contact', { FirstName: 'Dana', LastName: "O'Neil", AccountId: acct.Id, Title: 'Owner' });
    const tag = uniq('t');
    const r = await run({
      companies: [{ id: `c-${tag}`, name: 'Twenty Name', domain: h }],
      people: [
        { id: `p1-${tag}`, firstName: 'DANA', lastName: " O'NEIL ", email: 'Dana@' + h, phoneNumber: '555-0100', jobTitle: 'CEO', linkedinUrl: 'linkedin.com/in/dana', companyId: `c-${tag}` },
        { id: `p2-${tag}`, firstName: 'New', lastName: 'Person', email: `new@${h}`, companyId: `c-${tag}` },
      ],
    });
    expect(r.objects.companies).toMatchObject({ created: 0, matchedExisting: 1 });
    expect(r.objects.people).toMatchObject({ created: 1, matchedExisting: 1 });
    const a2 = await get(w.owner, 'Account', acct.Id as string);
    expect(a2.Name).toBe('Existing Name');
    expect(a2.ImportKey).toBe(`twenty:c-${tag}`);
    const d2 = await get(w.owner, 'Contact', dana.Id as string);
    expect(d2.Email).toBe(`dana@${h}`);
    expect(d2.Phone).toBe('555-0100');
    expect(d2.LinkedInUrl).toBe('https://linkedin.com/in/dana');
    expect(d2.Title).toBe('Owner'); // not overwritten
    expect([d2.FirstName, d2.LastName]).toEqual(['Dana', "O'Neil"]);
    expect(d2.ImportKey).toBe(`twenty:p1-${tag}`);
    const kids = await rows(w.handle.db, sql`select 1 from "contact" where "account_id" = ${acct.Id} and not "is_deleted"`);
    expect(kids).toHaveLength(2);
    // Rerun: nothing created.
    const again = await run({ companies: [{ id: `c-${tag}`, name: 'Twenty Name', domain: h }], people: [{ id: `p1-${tag}`, firstName: 'Dana', lastName: "O'Neil", companyId: `c-${tag}` }] });
    expect(again.objects.people.created + again.objects.companies.created).toBe(0);
  });

  it('keeps an existing ImportKey when matching by domain or name', async () => {
    const h = host();
    const acct = await create(w.owner, 'Account', { Name: 'Keyed', Domain: h, ImportKey: 'other:1' });
    const c = await create(w.owner, 'Contact', { FirstName: 'Sam', LastName: 'Lee', AccountId: acct.Id, ImportKey: 'other:2' });
    const tag = uniq('t');
    await run({ companies: [{ id: `c-${tag}`, name: 'Keyed Too', domain: h }], people: [{ id: `p-${tag}`, firstName: 'Sam', lastName: 'Lee', companyId: `c-${tag}` }] });
    expect((await get(w.owner, 'Account', acct.Id as string)).ImportKey).toBe('other:1');
    expect((await get(w.owner, 'Contact', c.Id as string)).ImportKey).toBe('other:2');
  });

  it('creates a same-name person who belongs to another account, or to none', async () => {
    const h1 = host(), h2 = host();
    const a1 = await create(w.owner, 'Account', { Name: uniq('One'), Domain: h1 });
    await create(w.owner, 'Contact', { FirstName: 'Pat', LastName: 'Kim', AccountId: a1.Id });
    const tag = uniq('t');
    const r = await run({
      companies: [{ id: `c-${tag}`, name: uniq('Two'), domain: h2 }],
      people: [
        { id: `p1-${tag}`, firstName: 'Pat', lastName: 'Kim', companyId: `c-${tag}` },
        { id: `p2-${tag}`, firstName: 'Pat', lastName: 'Kim' },
      ],
    });
    expect(r.objects.people).toMatchObject({ created: 2, matchedExisting: 0 });
  });

  it('matches a company to an existing account with the same name (case and spacing ignored) and fills its empty Domain', async () => {
    const name = uniq('Same Name Co');
    const h = host();
    const acct = await create(w.owner, 'Account', { Name: name });
    const tag = uniq('t');
    const r = await run({
      companies: [{ id: `c-${tag}`, name: `  ${name.toUpperCase().replace(/ /g, '  ')} `, domain: h }],
      people: [{ id: `p-${tag}`, firstName: 'Ana', lastName: 'Ruiz', companyId: `c-${tag}` }],
    });
    expect(r.objects.companies).toMatchObject({ created: 0, matchedExisting: 1, errors: [] });
    expect(r.objects.people).toMatchObject({ created: 1, errors: [] });
    const after = await get(w.owner, 'Account', acct.Id as string);
    expect(after).toMatchObject({ Name: name, Domain: h, ImportKey: `twenty:c-${tag}` });
    const [n] = await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as n from "account" where not "is_deleted" and lower("name") = ${name.toLowerCase()}`);
    expect(n!.n).toBe(1);
    const [p] = await rows<{ account_id: string }>(w.handle.db, sql`select "account_id" from "contact" where "import_key" = ${`twenty:p-${tag}`}`);
    expect(p!.account_id).toBe(acct.Id);
    // A second run finds it by ImportKey and creates nothing.
    const again = await run({ companies: [{ id: `c-${tag}`, name, domain: h }] });
    expect(again.objects.companies).toMatchObject({ created: 0 });
  });

  it('does not overwrite the Domain of an account matched by name', async () => {
    const name = uniq('Has Domain Co');
    const h = host();
    const acct = await create(w.owner, 'Account', { Name: name, Domain: h });
    const tag = uniq('t');
    await run({ companies: [{ id: `c-${tag}`, name, domain: host() }] });
    expect((await get(w.owner, 'Account', acct.Id as string)).Domain).toBe(h);
  });
});
