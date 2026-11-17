/**
 * Package 6.SF3: registry row scope for attribution, conversion uploads, saved reports and dashboards (SR-13, SR-16), and
 * browser-channel click ids (SR-20) from docs/build/reports/security-review.md. Every door is checked: record verbs, a screen
 * action and the CSV export route, REST and MCP (generic record tools and report tools). No network.
 */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The screen action and the export route read the signed-in user from screenCtx; the tests point it at a world() user.
let current: Ctx;
vi.mock('@/auth/session', () => ({ screenCtx: async () => current }));
vi.mock('@/services', async () => import('../src/services'));
vi.mock('@/auth/origin', async () => import('../src/auth/origin'));
vi.mock('@/platform/collab/http', async () => import('../src/platform/collab/http'));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));

import { runSpecAction } from '../src/app/(app)/marketing/analytics/actions';
import { GET as exportGet } from '../src/app/(app)/marketing/analytics/export/route';
import { handleRest, type RestParams } from '../src/api/rest';
import { rows, type Row } from '../src/db/client';
import { chooseAccounts, finishConnect, setConversionSettings, startConnect } from '../src/marketing/ads';
import { planConversions, sendPending } from '../src/marketing/ads-conversions';
import { AD_PLATFORMS } from '../src/marketing/ads-objects';
import { fakeAdAdapter, setAdAdapter, type AdPlatform, type ConversionMap } from '../src/marketing/ads-types';
import { saveDashboard, saveReport } from '../src/marketing/reports-builder';
import { runSpec } from '../src/marketing/reports-compiler';
import type { ReportSpec } from '../src/marketing/reports-types';
import { TOOLS, runTool } from '../src/mcp/tools';
import { createApiKey } from '../src/platform/api-keys';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import type { PermissionKey } from '../src/platform/permissions';
import { create, get, query } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));

let w: World;
let books: Ctx; // reports.view, money.*, crm.view without crm.viewAll
let sales: Ctx; // reports.view, crm.viewAll, no reports.edit
let booksKey: string;
let salesKey: string;
let seq = 0;
const uniq = (s: string) => `${s}${++seq}`;
const NOW = new Date('2026-11-12T15:00:00Z');
const DAY = 86_400_000;
const daysAgo = (d: number) => new Date(NOW.getTime() - d * DAY).toISOString();
const gclid = () => `Cj0KCQiA${uniq('x')}_${'AbCdEfGhIj0123456789'.repeat(4)}BwE`;
const MAPS: Record<AdPlatform, ConversionMap> = {
  Google: { won: { action: 'customers/1234567890/conversionActions/987654321' } },
  Meta: { won: { action: 'Purchase' } },
  LinkedIn: { won: { action: 'urn:lla:llaPartnerConversion:13579' } },
};

/** The same person with extra grants (a custom grant set no preset has). */
const withGrants = (c: Ctx, ...keys: PermissionKey[]): Ctx =>
  ({ ...c, actor: { ...c.actor, grants: new Map([...c.actor.grants, ...keys.map((k) => [k, 'All'] as const)]) } });
const mcp = (c: Ctx): Ctx => ({ ...c, channel: 'MCP' as const });
const tool = (name: string) => TOOLS.find((t) => t.name === name)!;
const callTool = (c: Ctx, name: string, args: Record<string, unknown>): Promise<any> => runTool(mcp(c), tool(name), args);

let ip = 0;
async function rest(path: string, secret: string): Promise<{ status: number; body: any }> {
  const seg = path.split('?')[0]!.split('/').filter(Boolean);
  const params: RestParams = { object: seg[0]! };
  if (seg[1]) params.id = seg[1];
  const req = new Request(`http://localhost/api/v1/${path}`, { headers: { authorization: `Bearer ${secret}`, 'x-forwarded-for': `10.63.0.${++ip}` } });
  const res = await handleRest(req, params, { db: w.handle.db, now: NOW });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const where = (v: unknown) => encodeURIComponent(JSON.stringify(v));

beforeAll(async () => {
  w = await world(); // 2026-11-12T15:00:00Z
  books = (await addUser(w, 'Booker', 'Bookkeeper')).ctx;
  sales = (await addUser(w, 'Salvo', 'Sales')).ctx;
  booksKey = (await createApiKey(w.owner, { name: 'books-key', userId: books.actor.userId })).secret;
  salesKey = (await createApiKey(w.owner, { name: 'sales-key', userId: sales.actor.userId })).secret;
});
beforeEach(() => { current = w.owner; });

async function deal(contactId: string, amount: number): Promise<string> {
  const [st] = await rows<{ id: string; pipeline_id: string }>(w.handle.db, sql`select s."id", s."pipeline_id" from "pipeline_stage" s
    join "pipeline" p on p."id" = s."pipeline_id" where p."name" = 'Sales' and s."name" = 'Qualification' and not s."is_deleted"`);
  const d = await create(w.owner, 'Deal', { Name: uniq('Deal'), PrimaryContactId: contactId, PipelineId: st!.pipeline_id, StageId: st!.id, Amount: amount, CloseDate: '2026-12-01' });
  return d.Id as string;
}

// ── SR-13 ──────────────────────────────────────────────────────────────────────────────────────────
describe('SR-13: attribution results and conversion uploads follow their deal\'s row scope at every door', () => {
  const g = globalThis as unknown as { __practiceOps?: Promise<unknown> };
  let before: Promise<unknown> | undefined;
  beforeEach(() => { before = g.__practiceOps; g.__practiceOps = Promise.resolve(w.handle); });
  afterEach(() => { g.__practiceOps = before; });

  const AMOUNT = 8_765_431;
  let d: string;
  let contactId: string;
  beforeAll(async () => {
    contactId = (await create(w.owner, 'Contact', { LastName: uniq('Attr') })).Id as string;
    d = await deal(contactId, AMOUNT); // owned by the Owner, outside the Bookkeeper's deal scope
    await ledger.append(w.owner, 'AttributionResult', [{
      DealId: d, Moment: 'Created', Model: 'PositionBased', Channel: 'Unattributed', Weight: 10_000, DealAmount: AMOUNT, ComputedAt: NOW.toISOString(),
    }]);
  });
  const rowsSpec = (): ReportSpec => ({ v: 1, object: 'AttributionResult', columns: ['DealId', 'DealAmount'], filters: [{ field: 'DealId', op: 'eq', value: d }] });
  const totalSpec = (): ReportSpec => ({ v: 1, object: 'AttributionResult', measures: [{ fn: 'count' }, { fn: 'sum', field: 'DealAmount' }],
    filters: [{ field: 'DealId', op: 'eq', value: d }] });

  it('record verbs: get, query and report spec show nothing to the Bookkeeper and everything to the owner', async () => {
    expect(await code(get(books, 'Deal', d))).toBe('NOT_FOUND');
    expect((await query(books, 'AttributionResult', { where: [{ field: 'DealId', value: d }] })).records).toEqual([]);
    expect((await query(w.owner, 'AttributionResult', { where: [{ field: 'DealId', value: d }] })).records).toHaveLength(1);
    expect((await runSpec(books, rowsSpec())).rows).toEqual([]);
    expect(JSON.stringify((await runSpec(w.owner, rowsSpec())).rows)).toContain(d);
  });

  it('totals: a count and sum include the deal only for a viewer who can see it', async () => {
    const theirs = (await runSpec(books, totalSpec())).rows;
    expect(JSON.stringify(theirs)).not.toContain(String(AMOUNT));
    expect(Number(theirs[0]?.[0] ?? 0)).toBe(0);
    const mine = (await runSpec(w.owner, totalSpec())).rows;
    expect(mine[0]).toEqual([1, AMOUNT]);
  });

  it('screen action and CSV export: no rows, no totals and no CSV lines for the deal; the owner gets them', async () => {
    current = books;
    const r = await runSpecAction(rowsSpec());
    expect(r.ok && r.data.rows).toEqual([]);
    const t = await runSpecAction(totalSpec());
    expect(JSON.stringify(t)).not.toContain(String(AMOUNT));

    current = withGrants(books, 'crm.export'); // exporting needs crm.export; still no crm.viewAll
    const url = (s: ReportSpec) => 'http://localhost:3000/marketing/analytics/export?spec=' + encodeURIComponent(JSON.stringify(s));
    const csv = await exportGet(new Request(url(rowsSpec()), { headers: { 'sec-fetch-site': 'same-origin' } }));
    expect(csv.status).toBe(200);
    const text = await csv.text();
    expect(text).not.toContain(d);
    expect(text).not.toContain(String(AMOUNT));
    const tot = await (await exportGet(new Request(url(totalSpec()), { headers: { 'sec-fetch-site': 'same-origin' } }))).text();
    expect(tot).not.toContain(String(AMOUNT));

    current = w.owner;
    const own = await (await exportGet(new Request(url(rowsSpec()), { headers: { 'sec-fetch-site': 'same-origin' } }))).text();
    expect(own).toContain(d);
    expect(own).toContain(String(AMOUNT));
  });

  it('REST: list and get answer nothing for the Bookkeeper', async () => {
    const list = await rest(`AttributionResult?where=${where([{ field: 'DealId', value: d }])}`, booksKey);
    expect(list.status).toBe(200);
    expect(list.body.data.records).toEqual([]);
    const [row] = (await query(w.owner, 'AttributionResult', { where: [{ field: 'DealId', value: d }] })).records;
    const one = await rest(`AttributionResult/${String(row!.Id)}`, booksKey);
    expect(one.status).toBe(404);
    expect(JSON.stringify(one.body)).not.toContain(String(AMOUNT));
  });

  it('MCP: query_records, get_record and the report tools answer nothing for the Bookkeeper; the owner sees the row', async () => {
    expect((await callTool(books, 'query_records', { object: 'AttributionResult', where: [{ field: 'DealId', value: d }] })).records).toEqual([]);
    const [row] = (await query(w.owner, 'AttributionResult', { where: [{ field: 'DealId', value: d }] })).records;
    expect(await code(callTool(books, 'get_record', { object: 'AttributionResult', record: String(row!.Id) }))).toBe('NOT_FOUND');
    const spec = await callTool(books, 'run_report_spec', { spec: rowsSpec() });
    expect(JSON.stringify(spec)).not.toContain(d);
    const tot = await callTool(books, 'run_report_spec', { spec: totalSpec() });
    expect(JSON.stringify(tot)).not.toContain(String(AMOUNT));
    // A shared saved report on the ledger runs as the viewer.
    const saved = await saveReport(w.owner, { name: uniq('Attribution rows'), spec: rowsSpec(), shared: true });
    const ran = await callTool(books, 'run_report', { reportId: saved.Id });
    expect(JSON.stringify(ran)).not.toContain(d);
    expect(JSON.stringify(await callTool(w.owner, 'run_report', { reportId: saved.Id }))).toContain(d);
    expect((await callTool(w.owner, 'query_records', { object: 'AttributionResult', where: [{ field: 'DealId', value: d }] })).records).toHaveLength(1);
  });

  it('conversion uploads: an ads viewer without the deal in scope reads none; one who can see the deal does', async () => {
    const [acct] = await rows<{ id: string }>(w.handle.db, sql`select "id" from "ad_account" limit 1`);
    await ledger.append(w.owner, 'ConversionUpload', [{
      AdAccountId: acct?.id ?? 'ada_none', Platform: 'Google', DealId: d, ContactId: contactId, Event: 'Won',
      ConversionAction: 'customers/1/conversionActions/2', OccurredAt: NOW.toISOString(), Status: 'Pending', UploadKey: uniq('uk'),
    }]);
    const viewer = withGrants(books, 'ads.view'); // ads.view without crm.viewAll: no preset has it, a custom grant can
    expect((await query(viewer, 'ConversionUpload', { where: [{ field: 'DealId', value: d }] })).records).toEqual([]);
    expect((await query(w.owner, 'ConversionUpload', { where: [{ field: 'DealId', value: d }] })).records).toHaveLength(1);
  });
});

// ── SR-16 ──────────────────────────────────────────────────────────────────────────────────────────
describe('SR-16: another user\'s private reports and dashboards are not readable through the generic record tools', () => {
  const spec: ReportSpec = { v: 1, object: 'Contact', measures: [{ fn: 'count' }], filters: [{ field: 'LastName', op: 'eq', value: 'PrivateFilterValue' }] };

  it('a private report: query, get, REST and MCP all miss it; once shared, all return it', async () => {
    const r = await saveReport(w.owner, { name: uniq('Private report'), spec });
    const id = r.Id as string;
    expect((await query(sales, 'ReportDefinition', { where: [{ field: 'Id', value: id }] })).records).toEqual([]);
    expect(await code(get(sales, 'ReportDefinition', id))).toBe('NOT_FOUND');
    expect((await rest(`ReportDefinition?where=${where([{ field: 'Id', value: id }])}`, salesKey)).body.data.records).toEqual([]);
    expect((await rest(`ReportDefinition/${id}`, salesKey)).status).toBe(404);
    expect((await callTool(sales, 'query_records', { object: 'ReportDefinition' })).records.map((x: Row) => x.Id)).not.toContain(id);
    expect(await code(callTool(sales, 'get_record', { object: 'ReportDefinition', record: id }))).toBe('NOT_FOUND');
    expect(JSON.stringify(await callTool(sales, 'query_records', { object: 'ReportDefinition' }))).not.toContain('PrivateFilterValue');
    // The owner of the report still reads it.
    expect((await get(w.owner, 'ReportDefinition', id)).Id).toBe(id);

    await saveReport(w.owner, { id, name: String(r.Name), spec, shared: true });
    expect((await query(sales, 'ReportDefinition', { where: [{ field: 'Id', value: id }] })).records).toHaveLength(1);
    expect((await get(sales, 'ReportDefinition', id)).Id).toBe(id);
    expect((await rest(`ReportDefinition/${id}`, salesKey)).status).toBe(200);
    expect((await callTool(sales, 'get_record', { object: 'ReportDefinition', record: id })).Id).toBe(id);
  });

  it('a private dashboard: the same', async () => {
    const r = await saveReport(w.owner, { name: uniq('Tile report'), spec, shared: true });
    const dsh = await saveDashboard(w.owner, { name: uniq('Private dashboard'), tiles: [{ reportId: r.Id as string, width: 1 }] });
    const id = dsh.Id as string;
    expect((await query(sales, 'Dashboard', { where: [{ field: 'Id', value: id }] })).records).toEqual([]);
    expect(await code(get(sales, 'Dashboard', id))).toBe('NOT_FOUND');
    expect((await rest(`Dashboard/${id}`, salesKey)).status).toBe(404);
    expect(await code(callTool(sales, 'get_record', { object: 'Dashboard', record: id }))).toBe('NOT_FOUND');

    await saveDashboard(w.owner, { id, name: String(dsh.Name), tiles: [{ reportId: r.Id as string, width: 2 }], shared: true });
    expect((await query(sales, 'Dashboard', { where: [{ field: 'Id', value: id }] })).records).toHaveLength(1);
    expect((await rest(`Dashboard/${id}`, salesKey)).status).toBe(200);
    expect((await callTool(sales, 'get_record', { object: 'Dashboard', record: id })).Id).toBe(id);
  });
});

// ── SR-20 ──────────────────────────────────────────────────────────────────────────────────────────
describe('SR-20: on browser channels, conversion click ids come only from the visitor\'s consented session', () => {
  const accounts = {} as Record<AdPlatform, string>;
  beforeAll(async () => {
    for (const p of AD_PLATFORMS) {
      setAdAdapter(p, fakeAdAdapter(p));
      const { url } = await startConnect(w.owner, p);
      const done = await finishConnect(w.handle.db, { platform: p, code: uniq('code'), state: new URL(url).searchParams.get('state')!, now: w.owner.now });
      const [acct] = await chooseAccounts(w.owner, done.pendingId, [done.accounts[0]!.externalId]);
      accounts[p] = acct!.Id as string;
      await setConversionSettings(w.owner, accounts[p], { map: MAPS[p], enabled: true, dryRun: true });
    }
  });
  async function person(): Promise<{ id: string; visitorId: string }> {
    const c = await create(w.owner, 'Contact', { LastName: uniq('Clicker') }); // no email: only a click id can identify
    const visitorId = uniq('vis').padEnd(22, 'v');
    await ledger.append(w.owner, 'Visitor', [{ VisitorId: visitorId, ContactId: c.Id, FirstSeenAt: daysAgo(400) }]);
    return { id: c.Id as string, visitorId };
  }
  async function submission(p: { id: string; visitorId: string }, channel: string, pageUrl: string): Promise<void> {
    await ledger.append(w.owner, 'FormSubmission', [{
      FormId: 'frm_test', ContactId: p.id, VisitorId: p.visitorId, Values: {}, PageUrl: pageUrl, Channel: channel,
      Status: 'Accepted', ConsentGiven: true, SubmittedAt: daysAgo(1), DedupeKey: uniq('dk'),
    }]);
  }
  const upload = async (dealId: string, p: AdPlatform) =>
    (await rows<Row>(w.handle.db, sql`select * from "conversion_upload" where "deal_id" = ${dealId} and "platform" = ${p}`))[0]!;
  async function won(p: { id: string }): Promise<string> {
    const d = await deal(p.id, 400_000);
    await planConversions(w.owner, d, 'Won', NOW);
    await sendPending(w.owner, { now: NOW });
    return d;
  }

  for (const channel of ['Embed', 'Hosted']) {
    it(`${channel}: a consented submission's pageUrl gclid with no session is not consent`, async () => {
      const p = await person();
      await submission(p, channel, `https://www.example.com/pricing?gclid=${gclid()}`);
      const d = await won(p);
      expect(await upload(d, 'Google')).toMatchObject({ status: 'Skipped', skip_reason: 'NoConsent', click_id_type: null });
    });
  }

  it('Embed: the same gclid captured by a consented session is used', async () => {
    const p = await person();
    const g = gclid();
    await ledger.append(w.owner, 'WebSession', [{
      SessionId: uniq('ses').padEnd(22, 's'), VisitorId: p.visitorId, StartedAt: daysAgo(2), LastAt: daysAgo(2), UserAgent: 'Mozilla/5.0', LandingPath: '/pricing',
      IsBot: false, PageViews: 1, ClickIds: { gclid: g, capturedAt: daysAgo(2) },
    }]);
    await submission(p, 'Embed', `https://www.example.com/pricing?gclid=${g}`);
    const d = await won(p);
    expect(await upload(d, 'Google')).toMatchObject({ status: 'DryRun', click_id_type: 'gclid' });
  });

  it('Intake (signed): a consented submission\'s pageUrl gclid still counts', async () => {
    const p = await person();
    await submission(p, 'Intake', `https://www.example.com/contact?gclid=${gclid()}`);
    const d = await won(p);
    expect(await upload(d, 'Google')).toMatchObject({ status: 'DryRun', click_id_type: 'gclid' });
  });
});
