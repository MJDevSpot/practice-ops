/** Package 5.V: offline conversions: trigger, consent and identifier checks, hashing, dry-run, sending, retries. */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { moveDeal } from '../src/crm/deals';
import { addDealContact } from '../src/crm/quotes';
import { rows, type Row } from '../src/db/client';
import { chooseAccounts, finishConnect, setConversionSettings, startConnect } from '../src/marketing/ads';
import {
  hashIdentifier, isProduction, planConversions, sendNow, sendPending, sendValueConfirmText,
} from '../src/marketing/ads-conversions';
import { AD_PLATFORMS } from '../src/marketing/ads-objects';
import { fakeAdAdapter, setAdAdapter, type AdAdapter, type AdPlatform, type ConversionMap, type FakeSeed } from '../src/marketing/ads-types';
import { applyTouch } from '../src/marketing/clicks';
import { recordConsent } from '../src/marketing/consent';
import { attributionSettingsRow } from '../src/marketing/setup';
import type { Ctx } from '../src/platform/context';
import { OpsError } from '../src/platform/errors';
import { tick } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

let w: World;
let marketing: Ctx;
let seq = 0;
const uniq = (s: string) => `${s}${++seq}`;
const NOW = new Date('2026-11-12T15:00:00Z');
const DAY = 86_400_000;
const daysAgo = (d: number) => new Date(NOW.getTime() - d * DAY).toISOString();
const at = (ctx: Ctx, ms: number): Ctx => ({ ...ctx, now: new Date(ctx.now.getTime() + ms) });

// Real-shape click ids: gclids run ~90-100 chars, fbclids ~60, li_fat_id is a UUID.
const gclid = () => `Cj0KCQiA${uniq('x')}_${'AbCdEfGhIj0123456789'.repeat(4)}BwE`;
const fbclid = () => `IwAR${uniq('f')}${'0aBcDeFgHiJkLmNoPqRsTuVwXyZ'.repeat(2)}`;
const liFat = () => `${uniq('').padStart(8, '0')}-1b2c-4d5e-8f90-a1b2c3d4e5f6`;

const accounts = {} as Record<AdPlatform, string>;
const adapters = {} as Record<AdPlatform, ReturnType<typeof fakeAdAdapter>>;
const savedEnv = process.env.VERCEL_ENV;

function install(p: AdPlatform, seed: Partial<FakeSeed> = {}) {
  const a = fakeAdAdapter(p, seed);
  setAdAdapter(p, a);
  adapters[p] = a;
  return a;
}

const MAPS: Record<AdPlatform, ConversionMap> = {
  Google: { won: { action: 'customers/1234567890/conversionActions/987654321' }, qualified: { action: 'customers/1234567890/conversionActions/987654322' } },
  Meta: { won: { action: 'Purchase' }, qualified: { action: 'Lead' } },
  LinkedIn: { won: { action: 'urn:lla:llaPartnerConversion:13579' } }, // no qualified mapping: NotMapped
};

beforeAll(async () => {
  w = await world(); // 2026-11-12T15:00:00Z
  marketing = (await addUser(w, 'Marketa', 'Marketing')).ctx;
  for (const p of AD_PLATFORMS) {
    install(p);
    const { url } = await startConnect(w.owner, p);
    const done = await finishConnect(w.handle.db, { platform: p, code: uniq('code'), state: new URL(url).searchParams.get('state')!, now: w.owner.now });
    const [acct] = await chooseAccounts(w.owner, done.pendingId, [done.accounts[0]!.externalId]);
    accounts[p] = acct!.Id as string;
    await setConversionSettings(w.owner, accounts[p], { map: MAPS[p], enabled: true, dryRun: true });
  }
});

afterEach(async () => {
  if (savedEnv === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = savedEnv;
  for (const p of AD_PLATFORMS) install(p);
  for (const p of AD_PLATFORMS) await setConversionSettings(w.owner, accounts[p], { map: MAPS[p], enabled: true, dryRun: true });
  vi.restoreAllMocks();
});

const production = () => { process.env.VERCEL_ENV = 'production'; };
const live = async (...ps: AdPlatform[]) => { for (const p of ps) await setConversionSettings(w.owner, accounts[p], { enabled: true, dryRun: false }); };

// ── Fixtures ───────────────────────────────────────────────────────────────────────────────────────
interface Person { id: string; email: string | null; visitorId: string }
async function person(opts: { email?: string | null; phone?: string } = {}): Promise<Person> {
  const email = opts.email === undefined ? `${uniq('buyer')}@example.com` : opts.email;
  const c = await create(w.owner, 'Contact', { LastName: uniq('Buyer'), ...(email ? { Email: email } : {}), ...(opts.phone ? { Phone: opts.phone } : {}) });
  const visitorId = uniq('vis').padEnd(22, 'v');
  await ledger.append(w.owner, 'Visitor', [{ VisitorId: visitorId, ContactId: c.Id, FirstSeenAt: daysAgo(400) }]);
  return { id: c.Id as string, email, visitorId };
}
/** A session recorded through the consented script (collect refuses without consent), carrying click ids. */
async function consentedSession(p: Person, ids: Record<string, string>, captured: string, over: Row = {}) {
  await ledger.append(w.owner, 'WebSession', [{
    SessionId: uniq('ses').padEnd(22, 's'), VisitorId: p.visitorId, StartedAt: captured, LastAt: captured, UserAgent: 'Mozilla/5.0', LandingPath: '/',
    IsBot: false, PageViews: 1, ClickIds: { ...ids, capturedAt: captured }, ...over,
  }]);
}
async function submission(p: Person, consent: boolean, pageUrl: string | null, submitted = daysAgo(1)) {
  await ledger.append(w.owner, 'FormSubmission', [{
    FormId: 'frm_test', ContactId: p.id, VisitorId: p.visitorId, Values: {}, PageUrl: pageUrl, Channel: 'Hosted', Status: 'Accepted',
    ConsentGiven: consent, SubmittedAt: submitted, DedupeKey: uniq('dk'),
  }]);
}
async function stageId(name: string): Promise<string> {
  const [r] = await rows<{ id: string }>(w.handle.db, sql`select s."id" from "pipeline_stage" s join "pipeline" p on p."id" = s."pipeline_id"
    where p."name" = 'Sales' and s."name" = ${name} and not s."is_deleted"`);
  return r!.id;
}
async function deal(p: Person, amount = 1_250_000, extra: Person[] = []): Promise<string> {
  const [pl] = await rows<{ id: string }>(w.handle.db, sql`select "id" from "pipeline" where "name" = 'Sales'`);
  const d = await create(w.owner, 'Deal', { Name: uniq('Deal'), PrimaryContactId: p.id, PipelineId: pl!.id, StageId: await stageId('Qualification'), Amount: amount, CloseDate: '2026-12-01' });
  for (const x of extra) await addDealContact(w.owner, { deal: d.Id as string, contact: x.id });
  return d.Id as string;
}
const uploads = (dealId: string) => rows<Row>(w.handle.db, sql`select * from "conversion_upload" where "deal_id" = ${dealId} order by "platform", "event"`);
const one = async (dealId: string, p: AdPlatform, event = 'Won') => (await uploads(dealId)).find((u) => u.platform === p && u.event === event)!;
const sends = (p: AdPlatform) => adapters[p].calls.filter((c) => c.method === 'sendConversions');
const sentRows = (p: AdPlatform) => sends(p).flatMap((c) => ((c.args[1] as { body: { rows: Row[] } }).body.rows));
const builtRows = (p: AdPlatform) => adapters[p].calls.filter((c) => c.method === 'buildConversions').flatMap((c) => c.args[1] as Row[]);

/** A contact with a consented Google, Meta and LinkedIn click and a consented form (email allowed). */
async function consentedBuyer(opts: { email?: string | null; form?: boolean } = {}) {
  const p = await person({ email: opts.email });
  const ids = { gclid: gclid(), fbclid: fbclid(), li_fat_id: liFat() };
  await consentedSession(p, ids, daysAgo(3));
  if (opts.form !== false) await submission(p, true, 'https://www.example.com/contact');
  return { p, ids };
}

// ── Hashing ────────────────────────────────────────────────────────────────────────────────────────
describe('hashIdentifier', () => {
  it('emails are trimmed, lower-cased and SHA-256 hex', () => {
    expect(hashIdentifier('email', '  Jane.Doe+Q4@Example.COM ', 'Meta')).toBe(sha('jane.doe+q4@example.com'));
    expect(hashIdentifier('email', 'Jane.Doe+Q4@Example.COM', 'LinkedIn')).toBe(sha('jane.doe+q4@example.com'));
    expect(hashIdentifier('email', 'jane.doe+q4@example.com', 'Google')).toBe(sha('jane.doe+q4@example.com'));
    expect(hashIdentifier('email', 'x@y.com', 'Google')).toMatch(/^[0-9a-f]{64}$/);
  });
  it('gmail.com and googlemail.com drop dots and +tags for Google only', () => {
    expect(hashIdentifier('email', ' Jane.Doe+ads@Gmail.com', 'Google')).toBe(sha('janedoe@gmail.com'));
    expect(hashIdentifier('email', 'j.a.n.e@googlemail.com', 'Google')).toBe(sha('jane@googlemail.com'));
    expect(hashIdentifier('email', ' Jane.Doe+ads@Gmail.com', 'Meta')).toBe(sha('jane.doe+ads@gmail.com'));
    expect(hashIdentifier('email', 'Jane.Doe+ads@gmail.com', 'LinkedIn')).toBe(sha('jane.doe+ads@gmail.com'));
  });
  it('phones become E.164 with a leading + (helper only; never sent)', () => {
    expect(hashIdentifier('phone', '(555) 123-4567', 'Google')).toBe(sha('+15551234567'));
    expect(hashIdentifier('phone', '1-555-123-4567', 'Meta')).toBe(sha('+15551234567'));
    expect(hashIdentifier('phone', '+44 20 7946 0958', 'Google')).toBe(sha('+442079460958'));
    expect(hashIdentifier('phone', '0044 20 7946 0958', 'LinkedIn')).toBe(sha('+442079460958'));
  });
  it('values that cannot be normalised are null', () => {
    for (const bad of ['', '   ', 'no-at-sign', '@example.com', 'a@', 'a@b@c.com']) expect(hashIdentifier('email', bad, 'Google')).toBeNull();
    for (const bad of ['', 'call me', '123', '+1234567890123456']) expect(hashIdentifier('phone', bad, 'Google')).toBeNull();
  });
});

describe('isProduction and the sendValue confirm text', () => {
  it('production only when VERCEL_ENV is production (the email sandbox rule)', () => {
    expect(isProduction({ VERCEL_ENV: 'production' })).toBe(true);
    expect(isProduction({ VERCEL_ENV: 'preview', NODE_ENV: 'production' })).toBe(false);
    expect(isProduction({})).toBe(false);
  });
  it('the confirm text names deal amounts and the platform', () => {
    for (const p of AD_PLATFORMS) expect(sendValueConfirmText(p)).toMatch(new RegExp(`deal amounts will be sent to ${p}`, 'i'));
  });
});

// ── Trigger ────────────────────────────────────────────────────────────────────────────────────────
describe('trigger', () => {
  const jobsFor = (dealId: string) => rows<{ kind: string; dedupe_key: string }>(w.handle.db, sql`select "kind", "dedupe_key" from "job" where "kind" = 'ads.convert' and "dedupe_key" like ${`${dealId}:%`} order by "dedupe_key"`);

  it('a deal becoming Won enqueues ads.convert keyed <dealId>:Won, and the job plans and dry-runs', async () => {
    const { p } = await consentedBuyer();
    const d = await deal(p);
    expect(await jobsFor(d)).toEqual([]);
    await moveDeal(w.owner, { deal: d, stage: 'Won' });
    expect(await jobsFor(d)).toEqual([{ kind: 'ads.convert', dedupe_key: `${d}:Won` }]);
    await tick(w.handle.db, { now: NOW, limit: 50 });
    const got = await uploads(d);
    expect(got.map((u) => [u.platform, u.status])).toEqual([['Google', 'DryRun'], ['LinkedIn', 'DryRun'], ['Meta', 'DryRun']]);
    expect(got.every((u) => u.upload_key === `${u.ad_account_id}:${d}:Won`)).toBe(true);
  });

  it('a qualified stage fires once, even when the deal leaves it and comes back', async () => {
    const settings = await attributionSettingsRow(w.owner);
    const proposal = await stageId('Discovery');
    await update(w.owner, 'AttributionSettings', settings.Id as string, { QualifiedStageIds: [proposal] });
    const { p } = await consentedBuyer();
    const d = await deal(p);
    await moveDeal(w.owner, { deal: d, stage: 'Discovery' });
    await tick(w.handle.db, { now: NOW, limit: 50 });
    await moveDeal(w.owner, { deal: d, stage: 'Qualification' });
    await moveDeal(w.owner, { deal: d, stage: 'Discovery' });
    await tick(w.handle.db, { now: NOW, limit: 50 });
    expect(await jobsFor(d)).toEqual([{ kind: 'ads.convert', dedupe_key: `${d}:Qualified` }]);
    const q = (await uploads(d)).filter((u) => u.event === 'Qualified');
    expect(q.map((u) => [u.platform, u.status, u.skip_reason])).toEqual([['Google', 'DryRun', null], ['LinkedIn', 'Skipped', 'NotMapped'], ['Meta', 'DryRun', null]]);
    await update(w.owner, 'AttributionSettings', settings.Id as string, { QualifiedStageIds: [] });
  });

  it('other deal writes enqueue nothing', async () => {
    const { p } = await consentedBuyer();
    const d = await deal(p);
    await update(w.owner, 'Deal', d, { NextStep: 'Call back' });
    await moveDeal(w.owner, { deal: d, stage: 'Discovery' });
    expect(await jobsFor(d)).toEqual([]);
  });
});

// ── Skip reasons and consent ───────────────────────────────────────────────────────────────────────
describe('skip reasons', () => {
  it('NotMapped: an account without a mapping for the event', async () => {
    const { p } = await consentedBuyer();
    const d = await deal(p);
    await planConversions(w.owner, d, 'Qualified', NOW);
    expect(await one(d, 'LinkedIn', 'Qualified')).toMatchObject({ status: 'Skipped', skip_reason: 'NotMapped' });
  });

  it('NoConsent: a contact globally opted out of marketing, whatever click ids and consent exist', async () => {
    const { p } = await consentedBuyer();
    await recordConsent(w.owner, { address: p.email!, action: 'OptOut', source: 'Manual', wording: 'Asked by phone to stop all marketing.' });
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    for (const pl of AD_PLATFORMS) expect(await one(d, pl)).toMatchObject({ status: 'Skipped', skip_reason: 'NoConsent' });
  });

  it('NoConsent: a click id from an unconsented source is never sent, and no setting changes that', async () => {
    production();
    await live('Google');
    const p = await person();
    const id = gclid();
    // The id reached the contact only through an unconsented form page and a touch (e.g. an intake body).
    await submission(p, false, `https://www.example.com/contact?gclid=${id}`);
    await applyTouch(w.owner, p.id, { clickIds: { gclid: id, capturedAt: daysAgo(2) }, at: daysAgo(2) });
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    await sendPending(w.owner, { now: NOW });
    expect(await one(d, 'Google')).toMatchObject({ status: 'Skipped', skip_reason: 'NoConsent' });
    expect(JSON.stringify(adapters.Google.calls)).not.toContain(id);
  });

  // SR-20 (6.SF3): on browser channels (Hosted, Embed) a PageUrl click id is not consent; only the consented session is.
  it('a touch click id counts when the same id arrived through a consented session, not through the PageUrl of a browser form', async () => {
    const p = await person({ email: null });
    const g = gclid();
    const f = fbclid();
    await consentedSession(p, { gclid: g }, daysAgo(5));
    await submission(p, true, `https://www.example.com/pricing?fbclid=${f}`);
    await applyTouch(w.owner, p.id, { clickIds: { gclid: g, fbclid: f, capturedAt: daysAgo(5) }, at: daysAgo(5) });
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    await sendPending(w.owner, { now: NOW });
    expect(await one(d, 'Google')).toMatchObject({ status: 'DryRun', click_id_type: 'gclid' });
    expect(await one(d, 'Meta')).toMatchObject({ status: 'Skipped', skip_reason: 'NoConsent' });
    expect(await one(d, 'LinkedIn')).toMatchObject({ status: 'Skipped', skip_reason: 'NoIdentifier' });
  });

  it('bot sessions are not consented collection of a person', async () => {
    const p = await person({ email: null });
    await consentedSession(p, { gclid: gclid() }, daysAgo(2), { IsBot: true });
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    expect(await one(d, 'Google')).toMatchObject({ status: 'Skipped' });
    expect((await one(d, 'Google')).skip_reason).not.toBe(null);
  });

  it('NoConsent: an email without a consented form or session', async () => {
    const p = await person();
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    for (const pl of AD_PLATFORMS) expect(await one(d, pl)).toMatchObject({ status: 'Skipped', skip_reason: 'NoConsent' });
  });

  it('NoIdentifier: no click id and no email', async () => {
    const p = await person({ email: null });
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    for (const pl of AD_PLATFORMS) expect(await one(d, pl)).toMatchObject({ status: 'Skipped', skip_reason: 'NoIdentifier' });
  });

  it('OutsideWindow: Google and LinkedIn clicks older than 90 days; Meta has no window', async () => {
    const p = await person({ email: null });
    await consentedSession(p, { gclid: gclid(), fbclid: fbclid(), li_fat_id: liFat() }, daysAgo(120));
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    expect(await one(d, 'Google')).toMatchObject({ status: 'Skipped', skip_reason: 'OutsideWindow' });
    expect(await one(d, 'LinkedIn')).toMatchObject({ status: 'Skipped', skip_reason: 'OutsideWindow' });
    expect(await one(d, 'Meta')).toMatchObject({ status: 'Pending', click_id_type: 'fbclid' });
  });

  it('the latest consented click inside the window wins', async () => {
    const p = await person({ email: null });
    const old = gclid();
    const recent = gclid();
    await consentedSession(p, { gclid: old }, daysAgo(40));
    await consentedSession(p, { gclid: recent }, daysAgo(4));
    await consentedSession(p, { gclid: gclid() }, daysAgo(100));
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    await sendPending(w.owner, { now: NOW });
    const built = builtRows('Google').find((r) => (r.uploadKey as string).includes(d))!;
    expect((built.clickIds as Row).gclid).toBe(recent);
  });

  it('Disabled: every check passes but uploads are off → Skipped Disabled, nothing built or sent', async () => {
    await setConversionSettings(w.owner, accounts.Google, { enabled: false });
    const { p } = await consentedBuyer();
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    await sendPending(w.owner, { now: NOW });
    expect(await one(d, 'Google')).toMatchObject({ status: 'Skipped', skip_reason: 'Disabled' });
    expect(builtRows('Google').some((r) => String(r.uploadKey).includes(d))).toBe(false);
    expect(sends('Google')).toEqual([]);
  });

  it('a later deal contact is used when the primary has no usable identifier', async () => {
    const primary = await person({ email: null });
    const { p: other } = await consentedBuyer();
    const d = await deal(primary, 1_000_00, [other]);
    await planConversions(w.owner, d, 'Won', NOW);
    expect(await one(d, 'Google')).toMatchObject({ status: 'Pending', contact_id: other.id });
  });
});

// ── Identifiers ────────────────────────────────────────────────────────────────────────────────────
describe('identifiers', () => {
  it('hashed email only with consent and no opt-out; never a phone', async () => {
    const { p } = await consentedBuyer({ email: `Ada.Lovelace+${uniq('q')}@Gmail.com` });
    await update(w.owner, 'Contact', p.id, { Phone: '+1 (555) 010-9999', MobilePhone: '555-010-8888' });
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    await sendPending(w.owner, { now: NOW });
    const g = builtRows('Google').find((r) => String(r.uploadKey).includes(d))!;
    expect(g.emailSha256).toBe(hashIdentifier('email', p.email!, 'Google'));
    const m = builtRows('Meta').find((r) => String(r.uploadKey).includes(d))!;
    expect(m.emailSha256).toBe(hashIdentifier('email', p.email!, 'Meta'));
    const all = JSON.stringify([...AD_PLATFORMS.map((x) => adapters[x].calls), await uploads(d)]);
    for (const needle of ['5550109999', '5550108888', sha('+15550109999'), sha('+15550108888'), 'phone', '"ph"']) expect(all).not.toContain(needle);
    for (const r of [g, m]) expect(Object.keys(r).some((k) => /phone/i.test(k))).toBe(false);
  });

  it('a consented session alone sends the click id but no email', async () => {
    const { p } = await consentedBuyer({ form: false });
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    await sendPending(w.owner, { now: NOW });
    const g = builtRows('Google').find((r) => String(r.uploadKey).includes(d))!;
    expect(g.emailSha256).toBeUndefined();
    expect((g.clickIds as Row).gclid).toBeTruthy();
    expect(g.consent).toEqual({ adUserData: 'GRANTED', adPersonalization: 'DENIED' });
  });

  it('a consented form without any click id sends the hashed email', async () => {
    const p = await person();
    await submission(p, true, 'https://www.example.com/contact');
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    expect(await one(d, 'LinkedIn')).toMatchObject({ status: 'Pending', click_id_type: null });
    await sendPending(w.owner, { now: NOW });
    const l = builtRows('LinkedIn').find((r) => String(r.uploadKey).includes(d))!;
    expect(l.emailSha256).toBe(hashIdentifier('email', p.email!, 'LinkedIn'));
  });

  it('a raw email never reaches a payload, preview, upload row, job, error or log', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    production();
    await live('Google', 'Meta');
    install('Meta', { failKeys: [] });
    const email = `Grace.Hopper.${uniq('n')}@Navy.example.org`;
    const { p } = await consentedBuyer({ email });
    const d = await deal(p);
    const bad: AdAdapter = { ...fakeAdAdapter('LinkedIn'), async sendConversions() { throw new OpsError('UNAVAILABLE', 'LinkedIn did not answer.'); } };
    setAdAdapter('LinkedIn', bad);
    await live('LinkedIn');
    await planConversions(w.owner, d, 'Won', NOW);
    await sendPending(w.owner, { now: NOW });
    const jobs = await rows(w.handle.db, sql`select "payload"::text as "p" from "job"`);
    const hay = JSON.stringify([AD_PLATFORMS.map((x) => adapters[x].calls), await uploads(d), jobs, errors.mock.calls]).toLowerCase();
    expect(hay).not.toContain(email.toLowerCase());
    expect(hay).not.toContain(email.split('@')[0]!.toLowerCase());
  });
});

// ── Value ──────────────────────────────────────────────────────────────────────────────────────────
describe('value (Ruling 4)', () => {
  it('sendValue false → no value and no currency', async () => {
    const { p } = await consentedBuyer();
    const d = await deal(p, 4_200_000);
    await planConversions(w.owner, d, 'Won', NOW);
    await sendPending(w.owner, { now: NOW });
    const g = builtRows('Google').find((r) => String(r.uploadKey).includes(d))!;
    expect(g.valueCents).toBeUndefined();
    expect(g.currency).toBeUndefined();
    expect(await one(d, 'Google')).toMatchObject({ value: null, currency: null });
  });

  it('sendValue true → the deal amount in cents and USD', async () => {
    await setConversionSettings(w.owner, accounts.Google, { map: { ...MAPS.Google, won: { ...MAPS.Google.won!, sendValue: true } } });
    const { p } = await consentedBuyer();
    const d = await deal(p, 4_200_000);
    await planConversions(w.owner, d, 'Won', NOW);
    await sendPending(w.owner, { now: NOW });
    const g = builtRows('Google').find((r) => String(r.uploadKey).includes(d))!;
    expect(g).toMatchObject({ valueCents: 4_200_000, currency: 'USD' });
    expect(await one(d, 'Google')).toMatchObject({ value: 4_200_000, currency: 'USD' });
    const m = builtRows('Meta').find((r) => String(r.uploadKey).includes(d))!;
    expect(m.valueCents).toBeUndefined();
  });

  it('turning sendValue on needs ads.sendConversions', async () => {
    const map = { ...MAPS.Meta, won: { action: 'Purchase', sendValue: true } };
    expect(await code(setConversionSettings(marketing, accounts.Meta, { map }))).toBe('PERMISSION_DENIED');
  });
});

// ── Modes ──────────────────────────────────────────────────────────────────────────────────────────
describe('modes', () => {
  it('dry-run stores a preview with 8-character hashes, under 2 KB, and never calls send', async () => {
    const { p } = await consentedBuyer();
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    const r = await sendPending(w.owner, { now: NOW });
    expect(r.dryRun).toBeGreaterThanOrEqual(3);
    for (const pl of AD_PLATFORMS) {
      const u = await one(d, pl);
      expect(u.status).toBe('DryRun');
      const text = JSON.stringify(u.payload_preview);
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2048);
      expect(text).not.toMatch(/[0-9a-f]{64}/);
      expect(text).toContain(hashIdentifier('email', p.email!, pl)!.slice(0, 8));
      expect(sends(pl)).toEqual([]);
    }
  });

  it('outside production every upload is DryRun, even enabled and out of dry-run', async () => {
    delete process.env.VERCEL_ENV;
    await live('Google', 'Meta', 'LinkedIn');
    const { p } = await consentedBuyer();
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    await sendPending(w.owner, { now: NOW });
    for (const pl of AD_PLATFORMS) {
      expect(await one(d, pl)).toMatchObject({ status: 'DryRun' });
      expect(sends(pl)).toEqual([]);
    }
  });

  it('production, enabled, not dry-run → sent once, with the platform response recorded', async () => {
    production();
    await live('Google');
    const { p } = await consentedBuyer();
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    const r = await sendPending(w.owner, { now: NOW });
    expect(r.sent).toBeGreaterThanOrEqual(1);
    expect(await one(d, 'Google')).toMatchObject({ status: 'Sent', response_code: 200, attempts: 1 });
    expect((await one(d, 'Google')).sent_at).toBeTruthy();
    expect(await one(d, 'Meta')).toMatchObject({ status: 'DryRun' }); // Meta still in dry-run
    await sendPending(w.owner, { now: at(w.owner, DAY).now });
    expect(sentRows('Google').filter((x) => String(x.id).includes(d))).toHaveLength(1);
  });

  it('enabling and leaving dry-run are refused without ads.sendConversions', async () => {
    await setConversionSettings(w.owner, accounts.LinkedIn, { enabled: false, dryRun: true });
    expect(await code(setConversionSettings(marketing, accounts.LinkedIn, { enabled: true }))).toBe('PERMISSION_DENIED');
    expect(await code(setConversionSettings(marketing, accounts.LinkedIn, { dryRun: false }))).toBe('PERMISSION_DENIED');
  });
});

// ── Replay, concurrency, retries ───────────────────────────────────────────────────────────────────
describe('replay and retries', () => {
  it('one upload per (account, deal, event) under replay and two concurrent jobs', async () => {
    production();
    await live('Google', 'Meta', 'LinkedIn');
    const { p } = await consentedBuyer();
    const d = await deal(p);
    await Promise.all([planConversions(w.owner, d, 'Won', NOW), planConversions(w.owner, d, 'Won', NOW)]);
    await planConversions(w.owner, d, 'Won', NOW);
    expect(await uploads(d)).toHaveLength(3);
    await Promise.all([sendPending(w.owner, { now: NOW }), sendPending(w.owner, { now: NOW })]);
    await sendPending(w.owner, { now: NOW });
    for (const pl of AD_PLATFORMS) expect(sentRows(pl).filter((x) => String(x.id).includes(d))).toHaveLength(1);
    expect((await uploads(d)).map((u) => u.status)).toEqual(['Sent', 'Sent', 'Sent']);
  });

  it('a Failed row retries with backoff, up to 5 attempts', async () => {
    production();
    await live('Google');
    const { p } = await consentedBuyer();
    const d = await deal(p);
    const [g] = (await planConversions(w.owner, d, 'Won', NOW)).filter((u) => u.Platform === 'Google');
    install('Google', { failKeys: [g!.UploadKey as string] });
    await sendPending(w.owner, { now: NOW });
    expect(await one(d, 'Google')).toMatchObject({ status: 'Failed', attempts: 1 });
    expect(String((await one(d, 'Google')).error)).toContain('Rejected');
    await sendPending(w.owner, { now: NOW }); // backoff not elapsed
    expect(await one(d, 'Google')).toMatchObject({ attempts: 1 });
    for (let i = 1; i <= 10; i++) await sendPending(w.owner, { now: new Date(NOW.getTime() + i * DAY) });
    expect(await one(d, 'Google')).toMatchObject({ status: 'Failed', attempts: 5 });
    expect(sentRows('Google').filter((x) => x.id === g!.UploadKey)).toHaveLength(5);
  });

  it('a Failed row that succeeds on retry becomes Sent', async () => {
    production();
    await live('Google');
    const { p } = await consentedBuyer();
    const d = await deal(p);
    const [g] = (await planConversions(w.owner, d, 'Won', NOW)).filter((u) => u.Platform === 'Google');
    install('Google', { failKeys: [g!.UploadKey as string] });
    await sendPending(w.owner, { now: NOW });
    install('Google');
    await sendPending(w.owner, { now: new Date(NOW.getTime() + DAY) });
    expect(await one(d, 'Google')).toMatchObject({ status: 'Sent', attempts: 2 });
  });

  it('a per-row failure marks only that row; a 100-row batch goes in one request', async () => {
    production();
    await live('Meta');
    await sendPending(w.owner, { now: NOW, limit: 1000 }); // drain rows earlier tests left pending
    install('Meta');
    const deals: string[] = [];
    for (let i = 0; i < 100; i++) {
      const p = await person({ email: null });
      await consentedSession(p, { fbclid: fbclid() }, daysAgo(10));
      const d = await deal(p);
      deals.push(d);
      await planConversions(w.owner, d, 'Won', NOW);
    }
    const bad = (await one(deals[37]!, 'Meta')).upload_key as string;
    install('Meta', { failKeys: [bad] });
    await sendPending(w.owner, { now: NOW, limit: 500 });
    const batch = sends('Meta');
    expect(batch).toHaveLength(1);
    expect(sentRows('Meta').filter((x) => deals.some((d) => String(x.id).includes(d)))).toHaveLength(100);
    const states = await Promise.all(deals.map((d) => one(d, 'Meta')));
    expect(states.filter((s) => s.status === 'Failed').map((s) => s.upload_key)).toEqual([bad]);
    expect(states.filter((s) => s.status === 'Sent')).toHaveLength(99);
  });

  it('a request that throws fails its rows without leaking anything, and they retry', async () => {
    production();
    await live('LinkedIn');
    const real = fakeAdAdapter('LinkedIn');
    let fail = true;
    setAdAdapter('LinkedIn', { ...real, async sendConversions(t, req) { if (fail) throw new OpsError('UNAVAILABLE', 'LinkedIn answered 503.'); return real.sendConversions(t, req); } });
    const { p } = await consentedBuyer();
    const d = await deal(p);
    await planConversions(w.owner, d, 'Won', NOW);
    const r = await sendPending(w.owner, { now: NOW });
    expect(r.failed).toBeGreaterThanOrEqual(1);
    expect(await one(d, 'LinkedIn')).toMatchObject({ status: 'Failed', attempts: 1 });
    fail = false;
    await sendPending(w.owner, { now: new Date(NOW.getTime() + DAY) });
    expect(await one(d, 'LinkedIn')).toMatchObject({ status: 'Sent', attempts: 2 });
  });
});

// ── sendNow (human) ────────────────────────────────────────────────────────────────────────────────
describe('sendNow', () => {
  it('needs ads.sendConversions', async () => {
    const { p } = await consentedBuyer();
    const d = await deal(p);
    const [g] = (await planConversions(w.owner, d, 'Won', NOW)).filter((u) => u.Platform === 'Google');
    expect(await code(sendNow(marketing, g!.Id as string))).toBe('PERMISSION_DENIED');
    expect(await code(sendNow(w.owner, 'cvu_missing'))).toBe('NOT_FOUND');
  });

  it('sends a dry-run row once uploads are live in production', async () => {
    const { p } = await consentedBuyer();
    const d = await deal(p);
    const [g] = (await planConversions(w.owner, d, 'Won', NOW)).filter((u) => u.Platform === 'Google');
    await sendPending(w.owner, { now: NOW });
    expect(await one(d, 'Google')).toMatchObject({ status: 'DryRun' });
    production();
    await live('Google');
    const row = await sendNow(w.owner, g!.Id as string);
    expect(row).toMatchObject({ Status: 'Sent' });
    expect(sentRows('Google').filter((x) => x.id === g!.UploadKey)).toHaveLength(1);
    expect(await sendNow(w.owner, g!.Id as string)).toMatchObject({ Status: 'Sent' }); // already sent: no second send
    expect(sentRows('Google').filter((x) => x.id === g!.UploadKey)).toHaveLength(1);
  });
});
