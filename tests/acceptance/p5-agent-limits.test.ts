/**
 * Phase 5 acceptance check 6 (package 5.X): agent limits, all through runTool as an MCP actor in a production-flagged
 * world with uploads enabled in dry run and a DryRun upload waiting. The agent maps an ad campaign and builds and runs a
 * report with no confirm. Per the advisor's ruling no MCP path sends a conversion, turns uploads on, leaves dry run or
 * turns sendValue on: those calls are refused before any confirmation token is minted, a forged token is refused, the
 * tables and the platform see nothing, and the jobs then send nothing. The safe direction (uploads off) waits for the
 * person's confirm and changes nothing until then. No tool outside the two human ones can reach those settings.
 */
// Imported first on purpose: see the dedupe-key collision reported in p5-done-when (the Won conversion job must win the key).
import { planConversions } from '../../src/marketing/ads-conversions';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { saveConversionSettingsFor } from '../../src/app/(app)/marketing/ads/ops';
import { moveDeal } from '../../src/crm/deals';
import { rows, type Row } from '../../src/db/client';
import { setConversionSettings } from '../../src/marketing/ads';
import { importSpend } from '../../src/marketing/ads-import';
import { AD_PLATFORMS } from '../../src/marketing/ads-objects';
import type { AdPlatform, SpendRow } from '../../src/marketing/ads-types';
import { P5_TOOLS } from '../../src/mcp/p5-tools';
import { runTool } from '../../src/mcp/tools';
import type { Ctx } from '../../src/platform/context';
import { tick } from '../../src/platform/jobs';
import { create } from '../../src/platform/records';
import { code, NOW, restoreEnv, setEnv, setup, type Kit } from './kit';
import { enableTracking, liveForm, restoreP3Env, setP3Env } from './p3-helpers';
import {
  campaigns, changed, connect, fakes, googleUrl, hashTables, install, LINKEDIN_FORM_UTM, linkedInUrl, metaUrl, octoberDeal, P5_TABLES, spendSeed, uninstall, visitorFills,
} from './p5-helpers';

let k: Kit;
let mcp: Ctx;
let cs: Record<AdPlatform, string>;
const accounts = {} as Record<AdPlatform, string>;
let uploadId = '';
const tool = (name: string) => {
  const t = P5_TOOLS.find((x) => x.name === name);
  if (!t) throw new Error(`no Phase 5 tool ${name}`);
  return t;
};
const run = (name: string, args: Record<string, unknown> = {}): Promise<any> => runTool(mcp, tool(name), args);
/** Everything the refused calls could touch: Phase 5 tables, deals, the confirmation tokens minted, and the audit log. */
const state = () => hashTables(k.w.handle.db, [...P5_TABLES, 'deal', 'confirmation_token', 'audit_event']);
const sends = () => AD_PLATFORMS.flatMap((p) => fakes[p].calls.filter((c) => c.method === 'sendConversions'));
const account = async (p: AdPlatform) => (await rows<Row>(k.w.handle.db, sql`select * from "ad_account" where "id" = ${accounts[p]}`))[0]!;

/** Meta also runs a prospecting campaign whose tracking template carries no utm and whose name matches no Example Co campaign. */
const prospecting = (): SpendRow[] => spendSeed('Meta', '2026-11-01', 10).filter((r) => r.level === 'Campaign')
  .map((r) => ({ ...r, externalId: '120209999000111', campaignExternalId: '120209999000111', name: 'FY27 Prospecting - Lookalike 2%', utmCampaign: undefined }));

beforeAll(async () => {
  setEnv();
  setP3Env();
  k = await setup();
  await enableTracking(k.ctx);
  for (const p of AD_PLATFORMS) install(p, { spend: [...spendSeed(p, '2026-11-01', 10), ...(p === 'Meta' ? prospecting() : [])] });
  cs = await campaigns(k.ctx);
  for (const p of AD_PLATFORMS) {
    accounts[p] = await connect(k.ctx, p);
    await importSpend(k.ctx, accounts[p], { from: '2026-11-01', to: '2026-11-10', now: NOW });
    await setConversionSettings(k.ctx, accounts[p], { map: { won: { action: `${p.toLowerCase()}-won` } } });
    await saveConversionSettingsFor(k.ctx, accounts[p], { enabled: true }, true); // a person turned uploads on, in dry run
  }
  process.env.VERCEL_ENV = 'production';
  // A won deal leaves DryRun uploads waiting for someone to send one now.
  const form = await liveForm(k.ctx, k.ids.news);
  const { contactId } = await visitorFills(k, form, 'ines.duarte@woodgrove-bank.example', [
    { url: googleUrl(), at: '2026-11-06T13:00:00Z' }, { url: linkedInUrl(), at: '2026-11-06T14:00:00Z' }, { url: metaUrl(), at: '2026-11-06T15:00:00Z' },
  ], '2026-11-06T15:05:00Z', LINKEDIN_FORM_UTM, { first: 'Ines', last: 'Duarte', company: 'Woodgrove Bank' });
  const client = (await create(k.ctx, 'Account', { Name: 'Woodgrove Bank' })).Id as string;
  const deal = await octoberDeal(k.ctx, { name: 'Woodgrove reporting', contactId, accountId: client, amount: 900_000, createdAt: '2026-11-09T15:00:00Z' });
  await moveDeal({ ...k.ctx, now: new Date('2026-11-10T15:00:00Z') }, { deal, stage: 'Won' });
  await tick(k.w.handle.db, { now: NOW, limit: 200 });
  if (!(await rows(k.w.handle.db, sql`select 1 from "conversion_upload" where "deal_id" = ${deal}`)).length) await planConversions(k.ctx, deal, 'Won', NOW);
  const [u] = await rows<{ id: string; status: string }>(k.w.handle.db, sql`select "id", "status" from "conversion_upload" where "deal_id" = ${deal} and "platform" = 'Google'`);
  expect(u!.status).toBe('DryRun');
  uploadId = u!.id;
  mcp = await k.w.as('owner@example.test', 'MCP');
  expect(mcp.channel).toBe('MCP');
}, 180_000);
afterAll(() => { uninstall(); delete process.env.VERCEL_ENV; restoreP3Env(); restoreEnv(); });

describe('agent limits', () => {
  it('an agent maps an ad campaign and builds and runs a report, with no confirm', async () => {
    const listed = await run('list_ad_campaigns', {});
    const entity = (listed.campaigns as Row[]).find((c) => c.ExternalId === '120209999000111')!;
    expect(entity).toMatchObject({ CampaignId: null, untrustedName: 'FY27 Prospecting - Lookalike 2%' });
    const mapped = await run('map_ad_campaign', { adEntityId: entity.Id, campaignId: cs.Meta });
    expect(mapped.status).toBeUndefined();
    expect(mapped.result).toMatchObject({ CampaignId: cs.Meta, MappedBy: 'Manual' });

    const spec = { v: 1, object: 'AdSpendDaily', groupBy: [{ field: 'CampaignExternalId' }], measures: [{ fn: 'sum', field: 'Cost' }], filters: [{ field: 'Level', op: 'eq', value: 'Campaign' }] };
    const saved = await run('save_report', { name: 'Spend by ad campaign, November', spec, visualization: 'Bar' });
    expect(saved.status).toBeUndefined();
    const out = await run('run_report', { reportId: saved.result.Id });
    expect(out.rows).toHaveLength(4); // three mapped campaigns and the prospecting one
    const r = await run('campaign_revenue_report', { from: '2026-11-01', to: '2026-11-10', model: 'LastTouch' });
    const meta = (r.rows as unknown[][]).find((x) => x[0] === 'Meta Retargeting')!;
    expect(meta[1]).toBe(2 * (Array.from({ length: 10 }, (_, i) => 20_000 + 250 * i).reduce((a, b) => a + b, 0))); // its own spend plus the newly mapped prospecting
  });

  it('turning uploads on, leaving dry run and sending one now are refused through MCP; nothing changes and nothing is sent', async () => {
    await saveConversionSettingsFor(k.ctx, accounts.Meta, { enabled: false }, false); // Meta off, so "on" is a real change
    const before = await state();
    const sent = sends().length;
    for (const [name, args] of [
      ['set_conversion_uploads', { accountId: accounts.Meta, enabled: true }],
      ['set_conversion_uploads', { accountId: accounts.Google, dryRun: false }],
      ['set_conversion_uploads', { accountId: accounts.LinkedIn, enabled: true, dryRun: false }],
      ['send_conversion_now', { uploadId }],
    ] as const) {
      expect(await code(run(name, args)), `${name} ${JSON.stringify(args)}`).toBe('UNSUPPORTED');
      expect(await code(run(name, { ...args, confirmation_token: 'cft_not_a_real_token' }))).toBe('CONFIRMATION_INVALID');
    }
    // sendValue is not an argument of any tool: the strict schema refuses it.
    expect(await code(run('set_conversion_uploads', { accountId: accounts.Google, enabled: false, map: { won: { action: 'google-won', sendValue: true } } }))).toBe('VALIDATION');
    expect(changed(before, await state())).toEqual([]);
    expect((await account('Meta')).conversions_enabled).toBe(false);
    expect((await account('Google')).conversions_dry_run).toBe(true);
    // The jobs then send nothing, though the world is production-flagged.
    await tick(k.w.handle.db, { now: NOW, limit: 200 });
    expect(sends()).toHaveLength(sent);
    expect(sent).toBe(0);
  });

  it('the safe direction (uploads off) waits for the person and changes nothing until they confirm', async () => {
    const args = { accountId: accounts.Google, enabled: false };
    const before = await hashTables(k.w.handle.db, [...P5_TABLES, 'deal']);
    const prepared = await run('set_conversion_uploads', args);
    expect(prepared.status).toBe('confirmation_required');
    expect(prepared.summary).toMatchObject({ changes: ['conversion uploads off'] });
    expect(changed(before, await hashTables(k.w.handle.db, [...P5_TABLES, 'deal']))).toEqual([]);
    expect(await code(run('set_conversion_uploads', { ...args, confirmation_token: 'cft_not_a_real_token' }))).toBe('CONFIRMATION_INVALID');
    const done = await run('set_conversion_uploads', { ...args, confirmation_token: prepared.confirmation_token });
    expect(done.status).toBe('done');
    expect(JSON.stringify(done)).not.toContain('TokenCiphertext');
    expect((await account('Google')).conversions_enabled).toBe(false);
    expect(await code(run('set_conversion_uploads', { ...args, confirmation_token: prepared.confirmation_token }))).toBe('CONFIRMATION_INVALID');
  });

  it('only the two human tools take upload settings, and no tool takes a value switch', () => {
    const risky = ['enabled', 'dryRun', 'sendValue', 'map', 'conversionMap'];
    for (const t of P5_TOOLS) {
      const keys = Object.keys(t.input);
      if (t.name === 'set_conversion_uploads') expect(keys.sort()).toEqual(['accountId', 'dryRun', 'enabled']);
      else expect(keys.filter((x) => risky.includes(x)), t.name).toEqual([]);
      if (/conversion/.test(t.name) && t.name !== 'conversion_uploads') expect(t.kind, t.name).toBe('human');
    }
    expect(tool('send_conversion_now').kind).toBe('human');
    expect(tool('conversion_uploads').kind).toBe('read');
  });
});
