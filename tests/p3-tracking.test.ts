/** Package 3.3: tracking script, collect endpoint, visitors and sessions, bots, consent, retention, identity stitching. */
import { randomBytes, webcrypto } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { clickGet } from '../src/app/p/mkt/c/handlers';
import { collectOptions, collectPost, scriptGet } from '../src/app/p/t/handlers';
import { timeline } from '../src/crm/timeline';
import { rows, type Row } from '../src/db/client';
import { contactLinkToken, identify, identifyFromLinkToken, webActivity } from '../src/marketing/identity';
import { trackingSettingsRow } from '../src/marketing/setup';
import { cleanUrl, clientHash, collect, purgeExpired, trackingScript } from '../src/marketing/tracking';
import { clickToken } from '../src/marketing/tokens';
import { enqueue, listSchedules } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { publicRoute } from '../src/public/route';
import { addUser, world, type World } from './helpers';

let w: World;
let seq = 0;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const uniq = (p: string) => `${p}${++seq}-${Date.now().toString(36)}`;
const db = () => w.handle.db;
const NOW = new Date('2026-11-12T15:00:00Z');
const plus = (ms: number) => new Date(NOW.getTime() + ms);
const DAY = 86_400_000;
const newId22 = () => randomBytes(16).toString('base64url').slice(0, 22);

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const GOOGLEBOT = 'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.69 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
/** Used only by direct collect() calls, so the scan at the end proves the service stores no raw IP. */
const SCAN_IP = '198.51.100.77';
const ORIGIN = 'https://www.example.com';
const reqOf = (over: Partial<{ userAgent: string; ip: string; origin: string; now: Date }> = {}) =>
  ({ userAgent: CHROME, ip: SCAN_IP, origin: ORIGIN, now: NOW, ...over });

type Ev = { type: string; url: string; referrer?: string; name?: string; props?: Record<string, unknown>; at?: number; key?: string };
function payload(vid: string, sid: string, events: Ev[], extra: Record<string, unknown> = {}) {
  return { v: 1, vid, sid, consent: 'granted', events: events.map((e) => ({ at: NOW.getTime(), key: uniq('k'), ...e })), ...extra };
}
const eventsOf = (vid: string) => rows<Row>(db(), sql`select * from "web_event" where "visitor_id" = ${vid} order by "occurred_at", "id"`);
const sessionOf = async (sid: string) => (await rows<Row>(db(), sql`select * from "web_session" where "session_id" = ${sid}`))[0];
const visitorOf = async (vid: string) => (await rows<Row>(db(), sql`select * from "visitor" where "visitor_id" = ${vid}`))[0];
const contactOf = async (id: string) => (await rows<Row>(db(), sql`select * from "contact" where "id" = ${id}`))[0]!;
const contact = async () => (await create(w.owner, 'Contact', { LastName: uniq('Visitor'), Email: `${uniq('v')}@example.com` })).Id as string;

let emailId = '';
let versionId = '';
const LINKS = ['https://example.com/guide?ref=mail', 'https://www.example.com/events#spring', 'https://example.org/elsewhere'];
async function sendTo(contactId: string): Promise<string> {
  const [id] = await ledger.append(w.owner, 'Send', [{
    ContactId: contactId, ToAddress: `${uniq('to')}@example.com`, Origin: 'Broadcast', EmailId: emailId, EmailVersionId: versionId,
    Class: 'Marketing', Channel: 'Ses', Status: 'Sent', SentAt: NOW.toISOString(), DedupeKey: uniq('dk'),
  }]);
  return id!;
}

beforeAll(async () => {
  w = await world();
  const s = await trackingSettingsRow(w.owner);
  await update(w.owner, 'TrackingSettings', s.Id, { Enabled: true });
  const [t] = await rows<{ id: string }>(db(), sql`select "id" from "subscription_type" where "name" = 'News and insights'`);
  emailId = (await create(w.owner, 'Email', { Name: 'Tracking news', Kind: 'Designed', Class: 'Marketing', SubscriptionTypeId: t!.id }, { system: true })).Id;
  versionId = (await create(w.owner, 'EmailVersion', { Name: 'v1', EmailId: emailId, VersionNumber: 1, Document: { blocks: [] }, Links: LINKS }, { system: true })).Id;
});

describe('cleanUrl (Ruling 2)', () => {
  it('keeps utm_*, fo_ct and ad click ids (Phase 5) only and drops the fragment', () => {
    expect(cleanUrl('https://www.example.com/pricing?utm_source=li&gclid=abc&email=a%40b.com&fo_ct=tok.sig&utm_campaign=q4#plans'))
      .toBe('https://www.example.com/pricing?utm_source=li&gclid=abc&fo_ct=tok.sig&utm_campaign=q4');
    expect(cleanUrl('https://example.com/a?b=1#x')).toBe('https://example.com/a');
    expect(cleanUrl('https://user:pw@example.com/a')).toBe('https://example.com/a');
  });
  it('caps at 2 KB and refuses what is not a web URL', () => {
    const long = `https://example.com/${'p'.repeat(50_000)}?utm_source=${'s'.repeat(1000)}`;
    expect(cleanUrl(long).length).toBeLessThanOrEqual(2048);
    expect(cleanUrl('javascript:alert(1)')).toBe('');
    expect(cleanUrl('not a url')).toBe('');
  });
});

describe('clientHash (Ruling 2)', () => {
  it('is stable within a UTC day, differs across days, and never contains the IP', () => {
    const a = clientHash('203.0.113.9', CHROME, new Date('2026-11-12T01:00:00Z'));
    expect(clientHash('203.0.113.9', CHROME, new Date('2026-11-12T23:00:00Z'))).toBe(a);
    expect(clientHash('203.0.113.9', CHROME, new Date('2026-11-13T01:00:00Z'))).not.toBe(a);
    expect(clientHash('203.0.113.10', CHROME, new Date('2026-11-12T01:00:00Z'))).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toContain('203.0.113.9');
  });
});

describe('collect', () => {
  it('refuses without consent, from a host not allowed, and with bad ids', async () => {
    const vid = newId22();
    const base = payload(vid, newId22(), [{ type: 'PageView', url: 'https://www.example.com/' }]);
    expect(await code(collect(db(), { ...base, consent: 'denied' }, reqOf()))).toBe('PERMISSION_DENIED');
    expect(await code(collect(db(), { ...base, consent: undefined }, reqOf()))).toBe('PERMISSION_DENIED');
    expect(await code(collect(db(), base, reqOf({ origin: 'https://evil.example' })))).toBe('PERMISSION_DENIED');
    expect(await code(collect(db(), base, reqOf({ origin: '' })))).toBe('PERMISSION_DENIED');
    expect(await code(collect(db(), { ...base, vid: 'short' }, reqOf()))).toBe('VALIDATION');
    expect(await code(collect(db(), 'garbage', reqOf()))).toBe('VALIDATION');
    expect(await eventsOf(vid)).toHaveLength(0);
    expect(await visitorOf(vid)).toBeUndefined();
  });

  it('first visit creates the Visitor with FirstTouch from UTM, a session with ClientHash, and cleaned events', async () => {
    const vid = newId22();
    const sid = newId22();
    const longUa = `${CHROME} ${'x'.repeat(1000)}`;
    const r = await collect(db(), payload(vid, sid, [
      { type: 'PageView', url: 'https://www.example.com/services?utm_source=linkedin&utm_medium=social&utm_campaign=q4&gclid=zzz#top', referrer: 'https://www.linkedin.com/feed?trk=abc' },
    ]), reqOf({ userAgent: longUa }));
    expect(r).toEqual({ accepted: 1, duplicate: 0, dropped: 0 });
    const v = (await visitorOf(vid))!;
    expect(v.first_touch.utm).toMatchObject({ utm_source: 'linkedin', utm_medium: 'social', utm_campaign: 'q4' });
    expect(v.first_touch.landingPath).toBe('/services');
    expect(v.first_touch.referrer).toBe('https://www.linkedin.com/feed');
    const s = (await sessionOf(sid))!;
    expect(s.visitor_id).toBe(vid);
    expect(s.client_hash).toBe(clientHash(SCAN_IP, longUa, NOW));
    expect(s.user_agent).toHaveLength(300);
    expect(s.landing_path).toBe('/services');
    expect(s.page_views).toBe(1);
    expect(s.is_bot).toBe(false);
    const [e] = await eventsOf(vid);
    expect(e).toMatchObject({ type: 'PageView', name: 'PageView', source: 'Script', path: '/services', session_id: sid, is_bot: false });
    expect(e!.url).toBe('https://www.example.com/services?utm_source=linkedin&utm_medium=social&utm_campaign=q4&gclid=zzz');
    expect(e!.utm).toMatchObject({ utm_source: 'linkedin' });

    // A later visit keeps the first touch and counts page views.
    const r2 = await collect(db(), payload(vid, sid, [{ type: 'PageView', url: 'https://www.example.com/about?utm_source=google' }]), reqOf({ now: plus(60_000) }));
    expect(r2.accepted).toBe(1);
    expect((await visitorOf(vid))!.first_touch.utm.utm_source).toBe('linkedin');
    expect((await sessionOf(sid))!.page_views).toBe(2);
  });

  it('a duplicate event key is a no-op', async () => {
    const vid = newId22();
    const p = payload(vid, newId22(), [{ type: 'PageView', url: 'https://www.example.com/x', key: 'same-key' }]);
    expect((await collect(db(), p, reqOf())).accepted).toBe(1);
    expect(await collect(db(), p, reqOf())).toEqual({ accepted: 0, duplicate: 1, dropped: 0 });
    const twice = payload(vid, newId22(), [{ type: 'PageView', url: 'https://www.example.com/y', key: 'k2' }, { type: 'PageView', url: 'https://www.example.com/y', key: 'k2' }]);
    expect(await collect(db(), twice, reqOf())).toEqual({ accepted: 1, duplicate: 1, dropped: 0 });
    expect(await eventsOf(vid)).toHaveLength(2);
  });

  it('caps every string: a 50 KB URL is stored at 2 KB, names at 64, properties at 2 KB', async () => {
    const vid = newId22();
    const big = `https://www.example.com/${'a'.repeat(50_000)}`;
    const props: Record<string, string> = {};
    for (let i = 0; i < 40; i++) props[`k${i}`] = 'v'.repeat(400);
    const r = await collect(db(), payload(vid, newId22(), [
      { type: 'PageView', url: big, referrer: `https://ref.example/${'r'.repeat(50_000)}` },
      { type: 'Custom', url: 'https://www.example.com/', name: 'n'.repeat(500), props },
    ]), reqOf());
    expect(r.accepted).toBe(2);
    const sess = (await rows<Row>(db(), sql`select * from "web_session" where "visitor_id" = ${vid}`))[0]!;
    expect(sess.referrer.length).toBeLessThanOrEqual(2048);
    expect(sess.landing_path.length).toBeLessThanOrEqual(512);
    const all = await eventsOf(vid);
    const pv = all.find((e) => e.type === 'PageView');
    const custom = all.find((e) => e.type === 'Custom');
    expect(pv!.referrer).toBeTruthy();
    expect(pv!.url.length).toBeLessThanOrEqual(2048);
    expect(pv!.referrer.length).toBeLessThanOrEqual(2048);
    expect(pv!.path.length).toBeLessThanOrEqual(512);
    expect(custom!.name).toHaveLength(64);
    expect(JSON.stringify(custom!.properties).length).toBeLessThanOrEqual(2048);
  });

  it('drops events for other hosts and types the browser may not claim', async () => {
    const vid = newId22();
    const r = await collect(db(), payload(vid, newId22(), [
      { type: 'PageView', url: 'https://www.example.com/ok' },
      { type: 'PageView', url: 'https://evil.example/' },
      { type: 'FormSubmit', url: 'https://www.example.com/' },
      { type: 'Booking', url: 'https://www.example.com/' },
      { type: 'Nope', url: 'https://www.example.com/' },
    ]), reqOf());
    expect(r).toEqual({ accepted: 1, duplicate: 0, dropped: 4 });
  });

  it('enforces the per-visitor rate', async () => {
    const vid = newId22();
    const sid = newId22();
    const many = Array.from({ length: 61 }, (_, i) => ({ type: 'PageView', url: `https://www.example.com/p${i}` }));
    expect(await collect(db(), payload(vid, sid, many), reqOf())).toEqual({ accepted: 60, duplicate: 0, dropped: 1 });
    expect(await code(collect(db(), payload(vid, sid, [{ type: 'PageView', url: 'https://www.example.com/' }]), reqOf({ now: plus(1000) })))).toBe('RATE_LIMITED');
    expect((await collect(db(), payload(vid, sid, [{ type: 'PageView', url: 'https://www.example.com/' }]), reqOf({ now: plus(61_000) }))).accepted).toBe(1);
  });

  it('flags bots by user agent and by the webdriver flag', async () => {
    const vid = newId22();
    const sid = newId22();
    await collect(db(), payload(vid, sid, [{ type: 'PageView', url: 'https://www.example.com/' }]), reqOf({ userAgent: GOOGLEBOT }));
    expect((await sessionOf(sid))!.is_bot).toBe(true);
    expect((await eventsOf(vid))[0]!.is_bot).toBe(true);
    const vid2 = newId22();
    await collect(db(), payload(vid2, newId22(), [{ type: 'PageView', url: 'https://www.example.com/' }], { wd: 1 }), reqOf());
    expect((await eventsOf(vid2))[0]!.is_bot).toBe(true);
  });

  it('refuses when tracking is off', async () => {
    const s = await trackingSettingsRow(w.owner);
    await update(w.owner, 'TrackingSettings', s.Id, { Enabled: false });
    try {
      expect(await code(collect(db(), payload(newId22(), newId22(), [{ type: 'PageView', url: 'https://www.example.com/' }]), reqOf()))).toBe('UNAVAILABLE');
    } finally {
      await update(w.owner, 'TrackingSettings', s.Id, { Enabled: true });
    }
  });
});

describe('identity', () => {
  it('identify binds once, reports a conflict instead of moving a visitor, and sets FirstSeenAt and FirstTouch when blank', async () => {
    const vid = newId22();
    await collect(db(), payload(vid, newId22(), [{ type: 'PageView', url: 'https://www.example.com/start?utm_source=newsletter' }]), reqOf());
    const a = await contact();
    const b = await contact();
    expect(await identify(w.owner, { visitorId: vid, contactId: a, by: 'Form', at: plus(DAY) })).toEqual({ bound: true });
    expect(await identify(w.owner, { visitorId: vid, contactId: a, by: 'Api', at: plus(DAY) })).toEqual({ bound: true });
    expect(await identify(w.owner, { visitorId: vid, contactId: b, by: 'Form', at: plus(DAY) })).toEqual({ bound: false, conflict: a });
    const v = (await visitorOf(vid))!;
    expect([v.contact_id, v.identified_by]).toEqual([a, 'Form']);
    const c = await contactOf(a);
    expect(new Date(c.first_seen_at).toISOString()).toBe(NOW.toISOString());
    expect(c.first_touch.utm.utm_source).toBe('newsletter');
    expect((await contactOf(b)).first_seen_at).toBeNull();

    // A second visitor bound to the same contact never overwrites the first touch.
    const vid2 = newId22();
    await collect(db(), payload(vid2, newId22(), [{ type: 'PageView', url: 'https://www.example.com/?utm_source=other' }]), reqOf({ now: plus(2 * DAY) }));
    expect((await identify(w.owner, { visitorId: vid2, contactId: a, by: 'Booking', at: plus(2 * DAY) })).bound).toBe(true);
    expect((await contactOf(a)).first_touch.utm.utm_source).toBe('newsletter');
    expect(await code(identify(w.owner, { visitorId: newId22(), contactId: 'con_missing', by: 'Form', at: NOW }))).toBe('NOT_FOUND');
  });

  it('a fo_ct token identifies the visitor; a tampered or expired one does not', async () => {
    const c = await contact();
    const send = await sendTo(c);
    const token = contactLinkToken(send);
    const bad = `${token.slice(0, -3)}abc`;
    const vid = newId22();
    expect(await identifyFromLinkToken(db(), { visitorId: vid, token: bad })).toEqual({ bound: false });
    expect(await identifyFromLinkToken(db(), { visitorId: vid, token: clickToken(send, 0) })).toEqual({ bound: false });
    expect(await identifyFromLinkToken(db(), { visitorId: vid, token, now: new Date(Date.now() + 31 * DAY) })).toEqual({ bound: false });
    expect((await visitorOf(vid))?.contact_id ?? null).toBeNull();
    expect(await identifyFromLinkToken(db(), { visitorId: vid, token })).toEqual({ bound: true });
    expect((await visitorOf(vid))!).toMatchObject({ contact_id: c, identified_by: 'EmailClick' });
  });

  it('collect with ct binds the visitor and stamps ContactId on its events', async () => {
    const c = await contact();
    const token = contactLinkToken(await sendTo(c));
    const vid = newId22();
    const r = await collect(db(), payload(vid, newId22(), [{ type: 'PageView', url: `https://www.example.com/guide?fo_ct=${encodeURIComponent(token)}` }], { ct: token }), reqOf());
    expect(r.accepted).toBe(1);
    expect((await visitorOf(vid))!.contact_id).toBe(c);
    expect((await eventsOf(vid))[0]!.contact_id).toBe(c);
    const tampered = newId22();
    await collect(db(), payload(tampered, newId22(), [{ type: 'PageView', url: 'https://www.example.com/' }], { ct: `${token}x` }), reqOf());
    expect((await visitorOf(tampered))!.contact_id).toBeNull();
  });

  it('a known contact event from collect emits one event.received signal (3.W); a bot event emits none', async () => {
    const c = await contact();
    const vid = newId22();
    await identify(w.owner, { visitorId: vid, contactId: c, by: 'Form', at: NOW });
    const sig = () => rows<Row>(db(), sql`select * from "automation_signal" where "kind" = 'event.received' and "contact_id" = ${c}`);
    const p = payload(vid, newId22(), [{ type: 'PageView', url: 'https://www.example.com/pricing' }]);
    expect((await collect(db(), p, reqOf())).accepted).toBe(1);
    expect(await sig()).toHaveLength(1);
    expect((await collect(db(), p, reqOf())).duplicate).toBe(1);
    expect(await sig()).toHaveLength(1);
    await collect(db(), payload(vid, newId22(), [{ type: 'PageView', url: 'https://www.example.com/about' }]), reqOf({ userAgent: GOOGLEBOT }));
    expect(await sig()).toHaveLength(1);
  });

  it('webActivity and the web timeline show a contact\'s visits, newest first, bots excluded', async () => {
    const c = await contact();
    const human = newId22();
    const bot = newId22();
    const sid = newId22();
    await collect(db(), payload(human, sid, [{ type: 'PageView', url: 'https://www.example.com/one' }]), reqOf({ now: plus(10_000) }));
    await collect(db(), payload(human, sid, [{ type: 'PageView', url: 'https://www.example.com/two' }]), reqOf({ now: plus(20_000) }));
    await collect(db(), payload(bot, newId22(), [{ type: 'PageView', url: 'https://www.example.com/bot' }]), reqOf({ userAgent: GOOGLEBOT }));
    await identify(w.owner, { visitorId: human, contactId: c, by: 'Form', at: NOW });
    const bot2 = await identify(w.owner, { visitorId: bot, contactId: c, by: 'Form', at: NOW });
    expect(bot2.bound).toBe(true);
    const acts = await webActivity(w.owner, c);
    expect(acts.map((r) => r.Path)).toEqual(['/two', '/one']);
    expect(acts.every((r) => r.IsBot === false)).toBe(true);
    expect((await webActivity(w.owner, c, { limit: 1 })).map((r) => r.Path)).toEqual(['/two']);
    expect((await webActivity(w.owner, c, { before: acts[0]!.Id })).map((r) => r.Path)).toEqual(['/one']);
    const t = await timeline(w.owner, { type: 'Contact', id: c });
    const web = t.items.filter((i) => i.kind === 'web-session');
    expect(web).toHaveLength(1);
    expect(web[0]!.record).toMatchObject({ SessionId: sid, PageViews: 2 });
    expect(web[0]!.record.Paths).toEqual(['/one', '/two']);
  });
});

describe('click route adds fo_ct', () => {
  const route = publicRoute(clickGet, { getDb: async () => db(), limit: 10_000 });
  const get = (path: string) => route(new Request(`https://go.example.test${path}`, { headers: { 'user-agent': CHROME, 'x-forwarded-for': '192.0.2.200' } }));
  it('appends a verifying fo_ct to links on allowed hosts only, before the fragment', async () => {
    const c = await contact();
    const send = await sendTo(c);
    const r0 = await get(`/p/mkt/c/${clickToken(send, 0)}`);
    expect(r0.status).toBe(302);
    const loc0 = new URL(r0.headers.get('location')!);
    expect(loc0.searchParams.get('ref')).toBe('mail');
    const ct = loc0.searchParams.get('fo_ct')!;
    expect(ct).toBeTruthy();
    const vid = newId22();
    expect(await identifyFromLinkToken(db(), { visitorId: vid, token: ct })).toEqual({ bound: true });
    expect((await visitorOf(vid))!.contact_id).toBe(c);
    const r1 = await get(`/p/mkt/c/${clickToken(send, 1)}`);
    expect(r1.headers.get('location')).toMatch(/^https:\/\/www\.example\.com\/events\?utm_source=[^#]*&fo_ct=[^#]+#spring$/);
    const r2 = await get(`/p/mkt/c/${clickToken(send, 2)}`);
    expect(r2.headers.get('location')).not.toContain('fo_ct');
  });
});

describe('retention', () => {
  it('deletes only rows older than RetentionDays and needs marketing.configure', async () => {
    const vid = newId22();
    const at = (d: number) => new Date(NOW.getTime() - d * DAY).toISOString();
    const ev = (d: number) => ({ VisitorId: vid, Type: 'PageView', Name: 'PageView', Source: 'Script', EventKey: uniq('ret'), OccurredAt: at(d), ReceivedAt: at(d), IsBot: false });
    const [old, recent, edge] = await ledger.append(w.owner, 'WebEvent', [ev(400), ev(10), ev(394)]);
    const [oldS, newS] = await ledger.append(w.owner, 'WebSession', [
      { SessionId: newId22(), VisitorId: vid, StartedAt: at(400), LastAt: at(400) },
      { SessionId: newId22(), VisitorId: vid, StartedAt: at(10), LastAt: at(10) },
    ]);
    const { ctx: contributor } = await addUser(w, 'Rita', 'Contributor');
    expect(await code(purgeExpired(contributor, NOW))).toBe('PERMISSION_DENIED');
    const r = await purgeExpired(w.owner, NOW);
    expect(r.deleted).toBeGreaterThanOrEqual(2);
    const left = await rows<{ id: string }>(db(), sql`select "id" from "web_event" where "id" in (${old}, ${recent}, ${edge})`);
    expect(left.map((x) => x.id).sort()).toEqual([recent, edge].sort());
    const sLeft = await rows<{ id: string }>(db(), sql`select "id" from "web_session" where "id" in (${oldS}, ${newS})`);
    expect(sLeft.map((x) => x.id)).toEqual([newS]);
  });

  it('registers the daily web.retention job', async () => {
    expect(listSchedules()).toContain('web.retention');
    expect((await enqueue(w.owner, 'web.retention', {})).id).toBeTruthy();
  });
});

// ---- the script, run in a small fake window (no DOM, no dependencies) ----
interface Harness { win: Record<string, any>; calls: { url: string; body: any }[]; jar: Map<string, string>; sets: string[] }
function run(src: string, opts: { href?: string; dnt?: string; webdriver?: boolean; pre?: unknown[][] } = {}): Harness {
  const jar = new Map<string, string>();
  const sets: string[] = [];
  const calls: { url: string; body: any }[] = [];
  const url = new URL(opts.href ?? 'https://www.example.com/pricing?utm_source=li');
  const document = {
    referrer: 'https://www.google.com/',
    get cookie() { return [...jar].map(([k, v]) => `${k}=${v}`).join('; '); },
    set cookie(s: string) {
      sets.push(s);
      const [kv = '', ...attrs] = s.split(';');
      const i = kv.indexOf('=');
      const k = kv.slice(0, i).trim();
      const age = attrs.map((a) => a.trim().toLowerCase()).find((a) => a.startsWith('max-age='));
      if (age && Number(age.slice(8)) <= 0) jar.delete(k);
      else jar.set(k, kv.slice(i + 1));
    },
  };
  const win: Record<string, any> = {
    document, location: { href: url.href, hostname: url.hostname, protocol: url.protocol, search: url.search, pathname: url.pathname },
    navigator: { doNotTrack: opts.dnt, webdriver: !!opts.webdriver }, crypto: webcrypto,
    fetch: (u: string, init: { body: string }) => { calls.push({ url: u, body: JSON.parse(init.body) }); return Promise.resolve({ ok: true }); },
  };
  if (opts.pre) { const q = opts.pre; win.ops = Object.assign(() => undefined, { q }); }
  new Function('window', src)(win);
  return { win, calls, jar, sets };
}

describe('tracking script', () => {
  let src = '';
  beforeAll(async () => { src = trackingScript(await trackingSettingsRow(w.owner), 'https://ops.example.test/p/t/c'); });

  it('is under 4 KB and has a single network call site', () => {
    expect(Buffer.byteLength(src, 'utf8')).toBeLessThan(4096);
    expect(src.match(/fetch\(/g)).toHaveLength(1);
    expect(src).not.toMatch(/sendBeacon|XMLHttpRequest|new Image|localStorage|importScripts|eval\(/);
  });

  it('escapes injected settings', () => {
    const s = trackingScript({ CookieDomain: '</script><script>alert(1)</script>', RespectDoNotTrack: true }, 'https://x.test/c"</script>');
    expect(s).not.toContain('</script>');
  });

  it('sends nothing and sets no cookie before consent granted', () => {
    const h = run(src, { pre: [['event', 'early', { a: 1 }]] });
    h.win.ops('event', 'clicked-cta');
    h.win.ops('page');
    expect(h.calls).toHaveLength(0);
    expect(h.sets).toHaveLength(0);
  });

  it('after consent granted: sets fo_vid and fo_sid, sends the page view and queued events, identifies from fo_ct', () => {
    const h = run(src, { href: 'https://www.example.com/guide?utm_source=mail&fo_ct=abc.def', pre: [['event', 'early']] });
    h.win.ops('consent', 'granted');
    expect(h.jar.get('fo_vid')).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(h.jar.get('fo_sid')).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(h.sets.find((s) => s.startsWith('fo_vid='))).toMatch(/max-age=34128000/);
    expect(h.sets.find((s) => s.startsWith('fo_vid='))).toMatch(/domain=\.example\.com/);
    expect(h.sets.find((s) => s.startsWith('fo_sid='))).toMatch(/max-age=1800/);
    expect(h.calls.length).toBeGreaterThanOrEqual(1);
    const body = h.calls[0]!.body;
    expect(h.calls[0]!.url).toBe('https://ops.example.test/p/t/c');
    expect(body).toMatchObject({ v: 1, consent: 'granted', vid: h.jar.get('fo_vid'), sid: h.jar.get('fo_sid'), ct: 'abc.def' });
    const types = h.calls.flatMap((c) => c.body.events.map((e: { type: string; name?: string }) => e.name ?? e.type));
    expect(types).toEqual(expect.arrayContaining(['PageView', 'early']));
    for (const e of body.events) expect(typeof e.key === 'string' && typeof e.at === 'number').toBe(true);
    h.win.ops('event', 'cta', { plan: 'pro' });
    expect(h.calls.at(-1)!.body.events[0]).toMatchObject({ type: 'Custom', name: 'cta', props: { plan: 'pro' } });
    expect(h.calls.at(-1)!.body.ct).toBeUndefined();
  });

  it('consent denied deletes fo_vid and fo_sid and stops collection (Ruling 5)', () => {
    const h = run(src);
    h.win.ops('consent', 'granted');
    const n = h.calls.length;
    h.win.ops('consent', 'denied');
    expect(h.jar.has('fo_vid')).toBe(false);
    expect(h.jar.has('fo_sid')).toBe(false);
    h.win.ops('event', 'after');
    h.win.ops('page');
    expect(h.calls).toHaveLength(n);
    expect(h.jar.size).toBe(0);
  });

  it('honours Do Not Track and flags webdriver', () => {
    const d = run(src, { dnt: '1' });
    d.win.ops('consent', 'granted');
    expect([d.calls.length, d.sets.length]).toEqual([0, 0]);
    const r = run(src, { webdriver: true });
    r.win.ops('consent', 'granted');
    expect(r.calls[0]!.body.wd).toBe(1);
  });
});

describe('public routes', () => {
  const opts = { getDb: async () => db(), limit: 10_000 };
  it('serves the script with a JavaScript type and long cache headers', async () => {
    const res = await publicRoute(scriptGet, opts)(new Request('https://ops.example.test/p/t/s.js', { headers: { 'x-forwarded-for': '192.0.2.201' } }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^(application|text)\/javascript/);
    expect(res.headers.get('cache-control')).toMatch(/max-age=\d{4,}/);
    expect(await res.text()).toContain('https://ops.example.test/p/t/c');
  });

  it('collect answers CORS only for allowed hosts', async () => {
    const pre = (origin: string) => publicRoute(collectOptions, opts)(new Request('https://ops.example.test/p/t/c', { method: 'OPTIONS', headers: { origin, 'x-forwarded-for': '192.0.2.202' } }));
    expect((await pre(ORIGIN)).headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect((await pre('https://evil.example')).headers.get('access-control-allow-origin')).toBeNull();
    const vid = newId22();
    const post = (origin: string) => publicRoute(collectPost, opts)(new Request('https://ops.example.test/p/t/c', {
      method: 'POST', body: JSON.stringify(payload(vid, newId22(), [{ type: 'PageView', url: 'https://www.example.com/r' }])),
      headers: { origin, 'content-type': 'text/plain', 'user-agent': CHROME, 'x-forwarded-for': '192.0.2.203' },
    }));
    const ok = await post(ORIGIN);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect((await ok.json()).data).toMatchObject({ accepted: 1 });
    const no = await post('https://evil.example');
    expect(no.status).toBe(403);
    expect(no.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('privacy scan (runs last)', () => {
  it('no raw IP in any table; ClientHash only on WebSession', async () => {
    const cols = await rows<{ table_name: string; column_name: string }>(db(), sql`select table_name, column_name from information_schema.columns
      where table_schema = 'public' and data_type in ('text', 'character varying', 'jsonb', 'json')`);
    const hash = clientHash(SCAN_IP, CHROME, NOW);
    const hits: string[] = [];
    const hashHits: string[] = [];
    for (const c of cols) {
      const q = sql.raw(`select count(*)::int as n from "${c.table_name}" where "${c.column_name}"::text like '%${SCAN_IP}%'`);
      if ((await rows<{ n: number }>(db(), q))[0]!.n) hits.push(`${c.table_name}.${c.column_name}`);
      const h = sql.raw(`select count(*)::int as n from "${c.table_name}" where "${c.column_name}"::text like '%${hash}%'`);
      if ((await rows<{ n: number }>(db(), h))[0]!.n) hashHits.push(`${c.table_name}.${c.column_name}`);
    }
    expect(hits).toEqual([]);
    expect(hashHits).toEqual(['web_session.client_hash']);
    expect(cols.filter((c) => c.column_name === 'client_hash').map((c) => c.table_name)).toEqual(['web_session']);
  });
});
