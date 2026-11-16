/**
 * Phase 5 acceptance check 3 (package 5.X): offline conversions, end to end through the website, the form, the deal
 * trigger and the ads.convert job. Buyers arrive from a Google, a LinkedIn and a Meta ad (consented tracking) and fill the
 * form with consent. Wins with uploads off send nothing; after a person's confirm, dry run stores DryRun rows with hashed
 * identifiers and makes no send call; after a second confirm in a production-flagged world a win sends once per platform
 * in the adapter's shape (no phone, no value or currency); replaying the win and the job sends nothing more; an opted-out
 * contact is Skipped NoConsent; a mapping's value goes only when a person turns sendValue on.
 */
// Imported first on purpose: the conversions write listener must register before the attribution one, or the
// dedupe-key collision reported in p5-done-when drops the Won conversion job.
import { sendPending, planConversions } from '../../src/marketing/ads-conversions';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { confirmTextsFor, saveConversionSettingsFor } from '../../src/app/(app)/marketing/ads/ops';
import { moveDeal } from '../../src/crm/deals';
import { rows, type Row } from '../../src/db/client';
import { setConversionSettings } from '../../src/marketing/ads';
import { AD_PLATFORMS } from '../../src/marketing/ads-objects';
import type { AdPlatform, ConversionMap } from '../../src/marketing/ads-types';
import { recordConsent } from '../../src/marketing/consent';
import { tick } from '../../src/platform/jobs';
import { create } from '../../src/platform/records';
import { code, NOW, restoreEnv, setEnv, setup, type Kit } from './kit';
import { enableTracking, liveForm, restoreP3Env, setP3Env } from './p3-helpers';
import { campaigns, connect, fakes, googleUrl, install, LINKEDIN_FORM_UTM, linkedInUrl, metaUrl, octoberDeal, uninstall, visitorFills } from './p5-helpers';

let k: Kit;
let form: Row;
let clientId = '';
const accounts = {} as Record<AdPlatform, string>;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const MAPS: Record<AdPlatform, ConversionMap> = {
  Google: { won: { action: 'customers/1234567890/conversionActions/987654321' } },
  Meta: { won: { action: 'Purchase' } },
  LinkedIn: { won: { action: 'urn:lla:llaPartnerConversion:13579' } },
};
const PHONE = '(512) 555-0147';
let n = 0;
const FIRST = ['Avery', 'Jordan', 'Priya', 'Mateo', 'Hana', 'Kwame', 'Sofia', 'Lars', 'Mei', 'Omar', 'Ines', 'Tariq', 'Elena', 'Ravi', 'Chloe', 'Diego', 'Aiko', 'Femi'];
const LAST = ['Lindqvist', 'Okonkwo', 'Ramirez', 'Tanaka', 'Novak', 'Haddad', 'Kowalski', 'Mensah', 'Fischer', 'Duarte', 'Ivanova', 'Byrne', 'Sato', 'Agarwal', 'Moreau', 'Silva', 'Nakamura', 'Adeyemi'];
const ORGS = ['Tailspin', 'Wingtip', 'Litware', 'Proseware', 'Adatum', 'Lucerne', 'Margie', 'Coho', 'Alpine', 'Relecloud', 'Woodgrove', 'Trey', 'Humongous', 'Wide World', 'Blue Yonder', 'Graphic Design', 'Southridge', 'Fourth Coffee'];

beforeAll(async () => {
  setEnv();
  setP3Env();
  k = await setup();
  await enableTracking(k.ctx);
  for (const p of AD_PLATFORMS) install(p);
  await campaigns(k.ctx);
  for (const p of AD_PLATFORMS) accounts[p] = await connect(k.ctx, p);
  for (const p of AD_PLATFORMS) await setConversionSettings(k.ctx, accounts[p], { map: MAPS[p] }); // a mapping alone needs no confirm
  form = await liveForm(k.ctx, k.ids.news);
  clientId = (await create(k.ctx, 'Account', { Name: 'Fabrikam Logistics' })).Id as string;
}, 120_000);
afterAll(() => { uninstall(); delete process.env.VERCEL_ENV; restoreP3Env(); restoreEnv(); });

/** A buyer who clicked a Google, a LinkedIn and a Meta ad (consented sessions) and filled the form with consent; their deal, won. */
async function buyerWins(opts: { amount?: number; phone?: boolean; optOut?: boolean } = {}): Promise<{ dealId: string; email: string }> {
  n += 1;
  const [first, last, org] = [FIRST[n % FIRST.length]!, LAST[(n * 7) % LAST.length]!, ORGS[(n * 5) % ORGS.length]!];
  const email = `${first}.${last}@${org.replace(/ /g, '')}-${n}.example`.toLowerCase();
  const day = String(1 + (n % 9)).padStart(2, '0');
  const { contactId } = await visitorFills(k, form, email, [
    { url: googleUrl(), at: `2026-11-${day}T13:00:00Z` }, { url: linkedInUrl(), at: `2026-11-${day}T14:00:00Z` }, { url: metaUrl(), at: `2026-11-${day}T15:00:00Z` },
  ], `2026-11-${day}T15:05:00Z`, LINKEDIN_FORM_UTM, { first, last, company: `${org} ${n}` });
  if (opts.phone) await k.w.handle.db.execute(sql`update "contact" set "phone" = ${PHONE} where "id" = ${contactId}`);
  if (opts.optOut) await recordConsent(k.ctx, { address: email, action: 'OptOut', source: 'Manual', wording: 'Asked on a call to stop all marketing.' });
  const dealId = await octoberDeal(k.ctx, { name: `Fabrikam lane ${n}`, contactId, accountId: clientId, amount: opts.amount ?? 1_250_000, createdAt: `2026-11-10T15:00:00Z` });
  await moveDeal({ ...k.ctx, now: new Date('2026-11-11T15:00:00Z') }, { deal: dealId, stage: 'Won' });
  return { dealId, email };
}
const settle = () => tick(k.w.handle.db, { now: NOW, limit: 500 });
const uploads = (dealId: string) => rows<Row>(k.w.handle.db, sql`select * from "conversion_upload" where "deal_id" = ${dealId} order by "platform"`);
const calls = (method: string, p?: AdPlatform) => (p ? [p] : AD_PLATFORMS).flatMap((x) => fakes[x].calls.filter((c) => c.method === method));
const sentRows = (p: AdPlatform) => calls('sendConversions', p).flatMap((c) => (c.args[1] as { body: { rows: Row[] } }).body.rows);
const account = async (p: AdPlatform) => (await rows<Row>(k.w.handle.db, sql`select * from "ad_account" where "id" = ${accounts[p]}`))[0]!;

describe('conversions', () => {
  it('a win with uploads off sends nothing', async () => {
    const { dealId } = await buyerWins();
    await settle();
    const got = await uploads(dealId);
    expect(got.every((u) => u.status === 'Skipped' && u.skip_reason === 'Disabled')).toBe(true);
    expect(calls('buildConversions')).toHaveLength(0);
    expect(calls('sendConversions')).toHaveLength(0);
  }, 120_000);

  it('dry run, after a person confirms turning uploads on: DryRun rows with hashed identifiers and no send call', async () => {
    for (const p of AD_PLATFORMS) {
      expect(await code(saveConversionSettingsFor(k.ctx, accounts[p], { enabled: true }, false))).toBe('CONFIRMATION_REQUIRED');
      expect((await account(p)).conversions_enabled).toBe(false);
      expect((await confirmTextsFor(k.ctx, accounts[p], { enabled: true })).some((t) => /turn on/i.test(t))).toBe(true);
      expect(await saveConversionSettingsFor(k.ctx, accounts[p], { enabled: true }, true)).toMatchObject({ ConversionsEnabled: true, ConversionsDryRun: true });
    }
    const won: { dealId: string; email: string }[] = [];
    for (let i = 0; i < 12; i++) won.push(await buyerWins());
    await settle();
    for (const w of won) {
      const got = await uploads(w.dealId);
      expect(got.map((u) => [u.platform, u.status])).toEqual([['Google', 'DryRun'], ['LinkedIn', 'DryRun'], ['Meta', 'DryRun']]);
      for (const u of got) {
        const preview = JSON.stringify(u.payload_preview);
        expect(preview).toContain(sha(w.email).slice(0, 8));
        expect(preview).not.toContain(sha(w.email));
        expect(preview.toLowerCase()).not.toContain(w.email.split('@')[0]!);
        expect(u.value).toBeNull();
      }
    }
    expect(calls('buildConversions').length).toBeGreaterThan(0);
    expect(calls('sendConversions')).toHaveLength(0);
  }, 300_000);

  it('enabled after a second confirm, in a production-flagged world: one send per platform in the adapter shape, no phone, no value', async () => {
    process.env.VERCEL_ENV = 'production';
    for (const p of AD_PLATFORMS) {
      expect(await code(saveConversionSettingsFor(k.ctx, accounts[p], { dryRun: false }, false))).toBe('CONFIRMATION_REQUIRED');
      expect((await account(p)).conversions_dry_run).toBe(true);
      expect(await saveConversionSettingsFor(k.ctx, accounts[p], { dryRun: false }, true)).toMatchObject({ ConversionsEnabled: true, ConversionsDryRun: false });
    }
    // The dry-run rows from before stay DryRun: nothing earlier leaves on the switch.
    const { dealId, email } = await buyerWins({ phone: true });
    await settle();
    const got = await uploads(dealId);
    expect(got.map((u) => [u.platform, u.status])).toEqual([['Google', 'Sent'], ['LinkedIn', 'Sent'], ['Meta', 'Sent']]);
    const key = { Google: 'gclid', LinkedIn: 'li_fat_id', Meta: 'fbclid' } as const;
    for (const p of AD_PLATFORMS) {
      expect(calls('sendConversions', p)).toHaveLength(1);
      const rowsSent = sentRows(p);
      expect(rowsSent).toHaveLength(1);
      const r = rowsSent[0]!;
      const u = got.find((x) => x.platform === p)!;
      expect(r).toMatchObject({ id: u.upload_key, action: MAPS[p].won!.action, email: sha(email), consent: { adUserData: 'GRANTED', adPersonalization: 'DENIED' } });
      expect((r.clickIds as Record<string, string>)[key[p]]).toBeTruthy();
      expect(r.value).toBeUndefined();
      expect(r.currency).toBeUndefined();
      expect(u.upload_key).toBe(`${accounts[p]}:${dealId}:Won`);
    }
    const all = JSON.stringify(calls('sendConversions').map((c) => c.args[1])) + JSON.stringify(got.map((u) => u.payload_preview));
    for (const needle of ['5125550147', '555-0147', sha('+15125550147'), email]) expect(all).not.toContain(needle);
  }, 120_000);

  it('replaying the win and the job sends nothing more', async () => {
    const [last] = await rows<{ deal_id: string }>(k.w.handle.db, sql`select "deal_id" from "conversion_upload" where "status" = 'Sent' limit 1`);
    const dealId = last!.deal_id;
    const before = { sends: calls('sendConversions').length, uploads: (await rows(k.w.handle.db, sql`select * from "conversion_upload" order by "id"`)) };
    await moveDeal({ ...k.ctx, now: new Date('2026-11-12T10:00:00Z') }, { deal: dealId, stage: 'Qualification' });
    await moveDeal({ ...k.ctx, now: new Date('2026-11-12T11:00:00Z') }, { deal: dealId, stage: 'Won' });
    await settle();
    await settle();
    await planConversions(k.ctx, dealId, 'Won', NOW);
    await sendPending(k.ctx, { now: NOW });
    expect(calls('sendConversions')).toHaveLength(before.sends);
    expect(await rows(k.w.handle.db, sql`select * from "conversion_upload" order by "id"`)).toEqual(before.uploads);
  }, 120_000);

  it('an opted-out contact is Skipped NoConsent on every platform and nothing is sent', async () => {
    const sends = calls('sendConversions').length;
    const { dealId } = await buyerWins({ optOut: true });
    await settle();
    expect((await uploads(dealId)).map((u) => [u.platform, u.status, u.skip_reason])).toEqual([
      ['Google', 'Skipped', 'NoConsent'], ['LinkedIn', 'Skipped', 'NoConsent'], ['Meta', 'Skipped', 'NoConsent'],
    ]);
    expect(calls('sendConversions')).toHaveLength(sends);
  }, 120_000);

  it('a value and currency go only to the platform whose mapping a person turned sendValue on for', async () => {
    const won = { won: { action: MAPS.Google.won!.action, sendValue: true } };
    expect(await code(saveConversionSettingsFor(k.ctx, accounts.Google, { map: won }, false))).toBe('CONFIRMATION_REQUIRED');
    expect((await confirmTextsFor(k.ctx, accounts.Google, { map: won })).some((t) => /deal amounts will be sent to Google/i.test(t))).toBe(true);
    await saveConversionSettingsFor(k.ctx, accounts.Google, { map: won }, true);
    const before = { Google: sentRows('Google').length, Meta: sentRows('Meta').length, LinkedIn: sentRows('LinkedIn').length };
    const { dealId } = await buyerWins({ amount: 2_475_000 });
    await settle();
    expect((await uploads(dealId)).map((u) => u.status)).toEqual(['Sent', 'Sent', 'Sent']);
    const g = sentRows('Google').slice(before.Google);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ value: 2_475_000, currency: 'USD' });
    for (const p of ['Meta', 'LinkedIn'] as const) {
      const r = sentRows(p).slice(before[p]);
      expect(r).toHaveLength(1);
      expect(r[0]!.value).toBeUndefined();
      expect(r[0]!.currency).toBeUndefined();
    }
  }, 120_000);
});
