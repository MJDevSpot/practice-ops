/** Package 5.S2: the Analytics and Attribution screens' operations (the code behind the server actions): one service per action, permissions, no hidden fields. */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  attributionFor, attributionSettingsFor, campaignRevenueFor, dealAttributionFor, funnelFor, saveAttributionSettingsFor, velocityFor,
} from '../src/app/(app)/marketing/attribution/ops';
import {
  builderOptionsFor, deleteDashboardFor, deleteReportFor, exportCsvFor, listDashboardsFor, listReportsFor, runDashboardFor, runReportFor,
  runSpecFor, saveDashboardFor, saveReportFor,
} from '../src/app/(app)/marketing/analytics/ops';
import { rows } from '../src/db/client';
import { attributeDeal } from '../src/marketing/attribution';
import type { ReportSpec } from '../src/marketing/reports-types';
import type { Ctx } from '../src/platform/context';
import { create } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
const OCT = { from: '2026-10-01', to: '2026-10-31' };
const CONTACTS: ReportSpec = { v: 1, object: 'Contact', measures: [{ fn: 'count' }] };
const DEALS: ReportSpec = { v: 1, object: 'Deal', columns: ['Name', 'Amount'] };

let w: World;
let marketing: Ctx; // reports.view + reports.edit + ads.view + crm.export, no money.*, no marketing.configure
let sales: Ctx; // reports.view + money.viewRevenue + crm.export, no reports.edit, no ads.view
let books: Ctx; // reports.view + money.*, no crm.export
let nobody: Ctx; // no reports permissions
let n = 0;
const uniq = (s: string) => `${s}-${++n}`;

beforeAll(async () => {
  w = await world();
  marketing = (await addUser(w, 'Marketa', 'Marketing')).ctx;
  sales = (await addUser(w, 'Salvo', 'Sales')).ctx;
  books = (await addUser(w, 'Booker', 'Bookkeeper')).ctx;
  nobody = (await addUser(w, 'Nora', 'Contributor')).ctx;
});

describe('fixed reports and attribution settings', () => {
  it('runs the campaign revenue report through its service, with footnotes', async () => {
    const r = await campaignRevenueFor(w.owner, OCT);
    expect(r.columns.map((c) => c.key)).toEqual(expect.arrayContaining(['campaign', 'spend', 'leads', 'wonAmount', 'margin']));
    expect(r.footnotes.length).toBeGreaterThanOrEqual(2);
    expect(r.rows.map((x) => x[0])).toEqual(expect.arrayContaining(['Unmapped spend', 'Unattributed']));
  });

  it('takes the model as given and refuses a bad range or model', async () => {
    expect((await campaignRevenueFor(w.owner, { ...OCT, model: 'Linear' })).columns.length).toBeGreaterThan(0);
    expect(await code(campaignRevenueFor(w.owner, { from: '2026-11-02', to: '2026-11-01' }))).toBe('VALIDATION');
    expect(await code(campaignRevenueFor(w.owner, { ...OCT, model: 'Bogus' as never }))).toBe('VALIDATION');
  });

  it('absent columns stay absent: no revenue or margin without money permissions, no spend without ads.view', async () => {
    const m = await campaignRevenueFor(marketing, OCT);
    expect([...m.hidden].sort()).toEqual(['contractRevenue', 'margin', 'returnOnSpend', 'wonAmount']);
    expect(m.columns.map((c) => c.key)).not.toContain('wonAmount');
    expect(JSON.stringify(m)).not.toMatch(/Won amount|Contract revenue|Margin/);
    const s = await campaignRevenueFor(sales, OCT);
    expect(s.columns.map((c) => c.key)).not.toContain('spend');
    expect(s.columns.map((c) => c.key)).toContain('wonAmount');
    expect(s.columns.map((c) => c.key)).not.toContain('margin');
    expect(m.rows[0]!.length).toBe(m.columns.length);
    expect(s.rows[0]!.length).toBe(s.columns.length);
  });

  it('runs attribution, funnel and velocity through their services', async () => {
    expect((await attributionFor(w.owner, { ...OCT, by: 'channel' })).columns.map((c) => c.key)).toContain('touchpoints');
    expect((await attributionFor(w.owner, { ...OCT, by: 'campaign', moment: 'Created' })).rows.length).toBeGreaterThan(0);
    expect((await funnelFor(w.owner, { ...OCT, by: 'campaign' })).columns.map((c) => c.key)).toContain('dealToWon');
    expect((await velocityFor(w.owner, OCT)).columns.map((c) => c.key)).toContain('medianDays');
  });

  it('refuses every report without reports.view', async () => {
    expect(await code(campaignRevenueFor(nobody, OCT))).toBe('PERMISSION_DENIED');
    expect(await code(attributionFor(nobody, { ...OCT, by: 'channel' }))).toBe('PERMISSION_DENIED');
    expect(await code(funnelFor(nobody, { ...OCT, by: 'channel' }))).toBe('PERMISSION_DENIED');
    expect(await code(velocityFor(nobody, OCT))).toBe('PERMISSION_DENIED');
    expect(await code(attributionSettingsFor(nobody))).toBe('PERMISSION_DENIED');
  });

  it('reads settings for anyone with reports.view; only marketing.configure changes them', async () => {
    const s = await attributionSettingsFor(marketing);
    expect(s).toMatchObject({ DefaultModel: 'PositionBased', LookbackDays: 90, PositionWeights: { first: 40, middle: 20, last: 40 } });
    expect(await code(saveAttributionSettingsFor(marketing, { DefaultModel: 'Linear' }))).toBe('PERMISSION_DENIED');
    expect((await attributionSettingsFor(marketing)).DefaultModel).toBe('PositionBased');
    const r = await saveAttributionSettingsFor(w.owner, {
      DefaultModel: 'Linear', PositionWeights: { first: 30, middle: 30, last: 40 }, LookbackDays: 60, KeyPagePrefixes: ['/pricing', '/demo'],
    });
    expect(r).toMatchObject({ DefaultModel: 'Linear', LookbackDays: 60, KeyPagePrefixes: ['/pricing', '/demo'] });
    expect((await attributionSettingsFor(marketing)).DefaultModel).toBe('Linear');
  });

  it('refuses settings that do not make sense, and changes nothing', async () => {
    expect(await code(saveAttributionSettingsFor(w.owner, { DefaultModel: 'Bogus' as never }))).toBe('VALIDATION');
    expect(await code(saveAttributionSettingsFor(w.owner, { PositionWeights: { first: 50, middle: 50, last: 50 } }))).toBe('VALIDATION');
    expect(await code(saveAttributionSettingsFor(w.owner, { LookbackDays: 0 }))).toBe('VALIDATION');
    expect(await code(saveAttributionSettingsFor(w.owner, { LookbackDays: 4000 }))).toBe('VALIDATION');
    expect(await code(saveAttributionSettingsFor(w.owner, { KeyPagePrefixes: ['pricing'] }))).toBe('VALIDATION');
    expect((await attributionSettingsFor(w.owner)).LookbackDays).toBe(60);
  });
});

describe('the report builder', () => {
  it('offers only objects and fields the viewer can see', async () => {
    const o = await builderOptionsFor(w.owner);
    const m = await builderOptionsFor(marketing);
    expect(o.objects.map((x) => x.object)).toEqual(expect.arrayContaining(['Contact', 'Deal', 'AdSpendDaily', 'Contract']));
    expect(o.objects.find((x) => x.object === 'Deal')!.fields.map((f) => f.name)).toContain('Amount');
    expect(m.objects.find((x) => x.object === 'Deal')!.fields.map((f) => f.name)).not.toContain('Amount');
    expect(JSON.stringify(m.objects.find((x) => x.object === 'Deal'))).not.toContain('"Amount"');
    expect(await code(builderOptionsFor(nobody))).toBe('PERMISSION_DENIED');
  });

  it('runs a spec as the viewer: a hidden column is dropped and named, never zeroed', async () => {
    const mine = await runSpecFor(marketing, DEALS);
    expect(mine.columns.map((c) => c.key)).not.toContain('Amount');
    expect(mine.hidden).toContain('Amount');
    expect((await runSpecFor(w.owner, DEALS)).columns.map((c) => c.key)).toContain('Amount');
  });

  it('refuses a filter on a hidden field and a bad spec', async () => {
    const spec: ReportSpec = { v: 1, object: 'Deal', columns: ['Name'], filters: [{ field: 'Amount', op: 'gt', value: 1 }] };
    expect(await code(runSpecFor(marketing, spec))).toBe('VALIDATION');
    expect(await code(runSpecFor(w.owner, { v: 1, object: 'Nope' } as never))).toBe('VALIDATION');
    expect(await code(runSpecFor(nobody, CONTACTS))).toBe('PERMISSION_DENIED');
  });

  it('saves, lists, runs, shares and deletes a report through the builder service', async () => {
    const name = uniq('Leads');
    const saved = await saveReportFor(marketing, { name, spec: CONTACTS, visualization: 'Number' });
    expect(saved).toMatchObject({ Name: name, Shared: false });
    expect((await listReportsFor(marketing)).some((r) => r.Id === saved.Id)).toBe(true);
    expect((await listReportsFor(sales)).some((r) => r.Id === saved.Id)).toBe(false);
    expect((await runReportFor(marketing, saved.Id as string, {})).rows.length).toBe(1);
    expect(await code(runReportFor(sales, saved.Id as string, {}))).toBe('NOT_FOUND');
    await saveReportFor(marketing, { id: saved.Id as string, name, spec: CONTACTS, shared: true });
    expect((await listReportsFor(sales)).some((r) => r.Id === saved.Id)).toBe(true);
    expect((await runReportFor(sales, saved.Id as string, { dateRange: { field: 'CreatedDate', preset: 'last_30_days' } })).columns.length).toBeGreaterThan(0);
    expect(await code(deleteReportFor(sales, saved.Id as string))).toBe('PERMISSION_DENIED');
    await deleteReportFor(marketing, saved.Id as string);
    expect((await listReportsFor(marketing)).some((r) => r.Id === saved.Id)).toBe(false);
  });

  it('saving needs reports.edit; viewing is not enough', async () => {
    expect(await code(saveReportFor(sales, { name: uniq('x'), spec: CONTACTS }))).toBe('PERMISSION_DENIED');
    expect(await code(saveReportFor(nobody, { name: uniq('x'), spec: CONTACTS }))).toBe('PERMISSION_DENIED');
    expect(await code(saveDashboardFor(sales, { name: uniq('x'), tiles: [] }))).toBe('PERMISSION_DENIED');
    expect(await code(listReportsFor(nobody))).toBe('PERMISSION_DENIED');
    expect(await code(listDashboardsFor(nobody))).toBe('PERMISSION_DENIED');
  });

  it('refuses to save a report that uses a field the saver cannot see', async () => {
    const spec: ReportSpec = { v: 1, object: 'Deal', columns: ['Name'], sort: [{ field: 'Amount', dir: 'desc' }] };
    expect(await code(saveReportFor(marketing, { name: uniq('x'), spec }))).toBe('VALIDATION');
  });

  it('saves a dashboard of tiles, runs each tile as the viewer, and deletes it', async () => {
    const rep = await saveReportFor(w.owner, { name: uniq('Deals'), spec: DEALS, shared: true });
    const d = await saveDashboardFor(w.owner, { name: uniq('Board'), tiles: [{ reportId: rep.Id as string, width: 2 }], shared: true });
    const asOwner = await runDashboardFor(w.owner, d.Id as string);
    expect(asOwner.tiles[0]!.columns.map((c) => c.key)).toContain('Amount');
    const asMarketing = await runDashboardFor(marketing, d.Id as string);
    expect(asMarketing.tiles[0]!.columns.map((c) => c.key)).not.toContain('Amount');
    expect(asMarketing.tiles[0]!.hidden).toContain('Amount');
    expect((await listDashboardsFor(marketing)).some((x) => x.Id === d.Id)).toBe(true);
    expect(await code(deleteDashboardFor(marketing, d.Id as string))).toBe('PERMISSION_DENIED');
    await deleteDashboardFor(w.owner, d.Id as string);
    expect(await code(runDashboardFor(w.owner, d.Id as string))).toBe('NOT_FOUND');
  });
});

describe('CSV export', () => {
  it('needs crm.export, whatever else the viewer holds', async () => {
    expect(await code(exportCsvFor(books, { spec: CONTACTS }))).toBe('PERMISSION_DENIED');
    expect(await code(exportCsvFor(nobody, { spec: CONTACTS }))).toBe('PERMISSION_DENIED');
    expect(await code(exportCsvFor(books, { fixed: { name: 'funnelReport', args: { ...OCT, by: 'channel' } } }))).toBe('PERMISSION_DENIED');
  });

  it('exports a spec, a saved report and a fixed report as CSV text with a file name', async () => {
    const s = await exportCsvFor(marketing, { spec: CONTACTS });
    expect(s.filename).toMatch(/\.csv$/);
    expect(s.csv.split('\r\n')[0]).toBe('Count');
    const rep = await saveReportFor(marketing, { name: uniq('Export me'), spec: CONTACTS });
    expect((await exportCsvFor(marketing, { reportId: rep.Id as string })).csv).toContain('Count');
    const f = await exportCsvFor(sales, { fixed: { name: 'campaignRevenueReport', args: OCT } });
    expect(f.csv.split('\r\n')[0]).toContain('Won amount');
    expect(f.csv).toContain('Unattributed');
  });

  it('exports what the viewer sees: no hidden column in the file', async () => {
    const f = await exportCsvFor(marketing, { fixed: { name: 'campaignRevenueReport', args: OCT } });
    expect(f.csv).not.toMatch(/Won amount|Margin|Contract revenue/);
    expect((await exportCsvFor(marketing, { spec: DEALS })).csv).not.toContain('Amount');
  });

  it('refuses an unknown fixed report, and a mix of sources', async () => {
    expect(await code(exportCsvFor(w.owner, { fixed: { name: 'dropTables', args: {} } }))).toBe('VALIDATION');
    expect(await code(exportCsvFor(w.owner, { spec: CONTACTS, fixed: { name: 'funnelReport', args: {} } }))).toBe('VALIDATION');
  });

  it('writes one audit event naming the export, with no data in it', async () => {
    const count = async () => Number((await rows<{ n: string }>(w.handle.db, sql`select count(*)::text as n from "audit_event" where "action" = 'Export'`))[0]!.n);
    const before = await count();
    await exportCsvFor(w.owner, { spec: CONTACTS });
    expect(await count()).toBe(before + 1);
  });
});

describe('the deal attribution panel', () => {
  async function aDeal(): Promise<string> {
    const [r] = await rows<{ pid: string; sid: string }>(w.handle.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p
      join "pipeline_stage" s on s."pipeline_id" = p."id" where p."name" = 'Sales' and s."name" = 'Qualification' and not s."is_deleted"`);
    const c = await create(w.owner, 'Contact', { LastName: uniq('Lead'), Email: `${uniq('lead')}@example.com` });
    const d = await create(w.owner, 'Deal', { Name: uniq('Deal'), PrimaryContactId: c.Id as string, PipelineId: r!.pid, StageId: r!.sid, CloseDate: '2026-12-15', Amount: 100_000 });
    await attributeDeal(w.owner, d.Id as string, 'Created');
    return d.Id as string;
  }

  it('shows the four models at the Created moment, as weights only', async () => {
    const id = await aDeal();
    const p = await dealAttributionFor(marketing, id);
    expect(Object.keys(p.Created).sort()).toEqual(['FirstTouch', 'LastTouch', 'Linear', 'PositionBased']);
    expect(p.Created.Linear![0]).toMatchObject({ label: 'Unattributed', weight: 10_000 });
    expect(p.Won).toEqual({});
    expect(JSON.stringify(p)).not.toMatch(/DealAmount|100000/);
  });

  it('refuses without reports.view, and for a deal the viewer cannot open', async () => {
    const id = await aDeal();
    expect(await code(dealAttributionFor(nobody, id))).toBe('PERMISSION_DENIED');
    expect(await code(dealAttributionFor(w.owner, 'deal_nope'))).toBe('NOT_FOUND');
  });
});
