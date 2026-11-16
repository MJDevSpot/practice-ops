/**
 * Shared fixtures for the Phase 5 acceptance suite (package 5.X), on top of the Phase 2 kit and the Phase 3 helpers:
 * fake Google, Meta and LinkedIn adapters with real-length tokens, the connect flow, seeded spend (campaign, ad group and
 * ad rows per day), Example Co campaigns, the done-when story (a visitor from a Google ad and a LinkedIn ad who fills a form,
 * a deal won and converted, revenue recognised and October closed with labour cost), token scans and table hashes.
 * No network: platforms are `fakeAdAdapter` behind `setAdAdapter`.
 */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { convertDealToContract } from '../../src/crm/convert';
import { moveDeal } from '../../src/crm/deals';
import { addDealLine } from '../../src/crm/quotes';
import { rows, type Db, type Row } from '../../src/db/client';
import { answerCloseItem, closePeriod, closeStatus, runCloseChecks, waiveCloseItem } from '../../src/domain/close';
import { logTime, setCostRate } from '../../src/domain/time';
import { chooseAccounts, finishConnect, startConnect } from '../../src/marketing/ads';
import { importSpend } from '../../src/marketing/ads-import';
import { AD_PLATFORMS, P5_OBJECTS } from '../../src/marketing/ads-objects';
import { fakeAdAdapter, setAdAdapter, type AdPlatform, type FakeSeed, type SpendRow, type Tokens } from '../../src/marketing/ads-types';
import { collectTouchpoints } from '../../src/marketing/attribution-touch';
import { submitForm } from '../../src/marketing/submit';
import type { Ctx } from '../../src/platform/context';
import { tick } from '../../src/platform/jobs';
import { create } from '../../src/platform/records';
import { NOW, SYS, type Kit } from './kit';
import { browser, hostedSubmit, id22, LINKS, liveForm, SITE } from './p3-helpers';

// ── Real-length tokens (Google access ~2 KB, Meta long-lived ~200, LinkedIn ~350) ──────────────────────────────────
export const TOKENS: Record<AdPlatform, Tokens> = {
  Google: { accessToken: `ya29.a0AfB_byD${'Qx7Lm2Np9Rs4Tv6W'.repeat(120)}`, refreshToken: `1//0gK${'Zr8Tn3WqYp5Lk2Hd'.repeat(6)}`, expiresAt: '2027-01-10T00:00:00.000Z', scope: 'https://www.googleapis.com/auth/adwords https://www.googleapis.com/auth/datamanager' },
  Meta: { accessToken: `EAAGm0PX4ZCpsBA${'Kd93LmQz7xWv2Ns'.repeat(12)}`, expiresAt: '2027-01-10T00:00:00.000Z', scope: 'ads_read,ads_management' },
  LinkedIn: { accessToken: `AQVh7c${'Lk3nZ9xQw2Pb5Rt8'.repeat(21)}`, refreshToken: `AQWr${'Mn4Bv8Cx2Zq6Ws0E'.repeat(20)}`, expiresAt: '2027-01-10T00:00:00.000Z', scope: 'r_ads,r_ads_reporting,rw_conversions,r_marketing_leadgen_automation' },
};
/** Every fixture token: no table, audit row, notification, error or output may contain any of them. */
export const NEEDLES = AD_PLATFORMS.flatMap((p) => [TOKENS[p].accessToken, TOKENS[p].refreshToken].filter((t): t is string => !!t));

export const ACCOUNT_IDS: Record<AdPlatform, string> = { Google: '123-456-7890', Meta: 'act_1029384756', LinkedIn: '508123457' };
export const CAMPAIGNS = {
  Google: { name: 'Google Search Brand', utm: 'g-brand', ext: '20934817265' },
  LinkedIn: { name: 'LinkedIn Demand Gen', utm: 'li-demand', ext: '612094587' },
  Meta: { name: 'Meta Retargeting', utm: 'meta-rt', ext: '120208765432100' },
} as const;
/** Campaign cost in cents on day i of the seeded window. */
export const DAILY: Record<AdPlatform, (i: number) => number> = {
  Google: (i) => 40_000 + 500 * i,
  LinkedIn: (i) => 30_000 + 1_000 * (i % 4),
  Meta: (i) => 20_000 + 250 * i,
};

const dayAfter = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Campaign, two ad groups and four ads per day; ad group and ad costs split the campaign's. Micros are exact cents. */
export function spendSeed(p: AdPlatform, from: string, days: number): SpendRow[] {
  const c = CAMPAIGNS[p];
  const out: SpendRow[] = [];
  for (let i = 0; i < days; i++) {
    const date = dayAfter(from, i);
    const cost = DAILY[p](i);
    const base = { date, currency: 'USD', campaignExternalId: c.ext, status: 'ENABLED' };
    out.push({ ...base, level: 'Campaign', externalId: c.ext, name: c.name, costMicros: cost * 10_000, impressions: 4_000 + 37 * i, clicks: 90 + (i % 11), conversions: 2, utmCampaign: c.utm });
    const groups = [Math.round(cost * 0.6), cost - Math.round(cost * 0.6)];
    groups.forEach((g, gi) => {
      const ag = `${c.ext}${gi + 1}`;
      out.push({ ...base, level: 'AdGroup', externalId: ag, parentExternalId: c.ext, name: `${c.name} group ${gi + 1}`, costMicros: g * 10_000, impressions: 2_000, clicks: 45, conversions: 1 });
      const a = Math.floor(g / 2);
      [a, g - a].forEach((x, ai) => out.push({ ...base, level: 'Ad', externalId: `${ag}0${ai + 1}`, parentExternalId: ag, name: `${c.name} ad ${gi + 1}.${ai + 1}`, costMicros: x * 10_000, impressions: 1_000, clicks: 22 }));
    });
  }
  return out;
}

/** The fake adapters currently installed, by platform. */
export const fakes = {} as Record<AdPlatform, ReturnType<typeof fakeAdAdapter>>;
export function install(p: AdPlatform, seed: Partial<FakeSeed> = {}): ReturnType<typeof fakeAdAdapter> {
  const a = fakeAdAdapter(p, {
    tokens: TOKENS[p], accounts: [{ externalId: ACCOUNT_IDS[p], name: `Example Co ${p} Ads`, currency: 'USD', timeZone: 'America/Chicago' }], ...seed,
  });
  setAdAdapter(p, a);
  fakes[p] = a;
  return a;
}
export function uninstall(): void { for (const p of AD_PLATFORMS) setAdAdapter(p, null); }

/** Connects a platform the way the routes do (start, callback, choose) and returns the AdAccount id. */
export async function connect(ctx: Ctx, p: AdPlatform): Promise<string> {
  const { url } = await startConnect(ctx, p);
  const done = await finishConnect(ctx.db, { platform: p, code: `4/0Ab${randomBytes(24).toString('base64url')}`, state: new URL(url).searchParams.get('state')!, now: ctx.now });
  const [a] = await chooseAccounts(ctx, done.pendingId, [ACCOUNT_IDS[p]]);
  return a!.Id as string;
}

/** The three Example Co campaigns whose utm_campaign the platforms' tracking templates carry. */
export async function campaigns(ctx: Ctx): Promise<Record<AdPlatform, string>> {
  const out = {} as Record<AdPlatform, string>;
  for (const p of AD_PLATFORMS) out[p] = (await create(ctx, 'Campaign', { Name: CAMPAIGNS[p].name, UtmCampaign: CAMPAIGNS[p].utm, Status: 'Active' }, SYS)).Id as string;
  return out;
}

export const later = (ctx: Ctx, iso: string): Ctx => ({ ...ctx, now: new Date(iso) });
/** Real-shape click ids: a ~100-char gclid, a ~60-char fbclid, a UUID li_fat_id. */
export const gclid = () => `Cj0KCQjw${randomBytes(30).toString('base64url')}_${'AbCdEfGhIj0123456789'.repeat(2)}BwE`;
export const fbclid = () => `IwAR${randomBytes(42).toString('base64url')}`;
export const liFat = () => { const h = randomBytes(16).toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; };

export interface Visit { url: string; at: string }
/**
 * A visitor with tracking consent arrives once per `visits` entry (a new session each), then fills `form` on the hosted
 * page whose link carries `formUtm`. Returns the contact id and visitor id.
 */
export async function visitorFills(kit: Kit, form: Row, email: string, visits: Visit[], submitAt: string, formUtm: string, extra: Row = {}): Promise<{ contactId: string; vid: string }> {
  const db = kit.w.handle.db;
  const b = browser(db);
  for (const v of visits) {
    b.sid = id22();
    const r = await b.view(v.url, new Date(v.at));
    if ((r as { accepted?: number }).accepted !== 1) throw new Error(`collect refused ${v.url}: ${JSON.stringify(r)}`);
  }
  const out = await submitForm(db, hostedSubmit(form, { email, first: 'Dana', last: 'Reyes', company: 'Northwind Aero', message: 'Pricing for a 40-person team?', consent: true, ...extra }, {
    visitorId: b.vid, now: new Date(submitAt), pageUrl: `${LINKS}/p/f/${String(form.Key)}?${formUtm}`,
  }));
  if (out.status !== 'Accepted') throw new Error(`form not accepted: ${JSON.stringify(out)}`);
  const [c] = await rows<{ id: string }>(db, sql`select "id" from "contact" where lower("email") = ${email.toLowerCase()} and not "is_deleted"`);
  return { contactId: c!.id, vid: b.vid };
}

export const googleUrl = (path = '/services') => `${SITE}${path}?utm_source=google&utm_medium=cpc&utm_campaign=${CAMPAIGNS.Google.utm}&gclid=${gclid()}`;
export const linkedInUrl = (path = '/solutions/revenue-operations') => `${SITE}${path}?utm_source=linkedin&utm_medium=paid_social&utm_campaign=${CAMPAIGNS.LinkedIn.utm}&li_fat_id=${liFat()}`;
export const metaUrl = (path = '/case-studies') => `${SITE}${path}?utm_source=facebook&utm_medium=paid_social&utm_campaign=${CAMPAIGNS.Meta.utm}&fbclid=${fbclid()}`;
export const LINKEDIN_FORM_UTM = `utm_source=linkedin&utm_medium=paid_social&utm_campaign=${CAMPAIGNS.LinkedIn.utm}`;

async function stage(db: Db, name: string): Promise<{ pipelineId: string; stageId: string }> {
  const [r] = await rows<{ pid: string; sid: string }>(db, sql`select p."id" as pid, s."id" as sid from "pipeline" p
    join "pipeline_stage" s on s."pipeline_id" = p."id" where p."is_default" and s."name" = ${name} and not s."is_deleted"`);
  return { pipelineId: r!.pid, stageId: r!.sid };
}

/** A deal at Qualification with one fixed-fee line spread over October, created at `createdAt`. */
export async function octoberDeal(ctx: Ctx, input: { name: string; contactId: string; accountId: string; amount: number; createdAt: string; ownerId?: string }): Promise<string> {
  const s = await stage(ctx.db, 'Qualification');
  const at = later(ctx, input.createdAt);
  const d = await create(at, 'Deal', {
    Name: input.name, AccountId: input.accountId, PrimaryContactId: input.contactId, PipelineId: s.pipelineId, StageId: s.stageId,
    Amount: input.amount, CloseDate: '2026-10-31', ...(input.ownerId ? { OwnerId: input.ownerId } : {}),
  });
  await addDealLine(at, { deal: d.Id as string, name: 'Revenue operations implementation', unit: 'Fixed', quantity: 100, unitPrice: input.amount,
    revenueSchedule: 'Even over term', startDate: '2026-10-01', endDate: '2026-10-31' });
  return d.Id as string;
}
export const win = (ctx: Ctx, dealId: string, at: string) => moveDeal(later(ctx, at), { deal: dealId, stage: 'Won' });

/** Answers every open question and waives every open check for a month, then closes it. */
export async function closeMonth(ctx: Ctx, ym: string): Promise<void> {
  await runCloseChecks(ctx, ym);
  for (const i of (await closeStatus(ctx, ym)).steps.flatMap((s) => s.items).filter((x) => x.Status === 'Open')) {
    if (i.Kind === 'Check') await waiveCloseItem(ctx, { id: i.Id as string, reason: 'Acceptance fixture: reviewed.' });
    else await answerCloseItem(ctx, { id: i.Id as string, answer: (i.Options as { choices: string[] }).choices[0]!, note: 'Reviewed for the acceptance fixture.' });
  }
  await closePeriod(ctx, ym);
}

/** The done-when story's figures, hand-computed. */
export const STORY = {
  amount: 1_200_000, // $12,000 deal, one October line
  hourlyCost: 9_000, // $90/h
  minutes: 1_200, // 20 hours in October
  get cost() { return (this.minutes / 60) * this.hourlyCost; }, // 180,000
  get margin() { return this.amount - this.cost; }, // 1,020,000
  spend: { Google: 0, LinkedIn: 0, Meta: 0 } as Record<AdPlatform, number>,
};
for (const p of AD_PLATFORMS) STORY.spend[p] = Array.from({ length: 30 }, (_, i) => DAILY[p](i)).reduce((a, b) => a + b, 0);

export interface Story { accounts: Record<AdPlatform, string>; campaigns: Record<AdPlatform, string>; form: Row; contactId: string; vid: string; dealId: string; projectId: string; clientId: string }

/**
 * The done-when story up to the close: three accounts connected with 30 days of October spend (imported once), a
 * visitor from a Google ad (10-05) and a LinkedIn ad (10-08) who fills the form (10-08), touchpoints collected, a deal
 * created 10-09 and won 10-12 (jobs ticked), converted to a contract, 20 hours logged at $90/h, October closed.
 */
export async function story(kit: Kit, opts: { spendFrom?: string; spendDays?: number } = {}): Promise<Story> {
  const { ctx } = kit;
  const db = kit.w.handle.db;
  for (const p of AD_PLATFORMS) install(p, { spend: spendSeed(p, opts.spendFrom ?? '2026-10-01', opts.spendDays ?? 30) });
  const cs = await campaigns(ctx);
  const accounts = {} as Record<AdPlatform, string>;
  for (const p of AD_PLATFORMS) accounts[p] = await connect(ctx, p);
  for (const p of AD_PLATFORMS) await importSpend(ctx, accounts[p], { from: '2026-10-01', to: '2026-10-30', now: NOW });

  const form = await liveForm(ctx, kit.ids.news);
  const email = `dana.reyes.${randomBytes(3).toString('hex')}@northwind-aero.example`;
  const { contactId, vid } = await visitorFills(kit, form, email, [
    { url: googleUrl(), at: '2026-10-05T14:00:00Z' },
    { url: linkedInUrl(), at: '2026-10-08T15:00:00Z' },
  ], '2026-10-08T15:05:00Z', LINKEDIN_FORM_UTM);
  await collectTouchpoints(ctx, { now: NOW });

  const clientId = (await create(ctx, 'Account', { Name: 'Northwind Aero' })).Id as string;
  const dealId = await octoberDeal(ctx, { name: 'Northwind revenue operations', contactId, accountId: clientId, amount: STORY.amount, createdAt: '2026-10-09T16:00:00Z' });
  await win(ctx, dealId, '2026-10-12T16:00:00Z');
  await tick(db, { now: NOW, limit: 200 });
  const { contract } = await convertDealToContract(later(ctx, '2026-10-12T17:00:00Z'), { deal: dealId });
  const [proj] = await rows<{ id: string }>(db, sql`select "id" from "project" where "contract_id" = ${contract.Id as string} and not "is_deleted"`);
  const projectId = proj!.id;

  await setCostRate(ctx, { user: ctx.actor.userId, hourlyCost: STORY.hourlyCost, effectiveStartDate: '2026-10-01' });
  await logTime(later(ctx, '2026-10-14T22:00:00Z'), { project: projectId, category: 'Build', minutes: STORY.minutes / 2, date: '2026-10-14', description: 'Discovery workshops' });
  await logTime(later(ctx, '2026-10-21T22:00:00Z'), { project: projectId, category: 'Build', minutes: STORY.minutes / 2, date: '2026-10-21', description: 'Pipeline build' });
  await closeMonth(ctx, '2026-10');
  return { accounts, campaigns: cs, form, contactId, vid, dealId, projectId, clientId };
}

/** Phase 5 tables (registry and ledger). */
export const P5_TABLES = P5_OBJECTS.map((o) => o.table);

/** Every base table except the job queue's own bookkeeping. */
export async function allTables(db: Db, exclude: string[] = ['job']): Promise<string[]> {
  const t = await rows<{ t: string }>(db, sql`select table_name as "t" from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`);
  return t.map((x) => x.t).filter((x) => !exclude.includes(x));
}

/** `<table>:<token prefix>` for every table whose rows (as JSON text) hold a fixture token. */
export async function tokenHits(db: Db, needles: string[] = NEEDLES): Promise<string[]> {
  const hits: string[] = [];
  for (const t of await allTables(db, [])) {
    const [r] = await rows<{ j: string | null }>(db, sql.raw(`select string_agg(row_to_json(x)::text, ' ') as "j" from "${t}" x`));
    for (const n of needles) if (r?.j?.includes(n.slice(0, 64))) hits.push(`${t}:${n.slice(0, 8)}`);
  }
  return hits;
}
/** Token prefixes found in any value (returned JSON, error fields). */
export const leaked = (v: unknown, needles: string[] = NEEDLES) => {
  const s = JSON.stringify(v, (_k, x) => (x instanceof Error ? { ...x, message: x.message, stack: x.stack } : x)) ?? '';
  return needles.filter((n) => s.includes(n.slice(0, 40))).map((n) => n.slice(0, 8));
};

/** An md5 of each table's rows (ordered by the row text, so tables without an id column work too); `drop` leaves columns out per table. */
export async function hashTables(db: Db, tables: string[], drop: Record<string, string[]> = {}): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const t of tables) {
    const row = drop[t] ? `(to_jsonb(t) - ${drop[t].map((c) => `'${c}'`).join(' - ')})::text` : 't::text';
    const [r] = await rows<{ h: string | null }>(db, sql.raw(`select md5(coalesce(string_agg(x.r, '|' order by x.r), '')) as "h" from (select ${row} as r from "${t}" t) x`));
    out[t] = r!.h ?? '';
  }
  return out;
}
/** Names of the tables whose hash differs between two snapshots. */
export const changed = (a: Record<string, string>, b: Record<string, string>) => Object.keys({ ...a, ...b }).filter((t) => a[t] !== b[t]).sort();
