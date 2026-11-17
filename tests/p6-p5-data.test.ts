/**
 * Package 6.P5: Phase 5 data under the Phase 6 privacy and retention rules.
 * - Erase: a person present in every Phase 5 table (touchpoints, attribution results, conversion uploads sent and
 *   unsent, a LinkedIn lead-gen submission, ad spend beside them) is erased; a scan of every text and json column, the
 *   audit log included, finds no email, phone, name, click id or hashed identifier. Sent uploads keep their counts.
 * - Retention: the high-volume Phase 5 ledgers trim in batches with floors (365 days for attribution results and uploads,
 *   which reports and platform dedupe depend on); a Pending upload is never removed.
 * - Parked OAuth tokens: unused, expired `ads.pending` ConfirmationToken rows older than an hour are pruned by the daily
 *   retention job, always on; a live, used or other-tool row is never touched.
 */
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { applyTouch } from '../src/marketing/clicks';
import { PERSON_HANDLERS, personFieldObjects } from '../src/ops/person-data';
import { confirmErase, openRequest } from '../src/ops/privacy';
import { floorFor, P5_RETENTION_TARGETS, previewRetention, pruneParkedTokens, runRetention } from '../src/ops/retention';
import type { Ctx } from '../src/platform/context';
import { enqueue, tick } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { world, type World } from './helpers';

const SYS = { system: true } as const;
const DAY = 86_400_000;
const HOUR = 3_600_000;

let w: World;
let o: Ctx;
let n = 0;
const uniq = (p: string) => `${p}-${++n}`;
const iso = (d: Date = o.now) => d.toISOString();
const at = (d: Date): Ctx => ({ ...o, now: d });
const ago = (ms: number, from: Date = o.now) => new Date(from.getTime() - ms);
const count = async (table: string, where = sql`true`) =>
  Number((await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as n from ${sql.raw(`"${table}"`)} where ${where}`))[0]!.n);

beforeAll(async () => {
  w = await world();
  o = w.owner;
}, 120_000);

// ── Erase ──────────────────────────────────────────────────────────────────────────────────────────────────────────
const P = { first: 'Wilhelmina', last: 'Thistlewood', email: 'wilhelmina.thistlewood@example.test', phone: '+14155550199' };
const GCLID = 'Cj0KCQiA' + 'x'.repeat(80) + 'BwE';
const EMAIL_SHA = createHash('sha256').update(P.email).digest('hex');
const NEEDLES = [P.first, P.last, P.email, '4155550199', GCLID, EMAIL_SHA.slice(0, 8)];

/** Every (table.column) of type text or json holding any needle, case-insensitively. */
async function traces(needles: string[]): Promise<string[]> {
  const cols = await rows<{ t: string; c: string }>(w.handle.db, sql`select table_name as t, column_name as c from information_schema.columns
    where table_schema = 'public' and data_type in ('text', 'jsonb', 'json', 'character varying') order by table_name, column_name`);
  const pats = needles.map((x) => `%${x.toLowerCase()}%`);
  const hits: string[] = [];
  for (const { t, c } of cols) {
    const [hit] = await rows(w.handle.db, sql`select 1 from ${sql.raw(`"${t}"`)} where lower(${sql.raw(`"${c}"`)}::text) like any(${sql`array[${sql.join(pats.map((x) => sql`${x}`), sql`, `)}]`}) limit 1`);
    if (hit) hits.push(`${t}.${c}`);
  }
  return hits;
}

const ids: Record<string, string> = {};

/** Seeds the person in every Phase 5 table that can hold them; returns the contact id. */
async function seed(): Promise<string> {
  const c = await create(o, 'Contact', { FirstName: P.first, LastName: P.last, Email: P.email, MobilePhone: P.phone }, SYS);
  const cid = c.Id as string;
  // Both contact touches carry the click id and a UTM value naming the person (Phase 5, src/marketing/clicks.ts).
  await applyTouch(o, cid, { at: iso(), utm: { utm_source: 'google', utm_content: P.email }, clickIds: { gclid: GCLID, capturedAt: iso() } });
  const [stage] = await rows<{ id: string; pipeline_id: string }>(w.handle.db, sql`select "id", "pipeline_id" from "pipeline_stage" where not "is_deleted" order by "sort_order" limit 1`);
  const deal = await create(o, 'Deal', { Name: 'Rollout', PrimaryContactId: cid, Amount: 900000, PipelineId: stage!.pipeline_id, StageId: stage!.id }, SYS);
  ids.deal = deal.Id as string;

  // A visitor stitched to the contact, whose session carried the ad click id (Phase 5 reads it for touchpoints).
  const vid = uniq('vis-p5');
  await ledger.append(o, 'Visitor', [{ VisitorId: vid, ContactId: cid, FirstSeenAt: iso() }]);
  const sessionId = uniq('ses');
  await ledger.append(o, 'WebSession', [{ SessionId: sessionId, VisitorId: vid, StartedAt: iso(), LastAt: iso(), LandingPath: '/pricing', ClickIds: { gclid: GCLID } }]);

  // Touchpoints: an ad click whose UTM content carries the email, and an email click.
  const mev = uniq('mev');
  const [tAd, tMail] = await ledger.append(o, 'Touchpoint', [
    { ContactId: cid, Kind: 'AdClick', Channel: 'PaidSearch', Platform: 'Google', ClickIdType: 'gclid', Utm: { utm_source: 'google', utm_content: P.email },
      SourceType: 'WebSession', SourceId: sessionId, OccurredAt: iso(), TouchKey: `WebSession:${sessionId}` },
    { ContactId: cid, Kind: 'EmailClick', Channel: 'Email', SourceType: 'MessageEvent', SourceId: mev, OccurredAt: iso(), TouchKey: `MessageEvent:${mev}` },
  ]);
  ids.tAd = tAd!; ids.tMail = tMail!;
  await ledger.append(o, 'AttributionResult', [
    { DealId: ids.deal, Moment: 'Created', Model: 'Linear', TouchpointId: tAd, Channel: 'PaidSearch', Weight: 5000, DealAmount: 900000, ComputedAt: iso() },
    { DealId: ids.deal, Moment: 'Created', Model: 'Linear', TouchpointId: tMail, Channel: 'Email', Weight: 5000, DealAmount: 900000, ComputedAt: iso() },
  ]);

  // Conversion uploads: one sent (preview holds the click id and the truncated email hash), one pending, one failed.
  const preview = { url: 'https://googleads.googleapis.com/v17/customers/1234567890:uploadClickConversions',
    body: { conversions: [{ gclid: GCLID, userIdentifiers: [{ hashedEmail: EMAIL_SHA.slice(0, 8) }], conversionValue: 9000 }] } };
  const base = { AdAccountId: 'ada_x', Platform: 'Google', DealId: ids.deal, ContactId: cid, ConversionAction: 'customers/1234567890/conversionActions/42', OccurredAt: iso() };
  const [sent, pending, failed] = await ledger.append(o, 'ConversionUpload', [
    { ...base, Event: 'Won', Status: 'Sent', ClickIdType: 'gclid', Value: 900000, Currency: 'USD', PayloadPreview: preview, ResponseCode: 200, Attempts: 1, SentAt: iso(), UploadKey: `ada_x:${ids.deal}:Won` },
    { ...base, AdAccountId: 'ada_y', Event: 'Won', Status: 'Pending', UploadKey: `ada_y:${ids.deal}:Won` },
    { ...base, Event: 'Qualified', Status: 'Failed', ClickIdType: 'gclid', PayloadPreview: preview, Error: `INVALID_ARGUMENT for ${EMAIL_SHA}`, Attempts: 3, UploadKey: `ada_x:${ids.deal}:Qualified` },
  ]);
  ids.sent = sent!; ids.pending = pending!; ids.failed = failed!;

  // A LinkedIn lead-gen lead (FormSubmission with ExternalId li:<lead id>), and ad spend beside it.
  await ledger.append(o, 'FormSubmission', [{ FormId: 'frm_lg', ContactId: cid, ExternalId: `li:${uniq('urn:li:leadGenFormResponse')}`,
    Values: { email: P.email, firstName: P.first, lastName: P.last, phone: P.phone }, Channel: 'LeadGen', Status: 'Accepted', SubmittedAt: iso(), DedupeKey: uniq('lg') }]);
  await ledger.append(o, 'AdSpendDaily', [{ AdAccountId: 'ada_x', Level: 'Campaign', EntityExternalId: '111', CampaignExternalId: '111', Date: iso().slice(0, 10), Currency: 'USD', Cost: 12345, ImportedAt: iso() }]);
  return cid;
}

const requestRow = async (id: string) => (await rows<Row>(w.handle.db, sql`select * from "deletion_request" where "id" = ${id}`))[0]!;
async function drain(id: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    await tick(w.handle.db, { now: o.now, limit: 50, budgetMs: 600_000 });
    const r = await requestRow(id);
    if (r.status === 'Done' || r.status === 'Failed') return;
  }
}
const upload = async (id: string) => (await rows<Row>(w.handle.db, sql`select * from "conversion_upload" where "id" = ${id}`))[0]!;

describe('drift: the Phase 5 person-field objects have handlers', () => {
  it('Touchpoint and ConversionUpload are listed and handled; every listed object is handled', () => {
    const names = personFieldObjects();
    for (const x of ['Touchpoint', 'ConversionUpload']) expect(names, x).toContain(x);
    const handled = new Set(PERSON_HANDLERS.map((h) => h.object));
    expect(names.filter((x) => !handled.has(x))).toEqual([]);
    expect(PERSON_HANDLERS.length).toBe(handled.size);
    expect(PERSON_HANDLERS.at(-1)!.object).toBe('Contact');
    const mode = (x: string) => PERSON_HANDLERS.find((h) => h.object === x)?.mode;
    expect(mode('Touchpoint')).toBe('anonymise');
    expect(mode('ConversionUpload')).toBe('anonymise');
  });
});

describe('erase across Phase 5', () => {
  let rid = '';
  it('finds the person in every Phase 5 table before, and nowhere after (column scan, audit included)', async () => {
    ids.c = await seed();
    const before = await traces(NEEDLES);
    expect(before).toEqual(expect.arrayContaining(['touchpoint.utm', 'conversion_upload.payload_preview', 'conversion_upload.error', 'form_submission.values',
      'web_session.click_ids', 'contact.email', 'contact.first_touch', 'contact.latest_touch', 'audit_event.after']));
    const opened = await openRequest(o, { kind: 'Erase', contactId: ids.c });
    rid = opened.id;
    expect(opened.preview).toMatchObject({ Touchpoint: 1, ConversionUpload: 3, FormSubmission: 1 });
    expect((await confirmErase(o, rid)).status).toBe('Confirmed');
    await drain(rid);
    expect((await requestRow(rid)).status).toBe('Done');
    // Only the kept legal record: the erased address and number stay suppressed (R11).
    expect((await traces(NEEDLES)).sort()).toEqual(['number_suppression.phone', 'suppression.email_address']);
  });

  it('sent uploads keep their counts but lose identifiers and hashed identifiers; unsent ones can never be sent', async () => {
    const s = await upload(ids.sent!);
    expect(s).toMatchObject({ status: 'Sent', value: 900000, response_code: 200, attempts: 1, payload_preview: null, error: null, upload_key: `ada_x:${ids.deal}:Won` });
    expect(s.sent_at).not.toBeNull();
    for (const id of [ids.pending!, ids.failed!]) {
      expect(await upload(id)).toMatchObject({ status: 'Skipped', skip_reason: 'NoIdentifier', payload_preview: null, error: null });
    }
  });

  it('touchpoints keep their place in attribution (TouchKey, channel) without UTM; attribution results keep their numbers', async () => {
    const tps = await rows<Row>(w.handle.db, sql`select * from "touchpoint" where "contact_id" = ${ids.c!} order by "id"`);
    // The touch job may collect the lead-gen submission during the erase; every touchpoint ends without UTM.
    expect(tps.map((t) => t.id)).toEqual(expect.arrayContaining([ids.tAd, ids.tMail]));
    for (const t of tps) expect(t.utm).toBeNull();
    expect(tps.find((t) => t.id === ids.tAd)).toMatchObject({ channel: 'PaidSearch', touch_key: expect.stringMatching(/^WebSession:/) });
    const res = await rows<{ w: number }>(w.handle.db, sql`select sum("weight")::int as w from "attribution_result" where "deal_id" = ${ids.deal!} group by "moment", "model"`);
    expect(res.length).toBeGreaterThan(0);
    for (const r of res) expect(r.w).toBe(10_000);
    expect(await count('ad_spend_daily', sql`"ad_account_id" = 'ada_x'`)).toBe(1);
    expect(await count('form_submission', sql`"form_id" = 'frm_lg'`)).toBe(0);
  });

  it('a second erase finds nothing left in the Phase 5 tables', async () => {
    const keys = { contactId: ids.c!, emails: [P.email], phones: [P.phone], names: [P.first, P.last, `${P.first} ${P.last}`] };
    for (const name of ['Touchpoint', 'ConversionUpload', 'FormSubmission']) {
      const h = PERSON_HANDLERS.find((x) => x.object === name)!;
      expect(await h.find(o, keys), name).toEqual([]);
    }
  });
});

// ── Retention ──────────────────────────────────────────────────────────────────────────────────────────────────────
/** Enables (or creates, until the PM adds the target to the RetentionPolicy picklist) a policy row for a target. */
async function enablePolicy(target: string, days: number): Promise<void> {
  const done = await rows(w.handle.db, sql`update "retention_policy" set "enabled" = true, "days" = ${days} where "target" = ${target} and not "is_deleted" returning "id"`);
  if (done.length) return;
  const t = iso();
  await w.handle.db.execute(sql`insert into "retention_policy" ("id", "name", "created_date", "last_modified_date", "system_modstamp", "target", "days", "enabled")
    values (${uniq('rtp_p5')}, ${target}, ${t}::timestamptz, ${t}::timestamptz, ${t}::timestamptz, ${target}, ${days}, true)`);
}
const disableAll = () => w.handle.db.execute(sql`update "retention_policy" set "enabled" = false`);

describe('retention for the Phase 5 ledgers', () => {
  it('the targets and their floors: 365 days for touchpoints, attribution results, uploads and spend', () => {
    expect([...P5_RETENTION_TARGETS].sort()).toEqual(['AdSpendDaily', 'AttributionResult', 'ConversionUpload', 'Touchpoint']);
    for (const t of P5_RETENTION_TARGETS) expect(floorFor(t), t).toBe(365);
  });

  it('removes rows past the period, never under the floor, and never a Pending upload; preview matches', async () => {
    await disableAll();
    const now = new Date(o.now.getTime() + 2 * DAY);
    const tag = uniq('rt');
    const tp = (d: Date, i: number) => ({ ContactId: 'con_rt', Kind: 'UtmVisit', Channel: 'Direct', SourceType: 'WebSession', SourceId: `${tag}-${i}`, OccurredAt: iso(d), TouchKey: `WebSession:${tag}-${i}` });
    const old = ago(400 * DAY, now);
    const mid = ago(200 * DAY, now);
    await ledger.append(at(old), 'Touchpoint', Array.from({ length: 30 }, (_, i) => tp(old, i)));
    await ledger.append(at(mid), 'Touchpoint', [tp(mid, 100)]);
    const ar = (d: Date, model: string) => ({ DealId: `deal_${tag}`, Moment: 'Won', Model: model, Channel: 'Unattributed', Weight: 10_000, ComputedAt: iso(d) });
    await ledger.append(at(old), 'AttributionResult', [ar(old, 'FirstTouch')]);
    await ledger.append(at(mid), 'AttributionResult', [ar(mid, 'LastTouch')]);
    const up = (status: string, i: number) => ({ AdAccountId: `ada_${tag}`, Platform: 'Meta', DealId: `deal_${tag}`, ContactId: 'con_rt', Event: 'Won', ConversionAction: 'Purchase',
      OccurredAt: iso(old), Status: status, UploadKey: `ada_${tag}:${i}:Won` });
    await ledger.append(at(old), 'ConversionUpload', [up('Sent', 1), up('Skipped', 2), up('Pending', 3)]);
    await ledger.append(at(old), 'AdSpendDaily', [{ AdAccountId: `ada_${tag}`, Level: 'Ad', EntityExternalId: 'e1', CampaignExternalId: 'c1', Date: iso(old).slice(0, 10), Currency: 'USD', Cost: 1, ImportedAt: iso(old) }]);

    // Days below the floor run at the floor (365): the 200-day rows stay.
    for (const t of P5_RETENTION_TARGETS) await enablePolicy(t, 30);
    expect((await previewRetention(at(now), 'Touchpoint')).wouldRemove).toBe(30);
    expect((await previewRetention(at(now), 'ConversionUpload')).wouldRemove).toBe(2);
    const res = await runRetention(at(now), now);
    const by = Object.fromEntries(res.map((r) => [r.target, r.removed]));
    expect(by).toMatchObject({ Touchpoint: 30, AttributionResult: 1, ConversionUpload: 2, AdSpendDaily: 1 });
    expect(await count('touchpoint', sql`"source_id" like ${tag + '%'}`)).toBe(1);
    expect(await count('attribution_result', sql`"deal_id" = ${'deal_' + tag}`)).toBe(1);
    expect(await rows(w.handle.db, sql`select "status" from "conversion_upload" where "ad_account_id" = ${'ada_' + tag}`)).toEqual([{ status: 'Pending' }]);
    // Idempotent.
    expect((await runRetention(at(now), now)).every((r) => r.removed === 0)).toBe(true);
    await disableAll();
  });
});

// ── Parked OAuth tokens ────────────────────────────────────────────────────────────────────────────────────────────
describe('parked ad-connect tokens', () => {
  const token = async (created: Date, opts: { tool?: string; used?: boolean; expiresIn?: number } = {}) => {
    const r = await create(at(created), 'ConfirmationToken', {
      Name: `ads.pending 000/1`, UserId: o.actor.userId, Tool: opts.tool ?? 'ads.pending', ArgsHash: uniq('h'), SummaryHash: opts.used ? 'used' : 'v1.sealed-chunk',
      ExpiresAt: iso(new Date(created.getTime() + (opts.expiresIn ?? 30 * 60_000))), UsedAt: opts.used ? iso(created) : null,
    }, SYS);
    return r.Id as string;
  };
  const exists = async (id: string) => (await count('confirmation_token', sql`"id" = ${id}`)) === 1;

  it('prunes only unused, expired ads.pending rows older than an hour', async () => {
    const now = new Date(o.now.getTime() + 3 * DAY);
    const stale = await token(ago(2 * HOUR, now));
    const live = await token(ago(5 * 60_000, now));
    const recentExpired = await token(ago(50 * 60_000, now), { expiresIn: 20 * 60_000 });
    const used = await token(ago(3 * HOUR, now), { used: true });
    const mcp = await token(ago(3 * HOUR, now), { tool: 'delete_record' });
    expect(await pruneParkedTokens(at(now), now)).toBe(1);
    expect(await exists(stale)).toBe(false);
    for (const id of [live, recentExpired, used, mcp]) expect(await exists(id), id).toBe(true);
    expect(await pruneParkedTokens(at(now), now)).toBe(0);
  });

  it('the daily retention job prunes them with every policy disabled', async () => {
    await disableAll();
    const now = new Date(o.now.getTime() + 4 * DAY);
    const stale = await token(ago(90 * 60_000, now));
    const live = await token(ago(60_000, now));
    await enqueue(at(now), 'p6.retention', { at: iso(now) }, { dedupeKey: uniq('p6.retention:test') });
    for (let i = 0; i < 5 && await exists(stale); i++) await tick(w.handle.db, { now, limit: 50, budgetMs: 600_000 });
    expect(await exists(stale)).toBe(false);
    expect(await exists(live)).toBe(true);
  });
});
