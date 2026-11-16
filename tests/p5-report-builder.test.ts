/** Package 5.Q: report compiler, saved reports, dashboards and CSV export. */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { revokePermission } from '../src/domain/access';
import {
  deleteDashboard, deleteReport, exportCsv, listReports, runDashboard, runReport, saveDashboard, saveReport,
} from '../src/marketing/reports-builder';
import { runSpec, validateSpec } from '../src/marketing/reports-compiler';
import * as revenue from '../src/marketing/reports-revenue';
import type { ReportResult, ReportSpec } from '../src/marketing/reports-types';
import type { Ctx } from '../src/platform/context';
import { append } from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { uniq } from './fixtures';
import { addUser, world, type World } from './helpers';

// The fixed reports are 5.P's stubs: the export test mocks one of them by name.
vi.mock('../src/marketing/reports-revenue', async (orig) => ({
  ...(await orig<typeof import('../src/marketing/reports-revenue')>()),
  campaignRevenueReport: vi.fn(async (): Promise<ReportResult & { footnotes: string[] }> => ({
    columns: [{ key: 'campaign', label: 'Campaign', type: 'Text' }, { key: 'spend', label: 'Spend', type: 'Currency' }],
    rows: [['=cmd|"/c calc"!A1', 12500], ['Spring, "launch"', -300]], hidden: [], truncated: false, footnotes: ['Leads by FirstTouch.'],
  })),
}));

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const err = (p: Promise<unknown>) => p.then(() => null, (e: { code?: string; message?: string }) => ({ code: e.code, message: String(e.message) }));
const HIDDEN_MSG = 'This report uses a field you cannot see';
const HOSTILE = [`x'; drop table "deal"; --`, `" or 1=1 --`, `$$; select pg_sleep(1); $$`, `\\'); delete from "app_user"; --`, 'Robert"); DROP TABLE deal;--'];

let w: World;
let mia: Ctx;   // Marketing: reports.*, crm.viewAll, crm.export, no money.viewRevenue
let max: Ctx;   // Marketing, second user
let sam: Ctx;   // Sales without crm.viewAll: own deals only; money.viewRevenue; reports.view only
let bea: Ctx;   // Bookkeeper: reports.view, no crm.export
let samId: string;
const TAG = uniq('rq').replace(' ', '');
const deals: Record<string, Row> = {};

async function makeDeal(name: string, extra: Row = {}): Promise<Row> {
  const [r] = await rows<{ pid: string; sid: string }>(w.handle.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p
    join "pipeline_stage" s on s."pipeline_id" = p."id" where p."is_default" and s."name" = 'Qualification'`);
  const account = await create(w.owner, 'Account', { Name: uniq('Report account') });
  return create(w.owner, 'Deal', { Name: name, PipelineId: r!.pid, StageId: r!.sid, CloseDate: '2026-12-31', AccountId: account.Id, ...extra });
}
const dealSpec = (extra: Partial<ReportSpec> = {}): ReportSpec =>
  ({ v: 1, object: 'Deal', columns: ['Name'], filters: [{ field: 'Name', op: 'contains', value: TAG }], sort: [{ field: 'Name', dir: 'asc' }], ...extra });
const names = (r: ReportResult) => r.rows.map((x) => x[0]);

beforeAll(async () => {
  w = await world();
  mia = (await addUser(w, 'Mia', 'Marketing')).ctx;
  max = (await addUser(w, 'Max', 'Marketing')).ctx;
  bea = (await addUser(w, 'Bea', 'Bookkeeper')).ctx;
  const s = await addUser(w, 'Sam', 'Sales');
  samId = s.user.Id as string;
  await revokePermission(w.owner, { user: samId, permission: 'crm.viewAll' });
  sam = await w.as('sam@example.test');
  deals.samsA = await makeDeal(`${TAG} A sam`, { OwnerId: samId, Amount: 100000, CloseDate: '2026-10-20' });
  deals.ownersB = await makeDeal(`${TAG} B owner`, { Amount: 250000, CloseDate: '2026-09-01' });
  deals.ownersC = await makeDeal(`${TAG} C owner`, { Amount: 50000, CloseDate: '2026-11-12' });
  await append(w.owner, 'AttributionResult', [deals.samsA, deals.ownersB].map((d) => ({
    DealId: d.Id, Moment: 'Created', Model: 'FirstTouch', Channel: 'Email', Weight: 10000, DealAmount: d.Amount, ComputedAt: '2026-11-01T00:00:00Z',
  })));
}, 120_000);

describe('validateSpec', () => {
  it('refuses unknown objects, fields and shapes', () => {
    const v = (s: unknown) => { try { validateSpec(s); return 'OK'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };
    expect(v(dealSpec())).toBe('OK');
    expect(v({ v: 1, object: 'User', columns: ['Name'] })).toBe('VALIDATION');
    expect(v({ v: 1, object: 'AuditEvent' })).toBe('VALIDATION');
    expect(v({ v: 2, object: 'Deal' })).toBe('VALIDATION');
    expect(v({ v: 1, object: 'Deal', columns: ['Nope'] })).toBe('VALIDATION');
    expect(v({ v: 1, object: 'Contact', columns: ['FirstTouch'] })).toBe('VALIDATION'); // json never
    expect(v({ v: 1, object: 'Deal', columns: ['Description'] })).toBe('VALIDATION'); // long text never
    expect(v({ v: 1, object: 'Deal', columns: ['AccountId.ParentId.Name'] })).toBe('VALIDATION'); // one hop only
    expect(v({ v: 1, object: 'Deal', columns: ['StageId.Name'] })).toBe('VALIDATION'); // PipelineStage is not a report object
    expect(v({ v: 1, object: 'Deal', columns: ['AccountId.Name'] })).toBe('OK');
    expect(v({ v: 1, object: 'Deal', groupBy: [{ field: 'Name', bucket: 'month' }] })).toBe('VALIDATION'); // bucket on a non-date
    expect(v({ v: 1, object: 'Deal', measures: [{ fn: 'sum', field: 'Name' }] })).toBe('VALIDATION'); // sum of text
    expect(v({ v: 1, object: 'Deal', measures: [{ fn: 'sum' }] })).toBe('VALIDATION');
    expect(v({ v: 1, object: 'Deal', limit: 10_001 })).toBe('VALIDATION');
    expect(v({ v: 1, object: 'Deal', limit: 0 })).toBe('VALIDATION');
    expect(v({ v: 1, object: 'Deal', dateRange: { field: 'Name', preset: 'last_7_days' } })).toBe('VALIDATION');
    expect(v({ v: 1, object: 'Deal', dateRange: { field: 'CloseDate', preset: 'yesterday' } })).toBe('VALIDATION');
    expect(v({ v: 1, object: 'Deal', filters: [{ field: 'Name', op: 'like', value: 'x' }] })).toBe('VALIDATION');
    expect(v({ v: 1, object: 'Deal', filters: [{ field: 'Name', op: 'in', value: [] }] })).toBe('VALIDATION');
    expect(v({ v: 1, object: 'Deal', extra: true })).toBe('VALIDATION');
    expect(v(null)).toBe('VALIDATION');
  });
});

describe('injection', () => {
  it('hostile strings in values stay values', async () => {
    for (const h of HOSTILE) {
      for (const op of ['eq', 'ne', 'contains'] as const) {
        const r = await runSpec(w.owner, dealSpec({ filters: [{ field: 'Name', op, value: h }, { field: 'Name', op: 'contains', value: TAG }] }));
        expect(r.rows.length).toBe(op === 'ne' ? 3 : 0);
      }
      const r = await runSpec(w.owner, dealSpec({ filters: [{ field: 'Name', op: 'in', value: [h, `${TAG} A sam`] }] }));
      expect(names(r)).toEqual([`${TAG} A sam`]);
    }
    const [n] = await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as n from "deal"`);
    expect(n!.n).toBeGreaterThanOrEqual(3);
  });

  it('contains escapes % and _', async () => {
    await makeDeal(`${TAG} 100% sure`);
    await makeDeal(`${TAG} 100x sure`);
    await makeDeal(`${TAG} a_b`);
    await makeDeal(`${TAG} axb`);
    const hit = async (s: string) => names(await runSpec(w.owner, dealSpec({ filters: [{ field: 'Name', op: 'contains', value: TAG }, { field: 'Name', op: 'contains', value: s }] })));
    expect(await hit('100%')).toEqual([`${TAG} 100% sure`]);
    expect(await hit('a_b')).toEqual([`${TAG} a_b`]);
    expect(await hit('%')).toEqual([`${TAG} 100% sure`]);
  });

  it('hostile field names, sort, buckets, ops and dates are refused with no SQL error', async () => {
    const attempts: unknown[] = [
      ...HOSTILE.map((h) => dealSpec({ columns: [h] })),
      ...HOSTILE.map((h) => dealSpec({ columns: [`AccountId.${h}`] })),
      ...HOSTILE.map((h) => dealSpec({ filters: [{ field: h, op: 'eq', value: 'x' }] })),
      ...HOSTILE.map((h) => dealSpec({ sort: [{ field: h, dir: 'asc' }] })),
      ...HOSTILE.map((h) => dealSpec({ sort: [{ field: 'Name', dir: h as 'asc' }] })),
      ...HOSTILE.map((h) => dealSpec({ groupBy: [{ field: 'CloseDate', bucket: h as 'day' }] })),
      ...HOSTILE.map((h) => dealSpec({ measures: [{ fn: h as 'sum', field: 'Amount' }] })),
      ...HOSTILE.map((h) => dealSpec({ filters: [{ field: 'Name', op: h as 'eq', value: 'x' }] })),
      ...HOSTILE.map((h) => dealSpec({ dateRange: { field: 'CloseDate', from: h } })),
      ...HOSTILE.map((h) => ({ ...dealSpec(), object: h })),
      dealSpec({ filters: [{ field: 'Amount', op: 'gt', value: `1; drop table "deal"` }] }),
      dealSpec({ filters: [{ field: 'CloseDate', op: 'gt', value: `2026-01-01'::date; --` }] }),
      dealSpec({ filters: [{ field: 'Name', op: 'eq', value: { toString: () => 'x' } }] }),
      dealSpec({ limit: '10; drop table deal' as unknown as number }),
    ];
    for (const s of attempts) {
      const e = await err(runSpec(w.owner, s as ReportSpec));
      expect(e, JSON.stringify(s)).not.toBeNull();
      expect(e!.code).toBe('VALIDATION');
      expect(e!.message).not.toMatch(/syntax|relation|column|operator|SQLSTATE|invalid input|select|drop/i);
    }
  });
});

describe('field visibility', () => {
  it('drops hidden columns and measures and names them', async () => {
    const r = await runSpec(mia, dealSpec({ columns: ['Name', 'Amount', 'AccountId.Name'] }));
    expect(r.columns.map((c) => c.key)).toEqual(['Name', 'AccountId.Name']);
    expect(r.hidden).toEqual(['Amount']);
    expect(r.rows.every((x) => x.length === 2)).toBe(true);
    const g = await runSpec(mia, { v: 1, object: 'Deal', filters: [{ field: 'Name', op: 'contains', value: `${TAG} ` }, { field: 'Name', op: 'contains', value: 'owner' }],
      groupBy: [{ field: 'Status' }], measures: [{ fn: 'count' }, { fn: 'sum', field: 'Amount' }] });
    expect(g.columns.map((c) => c.key)).toEqual(['Status', 'count']);
    expect(g.hidden).toEqual(['sum(Amount)']);
    expect(g.rows).toEqual([['Open', 2]]);
    const ar = await runSpec(mia, { v: 1, object: 'AttributionResult', columns: ['Weight', 'DealAmount', 'DealId.Amount', 'DealId.Name'],
      filters: [{ field: 'DealId', op: 'in', value: [deals.samsA!.Id, deals.ownersB!.Id] }], sort: [{ field: 'DealId.Name', dir: 'asc' }] });
    expect(ar.columns.map((c) => c.key)).toEqual(['Weight', 'DealId.Name']);
    expect(ar.hidden.sort()).toEqual(['DealAmount', 'DealId.Amount']);
    expect(ar.rows).toEqual([[10000, `${TAG} A sam`], [10000, `${TAG} B owner`]]);
  });

  it('owner sees revenue fields', async () => {
    const r = await runSpec(w.owner, dealSpec({ columns: ['Name', 'Amount'], filters: [{ field: 'Name', op: 'contains', value: 'owner' }, { field: 'Name', op: 'contains', value: TAG }] }));
    expect(r.hidden).toEqual([]);
    expect(r.rows).toEqual([[`${TAG} B owner`, 250000], [`${TAG} C owner`, 50000]]);
  });

  it('a filter, group, date range or sort on a hidden field refuses', async () => {
    const tries: ReportSpec[] = [
      dealSpec({ filters: [{ field: 'Amount', op: 'gt', value: 0 }] }),
      dealSpec({ filters: [{ field: 'Amount', op: 'isNull' }] }),
      dealSpec({ sort: [{ field: 'Amount', dir: 'desc' }] }),
      { v: 1, object: 'Deal', groupBy: [{ field: 'Amount' }] },
      { v: 1, object: 'Deal', groupBy: [{ field: 'Status' }], measures: [{ fn: 'sum', field: 'Amount' }], sort: [{ field: 'sum(Amount)', dir: 'desc' }] },
      { v: 1, object: 'AttributionResult', columns: ['Weight'], filters: [{ field: 'DealId.Amount', op: 'gt', value: 1 }] },
      { v: 1, object: 'AttributionResult', columns: ['Weight'], filters: [{ field: 'DealAmount', op: 'gt', value: 1 }] },
    ];
    for (const s of tries) expect(await err(runSpec(mia, s)), JSON.stringify(s)).toEqual({ code: 'VALIDATION', message: expect.stringContaining(HIDDEN_MSG) });
  });

  it('needs reports.view and read on the object', async () => {
    const plain = (await addUser(w, 'Pia', 'Contributor')).ctx;
    expect(await code(runSpec(plain, dealSpec()))).toBe('PERMISSION_DENIED');
    expect(await code(runSpec(mia, { v: 1, object: 'Contract', columns: ['Name'] }))).toBe('PERMISSION_DENIED');
  });
});

describe('row scope', () => {
  it('a Sales user sees only their own deals', async () => {
    const r = await runSpec(sam, dealSpec({ columns: ['Name', 'Amount'] }));
    expect(r.rows).toEqual([[`${TAG} A sam`, 100000]]);
    const g = await runSpec(sam, { v: 1, object: 'Deal', filters: [{ field: 'Name', op: 'contains', value: TAG }], measures: [{ fn: 'count' }, { fn: 'sum', field: 'Amount' }] });
    expect(g.rows).toEqual([[1, 100000]]);
  });

  it('including through a join', async () => {
    const spec: ReportSpec = { v: 1, object: 'AttributionResult', columns: ['DealId.Name', 'DealAmount'],
      filters: [{ field: 'DealId', op: 'in', value: [deals.samsA!.Id, deals.ownersB!.Id] }] };
    expect((await runSpec(sam, spec)).rows).toEqual([[`${TAG} A sam`, 100000]]);
    expect((await runSpec(w.owner, spec)).rows.length).toBe(2);
    const g = await runSpec(sam, { ...spec, columns: undefined, groupBy: [{ field: 'DealId.Name' }], measures: [{ fn: 'sum', field: 'Weight' }] });
    expect(g.rows).toEqual([[`${TAG} A sam`, 10000]]);
    const filtered = await runSpec(sam, { ...spec, filters: [...spec.filters!, { field: 'DealId.Name', op: 'contains', value: 'owner' }] });
    expect(filtered.rows).toEqual([]);
  });
});

describe('dates and limits', () => {
  it('buckets with date_trunc and resolves presets from now', async () => {
    const g = await runSpec(w.owner, { v: 1, object: 'Deal', filters: [{ field: 'Name', op: 'contains', value: `${TAG} ` }, { field: 'Name', op: 'contains', value: ' owner' }],
      groupBy: [{ field: 'CloseDate', bucket: 'month' }], measures: [{ fn: 'count' }, { fn: 'sum', field: 'Amount' }] });
    expect(g.rows).toEqual([['2026-09-01', 1, 250000], ['2026-11-01', 1, 50000]]);
    const q = await runSpec(w.owner, { v: 1, object: 'Deal', filters: [{ field: 'Name', op: 'contains', value: TAG }, { field: 'Name', op: 'contains', value: ' sam' }],
      groupBy: [{ field: 'CloseDate', bucket: 'quarter' }], measures: [{ fn: 'count' }] });
    expect(q.rows).toEqual([['2026-10-01', 1]]);
    const range = (preset: NonNullable<ReportSpec['dateRange']>['preset'], now?: Date) =>
      runSpec(w.owner, dealSpec({ dateRange: { field: 'CloseDate', preset }, filters: [{ field: 'Name', op: 'contains', value: TAG }, { field: 'Name', op: 'ne', value: 'x' }] }), { now }).then(names);
    expect(await range('last_30_days')).toEqual([`${TAG} A sam`, `${TAG} C owner`]);
    expect(await range('last_7_days')).toEqual([`${TAG} C owner`]);
    expect(await range('this_quarter')).toEqual(expect.arrayContaining([`${TAG} A sam`, `${TAG} C owner`]));
    expect(await range('last_quarter')).toEqual([`${TAG} B owner`]);
    expect(await range('last_30_days', new Date('2026-09-15T12:00:00Z'))).toEqual([`${TAG} B owner`]);
    const explicit = await runSpec(w.owner, dealSpec({ dateRange: { field: 'CloseDate', from: '2026-10-01', to: '2026-10-31' } }));
    expect(names(explicit)).toEqual([`${TAG} A sam`]);
    const created = await runSpec(w.owner, dealSpec({ dateRange: { field: 'CreatedDate', preset: 'last_7_days' } }));
    expect(created.rows.length).toBeGreaterThanOrEqual(3);
  });

  it('caps groups at 500 and rows at 10,000, setting truncated', async () => {
    const account = `act_${TAG}`;
    const base = { AdAccountId: account, Level: 'Ad', CampaignExternalId: 'c1', Currency: 'USD', Cost: 1, ImportedAt: '2026-11-01T00:00:00Z' };
    await append(w.owner, 'AdSpendDaily', Array.from({ length: 10_001 }, (_, i) => ({ ...base, EntityExternalId: `e${i % 501}`, Date: new Date(Date.UTC(2026, 0, 1) + Math.floor(i / 501) * 86_400_000).toISOString().slice(0, 10) })));
    const flt = [{ field: 'AdAccountId', op: 'eq' as const, value: account }];
    const groups = await runSpec(w.owner, { v: 1, object: 'AdSpendDaily', filters: flt, groupBy: [{ field: 'EntityExternalId' }], measures: [{ fn: 'sum', field: 'Cost' }] });
    expect(groups.rows.length).toBe(500);
    expect(groups.truncated).toBe(true);
    const all = await runSpec(w.owner, { v: 1, object: 'AdSpendDaily', filters: flt, columns: ['EntityExternalId', 'Cost'] });
    expect(all.rows.length).toBe(10_000);
    expect(all.truncated).toBe(true);
    const few = await runSpec(w.owner, { v: 1, object: 'AdSpendDaily', filters: flt, columns: ['Cost'], limit: 5 });
    expect([few.rows.length, few.truncated]).toEqual([5, true]);
    const total = await runSpec(w.owner, { v: 1, object: 'AdSpendDaily', filters: flt, measures: [{ fn: 'sum', field: 'Cost' }, { fn: 'count' }] });
    expect(total).toMatchObject({ rows: [[10_001, 10_001]], truncated: false });
    expect(await code(runSpec(mia, { v: 1, object: 'AdSpendDaily', filters: flt, columns: ['Cost'] }))).toBe('OK'); // Marketing holds ads.view
    expect(await code(runSpec(sam, { v: 1, object: 'AdSpendDaily', filters: flt, columns: ['Cost'] }))).toBe('PERMISSION_DENIED');
  }, 120_000);
});

describe('saved reports', () => {
  it('save, share, run as the viewer, delete', async () => {
    const spec = dealSpec({ columns: ['Name', 'Amount'] });
    expect(await code(saveReport(sam, { name: 'Sam report', spec }))).toBe('PERMISSION_DENIED'); // Sales has no reports.edit
    const own = await saveReport(w.owner, { name: uniq('Pipeline'), spec, visualization: 'Table' });
    expect(own.OwnerId).toBe(w.owner.actor.userId);
    expect(await code(runReport(sam, own.Id as string))).toBe('NOT_FOUND'); // private
    expect((await listReports(sam)).some((r) => r.Id === own.Id)).toBe(false);
    await saveReport(w.owner, { id: own.Id as string, name: own.Name as string, spec, shared: true });
    expect((await listReports(sam)).some((r) => r.Id === own.Id)).toBe(true);
    expect((await runReport(sam, own.Id as string)).rows).toEqual([[`${TAG} A sam`, 100000]]);
    const asMia = await runReport(mia, own.Id as string);
    expect([asMia.hidden, asMia.columns.map((c) => c.key), asMia.rows.length]).toEqual([['Amount'], ['Name'], 7]);
    const ranged = await runReport(w.owner, own.Id as string, { dateRange: { field: 'CloseDate', preset: 'last_quarter' } });
    expect(names(ranged)).toEqual([`${TAG} B owner`]);
    expect(await code(runReport(w.owner, own.Id as string, { dateRange: { field: 'Name', preset: 'last_quarter' } }))).toBe('VALIDATION');

    const mias = await saveReport(mia, { name: uniq('Mia'), spec: dealSpec(), shared: true });
    expect(await code(saveReport(max, { id: mias.Id as string, name: 'taken', spec: dealSpec() }))).toBe('PERMISSION_DENIED');
    expect(await code(deleteReport(max, mias.Id as string))).toBe('PERMISSION_DENIED');
    const minePrivate = await saveReport(mia, { name: uniq('Mia private'), spec: dealSpec() });
    expect(await code(deleteReport(max, minePrivate.Id as string))).toBe('NOT_FOUND');
    expect((await saveReport(w.owner, { id: mias.Id as string, name: 'Renamed by owner', spec: dealSpec() })).Name).toBe('Renamed by owner');
    expect(await code(saveReport(mia, { name: 'Bad', spec: dealSpec({ filters: [{ field: 'Amount', op: 'gt', value: 1 }] }) }))).toBe('VALIDATION');
    expect(await code(saveReport(mia, { name: 'Bad', spec: { v: 1, object: 'Nope' } as unknown as ReportSpec }))).toBe('VALIDATION');
    expect(await code(saveReport(mia, { name: '  ', spec: dealSpec() }))).toBe('VALIDATION');
    expect(await code(saveReport(mia, { name: 'Viz', spec: dealSpec(), visualization: 'Pie' }))).toBe('VALIDATION');
    await deleteReport(mia, minePrivate.Id as string);
    expect(await code(runReport(mia, minePrivate.Id as string))).toBe('NOT_FOUND');
  });
});

describe('dashboards', () => {
  it('runs each tile as the viewer', async () => {
    const amounts = await saveReport(w.owner, { name: uniq('Amounts'), spec: dealSpec({ columns: ['Name', 'Amount'] }), shared: true });
    const counts = await saveReport(w.owner, { name: uniq('Counts'), spec: { v: 1, object: 'Deal', filters: [{ field: 'Name', op: 'contains', value: TAG }], measures: [{ fn: 'count' }] }, shared: true });
    const priv = await saveReport(w.owner, { name: uniq('Private'), spec: dealSpec() });
    const d = await saveDashboard(w.owner, { name: uniq('Board'), tiles: [{ reportId: amounts.Id as string, width: 2 }, { reportId: counts.Id as string, width: 1 }, { reportId: priv.Id as string, width: 1 }], shared: true });
    const asSam = await runDashboard(sam, d.Id as string);
    expect(asSam.tiles.map((t) => t.reportId)).toEqual([amounts.Id, counts.Id]); // the private report is not shown to Sam
    expect(asSam.tiles[0]!.rows).toEqual([[`${TAG} A sam`, 100000]]);
    expect(asSam.tiles[1]!.rows).toEqual([[1]]);
    const asMia = await runDashboard(mia, d.Id as string);
    expect(asMia.tiles[0]!.hidden).toEqual(['Amount']);
    expect(asMia.tiles[1]!.rows[0]![0]).toBeGreaterThan(1);
    expect((await runDashboard(w.owner, d.Id as string)).tiles.length).toBe(3);

    const tiles = Array.from({ length: 13 }, () => ({ reportId: counts.Id as string, width: 1 as const }));
    expect(await code(saveDashboard(w.owner, { name: 'Too many', tiles }))).toBe('VALIDATION');
    expect(await code(saveDashboard(w.owner, { name: 'Width', tiles: [{ reportId: counts.Id as string, width: 4 as 1 }] }))).toBe('VALIDATION');
    expect(await code(saveDashboard(mia, { name: 'Not mine', tiles: [{ reportId: priv.Id as string, width: 1 }] }))).toBe('NOT_FOUND');
    expect(await code(saveDashboard(sam, { name: 'No edit', tiles: [] }))).toBe('PERMISSION_DENIED');
    const mine = await saveDashboard(mia, { name: uniq('Mia board'), tiles: [{ reportId: counts.Id as string, width: 3 }] });
    expect(await code(runDashboard(max, mine.Id as string))).toBe('NOT_FOUND');
    expect(await code(deleteDashboard(max, mine.Id as string))).toBe('NOT_FOUND');
    await deleteDashboard(mia, mine.Id as string);
    expect(await code(runDashboard(mia, mine.Id as string))).toBe('NOT_FOUND');
  });
});

describe('CSV export', () => {
  const exports = async (ctx: Ctx) => rows<{ record_id: string; record_name: string; after: Row }>(w.handle.db,
    sql`select "record_id", "record_name", "after" from "audit_event" where "action" = 'Export' and "object_type" = 'ReportDefinition' and "actor_user_id" = ${ctx.actor.userId} order by "created_date", "id"`);

  it('needs crm.export plus the report checks, prefixes formula cells and audits once without data', async () => {
    await makeDeal(`${TAG} =HYPERLINK("http://x")`);
    await makeDeal(`${TAG} +1`);
    await makeDeal(`${TAG} -2`);
    await makeDeal(`${TAG} @SUM(A1)`);
    const spec: ReportSpec = { v: 1, object: 'Deal', columns: ['Name', 'Amount'], filters: [{ field: 'Name', op: 'contains', value: TAG }], sort: [{ field: 'Name', dir: 'asc' }] };
    const rep = await saveReport(mia, { name: 'Formula, "check"', spec, shared: true });
    expect(await code(exportCsv(bea, { reportId: rep.Id as string }))).toBe('PERMISSION_DENIED');
    expect(await code(exportCsv(mia, {}))).toBe('VALIDATION');
    expect(await code(exportCsv(mia, { spec, reportId: rep.Id as string }))).toBe('VALIDATION');

    const before = (await exports(mia)).length;
    const out = await exportCsv(mia, { reportId: rep.Id as string });
    expect(out.filename).toMatch(/^formula-check-2026-11-12\.csv$/);
    const lines = out.csv.trimEnd().split('\r\n');
    expect(lines[0]).toBe('Name'); // Amount hidden from Mia, so absent from the file
    expect(out.csv).not.toMatch(/100000|250000/);
    expect(lines).toContain(`"${TAG} =HYPERLINK(""http://x"")"`); // the formula is not the cell's first character
    const leading = await exportCsv(mia, { spec: { v: 1, object: 'Deal', columns: ['Name'], filters: [{ field: 'Name', op: 'eq', value: `${TAG} +1` }] } });
    expect(leading.csv).toBe(`Name\r\n${TAG} +1\r\n`);

    const after = await exports(mia);
    expect(after.length).toBe(before + 2);
    const ev = after[before]!;
    expect(ev.record_id).toBe(rep.Id);
    expect(ev.record_name).toBe('Formula, "check"');
    expect(ev.after).toEqual({ Rows: lines.length - 1 });
    expect(JSON.stringify(after)).not.toContain(TAG);
  });

  it('exports formula-led cells with a leading quote', async () => {
    const name = `=${TAG}`;
    await makeDeal(name);
    for (const lead of ['+', '-', '@']) await makeDeal(`${lead}${TAG}`);
    const out = await exportCsv(w.owner, { spec: { v: 1, object: 'Deal', columns: ['Name'], filters: [{ field: 'Name', op: 'in', value: ['=', '+', '-', '@'].map((c) => c + TAG) }], sort: [{ field: 'Name', dir: 'asc' }] } });
    expect(out.csv.split('\r\n').slice(1, 5).sort()).toEqual(['+', '-', '=', '@'].map((c) => `'${c}${TAG}`).sort());
  });

  it('exports a fixed report from the allow-list only', async () => {
    const out = await exportCsv(w.owner, { fixed: { name: 'campaignRevenueReport', args: { from: '2026-10-01', to: '2026-10-31' } } });
    expect(vi.mocked(revenue.campaignRevenueReport)).toHaveBeenCalledWith(expect.objectContaining({ actor: w.owner.actor }), { from: '2026-10-01', to: '2026-10-31' });
    expect(out.csv).toBe(`Campaign,Spend\r\n"'=cmd|""/c calc""!A1",12500\r\n"Spring, ""launch""",-300\r\n`);
    expect(out.filename).toBe('campaign-revenue-report-2026-11-12.csv');
    for (const name of ['validateSpec', 'constructor', '__proto__', 'toString', 'nope', 'campaignRevenueReport; drop']) {
      expect(await code(exportCsv(w.owner, { fixed: { name, args: {} } }))).toBe('VALIDATION');
    }
    expect(await code(exportCsv(bea, { fixed: { name: 'campaignRevenueReport', args: {} } }))).toBe('PERMISSION_DENIED');
    const [ev] = await rows<{ record_id: string; after: Row }>(w.handle.db, sql`select "record_id", "after" from "audit_event"
      where "action" = 'Export' and "record_id" = 'fixed:campaignRevenueReport'`);
    expect(ev!.after).toEqual({ Rows: 2 });
  });
});
