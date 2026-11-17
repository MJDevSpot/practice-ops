import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mergeRecords, resolveImportKey } from '../src/crm/data';
import { createPipeline, moveDeal } from '../src/crm/deals';
import {
  DEFAULT_STAGE_MAP, fileSource, importTwenty,
  type ReconciliationReport, type TwentyCompany, type TwentyNote, type TwentyOpportunity, type TwentyPerson, type TwentySource, type TwentyTask,
} from '../src/crm/import-twenty';
import { rows } from '../src/db/client';
import { create, get, resolve as resolveRecord } from '../src/platform/records';
import { uniq } from './fixtures';
import { world, type World } from './helpers';

const FIXTURES = resolve(__dirname, 'fixtures/twenty');
/** Fixture ids (see tests/fixtures/twenty/*.csv): UUIDs with a two-digit tail per record. */
const id = (p: string, n: string) => `${p}000000-0000-4000-8000-0000000000${n}`;
const C = (n: string) => id('0c', n), P = (n: string) => id('0e', n), O = (n: string) => id('0a', n), N = (n: string) => id('0b', n), T = (n: string) => id('0d', n);
const OTHER_MAP = { NEW: 'New', PROPOSAL: 'Proposal', CUSTOMER: 'Won' };

let w: World;
let other: string; // a second pipeline with its own stage names
beforeAll(async () => {
  w = await world();
  other = uniq('Twenty pipeline');
  await createPipeline(w.owner, {
    name: other,
    stages: [
      { name: 'New', probability: 10, group: 'Open', forecastCategory: 'Pipeline' },
      { name: 'Proposal', probability: 50, group: 'Open', forecastCategory: 'Best case', requiredFields: ['NextStep'] },
      { name: 'Won', probability: 100, group: 'Won', forecastCategory: 'Closed' },
    ],
  });
});

const count = async (table: string): Promise<number> =>
  Number((await rows<{ n: string }>(w.handle.db, sql`select count(*) as n from ${sql.raw(`"${table}"`)}`))[0]!.n);
const snapshot = async () => ({
  account: await count('account'), contact: await count('contact'), deal: await count('deal'),
  activity: await count('activity'), link: await count('activity_link'),
});
const linksOf = async (activity: string) =>
  (await rows<{ target_type: string; target_id: string }>(w.handle.db, sql`select "target_type", "target_id" from "activity_link" where "activity_id" = ${activity} and not "is_deleted"`))
    .map((l) => l.target_type).sort();

/** An in-memory source, for cases the shared fixture directory does not cover. */
function memSource(d: { companies?: TwentyCompany[]; people?: TwentyPerson[]; opportunities?: TwentyOpportunity[]; notes?: TwentyNote[]; tasks?: TwentyTask[] }): TwentySource {
  const it = <T>(xs: T[] = []): AsyncIterable<T> => (async function* () { yield* xs; })();
  return { companies: () => it(d.companies), people: () => it(d.people), opportunities: () => it(d.opportunities), notes: () => it(d.notes), tasks: () => it(d.tasks) };
}
/** Imports into the default Sales pipeline with the built-in stage map. */
const run = (source: TwentySource, dryRun: boolean) => importTwenty(w.owner, { source, dryRun });
const created = (o: ReconciliationReport['objects']) => Object.values(o).map((c) => c.created);

/** Writes a Twenty-style CSV (BOM, CRLF, quoted where needed). */
function csv(dir: string, file: string, headers: string[], recs: Record<string, string | undefined>[]): void {
  const esc = (v: string | undefined) => (v == null ? '' : /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  writeFileSync(join(dir, file), '﻿' + [headers.map(esc).join(','), ...recs.map((r) => headers.map((h) => esc(r[h])).join(','))].join('\r\n') + '\r\n', 'utf8');
}
const CB = ['Created by / Source', 'Created by / Name', 'Created by / Workspace Member', 'Created by / Context'];
const HEADERS = {
  company: ['Id', 'Name', 'Domain Name / Link Label', 'Domain Name / Link URL', 'Domain Name / Secondary Links', ...CB, 'Account Owner Id', 'Creation date', 'Linkedin / Link Label', 'Linkedin / Link URL', 'Linkedin / Secondary Links', 'Address / Address 1', 'Address / Address 2', 'Address / City', 'Address / State', 'Address / Country', 'Address / Post Code', 'Address / Latitude', 'Address / Longitude'],
  person: ['Id', 'Name / First Name', 'Name / Last Name', 'Emails / Primary Email', 'Emails / Additional Emails', ...CB, 'Company Id', 'Phones / Primary Phone Number', 'Phones / Primary Phone Country Code', 'Phones / Primary Phone Calling Code', 'Phones / Additional Phones', 'Creation date', 'Job Title', 'Linkedin / Link Label', 'Linkedin / Link URL', 'Linkedin / Secondary Links'],
  opportunity: ['Id', 'Name', 'Amount / Amount', 'Amount / Currency', ...CB, 'Close date', 'Company Id', 'Point of Contact Id'],
  note: ['Id', 'Title', 'Body / BlockNote', 'Body / Markdown', 'Body / TipTap', ...CB, 'Creation date'],
  task: ['Id', 'Title', 'Status', ...CB, 'Due Date', 'Assignee Id', 'Body / BlockNote', 'Body / Markdown', 'Body / TipTap', 'Creation date'],
  targets: ['Id', 'Targets'],
};

describe('Twenty import: the fixture export', () => {
  const source = fileSource(FIXTURES);
  let dry: ReconciliationReport;
  let applied: ReconciliationReport;
  let tag: string;

  beforeAll(async () => {
    tag = uniq('x').split(' ')[1]!;
    // Records that already exist in Practice Ops before the import: the same company (by domain) and person (by email).
    const cedar = await create(w.owner, 'Account', { Name: `Cedar Hollow Farms Inc ${tag}`, Domain: 'cedarhollow.example' });
    await create(w.owner, 'Contact', { FirstName: 'Daniel', LastName: `Ferris ${tag}`, Email: 'dan.ferris@cedarhollow.example', AccountId: cedar.Id });
  });

  it('dry run reports every object and writes nothing', async () => {
    const before = await snapshot();
    dry = await run(source, true);
    expect(await snapshot()).toEqual(before);
    expect(dry.dryRun).toBe(true);
    const o = dry.objects;
    expect(o.companies).toMatchObject({ source: 4, created: 2, updated: 0, matchedExisting: 1, skipped: 1, errors: [] });
    expect(o.people).toMatchObject({ source: 7, created: 4, updated: 0, matchedExisting: 1, skipped: 2, errors: [] });
    expect(o.opportunities).toMatchObject({ source: 11, created: 4, updated: 0, matchedExisting: 0, skipped: 3 });
    expect(o.opportunities.errors.map((e) => e.id).sort()).toEqual([O('02'), O('03'), O('06'), O('08')].sort());
    expect(o.notes).toMatchObject({ source: 6, created: 2, skipped: 3 });
    expect(o.notes.errors.map((e) => e.id)).toEqual([N('03')]);
    expect(o.tasks).toMatchObject({ source: 2, created: 2, skipped: 0, errors: [] });
    expect(dry.unresolved).toEqual([
      { object: 'people', id: P('05'), reference: `companyId:${C('ff')}` },
      { object: 'opportunities', id: O('04'), reference: `companyId:${C('fe')}` },
      { object: 'notes', id: N('02'), reference: `opportunity:${O('04')}` },
    ]);
  });

  it('skips System rows, and rows whose only targets are System rows, and reports them', () => {
    expect(dry.system).toEqual([
      { object: 'companies', id: C('09'), reason: 'System row' },
      { object: 'people', id: P('09'), reason: 'System row' },
      { object: 'opportunities', id: O('09'), reason: 'System row' },
      { object: 'opportunities', id: O('0b'), reason: 'Only System targets' },
      { object: 'notes', id: N('09'), reason: 'System row' },
      { object: 'notes', id: N('0a'), reason: 'Only System targets' },
    ]);
  });

  it('reports an unmapped stage, a missing stage requirement, a deal with no account or contact and a non-USD amount as row errors', () => {
    const errs = Object.fromEntries(dry.objects.opportunities.errors.map((e) => [e.id, e.message]));
    expect(errs[O('03')]).toMatch(/Limbo/);
    expect(errs[O('02')]).toMatch(/PrimaryContactId/);
    expect(errs[O('06')]).toMatch(/account or a (primary )?contact/i);
    expect(errs[O('08')]).toMatch(/EUR/);
  });

  it('counts the Lost deal given "Other" and the person given First Name as LastName', () => {
    expect(dry.lostReasonDefaulted).toEqual([O('07')]);
    expect(dry.lastNameFromFirst).toEqual([P('06')]);
    expect(dry.truncated).toEqual([]);
  });

  it('apply gives the same report as the dry run and writes the records', async () => {
    applied = await run(source, false);
    expect(applied).toEqual({ ...dry, dryRun: false });

    const harbor = (await resolveImportKey(w.owner, 'Account', `twenty:${C('01')}`))!;
    expect(harbor).toMatchObject({ Name: 'Harbor Lane Studio', Domain: 'harborlane.example' });
    const beacon = (await resolveImportKey(w.owner, 'Account', `twenty:${C('02')}`))!;
    expect(beacon.Domain).toBe('beacondental.example');
    expect(await resolveImportKey(w.owner, 'Account', `twenty:${C('09')}`)).toBeNull();

    const ada = (await resolveImportKey(w.owner, 'Contact', `twenty:${P('01')}`))!;
    expect(ada).toMatchObject({
      FirstName: 'Ada', LastName: 'Quinn', Email: 'ada@harborlane.example', Title: 'Owner', AccountId: harbor.Id,
      Phone: '+1 5125550101', LinkedInUrl: 'https://linkedin.com/in/adaquinn',
    });
    expect((await resolveImportKey(w.owner, 'Contact', `twenty:${P('02')}`))!.Phone).toBe('5125550102');
    const cher = (await resolveImportKey(w.owner, 'Contact', `twenty:${P('06')}`))!;
    expect(cher).toMatchObject({ FirstName: null, LastName: 'Cher', AccountId: beacon.Id });
    expect(await resolveImportKey(w.owner, 'Contact', `twenty:${P('09')}`)).toBeNull();
    expect(await resolveImportKey(w.owner, 'Contact', `twenty:${P('05')}`)).toBeNull();

    const deal = (await resolveImportKey(w.owner, 'Deal', `twenty:${O('01')}`))!;
    // Close date 2026-12-16T03:00Z is the evening of December 15 in Chicago.
    expect(deal).toMatchObject({ Name: 'Harbor Lane retainer', Amount: 1_200_000, CloseDate: '2026-12-15', AccountId: harbor.Id, PrimaryContactId: ada.Id, Status: 'Open' });
    expect((await get(w.owner, 'PipelineStage', deal.StageId as string)).Name).toBe('Qualification');
    expect((await get(w.owner, 'Pipeline', deal.PipelineId as string)).Name).toBe('Sales');
    const lost = (await resolveImportKey(w.owner, 'Deal', `twenty:${O('07')}`))!;
    expect(lost).toMatchObject({ Status: 'Lost', LostReason: 'Other', Amount: null });
    const won = (await resolveImportKey(w.owner, 'Deal', `twenty:${O('0a')}`))!;
    expect(won).toMatchObject({ Status: 'Won', Amount: 300_000, CloseDate: '2026-09-30' });
    for (const n of ['02', '03', '06', '08', '09', '0b']) expect(await resolveImportKey(w.owner, 'Deal', `twenty:${O(n)}`)).toBeNull();
  });

  it('links an existing match instead of duplicating it, and the deal on that contact uses it', async () => {
    const dan = (await resolveImportKey(w.owner, 'Contact', `twenty:${P('04')}`))!;
    expect(dan.LastName).toBe(`Ferris ${tag}`); // the existing record, not a new one
    const cedar = (await resolveImportKey(w.owner, 'Account', `twenty:${C('03')}`))!;
    expect(cedar.Name).toBe(`Cedar Hollow Farms Inc ${tag}`);
    const upsell = (await resolveImportKey(w.owner, 'Deal', `twenty:${O('05')}`))!;
    expect(upsell).toMatchObject({ Amount: 250_000, AccountId: null, PrimaryContactId: dan.Id });
    expect((await get(w.owner, 'PipelineStage', upsell.StageId as string)).Name).toBe('Discovery');
  });

  it('imports notes from the Markdown body only, with Chicago dates and links', async () => {
    const note = (await resolveImportKey(w.owner, 'Activity', `twenty:${N('01')}`))!;
    expect(note).toMatchObject({ Name: 'Kickoff call notes', Type: 'Note', Source: 'Import', Status: 'Completed', StartAt: '2026-10-01T14:00:00.000Z', OwnerId: w.owner.actor.userId });
    expect(note.Body).toBe('## Kickoff\n\nAgreed scope, a "soft" start in January, and weekly check-ins.\n- Owner: Ada\n- Budget: $12,000');
    expect(await linksOf(note.Id as string)).toEqual(['Account', 'Contact', 'Deal']);
    // A note on a person also links that person's account.
    const onBea = (await resolveImportKey(w.owner, 'Activity', `twenty:${N('04')}`))!;
    expect(onBea).toMatchObject({ Name: 'Bea asked for **two** quotes.', Body: 'Bea asked for **two** quotes.\nOne for each office.' });
    expect(await linksOf(onBea.Id as string)).toEqual(['Account', 'Contact']);
    expect(await resolveImportKey(w.owner, 'Activity', `twenty:${N('0a')}`)).toBeNull();
  });

  it('imports tasks: TODO is Open, DONE is Completed, DueDate in Chicago, falling back to the creation date', async () => {
    const task = (await resolveImportKey(w.owner, 'Activity', `twenty:${T('01')}`))!;
    expect(task).toMatchObject({ Type: 'Task', Status: 'Open', DueDate: '2026-11-20', Source: 'Import', Body: 'Draft and send.', OwnerId: w.owner.actor.userId });
    const done = (await resolveImportKey(w.owner, 'Activity', `twenty:${T('02')}`))!;
    expect(done).toMatchObject({ Type: 'Task', Status: 'Completed', DueDate: '2026-10-06', Body: null });
  });

  it('a rerun updates and creates nothing new', async () => {
    const before = await snapshot();
    const again = await run(source, false);
    expect(created(again.objects)).toEqual([0, 0, 0, 0, 0]);
    expect(again.objects.companies.updated + again.objects.companies.matchedExisting).toBe(3);
    expect(again.objects.opportunities.updated).toBe(4);
    expect(again.objects.opportunities.errors.map((e) => e.id).sort()).toEqual([O('02'), O('03'), O('06'), O('08')].sort());
    expect(again.lostReasonDefaulted).toEqual([]); // set only when the deal is created
    expect(await snapshot()).toEqual(before);
  });

  it('a rerun keeps the stage, pipeline and forecast category set in Practice Ops', async () => {
    const retainer = (await resolveImportKey(w.owner, 'Deal', `twenty:${O('01')}`))!;
    await moveDeal(w.owner, { deal: retainer.Id as string, stage: 'Discovery', values: { ForecastCategory: 'Best case' } });
    const upsell = (await resolveImportKey(w.owner, 'Deal', `twenty:${O('05')}`))!;
    const otherPipeline = await resolveRecord(w.owner, 'Pipeline', other);
    await moveDeal(w.owner, { deal: upsell.Id as string, stage: 'New', values: { PipelineId: otherPipeline.Id } });
    const moved = { retainer: (await get(w.owner, 'Deal', retainer.Id as string)), upsell: (await get(w.owner, 'Deal', upsell.Id as string)) };
    expect(moved.retainer.ForecastCategory).toBe('Best case');

    const again = await run(source, false);
    expect(again.objects.opportunities.updated).toBe(4);
    for (const [k, before] of Object.entries(moved)) {
      const after = await get(w.owner, 'Deal', before.Id as string);
      expect(after, k).toMatchObject({ StageId: before.StageId, PipelineId: before.PipelineId, ForecastCategory: before.ForecastCategory, Status: 'Open' });
    }
    expect((await get(w.owner, 'PipelineStage', (await get(w.owner, 'Deal', retainer.Id as string)).StageId as string)).Name).toBe('Discovery');
  });

  it('import, merge two imported contacts, re-import creates nothing', async () => {
    const bea = (await resolveImportKey(w.owner, 'Contact', `twenty:${P('02')}`))!;
    const bea2 = (await resolveImportKey(w.owner, 'Contact', `twenty:${P('03')}`))!;
    expect(bea.Id).not.toBe(bea2.Id);
    await mergeRecords(w.owner, { object: 'Contact', survivor: bea.Id as string, victim: bea2.Id as string });
    const before = await snapshot();
    const again = await run(source, false);
    expect(created(again.objects)).toEqual([0, 0, 0, 0, 0]);
    expect(await snapshot()).toEqual(before);
    // The merged-away key still resolves to the survivor, which the rerun left alone.
    expect((await resolveImportKey(w.owner, 'Contact', `twenty:${P('03')}`))!.Id).toBe(bea.Id);
    expect(again.objects.people.errors).toEqual([]);
  });
});

describe('Twenty import: rules', () => {
  const t = () => uniq('r').split(' ')[1]!;

  it('matches an existing contact by email and leaves the rest of that record alone', async () => {
    const tag = t();
    const email = `pat.${tag}@dupes.example`;
    const existing = await create(w.owner, 'Contact', { FirstName: 'Patricia', LastName: `Doe ${tag}`, Email: email });
    const report = await run(memSource({ people: [{ id: `p-${tag}`, firstName: 'Pat', lastName: 'Doe', email: email.toUpperCase() }] }), false);
    expect(report.objects.people).toMatchObject({ source: 1, created: 0, matchedExisting: 1 });
    const hit = (await resolveImportKey(w.owner, 'Contact', `twenty:p-${tag}`))!;
    expect(hit.Id).toBe(existing.Id);
    expect(hit.FirstName).toBe('Patricia');
  });

  it('does not match a similar name without an exact email or domain', async () => {
    const tag = t();
    await create(w.owner, 'Contact', { FirstName: 'Sam', LastName: `Rowe ${tag}`, Email: `sam.${tag}@a.example` });
    const report = await run(memSource({ people: [{ id: `p-${tag}`, firstName: 'Sam', lastName: `Rowe ${tag}`, email: `sam.${tag}@b.example` }] }), false);
    expect(report.objects.people).toMatchObject({ created: 1, matchedExisting: 0 });
  });

  it('the built-in stage map sends every Twenty stage to the Sales pipeline', async () => {
    expect(DEFAULT_STAGE_MAP).toEqual({ Qualified: 'Qualification', Discovery: 'Discovery', Proposal: 'Proposal', Resolution: 'Negotiation', Won: 'Won', Lost: 'Lost' });
    const tag = t();
    const company = { id: `c-${tag}`, name: `Stages ${tag}` };
    const person = { id: `p-${tag}`, firstName: 'Stage', lastName: `Tester ${tag}`, companyId: company.id };
    const opportunities = Object.keys(DEFAULT_STAGE_MAP).map((stage) => ({
      id: `o-${stage}-${tag}`, name: `${stage} ${tag}`, stage, amount: '100', closeDate: '2027-01-01T18:00:00.000Z', companyId: company.id, pointOfContactId: person.id,
    }));
    const report = await run(memSource({ companies: [company], people: [person], opportunities }), false);
    expect(report.objects.opportunities).toMatchObject({ created: 6, errors: [] });
    for (const [from, to] of Object.entries(DEFAULT_STAGE_MAP)) {
      const d = (await resolveImportKey(w.owner, 'Deal', `twenty:o-${from}-${tag}`))!;
      expect((await get(w.owner, 'PipelineStage', d.StageId as string)).Name).toBe(to);
    }
    expect(report.lostReasonDefaulted).toEqual([`o-Lost-${tag}`]);
  });

  it('enforces other stage requirements: Resolution without a contact, Won without a close date', async () => {
    const tag = t();
    const company = { id: `c-${tag}`, name: `Reqs ${tag}` };
    const report = await run(memSource({ companies: [company], opportunities: [
      { id: `o1-${tag}`, name: `Negotiation ${tag}`, stage: 'Resolution', amount: '100', closeDate: '2027-01-01T18:00:00.000Z', companyId: company.id },
      { id: `o2-${tag}`, name: `Won ${tag}`, stage: 'Won', amount: '100', closeDate: '', companyId: company.id },
      { id: `o3-${tag}`, name: `No stage ${tag}`, closeDate: '2027-01-01T18:00:00.000Z', companyId: company.id },
    ] }), false);
    expect(report.objects.opportunities.created).toBe(0);
    const errs = report.objects.opportunities.errors;
    expect(errs.map((e) => e.id)).toEqual([`o1-${tag}`, `o2-${tag}`, `o3-${tag}`]);
    expect(errs[0]!.message).toMatch(/PrimaryContactId/);
    expect(errs[1]!.message).toMatch(/CloseDate/);
    expect(errs[2]!.message).toMatch(/no stage/i);
    expect(report.lostReasonDefaulted).toEqual([]);
  });

  it('a stageMap and pipeline input override the defaults; a map to a stage the pipeline lacks is a row error', async () => {
    const tag = t();
    const company = { id: `c-${tag}`, name: `Other pipeline ${tag}` };
    const base = { amount: '1000', closeDate: '2027-01-01T18:00:00.000Z', companyId: company.id };
    const report = await importTwenty(w.owner, {
      source: memSource({ companies: [company], opportunities: [
        { id: `o1-${tag}`, name: `New ${tag}`, stage: 'NEW', ...base },
        { id: `o2-${tag}`, name: `Needs next step ${tag}`, stage: 'PROPOSAL', ...base },
        { id: `o3-${tag}`, name: `Unknown ${tag}`, stage: 'LIMBO', ...base },
        { id: `o4-${tag}`, name: `Ghost ${tag}`, stage: 'GHOST', ...base },
      ] }),
      stageMap: { ...OTHER_MAP, GHOST: 'No such stage' }, pipeline: other, dryRun: false,
    });
    expect(report.objects.opportunities.created).toBe(1);
    const errs = Object.fromEntries(report.objects.opportunities.errors.map((e) => [e.id, e.message]));
    expect(errs[`o2-${tag}`]).toMatch(/NextStep/);
    expect(errs[`o3-${tag}`]).toMatch(/LIMBO/);
    expect(errs[`o4-${tag}`]).toMatch(/No such stage/);
    const d = (await resolveImportKey(w.owner, 'Deal', `twenty:o1-${tag}`))!;
    expect((await get(w.owner, 'Pipeline', d.PipelineId as string)).Name).toBe(other);
  });

  it('amounts: whole dollars to cents, USD or empty currency only, text that is not a number is an error', async () => {
    const tag = t();
    const company = { id: `c-${tag}`, name: `Amounts ${tag}` };
    const base = { stage: 'Qualified', closeDate: '2027-01-01T18:00:00.000Z', companyId: company.id };
    const report = await run(memSource({ companies: [company], opportunities: [
      { id: `usd-${tag}`, name: `USD ${tag}`, amount: '500', currency: 'USD', ...base },
      { id: `none-${tag}`, name: `No currency ${tag}`, amount: '12000', currency: '', ...base },
      { id: `empty-${tag}`, name: `No amount ${tag}`, amount: '', currency: '', ...base },
      { id: `eur-${tag}`, name: `Euro ${tag}`, amount: '1000', currency: 'EUR', ...base },
      { id: `bad-${tag}`, name: `Bad ${tag}`, amount: 'lots', currency: 'USD', ...base },
    ] }), false);
    expect(report.objects.opportunities.created).toBe(3);
    expect(report.objects.opportunities.errors.map((e) => e.id)).toEqual([`eur-${tag}`, `bad-${tag}`]);
    expect(report.objects.opportunities.errors[0]!.message).toMatch(/EUR/);
    expect((await resolveImportKey(w.owner, 'Deal', `twenty:usd-${tag}`))!.Amount).toBe(50_000);
    expect((await resolveImportKey(w.owner, 'Deal', `twenty:none-${tag}`))!.Amount).toBe(1_200_000);
    expect((await resolveImportKey(w.owner, 'Deal', `twenty:empty-${tag}`))!.Amount).toBeNull();
  });

  it('dates: Close date and Due Date are the calendar date in America/Chicago', async () => {
    const tag = t();
    const company = { id: `c-${tag}`, name: `Dates ${tag}` };
    const report = await run(memSource({
      companies: [company],
      opportunities: [{ id: `o-${tag}`, name: `New year ${tag}`, stage: 'Qualified', closeDate: '2027-01-01T05:30:00.000Z', companyId: company.id }],
      tasks: [
        { id: `t1-${tag}`, title: 'Late', status: 'TODO', dueDate: '2026-11-14T04:00:00.000Z', createdAt: '2026-11-01T12:00:00.000Z', targets: [{ companyId: company.id }] },
        { id: `t2-${tag}`, title: 'No due date', status: 'IN_PROGRESS', dueDate: '', createdAt: '2026-07-01T04:59:00.000Z', targets: [{ companyId: company.id }] },
      ],
    }), false);
    expect(report.objects.tasks.errors).toEqual([]);
    expect((await resolveImportKey(w.owner, 'Deal', `twenty:o-${tag}`))!.CloseDate).toBe('2026-12-31');
    expect((await resolveImportKey(w.owner, 'Activity', `twenty:t1-${tag}`))!).toMatchObject({ DueDate: '2026-11-13', Status: 'Open' });
    expect((await resolveImportKey(w.owner, 'Activity', `twenty:t2-${tag}`))!).toMatchObject({ DueDate: '2026-06-30', Status: 'Open' });
  });

  it('phones: calling code and number are joined when both exist', async () => {
    const tag = t();
    const report = await run(memSource({ people: [
      { id: `p1-${tag}`, firstName: 'A', lastName: `Both ${tag}`, phoneCallingCode: '+44', phoneNumber: '2071234567' },
      { id: `p2-${tag}`, firstName: 'B', lastName: `Number ${tag}`, phoneNumber: '5125550199' },
      { id: `p3-${tag}`, firstName: 'C', lastName: `Code only ${tag}`, phoneCallingCode: '+1' },
    ] }), false);
    expect(report.objects.people.created).toBe(3);
    expect((await resolveImportKey(w.owner, 'Contact', `twenty:p1-${tag}`))!.Phone).toBe('+44 2071234567');
    expect((await resolveImportKey(w.owner, 'Contact', `twenty:p2-${tag}`))!.Phone).toBe('5125550199');
    expect((await resolveImportKey(w.owner, 'Contact', `twenty:p3-${tag}`))!.Phone).toBeNull();
  });

  it('a person with no last name gets the first name as LastName and is reported; one with no name is an error', async () => {
    const tag = t();
    const report = await run(memSource({ people: [
      { id: `p1-${tag}`, firstName: `Prince${tag}`, lastName: '' },
      { id: `p2-${tag}`, firstName: '', lastName: '' },
    ] }), false);
    expect(report.lastNameFromFirst).toEqual([`p1-${tag}`]);
    expect(report.objects.people.errors.map((e) => e.id)).toEqual([`p2-${tag}`]);
    expect((await resolveImportKey(w.owner, 'Contact', `twenty:p1-${tag}`))!).toMatchObject({ FirstName: null, LastName: `Prince${tag}` });
  });

  it('caps a Markdown body at the LongText limit and reports the truncation', async () => {
    const tag = t();
    const company = { id: `c-${tag}`, name: `Long ${tag}` };
    const long = `${'word '.repeat(5000)}`.trim(); // 24,999 characters
    const report = await run(memSource({ companies: [company], notes: [
      { id: `n-${tag}`, title: '', body: long, createdAt: '2026-10-01T14:00:00.000Z', targets: [{ companyId: company.id }] },
    ] }), false);
    expect(report.truncated).toEqual([{ object: 'notes', id: `n-${tag}`, field: 'Body', length: long.length }]);
    const note = (await resolveImportKey(w.owner, 'Activity', `twenty:n-${tag}`))!;
    expect((note.Body as string).length).toBeLessThanOrEqual(20000);
    expect((note.Body as string).length).toBeGreaterThan(19990);
    expect((note.Name as string).length).toBeLessThanOrEqual(80);
  });

  it('a System row is skipped, and a row whose remaining targets are real still imports', async () => {
    const tag = t();
    const sys = { id: `cs-${tag}`, name: `Sample ${tag}`, createdBy: 'System' };
    const real = { id: `cr-${tag}`, name: `Real ${tag}`, createdBy: 'Morgan Jones' };
    const report = await run(memSource({
      companies: [sys, real],
      people: [{ id: `p-${tag}`, firstName: 'Mixed', lastName: `Person ${tag}`, companyId: sys.id }],
      notes: [{ id: `n-${tag}`, title: 'Both', createdAt: '2026-10-01T14:00:00.000Z', targets: [{ companyId: sys.id }, { companyId: real.id }] }],
    }), false);
    expect(report.system).toEqual([{ object: 'companies', id: sys.id, reason: 'System row' }]);
    expect(report.unresolved).toEqual([]);
    expect((await resolveImportKey(w.owner, 'Contact', `twenty:p-${tag}`))!.AccountId).toBeNull();
    const note = (await resolveImportKey(w.owner, 'Activity', `twenty:n-${tag}`))!;
    expect(await linksOf(note.Id as string)).toEqual(['Account']);
  });

  it('a note with several targets keeps the ones that resolve and reports the dropped ones', async () => {
    const tag = t();
    const company = { id: `c-${tag}`, name: `Partial ${tag}` };
    const report = await run(memSource({
      companies: [company],
      opportunities: [{ id: `o-${tag}`, name: `Broken ${tag}`, stage: 'Resolution', amount: '100', closeDate: '2027-01-01T18:00:00.000Z', companyId: company.id }],
      notes: [
        { id: `n-${tag}`, title: 'Kickoff', body: 'Both targets', createdAt: '2026-10-01T15:00:00.000Z', targets: [{ companyId: company.id }, { opportunityId: `o-${tag}` }] },
        { id: `n2-${tag}`, title: 'Only broken', body: 'x', createdAt: '2026-10-01T15:00:00.000Z', targets: [{ opportunityId: `o-${tag}` }] },
      ],
    }), false);
    expect(report.objects.opportunities.errors.map((e) => e.id)).toEqual([`o-${tag}`]); // Resolution needs a contact
    expect(report.objects.notes).toMatchObject({ source: 2, created: 1, skipped: 1 });
    const note = (await resolveImportKey(w.owner, 'Activity', `twenty:n-${tag}`))!;
    expect(await linksOf(note.Id as string)).toEqual(['Account']);
    expect(await resolveImportKey(w.owner, 'Activity', `twenty:n2-${tag}`)).toBeNull();
    expect(report.unresolved).toEqual([
      { object: 'notes', id: `n-${tag}`, reference: `opportunity:o-${tag}` },
      { object: 'notes', id: `n2-${tag}`, reference: `opportunity:o-${tag}` },
    ]);
  });

  it('a deal with no close date imports while open', async () => {
    const tag = t();
    const company = { id: `c-${tag}`, name: `Undated ${tag}` };
    const report = await run(memSource({ companies: [company], opportunities: [{ id: `o-${tag}`, name: `Early ${tag}`, stage: 'Qualified', amount: '', closeDate: '', companyId: company.id }] }), false);
    expect(report.objects.opportunities).toMatchObject({ created: 1, errors: [] });
    expect((await resolveImportKey(w.owner, 'Deal', `twenty:o-${tag}`))!.CloseDate ?? null).toBeNull();
  });

  it('a dangling company reference is reported and the row is skipped', async () => {
    const tag = t();
    const report = await run(memSource({ people: [{ id: `p-${tag}`, firstName: 'Dee', lastName: 'Lost', companyId: `gone-${tag}` }] }), false);
    expect(report.objects.people).toMatchObject({ source: 1, created: 0, skipped: 1, errors: [] });
    expect(report.unresolved).toEqual([{ object: 'people', id: `p-${tag}`, reference: `companyId:gone-${tag}` }]);
  });

  it('a failed row rolls back its own writes but not the rest of the run', async () => {
    const tag = t();
    const report = await run(memSource({
      companies: [{ id: `c-${tag}`, name: `Rollback ${tag}` }],
      opportunities: [
        { id: `bad-${tag}`, name: `Bad ${tag}`, stage: 'Limbo', closeDate: '2027-01-01T18:00:00.000Z', companyId: `c-${tag}` },
        { id: `ok-${tag}`, name: `Fine ${tag}`, stage: 'Qualified', closeDate: '2027-01-01T18:00:00.000Z', companyId: `c-${tag}` },
      ],
    }), false);
    expect(report.objects.opportunities).toMatchObject({ created: 1 });
    expect(await resolveImportKey(w.owner, 'Deal', `twenty:ok-${tag}`)).not.toBeNull();
  });

  it('refuses to run without a known pipeline', async () => {
    await expect(importTwenty(w.owner, { source: memSource({}), pipeline: 'No such pipeline', dryRun: true })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('fileSource', () => {
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'twenty-src-')); dirs.push(d); return d; };
  const all = async <T>(xs: AsyncIterable<T>): Promise<T[]> => { const out: T[] = []; for await (const x of xs) out.push(x); return out; };

  it('reads the fixture export: BOM, quoted multi-line Markdown, joined stages and targets', async () => {
    const s = fileSource(FIXTURES);
    const companies = await all(s.companies());
    expect(companies[0]).toMatchObject({ id: C('01'), name: 'Harbor Lane Studio', domain: 'https://harborlane.example', createdBy: 'Morgan Jones' });
    const people = await all(s.people());
    expect(people[0]).toMatchObject({ id: P('01'), firstName: 'Ada', lastName: 'Quinn', phoneNumber: '5125550101', phoneCallingCode: '+1', linkedinUrl: 'linkedin.com/in/adaquinn', companyId: C('01') });
    const opps = await all(s.opportunities());
    expect(opps.find((o) => o.id === O('07'))).toMatchObject({ stage: 'Lost', amount: '', closeDate: '2026-10-31T18:00:00.000Z' });
    const notes = await all(s.notes());
    expect(notes[0]!.body).toContain('\n- Budget: $12,000');
    expect(notes[0]!.targets).toEqual([{ companyId: C('01') }, { personId: P('01') }, { opportunityId: O('01') }]);
    expect(notes.find((n) => n.id === N('03'))!.targets).toEqual([]);
    const tasks = await all(s.tasks());
    expect(tasks[0]).toMatchObject({ status: 'TODO', dueDate: '2026-11-21T02:00:00.000Z', targets: [{ personId: P('02') }] });
  });

  it('reads columns by header name, and a missing file is an empty object', async () => {
    const dir = tmp();
    // Columns in another order than the export, and only some of them.
    csv(dir, 'company.csv', ['Name', 'Created by / Name', 'Id'], [{ Id: 'x', Name: 'X', 'Created by / Name': 'Morgan Jones' }]);
    const s = fileSource(dir);
    expect(await all(s.companies())).toEqual([expect.objectContaining({ id: 'x', name: 'X', createdBy: 'Morgan Jones' })]);
    expect(await all(s.people())).toEqual([]);
    expect(await all(s.notes())).toEqual([]);
  });

  it('refuses a file with no Id column', async () => {
    const dir = tmp();
    csv(dir, 'person.csv', ['Name / First Name'], [{ 'Name / First Name': 'A' }]);
    await expect(all(fileSource(dir).people())).rejects.toMatchObject({ code: 'VALIDATION' });
  });
});

describe('Twenty import: volume', () => {
  it('imports an export of about 50 companies, 85 people, 20 opportunities, 110 notes and 20 tasks; dry run equals apply', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'twenty-volume-'));
    try {
      const by = { 'Created by / Name': 'Morgan Jones', 'Created by / Source': 'MANUAL' };
      const companies = Array.from({ length: 50 }, (_, i) => ({ Id: randomUUID(), Name: `Volume Co ${i} ${randomUUID().slice(0, 6)}`, 'Domain Name / Link URL': `https://vol-${randomUUID().slice(0, 8)}.example`, ...by }));
      const people = Array.from({ length: 85 }, (_, i) => ({
        Id: randomUUID(), 'Name / First Name': `First${i}`, 'Name / Last Name': i % 17 ? `Last${i}` : '', 'Emails / Primary Email': `p${i}.${randomUUID().slice(0, 8)}@vol.example`,
        'Company Id': companies[i % 50]!.Id, 'Phones / Primary Phone Number': '5125550100', 'Phones / Primary Phone Calling Code': '+1', ...by,
      }));
      const stages = ['Qualified', 'Discovery', 'Proposal', 'Resolution', 'Won', 'Lost'];
      const opps = Array.from({ length: 20 }, (_, i) => ({
        Id: randomUUID(), Name: `Volume deal ${i}`, 'Amount / Amount': String(1000 + i), 'Amount / Currency': 'USD', 'Close date': '2027-01-15T18:00:00.000Z',
        'Company Id': companies[i]!.Id, 'Point of Contact Id': people[i]!.Id, ...by, Stage: stages[i % 6]!,
      }));
      const notes = Array.from({ length: 110 }, (_, i) => ({ Id: randomUUID(), Title: `Note ${i}`, 'Body / Markdown': `Line one ${i}\n\n- point, "quoted"`, 'Creation date': '2026-10-01T14:00:00.000Z', ...by }));
      const tasks = Array.from({ length: 20 }, (_, i) => ({ Id: randomUUID(), Title: `Task ${i}`, Status: i % 2 ? 'DONE' : 'TODO', 'Due Date': '2026-12-01T18:00:00.000Z', 'Creation date': '2026-10-01T14:00:00.000Z', ...by }));
      csv(dir, 'company.csv', HEADERS.company, companies);
      csv(dir, 'person.csv', HEADERS.person, people);
      csv(dir, 'opportunity.csv', HEADERS.opportunity, opps);
      csv(dir, 'opportunity-stages.csv', ['Id', 'Stage'], opps);
      csv(dir, 'note.csv', HEADERS.note, notes);
      csv(dir, 'task.csv', HEADERS.task, tasks);
      csv(dir, 'note-targets.csv', HEADERS.targets, notes.map((n, i) => ({ Id: n.Id, Targets: `person:${people[i % 85]!.Id};company:${companies[i % 50]!.Id}${i < 20 ? `;opportunity:${opps[i]!.Id}` : ''}` })));
      csv(dir, 'task-targets.csv', HEADERS.targets, tasks.map((x, i) => ({ Id: x.Id, Targets: `opportunity:${opps[i]!.Id}` })));

      const source = fileSource(dir);
      const before = await snapshot();
      const started = Date.now();
      const dry = await run(source, true);
      expect(await snapshot()).toEqual(before);
      const applied = await run(source, false);
      const elapsed = Date.now() - started;
      expect(applied).toEqual({ ...dry, dryRun: false });
      expect(created(applied.objects)).toEqual([50, 85, 20, 110, 20]);
      expect(Object.values(applied.objects).flatMap((c) => c.errors)).toEqual([]);
      expect(applied.lastNameFromFirst).toHaveLength(5);
      expect(applied.lostReasonDefaulted).toHaveLength(3);
      expect(elapsed).toBeLessThan(120_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});

describe('scripts/import-twenty.mts', () => {
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

  // Each call starts tsx, which compiles the importer and the platform: slow on a loaded machine (6.F: the first test timed
  // out at 30 s and a CLI call passed 120 s while other test files ran). Generous limits; the assertions are unchanged.
  const SCRIPT_TIMEOUT = 240_000;
  function runScript(args: string[], env: Record<string, string>, script = 'scripts/import-twenty.mts'): { status: number; out: string } {
    const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(DATABASE_URL|VERCEL_ENV|PGLITE_DIR|OPS_)/.test(k)));
    try {
      const out = execFileSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', script, ...args], { env: { ...base, ...env } as NodeJS.ProcessEnv, encoding: 'utf8', timeout: SCRIPT_TIMEOUT, stdio: ['ignore', 'pipe', 'pipe'] as const });
      return { status: 0, out };
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string };
      return { status: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
    }
  }
  // The JSON report comes first, then a plain-text summary.
  const report = (out: string) => JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('\n}') + 2)) as ReconciliationReport;

  it('refuses to run when VERCEL_ENV is set, before opening any database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'twenty-refuse-'));
    dirs.push(dir);
    const pglite = join(dir, 'pglite');
    const r = runScript([FIXTURES], { VERCEL_ENV: 'production', PGLITE_DIR: pglite });
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/VERCEL_ENV/);
    expect(existsSync(pglite)).toBe(false); // no database was opened
  }, SCRIPT_TIMEOUT);

  it('defaults to a dry run into Sales with the built-in map; --stage-map overrides; --apply writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'twenty-cli-'));
    dirs.push(dir);
    const env = { PGLITE_DIR: join(dir, 'pglite'), OPS_OWNER_EMAIL: 'owner@example.test' };
    const prep = runScript([], env, 'tests/fixtures/twenty/prepare-db.mts');
    expect(prep.status, prep.out).toBe(0);

    const dry = runScript([FIXTURES], env);
    expect(dry.status, dry.out).toBe(0);
    const dryReport = report(dry.out);
    expect(dryReport).toMatchObject({ dryRun: true, objects: { companies: { source: 4 }, opportunities: { created: 4 } } });

    const mapped = [FIXTURES, '--pipeline', 'Sales', '--stage-map', join(FIXTURES, 'stage-map.json')];
    const dryMapped = runScript(mapped, env);
    expect(dryMapped.status, dryMapped.out).toBe(0);
    expect(report(dryMapped.out).objects.opportunities.created).toBe(5); // Limbo -> Discovery

    const real = runScript([...mapped, '--apply'], env);
    expect(real.status, real.out).toBe(0);
    expect(dry.out).toMatch(/Dry run \(nothing saved\):\n {2}companies +\d+ created, .* of 4 in the export/);
    expect(real.out).toMatch(/\nApplied:\n/);
    expect(report(real.out)).toEqual({ ...report(dryMapped.out), dryRun: false });

    const bad = runScript([FIXTURES, '--pipeline', 'No such pipeline'], env);
    expect(bad.status).not.toBe(0);
    expect(bad.out).toMatch(/NOT_FOUND/);
    const usage = runScript([], env);
    expect(usage.status).not.toBe(0);
    expect(usage.out).toMatch(/usage/);
  }, 8 * SCRIPT_TIMEOUT); // seven script runs
});
