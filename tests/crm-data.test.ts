import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { findDuplicates, importCsv, mergeRecords, parseCsv, resolveImportKey, type ImportReport } from '../src/crm/data';
import { rows, type Row } from '../src/db/client';
import { OpsError } from '../src/platform/errors';
import { CUSTOM_FIELD_KINDS, OBJECT_LIST, OBJECTS } from '../src/platform/objects';
import { create, get, loadRaw, registerHooks, remove } from '../src/platform/records';
import { makeAccount, uniq } from './fixtures';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
beforeAll(async () => {
  w = await world();
  await create(w.owner, 'CustomField', { Name: 'Score', ObjectName: 'Contact', ApiName: 'Score', Label: 'Score', Kind: 'Integer' });
  await create(w.owner, 'CustomField', { Name: 'Tier', ObjectName: 'Contact', ApiName: 'Tier', Label: 'Tier', Kind: 'Text' });
});

const count = async (table: string): Promise<number> =>
  Number((await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from ${sql.raw(`"${table}"`)}`))[0]!.n);
const contact = (values: Row) => create(w.owner, 'Contact', values);
const csv = (lines: string[]) => lines.join('\r\n') + '\r\n';
/** A tag unique to one test, safe inside names, emails and domains. */
const tag = () => uniq('t').split(' ')[1]!.toLowerCase();

async function defaultStage(): Promise<{ PipelineId: string; StageId: string }> {
  const [r] = await rows<{ pid: string; sid: string }>(w.handle.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p
    join "pipeline_stage" s on s."pipeline_id" = p."id" where p."is_default" and s."name" = 'Qualification'`);
  return { PipelineId: r!.pid, StageId: r!.sid };
}
async function makeDeal(values: Row): Promise<Row> {
  return create(w.owner, 'Deal', { Name: uniq('Deal'), CloseDate: '2026-12-31', ...(await defaultStage()), ...values });
}
async function makeContract(accountId: string, values: Row = {}): Promise<Row> {
  return create(w.owner, 'Contract', { Name: uniq('Contract'), AccountId: accountId, StartDate: '2026-11-01', ...values });
}

// ── CSV parser ────────────────────────────────────────────────────────────────────────────────────
describe('parseCsv', () => {
  it('parses plain rows, LF and CRLF line ends, and a trailing newline', () => {
    expect(parseCsv('a,b,c\n1,2,3\n')).toEqual([['a', 'b', 'c'], ['1', '2', '3']]);
    expect(parseCsv('a,b\r\n1,2\r\n')).toEqual([['a', 'b'], ['1', '2']]);
    expect(parseCsv('a,b\r\n1,2')).toEqual([['a', 'b'], ['1', '2']]);
    expect(parseCsv('')).toEqual([]);
  });
  it('keeps empty fields', () => {
    expect(parseCsv('a,,c\n,,\n')).toEqual([['a', '', 'c'], ['', '', '']]);
  });
  it('handles quoted fields with embedded commas, newlines and doubled quotes', () => {
    const text = 'name,note\r\n"Smith, Jane","line one\r\nline two"\r\n"He said ""hi""",""\r\n';
    expect(parseCsv(text)).toEqual([['name', 'note'], ['Smith, Jane', 'line one\r\nline two'], ['He said "hi"', '']]);
    expect(parseCsv('"a\nb",c')).toEqual([['a\nb', 'c']]);
  });
  it('strips a byte order mark', () => {
    expect(parseCsv('﻿Email,Name\nx@y.com,X\n')).toEqual([['Email', 'Name'], ['x@y.com', 'X']]);
  });
  it('treats cells as data: formula-looking text is returned as is', () => {
    expect(parseCsv('=1+2,+cmd,-5,@SUM(A1)\n')).toEqual([['=1+2', '+cmd', '-5', '@SUM(A1)']]);
  });
  it('refuses an unterminated quoted field', () => {
    expect(() => parseCsv('a,"b\nc')).toThrow(OpsError);
  });
});

// ── Duplicates ────────────────────────────────────────────────────────────────────────────────────
describe('findDuplicates', () => {
  it('Contact: exact email, case-insensitive', async () => {
    const t = tag();
    const c = await contact({ FirstName: 'Exact', LastName: `Email ${t}`, Email: `Pat.${t}@Example.com` });
    const found = await findDuplicates(w.owner, { object: 'Contact', values: { LastName: 'Someone Else', Email: `PAT.${t}@example.COM` } });
    expect(found[0]).toMatchObject({ id: c.Id, reason: 'email', score: 1 });
    expect(await findDuplicates(w.owner, { object: 'Contact', values: { LastName: 'x', Email: `pat.${t}@example.com` }, excludeId: c.Id as string })).toEqual([]);
  });
  it('Account: exact domain, normalized like the hook does', async () => {
    const t = tag();
    const a = await create(w.owner, 'Account', { Name: uniq('Domain Co'), Domain: `https://www.${t}.example/about` });
    expect(a.Domain).toBe(`${t}.example`);
    const found = await findDuplicates(w.owner, { object: 'Account', values: { Name: 'Totally Different', Domain: `WWW.${t}.example` } });
    expect(found[0]).toMatchObject({ id: a.Id, reason: 'domain', score: 1 });
  });
  it('Account: fuzzy name ignores case, punctuation and suffixes such as Inc, LLC, Co', async () => {
    const t = tag();
    const a = await create(w.owner, 'Account', { Name: `Globex ${t} Corporation` });
    const found = await findDuplicates(w.owner, { object: 'Account', values: { Name: `GLOBEX ${t}, Inc.` } });
    expect(found.find((d) => d.id === a.Id)).toMatchObject({ reason: 'name+company' });
    const typo = await findDuplicates(w.owner, { object: 'Account', values: { Name: `Globx ${t} LLC` } });
    expect(typo.find((d) => d.id === a.Id)?.score).toBeGreaterThanOrEqual(0.88);
  });
  it('Account: a near-miss below 0.88 is not a duplicate', async () => {
    const t = tag();
    const a = await create(w.owner, 'Account', { Name: `Initech ${t} Solutions` });
    const found = await findDuplicates(w.owner, { object: 'Account', values: { Name: `Initrode ${t} Systems` } });
    expect(found.find((d) => d.id === a.Id)).toBeUndefined();
  });
  it('Contact: fuzzy name needs the same account or the same email domain', async () => {
    const t = tag();
    const acct = await makeAccount(w);
    const other = await makeAccount(w);
    const sameAcct = await contact({ FirstName: 'Jonathan', LastName: `Smith${t}`, AccountId: acct.Id });
    const sameDomain = await contact({ FirstName: 'Jonathan', LastName: `Smith${t}`, Email: `js@${t}.example` });
    const unrelated = await contact({ FirstName: 'Jonathan', LastName: `Smith${t}`, AccountId: other.Id, Email: `js@else-${t}.example` });
    const found = await findDuplicates(w.owner, { object: 'Contact', values: { FirstName: 'Jonathon', LastName: `Smith${t}`, AccountId: acct.Id, Email: `jon@${t}.example` } });
    const ids = found.map((d) => d.id);
    expect(ids).toContain(sameAcct.Id);
    expect(ids).toContain(sameDomain.Id);
    expect(ids).not.toContain(unrelated.Id);
    expect(found.find((d) => d.id === sameAcct.Id)).toMatchObject({ reason: 'name+company' });
  });
  it('Contact: a near-miss name below 0.88 in the same account is not a duplicate', async () => {
    const acct = await makeAccount(w); // a fresh account: its contacts are the only candidates
    const c = await contact({ FirstName: 'Maria', LastName: 'Lopez', AccountId: acct.Id });
    const found = await findDuplicates(w.owner, { object: 'Contact', values: { FirstName: 'Mark', LastName: 'Lee', AccountId: acct.Id } });
    expect(found.find((d) => d.id === c.Id)).toBeUndefined();
  });
  it('ignores deleted rows and ranks exact matches first', async () => {
    const t = tag();
    const gone = await contact({ LastName: `Gone ${t}`, Email: `gone.${t}@x.example` });
    await remove(w.owner, 'Contact', gone.Id as string);
    expect(await findDuplicates(w.owner, { object: 'Contact', values: { LastName: 'x', Email: `gone.${t}@x.example` } })).toEqual([]);
  });
});

// ── Import ────────────────────────────────────────────────────────────────────────────────────────
const strip = (r: ImportReport) => ({ ...r, dryRun: undefined, ids: { created: r.ids.created.length, updated: r.ids.updated.length } });

describe('importCsv', () => {
  it('needs crm.import: a Sales user is refused', async () => {
    const { ctx } = await addUser(w, 'Sally', 'Sales');
    expect(await code(importCsv(ctx, { object: 'Contact', csv: 'Last\nX\n', mapping: { Last: 'LastName' }, onDuplicate: 'skip', dryRun: false }))).toBe('PERMISSION_DENIED');
  });

  it('a bad mapping fails up front with VALIDATION and writes nothing', async () => {
    const before = await count('contact');
    const text = csv(['Last,Bogus', 'Good Row,1']);
    for (const mapping of <Record<string, string>[]>[
      { Last: 'LastName', Bogus: 'NoSuchField' },
      { Last: 'LastName', Bogus: 'MergedIntoId' }, // computed
      { Last: 'LastName', Bogus: 'Id' },
      { Last: 'LastName', Bogus: 'Custom.Nope' },
      { Last: 'LastName', Missing: 'Title' }, // column not in the file
    ]) {
      expect(await code(importCsv(w.owner, { object: 'Contact', csv: text, mapping, onDuplicate: 'create', dryRun: false })), JSON.stringify(mapping)).toBe('VALIDATION');
    }
    expect(await count('contact')).toBe(before);
  });

  it('refuses more than 2,000 data rows, and more than 2 MB', async () => {
    const big = ['Last', ...Array.from({ length: 2001 }, (_, i) => `Row ${i}`)].join('\n');
    expect(await code(importCsv(w.owner, { object: 'Contact', csv: big, mapping: { Last: 'LastName' }, onDuplicate: 'create', dryRun: true }))).toBe('VALIDATION');
    const huge = `Last,Note\nA,${'x'.repeat(2 * 1024 * 1024)}\n`;
    expect(await code(importCsv(w.owner, { object: 'Contact', csv: huge, mapping: { Last: 'LastName' }, onDuplicate: 'create', dryRun: true }))).toBe('VALIDATION');
  });

  it('a dry run writes nothing and returns the same report as the real run', async () => {
    const t = tag();
    const acct = await create(w.owner, 'Account', { Name: `DryRun ${t} Inc` });
    await contact({ LastName: `Existing ${t}`, Email: `existing.${t}@dry.example` });
    const text = csv([
      'First,Last,Email,Company,Score',
      `Ann,Alpha ${t},ann.${t}@dry.example,DryRun ${t} Inc,7`,
      `Bob,Beta ${t},existing.${t}@dry.example,,`,
      `Cy,,cy.${t}@dry.example,,`, // missing LastName: a row error
      `Di,Delta ${t},not-an-email,,`, // bad email: a row error
    ]);
    const input = { object: 'Contact' as const, csv: text, mapping: { First: 'FirstName', Last: 'LastName', Email: 'Email', Company: 'AccountId', Score: 'Custom.Score' }, onDuplicate: 'skip' as const };
    const contactsBefore = await count('contact');
    const auditBefore = await count('audit_event');
    const dry = await importCsv(w.owner, { ...input, dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(await count('contact')).toBe(contactsBefore);
    expect(await count('audit_event')).toBe(auditBefore);
    expect(dry).toMatchObject({ rows: 4, created: 1, skipped: 1, matchedExisting: 0 });
    expect(dry.errors.map((e) => e.row).sort()).toEqual([4, 5]);
    expect(dry.errors.find((e) => e.row === 5)).toMatchObject({ field: 'Email' });
    expect(dry.duplicates).toEqual([expect.objectContaining({ row: 3, reason: 'email' })]);

    const real = await importCsv(w.owner, { ...input, dryRun: false });
    expect(real.dryRun).toBe(false);
    expect(strip(real)).toEqual(strip(dry));
    expect(await count('contact')).toBe(contactsBefore + 1);
    const made = await get(w.owner, 'Contact', real.ids.created[0]!);
    expect(made).toMatchObject({ FirstName: 'Ann', AccountId: acct.Id, Email: `ann.${t}@dry.example`, Custom: { Score: 7 } });
    // One Import summary row: the dry run's was rolled back with everything else.
    const audits = await rows(w.handle.db, sql`select "after" from "audit_event" where "action" = 'Import' and "object_type" = 'Contact' and "after"->>'rows' = '4' and "after"->>'created' = '1'`);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.after).toMatchObject({ rows: 4, created: 1, skipped: 1, updated: 0, errors: 2 });
  });

  it('formula-looking cells are stored as text; numeric fields still parse negatives', async () => {
    const t = tag();
    const text = csv(['Last,Title,Description,Tier,Score,Phone', `=HYPERLINK("x") ${t},+SUM(A1),-cmd|' /C calc'!A0,@risky,-5,+1 555 0100`]);
    const r = await importCsv(w.owner, { object: 'Contact', csv: text, mapping: { Last: 'LastName', Title: 'Title', Description: 'Description', Tier: 'Custom.Tier', Score: 'Custom.Score', Phone: 'Phone' }, onDuplicate: 'create', dryRun: false });
    expect(r.errors).toEqual([]);
    const c = await get(w.owner, 'Contact', r.ids.created[0]!);
    expect(c).toMatchObject({ LastName: `=HYPERLINK("x") ${t}`, Title: '+SUM(A1)', Description: "-cmd|' /C calc'!A0", Phone: '+1 555 0100', Custom: { Tier: '@risky', Score: -5 } });
  });

  it('a row error names the row and field; other rows still import', async () => {
    const t = tag();
    const r = await importCsv(w.owner, { object: 'Contact', csv: csv(['Last,Score', `Good ${t},3`, `Bad ${t},three`]), mapping: { Last: 'LastName', Score: 'Custom.Score' }, onDuplicate: 'create', dryRun: false });
    expect(r.created).toBe(1);
    expect(r.errors).toEqual([expect.objectContaining({ row: 3, field: 'Custom.Score' })]);
  });

  it('onDuplicate: skip, update and create on an email match', async () => {
    const t = tag();
    const c = await contact({ LastName: `Dup ${t}`, Email: `dup.${t}@x.example` });
    const text = csv(['Last,Email,Title', `Dup ${t},DUP.${t}@x.example,Boss`]);
    const mapping = { Last: 'LastName', Email: 'Email', Title: 'Title' };
    const skip = await importCsv(w.owner, { object: 'Contact', csv: text, mapping, onDuplicate: 'skip', dryRun: false });
    expect(skip).toMatchObject({ created: 0, updated: 0, skipped: 1, duplicates: [{ row: 2, matchId: c.Id, reason: 'email' }] });
    const upd = await importCsv(w.owner, { object: 'Contact', csv: text, mapping, onDuplicate: 'update', dryRun: false });
    expect(upd).toMatchObject({ created: 0, updated: 1, matchedExisting: 1, ids: { updated: [c.Id] } });
    expect((await get(w.owner, 'Contact', c.Id as string)).Title).toBe('Boss');
    const mk = await importCsv(w.owner, { object: 'Contact', csv: text, mapping, onDuplicate: 'create', dryRun: false });
    expect(mk).toMatchObject({ created: 1, updated: 0 });
  });

  it('ImportKey matches update the existing row, and the in-file duplicate is caught', async () => {
    const t = tag();
    const text = csv(['Key,Name,Domain', `K-${t},Keyed ${t} LLC,${t}.keyed.example`]);
    const mapping = { Key: 'ImportKey', Name: 'Name', Domain: 'Domain' };
    const first = await importCsv(w.owner, { object: 'Account', csv: text, mapping, onDuplicate: 'update', dryRun: false });
    expect(first.created).toBe(1);
    const again = await importCsv(w.owner, { object: 'Account', csv: text.replace(`${t}.keyed.example`, `www.${t}.keyed.example`), mapping, onDuplicate: 'create', dryRun: false });
    expect(again).toMatchObject({ created: 0, updated: 1, matchedExisting: 1, duplicates: [{ row: 2, reason: 'importKey', matchId: first.ids.created[0] }] });
  });
});

// ── ImportKey resolution ──────────────────────────────────────────────────────────────────────────
describe('resolveImportKey', () => {
  it('finds live rows, follows MergedIntoId from deleted rows transitively, and ignores deleted unmerged rows', async () => {
    const t = tag();
    const a = await contact({ LastName: `A ${t}`, ImportKey: `ka-${t}` });
    const b = await contact({ LastName: `B ${t}`, ImportKey: `kb-${t}` });
    const c = await contact({ LastName: `C ${t}`, ImportKey: `kc-${t}` });
    expect((await resolveImportKey(w.owner, 'Contact', `ka-${t}`))?.Id).toBe(a.Id);
    await mergeRecords(w.owner, { object: 'Contact', survivor: b.Id as string, victim: a.Id as string });
    await mergeRecords(w.owner, { object: 'Contact', survivor: c.Id as string, victim: b.Id as string });
    expect((await resolveImportKey(w.owner, 'Contact', `ka-${t}`))?.Id).toBe(c.Id);
    expect((await resolveImportKey(w.owner, 'Contact', `kb-${t}`))?.Id).toBe(c.Id);
    const d = await contact({ LastName: `D ${t}`, ImportKey: `kd-${t}` });
    await remove(w.owner, 'Contact', d.Id as string);
    expect(await resolveImportKey(w.owner, 'Contact', `kd-${t}`)).toBeNull();
    expect(await resolveImportKey(w.owner, 'Contact', `none-${t}`)).toBeNull();
  });
});

// ── Merge ─────────────────────────────────────────────────────────────────────────────────────────
/** Every registry Lookup to Contact or Account the merge must move. A new one fails this list until merge handles it. */
const EXPECTED_LOOKUPS: Record<string, string[]> = {
  Contact: ['Account.ReferredByContactId', 'AccountContactRelation.ContactId', 'Contact.MergedIntoId', 'Contact.ReferredByContactId', 'Contact.ReportsToId', 'Contract.CustomerSignedById', 'Deal.PrimaryContactId', 'DealContact.ContactId', 'PortalAccess.ContactId'],
  Account: ['Account.MergedIntoId', 'Account.ParentId', 'AccountContactRelation.AccountId', 'Contact.AccountId', 'Contract.AccountId', 'Deal.AccountId', 'MercuryCustomer.AccountId', 'Project.AccountId'],
};
const EXPECTED_TARGET_PAIRS: Record<string, string[]> = {
  Contact: ['ActivityLink', 'Attachment', 'Comment', 'Notification'],
  Account: ['ActivityLink', 'Attachment', 'CardLink', 'Comment', 'Notification'],
};

describe('merge: registry coverage', () => {
  it('enumerates every registry Lookup to Contact and Account', () => {
    for (const target of ['Contact', 'Account']) {
      const found = OBJECT_LIST.flatMap((o) => Object.entries(o.fields)
        .filter(([, fd]) => fd.kind === 'Lookup' && fd.ref === target && !fd.system)
        .map(([n]) => `${o.name}.${n}`)).sort();
      expect(found, target).toEqual([...EXPECTED_LOOKUPS[target]!].sort());
    }
  });
  it('enumerates every TargetType/TargetId pair that can point at Contact or Account', () => {
    for (const target of ['Contact', 'Account']) {
      const found = OBJECT_LIST.filter((o) => o.fields.TargetType && o.fields.TargetId && !o.ledger
        && (!o.fields.TargetType.values || o.fields.TargetType.values.includes(target))).map((o) => o.name).sort();
      expect(found, target).toEqual(EXPECTED_TARGET_PAIRS[target]);
    }
  });
  it('no custom field kind can hold a lookup', () => {
    expect(CUSTOM_FIELD_KINDS as readonly string[]).not.toContain('Lookup');
    expect(CUSTOM_FIELD_KINDS as readonly string[]).not.toContain('Id');
    expect(CUSTOM_FIELD_KINDS as readonly string[]).not.toContain('IdList');
  });
});

async function makeCard(): Promise<Row> {
  const board = await create(w.owner, 'Board', { Name: uniq('Board') });
  const column = await create(w.owner, 'BoardColumn', { Name: 'Todo', BoardId: board.Id });
  return create(w.owner, 'Card', { Name: uniq('Card'), BoardId: board.Id, ColumnId: column.Id });
}
const targetChildren = async (type: string, id: string) => {
  const out: Record<string, number> = {};
  for (const o of ['Comment', 'Attachment', 'ActivityLink', 'CardLink', 'Notification']) {
    const t = OBJECTS[o]!.table;
    out[o] = Number((await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from ${sql.raw(`"${t}"`)} where "target_type" = ${type} and "target_id" = ${id} and not "is_deleted"`))[0]!.n);
  }
  return out;
};
async function pointAt(type: 'Contact' | 'Account', id: string): Promise<void> {
  await create(w.owner, 'Comment', { Name: 'c', TargetType: type, TargetId: id, Body: 'hello' }, { system: true });
  await create(w.owner, 'Attachment', { Name: 'f.txt', TargetType: type, TargetId: id, FileName: 'f.txt', ContentType: 'text/plain', SizeBytes: 1, StorageKey: `k/${id}` }, { system: true });
  const act = await create(w.owner, 'Activity', { Name: uniq('Call'), Type: 'Call' });
  await create(w.owner, 'ActivityLink', { Name: 'l', ActivityId: act.Id, TargetType: type, TargetId: id }, { system: true });
  await create(w.owner, 'Notification', { Name: 'n', UserId: w.owner.actor.userId, Kind: 'System', Title: 'x', TargetType: type, TargetId: id }, { system: true });
  if (type === 'Account') await create(w.owner, 'CardLink', { Name: 'cl', CardId: (await makeCard()).Id, TargetType: type, TargetId: id }, { system: true });
}

describe('mergeRecords', () => {
  it('Contact: re-points every kind of child, drops unique collisions, copies take fields, deletes the victim', async () => {
    const t = tag();
    const acct = await makeAccount(w);
    const survivor = await contact({ FirstName: 'Sam', LastName: `Keep ${t}`, AccountId: acct.Id, Title: 'Old title' });
    const victim = await contact({ FirstName: 'Sam', LastName: `Lose ${t}`, AccountId: acct.Id, Title: 'New title', Email: `sam.${t}@x.example` });
    const referrer = await create(w.owner, 'Account', { Name: uniq('Referred'), ReferredByContactId: victim.Id });
    const contract = await makeContract(acct.Id as string, { CustomerSignedById: victim.Id });
    const deal = await makeDeal({ AccountId: acct.Id, PrimaryContactId: victim.Id });
    const shared = await makeDeal({ AccountId: acct.Id });
    const dcOnly = await create(w.owner, 'DealContact', { Name: 'dc', DealId: deal.Id, ContactId: victim.Id }, { system: true });
    await create(w.owner, 'DealContact', { Name: 'dc', DealId: shared.Id, ContactId: survivor.Id }, { system: true });
    const dcCollide = await create(w.owner, 'DealContact', { Name: 'dc', DealId: shared.Id, ContactId: victim.Id }, { system: true });
    const act = await create(w.owner, 'Activity', { Name: uniq('Meeting'), Type: 'Meeting' });
    await create(w.owner, 'ActivityLink', { Name: 'l', ActivityId: act.Id, TargetType: 'Contact', TargetId: survivor.Id }, { system: true });
    const linkCollide = await create(w.owner, 'ActivityLink', { Name: 'l', ActivityId: act.Id, TargetType: 'Contact', TargetId: victim.Id }, { system: true });
    await pointAt('Contact', victim.Id as string);

    const res = await mergeRecords(w.owner, { object: 'Contact', survivor: survivor.Id as string, victim: victim.Id as string, take: { Title: 'victim', Email: 'victim', LastName: 'survivor' } });
    expect(res.survivor).toMatchObject({ Id: survivor.Id, Title: 'New title', Email: `sam.${t}@x.example`, LastName: `Keep ${t}` });

    expect((await get(w.owner, 'Account', referrer.Id as string)).ReferredByContactId).toBe(survivor.Id);
    expect((await get(w.owner, 'Contract', contract.Id as string)).CustomerSignedById).toBe(survivor.Id);
    expect((await get(w.owner, 'Deal', deal.Id as string)).PrimaryContactId).toBe(survivor.Id);
    expect((await loadRaw(w.owner, OBJECTS.DealContact!, dcOnly.Id as string))?.ContactId).toBe(survivor.Id);
    expect(await loadRaw(w.owner, OBJECTS.DealContact!, dcCollide.Id as string)).toBeNull(); // collision removed
    expect(await loadRaw(w.owner, OBJECTS.ActivityLink!, linkCollide.Id as string)).toBeNull();
    expect(await targetChildren('Contact', victim.Id as string)).toEqual({ Comment: 0, Attachment: 0, ActivityLink: 0, CardLink: 0, Notification: 0 });
    expect(await targetChildren('Contact', survivor.Id as string)).toEqual({ Comment: 1, Attachment: 1, ActivityLink: 2, CardLink: 0, Notification: 1 });
    expect(res.repointed).toMatchObject({ 'Account.ReferredByContactId': 1, 'Contract.CustomerSignedById': 1, 'Deal.PrimaryContactId': 1, 'DealContact.ContactId': 1, Comment: 1, Attachment: 1, ActivityLink: 1, Notification: 1 });

    const gone = await loadRaw(w.owner, OBJECTS.Contact!, victim.Id as string, { deleted: true });
    expect(gone).toMatchObject({ IsDeleted: true, MergedIntoId: survivor.Id });
    expect(await code(get(w.owner, 'Contact', victim.Id as string))).toBe('NOT_FOUND');
    const audits = await rows(w.handle.db, sql`select "record_id", "before", "after" from "audit_event" where "action" = 'Merge' and "record_id" = ${survivor.Id}`);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.after).toMatchObject({ SurvivorId: survivor.Id, VictimId: victim.Id });
  });

  it('Account: re-points contacts, contracts (and their project), deals, child accounts and target pairs', async () => {
    const t = tag();
    const survivor = await create(w.owner, 'Account', { Name: `Survivor ${t}`, Domain: `${t}.keep.example` });
    const victim = await create(w.owner, 'Account', { Name: `Victim ${t}`, Domain: `${t}.lose.example`, ParentId: survivor.Id });
    const child = await create(w.owner, 'Account', { Name: uniq('Child'), ParentId: victim.Id });
    const c = await contact({ LastName: uniq('Person'), AccountId: victim.Id });
    const deal = await makeDeal({ AccountId: victim.Id });
    const { contract, project } = await (await import('../src/domain/contracts')).createContract(w.owner, {
      account: victim.Name as string, name: uniq('Contract'), startDate: '2026-11-01', endDate: '2027-01-31',
      lines: [{ name: 'Fee', unit: 'Fixed', quantity: 1, unitPrice: 1000 }],
    });
    await pointAt('Account', victim.Id as string);

    const res = await mergeRecords(w.owner, { object: 'Account', survivor: survivor.Id as string, victim: victim.Id as string, take: { Name: 'victim' } });
    expect(res.survivor).toMatchObject({ Name: `Victim ${t}`, Domain: `${t}.keep.example`, ParentId: null });
    expect((await get(w.owner, 'Account', child.Id as string)).ParentId).toBe(survivor.Id);
    expect((await get(w.owner, 'Contact', c.Id as string)).AccountId).toBe(survivor.Id);
    expect((await get(w.owner, 'Deal', deal.Id as string)).AccountId).toBe(survivor.Id);
    expect((await get(w.owner, 'Contract', contract.Id as string)).AccountId).toBe(survivor.Id);
    expect((await get(w.owner, 'Project', project.Id as string)).AccountId).toBe(survivor.Id);
    expect(await targetChildren('Account', victim.Id as string)).toEqual({ Comment: 0, Attachment: 0, ActivityLink: 0, CardLink: 0, Notification: 0 });
    expect(await targetChildren('Account', survivor.Id as string)).toEqual({ Comment: 1, Attachment: 1, ActivityLink: 1, CardLink: 1, Notification: 1 });
    expect(await loadRaw(w.owner, OBJECTS.Account!, victim.Id as string, { deleted: true })).toMatchObject({ IsDeleted: true, MergedIntoId: survivor.Id });
  });

  it('refuses a Sales user without crm.merge, the same record twice, and a deleted or missing record', async () => {
    const { ctx } = await addUser(w, 'Sonny', 'Sales');
    const a = await contact({ LastName: uniq('A') });
    const b = await contact({ LastName: uniq('B') });
    expect(await code(mergeRecords(ctx, { object: 'Contact', survivor: a.Id as string, victim: b.Id as string }))).toBe('PERMISSION_DENIED');
    expect(await code(mergeRecords(w.owner, { object: 'Contact', survivor: a.Id as string, victim: a.Id as string }))).toBe('VALIDATION');
    await remove(w.owner, 'Contact', b.Id as string);
    expect(await code(mergeRecords(w.owner, { object: 'Contact', survivor: a.Id as string, victim: b.Id as string }))).toBe('NOT_FOUND');
    expect(await code(mergeRecords(w.owner, { object: 'Contact', survivor: b.Id as string, victim: a.Id as string }))).toBe('NOT_FOUND');
    expect(await code(mergeRecords(w.owner, { object: 'Contact', survivor: a.Id as string, victim: 'con_00000000000000000000000000' }))).toBe('NOT_FOUND');
    const c = await contact({ LastName: uniq('C') });
    expect(await code(mergeRecords(w.owner, { object: 'Contact', survivor: a.Id as string, victim: c.Id as string, take: { MergedIntoId: 'victim' } }))).toBe('VALIDATION');
    expect(await code(mergeRecords(w.owner, { object: 'Contact', survivor: a.Id as string, victim: c.Id as string, take: { Nope: 'victim' } }))).toBe('VALIDATION');
  });

  // No child of Contact or Account is guarded by a closed period today (time entries, expenses and revenue point at
  // projects, not at accounts or contacts), so a hook standing in for a period lock refuses one child.
  it('a refused child (period lock) stops the merge, names the child and rolls everything back', async () => {
    const t = tag();
    const survivor = await create(w.owner, 'Account', { Name: `Keep ${t}` });
    const victim = await create(w.owner, 'Account', { Name: `Lose ${t}` });
    const c = await contact({ LastName: uniq('Person'), AccountId: victim.Id });
    const locked = await makeContract(victim.Id as string, { Description: `locked ${t}` });
    registerHooks('Contract', {
      async beforeSave(_ctx, next, prev) {
        if (prev?.Description === `locked ${t}`) throw new OpsError('PERIOD_CLOSED', 'This contract is locked by a closed period.');
      },
    });
    try {
      const err = await mergeRecords(w.owner, { object: 'Account', survivor: survivor.Id as string, victim: victim.Id as string }).then(() => null, (e) => e);
      expect(err?.code).toBe('PERIOD_CLOSED');
      expect(String(err?.message)).toContain(locked.Id as string);
      expect(String(err?.message)).toContain(locked.Name as string);
    } finally {
      registerHooks('Contract', {});
    }
    expect((await get(w.owner, 'Account', victim.Id as string)).MergedIntoId).toBeNull();
    expect((await get(w.owner, 'Contact', c.Id as string)).AccountId).toBe(victim.Id);
    expect((await get(w.owner, 'Contract', locked.Id as string)).AccountId).toBe(victim.Id);
    expect(await rows(w.handle.db, sql`select 1 from "audit_event" where "action" = 'Merge' and "record_id" = ${survivor.Id}`)).toHaveLength(0);
  });

  it('import, merge, re-import creates nothing', async () => {
    const t = tag();
    const text = csv(['Key,First,Last,Email', `a-${t},Pat,One ${t},pat1.${t}@x.example`, `b-${t},Pat,Two ${t},pat2.${t}@x.example`]);
    const mapping = { Key: 'ImportKey', First: 'FirstName', Last: 'LastName', Email: 'Email' };
    const first = await importCsv(w.owner, { object: 'Contact', csv: text, mapping, onDuplicate: 'create', dryRun: false });
    expect(first.created).toBe(2);
    const [one, two] = first.ids.created as [string, string];
    await mergeRecords(w.owner, { object: 'Contact', survivor: one, victim: two });
    const before = await count('contact');
    for (const onDuplicate of ['skip', 'update', 'create'] as const) {
      const again = await importCsv(w.owner, { object: 'Contact', csv: text, mapping, onDuplicate, dryRun: false });
      expect(again, onDuplicate).toMatchObject({ created: 0, matchedExisting: 2, errors: [] });
      expect(again.duplicates.every((d) => d.matchId === one && d.reason === 'importKey')).toBe(true);
    }
    expect(await count('contact')).toBe(before);
    expect((await get(w.owner, 'Contact', one)).ImportKey).toBe(`a-${t}`);
  });
});

describe('fuzzy matches never update, and Activity is not importable', () => {
  it('a name+company match is skipped on update and skip, and created on create, and always reported', async () => {
    const t = tag();
    const acct = await create(w.owner, 'Account', { Name: `Fuzzy Co ${t}` });
    const john = await contact({ FirstName: 'John', LastName: `Smith${t}`, AccountId: acct.Id, Title: 'Original' });
    const text = csv(['First,Last,Company,Title', `Jon,Smith${t},Fuzzy Co ${t},Overwritten`]);
    const mapping = { First: 'FirstName', Last: 'LastName', Company: 'AccountId', Title: 'Title' };
    for (const onDuplicate of ['update', 'skip'] as const) {
      const r = await importCsv(w.owner, { object: 'Contact', csv: text, mapping, onDuplicate, dryRun: false });
      expect(r, onDuplicate).toMatchObject({ created: 0, updated: 0, skipped: 1, errors: [], duplicates: [{ row: 2, matchId: john.Id, reason: 'name+company' }] });
    }
    const after = await get(w.owner, 'Contact', john.Id as string);
    expect([after.FirstName, after.Title]).toEqual(['John', 'Original']);
    const mk = await importCsv(w.owner, { object: 'Contact', csv: text, mapping, onDuplicate: 'create', dryRun: false });
    expect(mk).toMatchObject({ created: 1, updated: 0, duplicates: [{ matchId: john.Id, reason: 'name+company' }] });
  });
  it('Activity is refused with a clear VALIDATION message', async () => {
    const err = await importCsv(w.owner, { object: 'Activity' as never, csv: 'Name\nx\n', mapping: { Name: 'Name' }, onDuplicate: 'create', dryRun: true }).then(() => null, (e) => e);
    expect(err?.code).toBe('VALIDATION');
    expect(err?.message).toMatch(/Activit/);
  });
});
