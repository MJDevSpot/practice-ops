/**
 * Phase 6 acceptance, the advisor's added check (package 6.X, after 6.SF3): `ownerScope.sharedField` widens reads only.
 * A non-owner who holds `reports.edit` and can read a Shared ReportDefinition and a Shared Dashboard cannot update or
 * delete either through a screen action, REST or MCP (task tools and the generic record tools). Both stay exactly as
 * their owner saved them.
 */
import { sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The screen actions read the signed-in user from screenCtx; the test points it at a world() user.
let current: Ctx;
vi.mock('@/auth/session', () => ({ screenCtx: async () => current }));
vi.mock('@/services', async () => import('../../src/services'));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));

import { deleteDashboardAction, deleteReportAction, saveDashboardAction, saveReportAction } from '../../src/app/(app)/marketing/analytics/actions';
import { handleRest } from '../../src/api/rest';
import { rows, type Row } from '../../src/db/client';
import { saveDashboard, saveReport } from '../../src/marketing/reports-builder';
import type { ReportSpec } from '../../src/marketing/reports-types';
import { runTool, TOOLS } from '../../src/mcp/tools';
import { createApiKey } from '../../src/platform/api-keys';
import type { Ctx } from '../../src/platform/context';
import { get } from '../../src/platform/records';
import { addUser, world, type World } from '../helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
const NOW = new Date('2026-11-12T15:00:00Z');
let w: World;
let mkt: Ctx; // Marketing preset: reports.view and reports.edit, not the Owner
let mktKey: string;
const ids = { report: '', dashboard: '' };
const spec: ReportSpec = { v: 1, object: 'Contact', measures: [{ fn: 'count' }] };
const other: ReportSpec = { v: 1, object: 'Deal', measures: [{ fn: 'count' }] };

const mcp = (c: Ctx): Ctx => ({ ...c, channel: 'MCP' as const });
const tool = (name: string) => {
  const t = TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`no MCP tool ${name}`);
  return t;
};
/** Runs an MCP tool as the agent would; a human tool is prepared and then confirmed with its token. */
async function callTool(c: Ctx, name: string, args: Record<string, unknown>): Promise<unknown> {
  const t = tool(name);
  const first = (await runTool(mcp(c), t, args)) as { confirmation_token?: string };
  if (t.kind === 'human' && first?.confirmation_token) return runTool(mcp(c), t, { ...args, confirmation_token: first.confirmation_token });
  return first;
}
let ip = 0;
async function rest(method: string, path: string, body?: unknown): Promise<number> {
  const [object, id] = path.split('/');
  const req = new Request(`http://localhost/api/v1/${path}`, {
    method, headers: { authorization: `Bearer ${mktKey}`, 'content-type': 'application/json', 'x-forwarded-for': `10.66.0.${++ip}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return (await handleRest(req, { object: object!, id }, { db: w.handle.db, now: NOW })).status;
}
const snapshot = async () => rows<Row>(w.handle.db, sql`select "id", "name", "spec", "shared", "is_deleted", "owner_id", "tiles" from (
  select "id", "name", "spec", "shared", "is_deleted", "owner_id", null::jsonb as "tiles" from "report_definition" where "id" = ${ids.report}
  union all select "id", "name", null::jsonb, "shared", "is_deleted", "owner_id", "tiles" from "dashboard" where "id" = ${ids.dashboard}) x order by "id"`);

beforeAll(async () => {
  w = await world(NOW.toISOString());
  mkt = (await addUser(w, 'Marlo', 'Marketing')).ctx;
  mktKey = (await createApiKey(w.owner, { name: 'marketing-key', userId: mkt.actor.userId })).secret;
  ids.report = (await saveReport(w.owner, { name: 'Owner shared report', spec, shared: true })).Id as string;
  ids.dashboard = (await saveDashboard(w.owner, { name: 'Owner shared dashboard', tiles: [{ reportId: ids.report, width: 2 }], shared: true })).Id as string;
}, 60_000);
beforeEach(() => { current = mkt; });

describe('a shared report or dashboard is readable by a non-owner, never writable', () => {
  let before: Row[] = [];

  it('the non-owner can read both, and holds reports.edit (so only ownership stops the writes below)', async () => {
    expect(mkt.actor.grants.has('reports.edit')).toBe(true);
    expect((await get(mkt, 'ReportDefinition', ids.report)).Id).toBe(ids.report);
    expect((await get(mkt, 'Dashboard', ids.dashboard)).Id).toBe(ids.dashboard);
    before = await snapshot();
    expect(before).toHaveLength(2);
  });

  it('screen actions: update and delete are refused', async () => {
    const results = [
      await saveReportAction({ id: ids.report, name: 'Taken over', spec: other, shared: false }),
      await deleteReportAction(ids.report),
      await saveDashboardAction({ id: ids.dashboard, name: 'Taken over', tiles: [], shared: false }),
      await deleteDashboardAction(ids.dashboard),
    ];
    for (const r of results) expect(r).toMatchObject({ ok: false, error: { code: 'PERMISSION_DENIED' } });
  });

  it('REST: PATCH and DELETE are refused', async () => {
    for (const path of [`ReportDefinition/${ids.report}`, `Dashboard/${ids.dashboard}`]) {
      expect(await rest('PATCH', path, { Name: 'Taken over', Shared: false }), path).toBeGreaterThanOrEqual(400);
      expect(await rest('DELETE', path), path).toBeGreaterThanOrEqual(400);
    }
  });

  it('MCP: save_report, save_dashboard, update_record and delete_record are refused', async () => {
    expect(await code(callTool(mkt, 'save_report', { reportId: ids.report, name: 'Taken over', spec: other, shared: false }))).toBe('PERMISSION_DENIED');
    expect(await code(callTool(mkt, 'save_dashboard', { dashboardId: ids.dashboard, name: 'Taken over', tiles: [], shared: false }))).toBe('PERMISSION_DENIED');
    for (const [object, record] of [['ReportDefinition', ids.report], ['Dashboard', ids.dashboard]] as const) {
      expect(await code(callTool(mkt, 'update_record', { object, record, values: { Name: 'Taken over', Shared: false } })), object).toMatch(/^(UNSUPPORTED|PERMISSION_DENIED)$/);
      expect(await code(callTool(mkt, 'delete_record', { object, record })), object).toMatch(/^(UNSUPPORTED|PERMISSION_DENIED)$/);
    }
  });

  it('both are exactly as their owner saved them', async () => {
    expect(await snapshot()).toEqual(before);
    const after = await snapshot();
    for (const r of after) expect(r).toMatchObject({ shared: true, is_deleted: false, owner_id: w.owner.actor.userId });
    // The owner still can change their own.
    current = w.owner;
    expect(await saveReportAction({ id: ids.report, name: 'Owner shared report', spec, shared: true })).toMatchObject({ ok: true });
  });
});
