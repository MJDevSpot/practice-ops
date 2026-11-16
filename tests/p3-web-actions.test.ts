/** Package 3.S3: the website data, tracked link, scoring and tracking settings screen operations (the code behind the server actions). */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { createLinkOp, listLinksOp, websiteReport } from '../src/app/(app)/marketing/website/ops';
import { resetScoresOp, saveModelOp, saveRuleOp } from '../src/app/(app)/marketing/scoring/ops';
import { saveTrackingOp, trackingSnippet } from '../src/app/(app)/settings/p3-ops';
import { rows } from '../src/db/client';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, get } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let plain: Ctx;
let blind: Ctx;
let n = 0;
const tag = () => `T${++n}${Math.random().toString(36).slice(2, 7)}`;

beforeAll(async () => {
  w = await world();
  plain = (await addUser(w, 'Cora', 'Contributor')).ctx;
  blind = (await addUser(w, 'Bea', 'Bookkeeper')).ctx;
});

describe('tracked link screen', () => {
  it('creates a Link with an 8-character code and lists it with its short URL and clicks', async () => {
    const name = `Link ${tag()}`;
    const row = await createLinkOp(w.owner, { name, kind: 'Link', targetUrl: 'https://example.com/pricing' });
    expect(String(row.Code)).toHaveLength(8);
    const list = await listLinksOp(w.owner);
    const hit = list.find((l) => l.Id === row.Id);
    expect(hit?.shortUrl).toContain(`/p/l/${String(row.Code)}`);
    expect(hit?.Clicks ?? 0).toBe(0);
  });

  it('is denied without marketing.edit and writes nothing', async () => {
    const before = (await listLinksOp(w.owner)).length;
    expect(await code(createLinkOp(plain, { name: `Denied ${tag()}`, kind: 'Link', targetUrl: 'https://example.com' }))).toBe('PERMISSION_DENIED');
    expect((await listLinksOp(w.owner)).length).toBe(before);
  });
});

describe('scoring screens', () => {
  it('saves a model with thresholds, caps and one default; a second default replaces the first', async () => {
    const a = await saveModelOp(w.owner, { name: `Model ${tag()}`, serviceLine: 'Advisory', fitCap: 80, engagementCap: 60, thresholds: [{ label: 'Hot', fitMin: 50, engagementMin: 30 }, { label: 'Cold', fitMin: 0, engagementMin: 0 }] });
    expect(a.FitCap).toBe(80);
    const b = await saveModelOp(w.owner, { name: `Model ${tag()}`, isDefault: true, fitCap: 100, engagementCap: 100, thresholds: [] });
    expect(b.IsDefault).toBe(true);
    const defaults = await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as n from "scoring_model" where "is_default" and not "is_deleted"`);
    expect(Number(defaults[0]!.n)).toBe(1);
  });

  it('rejects thresholds that are not labelled', async () => {
    expect(await code(saveModelOp(w.owner, { name: `Bad ${tag()}`, fitCap: 100, engagementCap: 100, thresholds: [{ label: '', fitMin: 1, engagementMin: 1 }] }))).toBe('VALIDATION');
  });

  it('saves a Fit rule and an Engagement rule, and is denied without the permission', async () => {
    const model = await saveModelOp(w.owner, { name: `Rules ${tag()}`, fitCap: 100, engagementCap: 100, thresholds: [] });
    const fit = await saveRuleOp(w.owner, { modelId: model.Id as string, name: `Fit ${tag()}`, dimension: 'Fit', rule: { field: 'Title', op: 'contains', value: 'Director' }, points: 20 });
    expect(fit.Points).toBe(20);
    const eng = await saveRuleOp(w.owner, { modelId: model.Id as string, name: `Eng ${tag()}`, dimension: 'Engagement', rule: { type: 'PageView', pathPrefix: '/pricing' }, points: 5, decayDays: 30, maxPointsPer30Days: 15 });
    expect(eng.MaxPointsPer30Days).toBe(15);
    expect(await code(saveRuleOp(plain, { modelId: model.Id as string, name: `Nope ${tag()}`, dimension: 'Engagement', rule: { type: 'PageView' }, points: 1 }))).toBe('PERMISSION_DENIED');
    expect(await code(saveRuleOp(w.owner, { modelId: model.Id as string, name: `Bad ${tag()}`, dimension: 'Engagement', rule: { type: 'Nonsense' }, points: 1 }))).toBe('VALIDATION');
  });

  it('saving a model is denied without marketing.configure', async () => {
    expect(await code(saveModelOp(plain, { name: `Denied ${tag()}`, fitCap: 100, engagementCap: 100, thresholds: [] }))).toBe('PERMISSION_DENIED');
  });

  it('resets scores for a contact, and is denied without marketing.edit', async () => {
    const c = await create(w.owner, 'Contact', { LastName: tag(), Email: `${tag()}@reset.test` });
    expect(await resetScoresOp(w.owner, { contactIds: [c.Id as string], reason: 'Re-engaged after a long gap' })).toBeGreaterThanOrEqual(1);
    const ev = await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as n from "score_event" where "contact_id" = ${c.Id as string} and "kind" = 'Reset'`);
    expect(Number(ev[0]!.n)).toBeGreaterThanOrEqual(2);
    expect(await code(resetScoresOp(plain, { contactIds: [c.Id as string], reason: 'no' }))).toBe('PERMISSION_DENIED');
    expect(await code(resetScoresOp(w.owner, { contactIds: [c.Id as string], reason: '  ' }))).toBe('VALIDATION');
  });
});

describe('tracking settings', () => {
  it('saves hosts, cookie domain, retention and DNT, and the snippet names the script and the consent call', async () => {
    const row = await saveTrackingOp(w.owner, { enabled: true, allowedHosts: 'example.com\n www.example.com \n', cookieDomain: '.example.com', retentionDays: 200, respectDoNotTrack: false });
    expect(row.Enabled).toBe(true);
    expect(row.AllowedHosts).toEqual(['example.com', 'www.example.com']);
    expect(row.RetentionDays).toBe(200);
    expect((await get(w.owner, 'TrackingSettings', row.Id as string)).RespectDoNotTrack).toBe(false);
    const snip = trackingSnippet('https://links.example.com');
    expect(snip).toContain('<script src="https://links.example.com/p/t/s.js" async></script>');
    expect(snip).toContain("ops('consent','granted')");
  });

  it('is denied without marketing.configure and rejects a bad retention or host', async () => {
    expect(await code(saveTrackingOp(plain, { enabled: true, allowedHosts: 'a.com', cookieDomain: '.a.com', retentionDays: 100, respectDoNotTrack: true }))).toBe('PERMISSION_DENIED');
    expect(await code(saveTrackingOp(w.owner, { enabled: true, allowedHosts: 'a.com', cookieDomain: '.a.com', retentionDays: 0, respectDoNotTrack: true }))).toBe('VALIDATION');
    expect(await code(saveTrackingOp(w.owner, { enabled: true, allowedHosts: 'https://a.com/x', cookieDomain: '.a.com', retentionDays: 30, respectDoNotTrack: true }))).toBe('VALIDATION');
  });
});

describe('website report', () => {
  it('counts page views and sessions in the range, excludes bots, and needs marketing.view', async () => {
    const vid = `v${tag()}`.padEnd(22, 'x');
    const at = '2026-11-10T12:00:00Z';
    const ev = (key: string, path: string, bot: boolean) => ({
      Name: 'PageView', VisitorId: vid, SessionId: `s1${vid}`, Type: 'PageView', Path: path, Url: `https://example.com${path}`,
      Utm: { utm_source: 'newsletter', utm_medium: 'email' }, IsBot: bot, Source: 'Script', EventKey: key, OccurredAt: at, ReceivedAt: at,
    });
    await ledger.append(w.owner, 'WebEvent', [ev(`k1${vid}`, '/report-a', false), ev(`k2${vid}`, '/report-a', false), ev(`k3${vid}`, '/report-a', true)]);
    const r = await websiteReport(w.owner, { from: '2026-11-01', to: '2026-11-15' });
    expect(r.topPages.find((p) => p.path === '/report-a')?.views).toBe(2);
    expect(r.pageViews).toBeGreaterThanOrEqual(2);
    expect(r.sources.some((s) => s.source === 'newsletter / email')).toBe(true);
    expect(await code(websiteReport(blind, { from: '2026-11-01', to: '2026-11-15' }))).toBe('PERMISSION_DENIED');
  });
});
