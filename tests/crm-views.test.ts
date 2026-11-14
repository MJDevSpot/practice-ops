import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { bulkUpdate, deleteView, exportView, listViews, runView, saveView } from '../src/crm/views';
import { rows } from '../src/db/client';
import { grantPermission } from '../src/domain/access';
import type { Ctx } from '../src/platform/context';
import { create, get, query } from '../src/platform/records';
import { uniq } from './fixtures';
import { world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let pipelineId: string;
let stageId: string;
beforeAll(async () => {
  w = await world();
  const [r] = await rows<{ pid: string; sid: string }>(w.handle.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p join "pipeline_stage" s on s."pipeline_id" = p."id" where p."is_default" and s."name" = 'Qualification'`);
  pipelineId = r!.pid;
  stageId = r!.sid;
});

async function userWith(name: string, perms: string[]): Promise<Ctx> {
  const email = `${name.toLowerCase()}-${Math.random().toString(36).slice(2, 8)}@example.test`;
  const u = await create(w.owner, 'User', { FirstName: name, Email: email, UserType: 'Employee' });
  for (const permission of perms) await grantPermission(w.owner, { user: u.Id as string, permission });
  return w.as(email);
}
let dealAccount: string | undefined;
const deal = async (ctx: Ctx, name: string, extra: Record<string, unknown> = {}) =>
  create(ctx, 'Deal', { Name: name, AccountId: (dealAccount ??= (await create(w.owner, 'Account', { Name: 'Views deal account' })).Id as string), PipelineId: pipelineId, StageId: stageId, CloseDate: '2026-12-31', Amount: 500000, ...extra });
const listView = (ctx: Ctx, name: string, extra: Record<string, unknown> = {}) =>
  saveView(ctx, { object: 'Contact', name, viewType: 'List', visibility: 'Private', ...extra });

describe('saveView / listViews / runView', () => {
  it('keeps a private view invisible to everyone else', async () => {
    const other = await userWith('Pat', ['crm.view']);
    const mine = await listView(w.owner, uniq('Mine'));
    expect((await listViews(w.owner, 'Contact')).map((v) => v.Id)).toContain(mine.Id);
    expect((await listViews(other, 'Contact')).map((v) => v.Id)).not.toContain(mine.Id);
    expect(await code(runView(other, { view: mine.Id as string }))).toBe('NOT_FOUND');
    expect(await code(saveView(other, { id: mine.Id as string, object: 'Contact', name: 'x', viewType: 'List', visibility: 'Shared' }))).toBe('NOT_FOUND');
  });

  it('shows a shared view to others, and runs it as the runner so only their rows come back', async () => {
    const pat = await userWith('Pat', ['crm.view', 'crm.manageDeals']);
    const tag = uniq('Shared');
    const d1 = await deal(w.owner, `${tag} owner deal`);
    const d2 = await deal(pat, `${tag} pat deal`);
    const view = await saveView(w.owner, {
      object: 'Deal', name: tag, viewType: 'List', visibility: 'Shared',
      filters: [{ field: 'Name', op: 'contains', value: tag }], columns: ['Name', 'Amount'], sort: [{ field: 'Name', dir: 'asc' }],
    });
    expect((await listViews(pat, 'Deal')).map((v) => v.Id)).toContain(view.Id);
    expect((await listViews(pat, 'Contact')).map((v) => v.Id)).not.toContain(view.Id);
    const ownerRun = await runView(w.owner, { view: view.Id as string });
    expect(ownerRun.rows.map((r) => r.Id)).toEqual([d1.Id, d2.Id]);
    const patRun = await runView(pat, { view: view.Id as string });
    expect(patRun.rows.map((r) => r.Id)).toEqual([d2.Id]);
    // Pat has no money.viewRevenue: the Amount column is not shown to them.
    expect(patRun.rows[0]).not.toHaveProperty('Amount');
    expect(ownerRun.rows[0]).toHaveProperty('Amount');
  });

  it('refuses unknown, hidden and badly typed filters, columns and sorts', async () => {
    const pat = await userWith('Pat', ['crm.view', 'crm.manageDeals']);
    expect(await code(listView(w.owner, uniq('V'), { columns: ['Name', 'Nope'] }))).toBe('VALIDATION');
    expect(await code(listView(w.owner, uniq('V'), { filters: [{ field: 'Nope', value: 1 }] }))).toBe('VALIDATION');
    expect(await code(listView(w.owner, uniq('V'), { sort: [{ field: 'Nope' }] }))).toBe('VALIDATION');
    expect(await code(listView(w.owner, uniq('V'), { filters: [{ field: 'Name', op: 'bogus' }] }))).toBe('VALIDATION');
    expect(await code(listView(w.owner, uniq('V'), { columns: 'Name' as unknown as string[] }))).toBe('VALIDATION');
    expect(await code(listView(w.owner, '  '))).toBe('VALIDATION');
    // A hidden field is refused the same way.
    const dealView = (ctx: Ctx, extra: Record<string, unknown>) => saveView(ctx, { object: 'Deal', name: uniq('D'), viewType: 'List', visibility: 'Private', ...extra });
    expect(await code(dealView(pat, { columns: ['Amount'] }))).toBe('VALIDATION');
    expect(await code(dealView(pat, { filters: [{ field: 'Amount', op: 'gt', value: 1 }] }))).toBe('VALIDATION');
    expect(await code(dealView(w.owner, { columns: ['Name', 'Amount'] }))).toBe('OK');
  });

  it('allows Custom.X fields that exist and refuses ones that do not', async () => {
    const api = `Tier${Math.random().toString(36).slice(2, 6)}`;
    await create(w.owner, 'CustomField', { ObjectName: 'Account', ApiName: api, Label: 'Tier', Kind: 'Text' });
    const acc = (extra: Record<string, unknown>) => saveView(w.owner, { object: 'Account', name: uniq('A'), viewType: 'List', visibility: 'Private', ...extra });
    expect(await code(acc({ columns: ['Name', `Custom.${api}`], filters: [{ field: `Custom.${api}`, op: 'contains', value: 'g' }], sort: [{ field: `Custom.${api}` }] }))).toBe('OK');
    expect(await code(acc({ columns: ['Custom.Missing'] }))).toBe('VALIDATION');
    expect(await code(acc({ filters: [{ field: 'Custom.Missing', value: 'x' }] }))).toBe('VALIDATION');
  });

  it('needs crm.view and read access to the view object', async () => {
    const nobody = await userWith('Nia', []);
    expect(await code(listView(nobody, uniq('V')))).toBe('PERMISSION_DENIED');
    expect(await code(listViews(nobody, 'Contact'))).toBe('PERMISSION_DENIED');
    expect(await code(saveView(w.owner, { object: 'Bogus' as 'Contact', name: 'x', viewType: 'List', visibility: 'Private' }))).toBe('VALIDATION');
  });

  it('needs a picklist or StageId groupBy for a board, and returns group counts', async () => {
    const board = (extra: Record<string, unknown>) => saveView(w.owner, { object: 'Deal', name: uniq('B'), viewType: 'Board', visibility: 'Private', ...extra });
    expect(await code(board({}))).toBe('VALIDATION');
    expect(await code(board({ groupBy: 'Name' }))).toBe('VALIDATION');
    expect(await code(board({ groupBy: 'Nope' }))).toBe('VALIDATION');
    const tag = uniq('Board');
    await deal(w.owner, `${tag} a`);
    await deal(w.owner, `${tag} b`);
    await deal(w.owner, `${tag} c`);
    const byStage = await board({ groupBy: 'StageId', filters: [{ field: 'Name', op: 'contains', value: tag }] });
    const run = await runView(w.owner, { view: byStage.Id as string, limit: 2 });
    expect(run.rows).toHaveLength(2);
    expect(run.next).not.toBeNull();
    expect(run.groups).toEqual([{ key: stageId, count: 3 }]);
    const byForecast = await board({ groupBy: 'ForecastCategory', filters: [{ field: 'Name', op: 'contains', value: tag }] });
    const r2 = await runView(w.owner, { view: byForecast.Id as string });
    expect(r2.groups?.reduce((n, g) => n + g.count, 0)).toBe(3);
    const list = await listView(w.owner, uniq('L'));
    expect((await runView(w.owner, { view: list.Id as string })).groups).toBeUndefined();
  });

  it('lets only the owner or crm.configure change a shared view', async () => {
    const pat = await userWith('Pat', ['crm.view']);
    const lead = await userWith('Lee', ['crm.view', 'crm.configure']);
    const shared = await listView(w.owner, uniq('Team'), { visibility: 'Shared' });
    const edit = (ctx: Ctx, name: string) => saveView(ctx, { id: shared.Id as string, object: 'Contact', name, viewType: 'List', visibility: 'Shared' });
    expect(await code(edit(pat, 'Pat was here'))).toBe('PERMISSION_DENIED');
    expect(await code(edit(lead, 'Renamed by lead'))).toBe('OK');
    expect((await get(w.owner, 'SavedView', shared.Id as string)).Name).toBe('Renamed by lead');
    expect(await code(edit(w.owner, 'Owner again'))).toBe('OK');
    // The object of a view cannot change.
    expect(await code(saveView(w.owner, { id: shared.Id as string, object: 'Account', name: 'x', viewType: 'List', visibility: 'Shared' }))).toBe('VALIDATION');
    // Your own view needs nothing extra.
    const mine = await listView(pat, uniq('Pat view'), { visibility: 'Shared' });
    expect(await code(saveView(pat, { id: mine.Id as string, object: 'Contact', name: 'Pat renamed', viewType: 'List', visibility: 'Private' }))).toBe('OK');
    // SavedView has no generic write.
    expect(await code(create(pat, 'SavedView', { Name: 'x', ObjectName: 'Contact', ViewType: 'List' }))).toBe('UNSUPPORTED');
  });
});

describe('bulkUpdate', () => {
  it('reports the same on a dry run as on the real run, and only the real run writes', async () => {
    const tag = uniq('Bulk');
    const ids = [(await deal(w.owner, `${tag} 1`)).Id as string, (await deal(w.owner, `${tag} 2`)).Id as string];
    const values = { NextStep: 'Call back' };
    const dry = await bulkUpdate(w.owner, { object: 'Deal', ids, values, dryRun: true });
    expect((await get(w.owner, 'Deal', ids[0]!)).NextStep).toBeNull();
    const real = await bulkUpdate(w.owner, { object: 'Deal', ids, values, dryRun: false });
    expect(real).toEqual(dry);
    expect(real).toEqual({ changed: 2, errors: [] });
    for (const id of ids) expect((await get(w.owner, 'Deal', id)).NextStep).toBe('Call back');
    // Writing the same values again changes nothing.
    expect(await bulkUpdate(w.owner, { object: 'Deal', ids, values, dryRun: false })).toEqual({ changed: 0, errors: [] });
  });

  it('rolls back every row when one fails and reports it per id, dry or real', async () => {
    const pat = await userWith('Pat', ['crm.view', 'crm.manageDeals']);
    const tag = uniq('Roll');
    const mine = await deal(pat, `${tag} mine`);
    const theirs = await deal(w.owner, `${tag} theirs`);
    const ghost = 'dea_doesnotexist';
    const input = { object: 'Deal' as const, ids: [mine.Id as string, theirs.Id as string, ghost], values: { NextStep: 'Nope' } };
    const dry = await bulkUpdate(pat, { ...input, dryRun: true });
    const real = await bulkUpdate(pat, { ...input, dryRun: false });
    expect(real).toEqual(dry);
    expect(real.changed).toBe(0);
    expect(real.errors.map((e) => e.id).sort()).toEqual([theirs.Id, ghost].sort());
    expect(real.errors.every((e) => e.message.length > 0)).toBe(true);
    expect((await get(pat, 'Deal', mine.Id as string)).NextStep).toBeNull();
    // A value the rows cannot take fails them and rolls back the rest.
    const bad = await bulkUpdate(w.owner, { object: 'Deal', ids: [mine.Id as string, theirs.Id as string], values: { Source: 'Not a source' }, dryRun: false });
    expect(bad.changed).toBe(0);
    expect(bad.errors).toHaveLength(2);
    expect((await get(w.owner, 'Deal', theirs.Id as string)).NextStep).toBeNull();
  });

  it('refuses more than 500 ids, no ids, empty values, and callers who cannot write', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `dea_${i}`);
    expect(await code(bulkUpdate(w.owner, { object: 'Deal', ids, values: { NextStep: 'x' }, dryRun: true }))).toBe('VALIDATION');
    expect(await code(bulkUpdate(w.owner, { object: 'Deal', ids: [], values: { NextStep: 'x' }, dryRun: true }))).toBe('VALIDATION');
    expect(await code(bulkUpdate(w.owner, { object: 'Deal', ids: ['dea_1'], values: {}, dryRun: true }))).toBe('VALIDATION');
    expect(await code(bulkUpdate(w.owner, { object: 'Bogus' as 'Deal', ids: ['dea_1'], values: { A: 1 }, dryRun: true }))).toBe('VALIDATION');
    const viewer = await userWith('Vic', ['crm.view']);
    const d = await deal(w.owner, uniq('Locked'));
    expect(await code(bulkUpdate(viewer, { object: 'Deal', ids: [d.Id as string], values: { NextStep: 'x' }, dryRun: false }))).toBe('PERMISSION_DENIED');
  });

  it('counts each id once and changes only rows that differ', async () => {
    const tag = uniq('Many');
    const made = [];
    for (let i = 0; i < 20; i++) made.push(await create(w.owner, 'Contact', { LastName: `${tag} ${i}` }));
    const ids = made.map((r) => r.Id as string);
    expect(await bulkUpdate(w.owner, { object: 'Contact', ids: [...ids, ...ids], values: { Title: 'Buyer' }, dryRun: false })).toEqual({ changed: 20, errors: [] });
    const { records } = await query(w.owner, 'Contact', { where: [{ field: 'Title', value: 'Buyer' }, { field: 'LastName', op: 'contains', value: tag }], limit: 50 });
    expect(records).toHaveLength(20);
  });
});

describe('exportView', () => {
  it('writes RFC 4180 CSV, escapes formulas, quotes specials and audits the export', async () => {
    const tag = uniq('Exp');
    await create(w.owner, 'Contact', { LastName: '=SUM(A1)', FirstName: tag, Title: 'Says "hi", then\nleaves', Phone: '+15551234567' });
    await create(w.owner, 'Contact', { LastName: '@cmd', FirstName: tag });
    const view = await saveView(w.owner, {
      object: 'Contact', name: tag, viewType: 'List', visibility: 'Private', columns: ['FirstName', 'LastName', 'Title', 'Phone'],
      filters: [{ field: 'FirstName', value: tag }], sort: [{ field: 'LastName' }],
    });
    const csv = await exportView(w.owner, view.Id as string);
    expect(csv.split('\r\n')[0]).toBe('FirstName,LastName,Title,Phone');
    expect(csv).toContain(`${tag},'=SUM(A1),"Says ""hi"", then\nleaves",'+15551234567`);
    expect(csv).toContain(`${tag},'@cmd,,`);
    expect(csv.endsWith('\r\n')).toBe(true);
    const [a] = await rows<{ n: string }>(w.handle.db, sql`select count(*)::text as n from "audit_event" where "action" = 'Export' and "record_id" = ${view.Id}`);
    expect(a!.n).toBe('1');
  });

  it('keeps numbers as numbers, even negative ones, and exports Custom columns', async () => {
    const api = `Score${Math.random().toString(36).slice(2, 6)}`;
    await create(w.owner, 'CustomField', { ObjectName: 'Account', ApiName: api, Label: 'Score', Kind: 'Integer' });
    const name = uniq('Acct');
    await create(w.owner, 'Account', { Name: name, Custom: { [api]: -7 } });
    const view = await saveView(w.owner, {
      object: 'Account', name: uniq('A'), viewType: 'List', visibility: 'Private', columns: ['Name', `Custom.${api}`], filters: [{ field: 'Name', value: name }],
    });
    expect(await exportView(w.owner, view.Id as string)).toBe(`Name,Custom.${api}\r\n${name},-7\r\n`);
    const dealName = uniq('Neg');
    await deal(w.owner, dealName, { Amount: -250 });
    const dv = await saveView(w.owner, { object: 'Deal', name: uniq('D'), viewType: 'List', visibility: 'Private', columns: ['Name', 'Amount'], filters: [{ field: 'Name', value: dealName }] });
    expect(await exportView(w.owner, dv.Id as string)).toBe(`Name,Amount\r\n${dealName},-250\r\n`);
  });

  it('needs crm.export, and exports only views the caller can see', async () => {
    const view = await listView(w.owner, uniq('Locked'), { visibility: 'Shared' });
    const reader = await userWith('Rae', ['crm.view']);
    expect(await code(exportView(reader, view.Id as string))).toBe('PERMISSION_DENIED');
    const exporter = await userWith('Eli', ['crm.view', 'crm.export']);
    expect(await code(exportView(exporter, view.Id as string))).toBe('OK');
    const hidden = await listView(w.owner, uniq('Hidden'));
    expect(await code(exportView(exporter, hidden.Id as string))).toBe('NOT_FOUND');
    const [a] = await rows<{ n: string }>(w.handle.db, sql`select count(*)::text as n from "audit_event" where "action" = 'Export' and "actor_user_id" = ${reader.actor.userId}`);
    expect(a!.n).toBe('0');
  });

  it('exports exactly 10,000 rows and refuses 10,001', async () => {
    const tag = uniq('Big').replace(/\W/g, '');
    const seed = await create(w.owner, 'Contact', { LastName: `${tag} seed` });
    const cols = (await rows<{ column_name: string }>(w.handle.db, sql`select column_name from information_schema.columns where table_name = 'contact' order by ordinal_position`)).map((c) => c.column_name);
    const copy = (n: number, label: string) => {
      const list = cols.map((c) => `"${c}"`).join(', ');
      const pick = cols.map((c) => (c === 'id' ? `'con_${label}' || g::text` : `"${c}"`)).join(', ');
      return w.handle.db.execute(sql.raw(`insert into "contact" (${list}) select ${pick} from "contact", generate_series(1, ${n}) g where "id" = '${seed.Id}'`));
    };
    await copy(9999, 'a');
    const view = await listView(w.owner, uniq('Big view'), { columns: ['LastName'], filters: [{ field: 'LastName', op: 'contains', value: tag }] });
    const csv = await exportView(w.owner, view.Id as string);
    expect(csv.split('\r\n').length - 2).toBe(10_000); // minus the header and the empty piece after the last CRLF
    await copy(1, 'b');
    expect(await code(exportView(w.owner, view.Id as string))).toBe('VALIDATION');
  }, 120_000);
});

describe('deleteView', () => {
  it('lets the owner delete their own view', async () => {
    const mine = await listView(w.owner, uniq('Doomed'));
    await deleteView(w.owner, mine.Id as string);
    expect((await listViews(w.owner, 'Contact')).map((v) => v.Id)).not.toContain(mine.Id);
    expect(await code(runView(w.owner, { view: mine.Id as string }))).toBe('NOT_FOUND');
    expect(await code(deleteView(w.owner, mine.Id as string))).toBe('NOT_FOUND');
  });
  it('hides private views of others and guards shared ones with crm.configure', async () => {
    const pat = await userWith('Pat', ['crm.view']);
    const priv = await listView(w.owner, uniq('Private'));
    expect(await code(deleteView(pat, priv.Id as string))).toBe('NOT_FOUND');
    const shared = await listView(w.owner, uniq('Shared del'), { visibility: 'Shared' });
    expect(await code(deleteView(pat, shared.Id as string))).toBe('PERMISSION_DENIED');
    expect((await listViews(pat, 'Contact')).map((v) => v.Id)).toContain(shared.Id);
    const admin = await userWith('Ada', ['crm.view', 'crm.configure']);
    await deleteView(admin, shared.Id as string);
    expect((await listViews(w.owner, 'Contact')).map((v) => v.Id)).not.toContain(shared.Id);
  });
});
