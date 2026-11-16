/**
 * Phase 5 acceptance check 7 (package 5.X): replay. On the done-when world plus a LinkedIn lead form with a paged lead
 * response, every import, sync and job of this phase runs once and settles; then each runs twice more. Every table
 * (registry, ledger, CRM, Ops, audit log, notifications; only the job queue's own bookkeeping is left out) hashes the same
 * before and after. Runs: the spend import for each account (an explicit window and the ads.import job's routine window),
 * the lead-gen sync (service and ads.leadgen job), touchpoint collection (service and attr.touch), attribution for each
 * deal at both moments and recomputeAll, conversion planning and sending (and ads.convert), and the queue tick.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../../src/db/client';
import { importSpend, registerImportJob } from '../../src/marketing/ads-import';
import { registerLeadGenJob, saveLeadGenForm, syncLeadGen } from '../../src/marketing/ads-leadgen';
import { planConversions, sendPending } from '../../src/marketing/ads-conversions';
import { AD_PLATFORMS } from '../../src/marketing/ads-objects';
import type { LeadRow } from '../../src/marketing/ads-types';
import { attributeDeal, recomputeAll } from '../../src/marketing/attribution';
import { collectTouchpoints } from '../../src/marketing/attribution-touch';
import { enqueue, tick } from '../../src/platform/jobs';
import { NOW, restoreEnv, setEnv, setup, type Kit } from './kit';
import { enableTracking, restoreP3Env, setP3Env } from './p3-helpers';
import { allTables, CAMPAIGNS, changed, hashTables, install, spendSeed, story, uninstall, type Story } from './p5-helpers';

let k: Kit;
let s: Story;
let lgf = '';
let round = 0;
const FORM_URN = 'urn:li:leadGenForm:7012345678900000042';

const leads: LeadRow[] = Array.from({ length: 12 }, (_, i) => ({
  externalId: `urn:li:leadFormResponse:(urn:li:sponsoredCreative:${190_000_000 + i},${6_000_000_000 + i * 104_729})`, formExternalId: FORM_URN,
  submittedAt: new Date(Date.parse('2026-11-11T08:00:00Z') + i * 2_700_000).toISOString(),
  answers: [
    { question: 'Email address', value: `replay.lead${i}@relecloud-${i}.example` }, { question: 'First name', value: ['Ana', 'Ben', 'Cy', 'Dee', 'Eli', 'Fay', 'Gil', 'Hal', 'Ivy', 'Jon', 'Kai', 'Liv'][i]! },
    { question: 'Last name', value: `Replay${i}` },
  ],
  consents: i % 2 ? [{ text: 'I agree to receive marketing emails from Example Co. I can unsubscribe at any time.', granted: true }] : [],
  campaignExternalId: CAMPAIGNS.LinkedIn.ext,
}));

beforeAll(async () => {
  setEnv();
  setP3Env();
  k = await setup();
  await enableTracking(k.ctx);
  s = await story(k, { spendFrom: '2026-10-01', spendDays: 42 }); // spend seeded through 11-11, so the routine import has days to fetch
  install('LinkedIn', { spend: spendSeed('LinkedIn', '2026-10-01', 42), leads, pageSize: 5 });
  expect(registerImportJob()).toBe(true);
  expect(registerLeadGenJob()).toBe(true);
  lgf = (await saveLeadGenForm(k.ctx, { accountId: s.accounts.LinkedIn, externalFormId: FORM_URN, formId: s.form.Id as string,
    fieldMap: [{ question: 'Email address', maps: 'email' }, { question: 'First name', maps: 'first' }, { question: 'Last name', maps: 'last' }], campaignId: s.campaigns.LinkedIn })).Id as string;
}, 240_000);
afterAll(() => { uninstall(); restoreP3Env(); restoreEnv(); });

/** Every Phase 5 import, sync and job, once. Jobs are enqueued under fresh keys each round, so they really run again. */
async function everything(): Promise<void> {
  const { ctx } = k;
  const db = k.w.handle.db;
  round += 1;
  for (const p of AD_PLATFORMS) {
    await importSpend(ctx, s.accounts[p], { from: '2026-10-01', to: '2026-10-30', now: NOW });
    await enqueue(ctx, 'ads.import', { accountId: s.accounts[p] }, { dedupeKey: `replay:${round}:import:${p}` });
  }
  await syncLeadGen(ctx, lgf, { now: NOW });
  await enqueue(ctx, 'ads.leadgen', { leadGenFormId: lgf }, { dedupeKey: `replay:${round}:leadgen` });
  await collectTouchpoints(ctx, { now: NOW });
  await enqueue(ctx, 'attr.touch', {}, { dedupeKey: `replay:${round}:touch` });
  for (const moment of ['Created', 'Won'] as const) {
    await attributeDeal(ctx, s.dealId, moment);
    await enqueue(ctx, 'attr.deal', { dealId: s.dealId, moment }, { dedupeKey: `replay:${round}:attr:${moment}` });
  }
  await recomputeAll(ctx, { batch: 50 });
  await planConversions(ctx, s.dealId, 'Won', NOW);
  await sendPending(ctx, { now: NOW });
  await enqueue(ctx, 'ads.convert', { dealId: s.dealId, event: 'Won', at: NOW.toISOString() }, { dedupeKey: `replay:${round}:convert` });
  await tick(db, { now: NOW, limit: 500 });
}

describe('replay', () => {
  it('every import, sync and job of Phase 5, run twice more, leaves every table unchanged', async () => {
    const db = k.w.handle.db;
    await everything();
    // The runs did their work: spend through 11-11, the leads, their touchpoints, attribution and the uploads.
    const [n] = await rows<{ spend: number; subs: number; touches: number; att: number; uploads: number }>(db, sql`select
      (select count(*)::int from "ad_spend_daily" where "date" > '2026-10-30') as spend,
      (select count(*)::int from "form_submission" where "channel" = 'LeadGen') as subs,
      (select count(*)::int from "touchpoint" where "source_type" = 'FormSubmission') as touches,
      (select count(distinct ("moment", "model"))::int from "attribution_result" where "deal_id" = ${s.dealId}) as att,
      (select count(*)::int from "conversion_upload" where "deal_id" = ${s.dealId}) as uploads`);
    expect(n).toMatchObject({ subs: 12, touches: 13, att: 8, uploads: 3 });
    expect(n!.spend).toBeGreaterThan(0);

    const tables = await allTables(db);
    // A recompute deletes and reinserts a deal's results by design; their content, not their row ids, must be identical.
    const drop = { attribution_result: ['id'] };
    const before = await hashTables(db, tables, drop);
    await everything();
    await everything();
    expect(changed(before, await hashTables(db, tables, drop))).toEqual([]);
  }, 300_000);
});
