/**
 * Phase 5 acceptance check 2 (package 5.X): visibility. On the done-when world plus a second lead (a Meta ad visitor who
 * fills the form) whose deal belongs to Sam, a Sales user without crm.viewAll, money.viewRevenue or crm.export: Sam's
 * campaign revenue report has no spend, margin, revenue or amount columns and counts only his own deal (the owner's deal
 * is a footnote count); his CSV export is refused; a builder filter on margin is refused, as is one on a deal amount
 * he cannot see.
 *
 * Hand computation for Sam (FirstTouch, October): leads are contacts created in range by first-touch campaign (Dana:
 * Google; Mo: Meta). Sam's deal (Mo, created 10-15, won 10-20) has two touches, both Meta: 1 deal created and won on
 * Meta. The owner's deal is outside his row scope: one deal in the footnote.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../../src/db/client';
import { revokePermission } from '../../src/domain/access';
import { attributeDeal } from '../../src/marketing/attribution';
import { exportCsv } from '../../src/marketing/reports-builder';
import { runSpec } from '../../src/marketing/reports-compiler';
import { campaignRevenueReport } from '../../src/marketing/reports-revenue';
import { collectTouchpoints } from '../../src/marketing/attribution-touch';
import type { Ctx } from '../../src/platform/context';
import { tick } from '../../src/platform/jobs';
import { addUser } from '../helpers';
import { code, NOW, restoreEnv, setEnv, setup, type Kit } from './kit';
import { enableTracking, restoreP3Env, setP3Env } from './p3-helpers';
import { CAMPAIGNS, metaUrl, octoberDeal, story, uninstall, visitorFills, win, type Story } from './p5-helpers';

let k: Kit;
let s: Story;
let sam: Ctx;
let samDeal = '';
const OCT = { from: '2026-10-01', to: '2026-10-31' };
const META_FORM_UTM = `utm_source=facebook&utm_medium=paid_social&utm_campaign=${CAMPAIGNS.Meta.utm}`;

beforeAll(async () => {
  setEnv();
  setP3Env();
  k = await setup();
  await enableTracking(k.ctx);
  s = await story(k);
  const u = await addUser(k.w, 'Sam', 'Sales');
  for (const permission of ['crm.viewAll', 'money.viewRevenue', 'crm.export']) await revokePermission(k.ctx, { user: u.user.Id as string, permission });
  sam = await k.w.as('sam@example.test');

  const mo = await visitorFills(k, s.form, 'mo.okafor@contoso-air.example', [{ url: metaUrl(), at: '2026-10-10T10:00:00Z' }], '2026-10-10T10:05:00Z', META_FORM_UTM,
    { first: 'Mo', last: 'Okafor', company: 'Contoso Air' });
  await collectTouchpoints(k.ctx, { now: NOW });
  samDeal = await octoberDeal(k.ctx, { name: 'Contoso Air pilot', contactId: mo.contactId, accountId: s.clientId, amount: 300_000, createdAt: '2026-10-15T15:00:00Z', ownerId: u.user.Id as string });
  await win(k.ctx, samDeal, '2026-10-20T15:00:00Z');
  await tick(k.w.handle.db, { now: NOW, limit: 200 });
  // The Won attribution job can be dropped by the dedupe-key collision reported in p5-done-when; compute it as the job would.
  for (const d of [s.dealId, samDeal]) await attributeDeal(k.ctx, d, 'Won');
}, 240_000);
afterAll(() => { uninstall(); restoreP3Env(); restoreEnv(); });

describe('visibility', () => {
  it('Sam sees no spend, margin, revenue or amount columns and only his own deal', async () => {
    const r = await campaignRevenueReport(sam, { ...OCT, model: 'FirstTouch' });
    expect(r.columns.map((c) => c.key)).toEqual(['campaign', 'leads', 'dealsCreated', 'dealsWon']);
    expect(r.hidden).toEqual(['spend', 'wonAmount', 'contractRevenue', 'margin', 'costPerLead', 'returnOnSpend']);
    expect(r.rows).toEqual([
      [CAMPAIGNS.Google.name, 1, 0, 0],
      [CAMPAIGNS.LinkedIn.name, 0, 0, 0],
      [CAMPAIGNS.Meta.name, 1, 1, 1],
      ['Unattributed', 0, 0, 0],
    ]);
    expect(r.footnotes).toContain('1 deal outside your view is not included.');
    expect(JSON.stringify(r)).not.toMatch(/1200000|300000|1020000/);
  });

  it('the owner sees every column and both deals', async () => {
    const r = await campaignRevenueReport(k.ctx, { ...OCT, model: 'FirstTouch' });
    expect(r.hidden).toEqual([]);
    expect(r.rows.find((x) => x[0] === CAMPAIGNS.Meta.name)!.slice(2, 8)).toEqual([1, 1, 1, 300_000, 0, 0]);
    expect(r.rows.find((x) => x[0] === CAMPAIGNS.Google.name)!.slice(2, 8)).toEqual([1, 1, 1, 1_200_000, 1_200_000, 1_020_000]);
    expect(r.footnotes.some((f) => /outside your view/.test(f))).toBe(false);
  });

  it('CSV export is refused without crm.export; the owner may export', async () => {
    const fixed = { name: 'campaignRevenueReport', args: { ...OCT, model: 'FirstTouch' } };
    expect(await code(exportCsv(sam, { fixed }))).toBe('PERMISSION_DENIED');
    const [before] = await rows<{ n: number }>(k.w.handle.db, sql`select count(*)::int as n from "audit_event" where "action" = 'Export'`);
    const out = await exportCsv(k.ctx, { fixed });
    expect(out.csv.split('\r\n')[0]).toBe('Campaign,Spend,Leads,Deals created,Deals won,Won amount,Contract revenue,Margin,Cost per lead,Return on spend');
    const [after] = await rows<{ n: number }>(k.w.handle.db, sql`select count(*)::int as n from "audit_event" where "action" = 'Export'`);
    expect(after!.n - before!.n).toBe(1);
  });

  it('a builder filter on margin is refused, and so is a filter on an amount the viewer cannot see', async () => {
    for (const ctx of [k.ctx, sam]) {
      expect(await code(runSpec(ctx, { v: 1, object: 'Deal', columns: ['Name'], filters: [{ field: 'Margin', op: 'gt', value: 0 }] }))).toBe('VALIDATION');
      expect(await code(runSpec(ctx, { v: 1, object: 'Contract', columns: ['Name'], filters: [{ field: 'Margin', op: 'gt', value: 0 }] }))).toBe('VALIDATION');
    }
    const hidden = runSpec(sam, { v: 1, object: 'Deal', columns: ['Name'], filters: [{ field: 'Amount', op: 'gt', value: 0 }] });
    await expect(hidden).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringMatching(/field you cannot see/) });
    const mine = await runSpec(sam, { v: 1, object: 'Deal', columns: ['Name', 'Amount'] });
    expect(mine.hidden).toEqual(['Amount']);
    expect(mine.rows).toEqual([['Contoso Air pilot']]);
  });
});
