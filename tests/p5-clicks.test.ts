/** Package 5.K: click-id capture, session ClickIds, a contact's first and latest touch. */
import { createHmac, randomBytes, webcrypto } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { HONEYPOT_FIELD, renderToken, setBotVerifier } from '../src/integrations/turnstile';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import { applyTouch, clickIdsFromUrl, touchFromSession } from '../src/marketing/clicks';
import { createForm, publishForm, updateForm } from '../src/marketing/forms';
import { identify } from '../src/marketing/identity';
import type { FormField } from '../src/marketing/p3-types';
import { trackingSettingsRow } from '../src/marketing/setup';
import { matchOrCreateContact, submitForm, submitIntake } from '../src/marketing/submit';
import { cleanUrl, collect, trackingScript } from '../src/marketing/tracking';
import { create, update } from '../src/platform/records';
import { world, type World } from './helpers';

let w: World;
let seq = 0;
const env = { ...process.env };
const uniq = (p: string) => `${p}${++seq}-${Date.now().toString(36)}`;
const db = () => w.handle.db;
const NOW = new Date('2026-11-12T15:00:00Z');
const plus = (ms: number) => new Date(NOW.getTime() + ms);
const DAY = 86_400_000;
const id22 = () => randomBytes(16).toString('base64url').slice(0, 22);
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const GOOGLEBOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const ORIGIN = 'https://www.example.com';
const LINKS = 'https://ops.example.test';
const IDS = ['gclid', 'gbraid', 'wbraid', 'fbclid', 'li_fat_id'] as const;
const reqOf = (over: Partial<{ userAgent: string; now: Date }> = {}) => ({ userAgent: CHROME, ip: '198.51.100.9', origin: ORIGIN, now: NOW, ...over });
const payload = (vid: string, sid: string, urls: string[], extra: Row = {}) =>
  ({ v: 1, vid, sid, consent: 'granted', events: urls.map((url) => ({ type: 'PageView', url, at: NOW.getTime(), key: uniq('k') })), ...extra });
const sessionOf = async (sid: string) => (await rows<Row>(db(), sql`select * from "web_session" where "session_id" = ${sid}`))[0]!;
const contactOf = async (id: string) => (await rows<Row>(db(), sql`select * from "contact" where "id" = ${id}`))[0]!;
const byEmail = async (email: string) => (await rows<Row>(db(), sql`select * from "contact" where lower("email") = ${email.toLowerCase()}`))[0]!;
const contact = async () => (await create(w.owner, 'Contact', { LastName: uniq('Toucher'), Email: `${uniq('t')}@example.com` })).Id as string;
const addr = () => `${uniq('lead')}@prospect.example`;

const FIELDS: FormField[] = [
  { id: 'email', type: 'email', label: 'Work email', maps: 'Email', required: true },
  { id: 'last', type: 'text', label: 'Last name', maps: 'LastName' },
];
let form: Row;

beforeAll(async () => {
  w = await world();
  const s = await trackingSettingsRow(w.owner);
  await update(w.owner, 'TrackingSettings', s.Id, { Enabled: true });
  const f = await createForm(w.owner, { name: uniq('Clicks form'), fields: FIELDS });
  await updateForm(w.owner, f.Id as string, { AllowedOrigins: ['www.example.com'], UseTurnstile: false });
  form = await publishForm(w.owner, f.Id as string);
});
beforeEach(() => {
  setEmailChannel(fakeProvider());
  process.env.MKT_SANDBOX_INBOX = 'sandbox@example.test';
  process.env.OPS_BASE_URL = LINKS;
  process.env.OPS_FORM_INTAKE_SECRET = 'intake-secret-for-tests-0123456789abcdef';
  setBotVerifier(null);
});
afterEach(() => {
  process.env = { ...env };
  setBotVerifier(null);
});

describe('clickIdsFromUrl and cleanUrl', () => {
  it('reads each of the five ids, capped at 512, and returns null when there are none', () => {
    for (const k of IDS) {
      const got = clickIdsFromUrl(`https://www.example.com/x?${k}=v-${k}&utm_source=g`, NOW);
      expect(got).toEqual({ [k]: `v-${k}`, capturedAt: NOW.toISOString() });
      expect(clickIdsFromUrl(`https://www.example.com/x?${k}=${'z'.repeat(2000)}`, NOW)![k]).toHaveLength(512);
    }
    expect(clickIdsFromUrl('https://www.example.com/x?utm_source=g&email=a%40b.com', NOW)).toBeNull();
    expect(clickIdsFromUrl('not a url', NOW)).toBeNull();
  });

  it('cleanUrl keeps each id (capped) beside utm_* and fo_ct and still drops every other key', () => {
    for (const k of IDS) {
      expect(cleanUrl(`https://www.example.com/p?utm_source=li&${k}=abc&email=a%40b.com&fo_ct=t.s&b=1#frag`))
        .toBe(`https://www.example.com/p?utm_source=li&${k}=abc&fo_ct=t.s`);
      const long = new URL(cleanUrl(`https://www.example.com/p?${k}=${'q'.repeat(3000)}`));
      expect(long.searchParams.get(k)).toHaveLength(512);
    }
    expect(cleanUrl('https://www.example.com/p?GCLID=x&gclidx=y')).toBe('https://www.example.com/p');
  });
});

describe('session ClickIds', () => {
  it('are stored once per session from the first event URL', async () => {
    const vid = id22();
    const sid = id22();
    await collect(db(), payload(vid, sid, ['https://www.example.com/a?gclid=first&utm_source=google', 'https://www.example.com/b?gclid=second']), reqOf());
    expect((await sessionOf(sid)).click_ids).toEqual({ gclid: 'first', capturedAt: NOW.toISOString() });
    await collect(db(), payload(vid, sid, ['https://www.example.com/c?fbclid=later']), reqOf({ now: plus(60_000) }));
    expect((await sessionOf(sid)).click_ids).toEqual({ gclid: 'first', capturedAt: NOW.toISOString() });

    const plain = id22();
    await collect(db(), payload(id22(), plain, ['https://www.example.com/']), reqOf());
    expect((await sessionOf(plain)).click_ids).toBeNull();
  });

  it('take li_fat_id from the script-passed first-party cookie when the URL has none', async () => {
    const sid = id22();
    await collect(db(), payload(id22(), sid, ['https://www.example.com/?utm_source=linkedin'], { li: 'AQEdb-cookie' }), reqOf());
    expect((await sessionOf(sid)).click_ids).toEqual({ li_fat_id: 'AQEdb-cookie', capturedAt: NOW.toISOString() });
    const sid2 = id22();
    await collect(db(), payload(id22(), sid2, ['https://www.example.com/?li_fat_id=from-url'], { li: 'cookie' }), reqOf());
    expect((await sessionOf(sid2)).click_ids.li_fat_id).toBe('from-url');
  });
});

// ---- the script in a small fake window (same harness shape as the Phase 3 test) ----
function run(src: string, cookies: Record<string, string>) {
  const jar = new Map(Object.entries(cookies));
  const calls: { body: Row }[] = [];
  const url = new URL('https://www.example.com/pricing?utm_source=li');
  const win: Record<string, any> = {
    document: {
      referrer: '',
      get cookie() { return [...jar].map(([k, v]) => `${k}=${v}`).join('; '); },
      set cookie(s: string) { const [kv = ''] = s.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i).trim(), kv.slice(i + 1)); },
    },
    location: { href: url.href, hostname: url.hostname, protocol: url.protocol, search: url.search, pathname: url.pathname },
    navigator: {}, crypto: webcrypto,
    fetch: (_u: string, init: { body: string }) => { calls.push({ body: JSON.parse(init.body) }); return Promise.resolve({ ok: true }); },
  };
  new Function('window', src)(win);
  return { win, calls };
}

describe('tracking script', () => {
  it('stays under 4 KB, sends nothing before consent, then passes the li_fat_id cookie', async () => {
    const src = trackingScript(await trackingSettingsRow(w.owner), 'https://ops.example.test/p/t/c');
    expect(Buffer.byteLength(src, 'utf8')).toBeLessThan(4096);
    expect(src.match(/fetch\(/g)).toHaveLength(1);
    const h = run(src, { li_fat_id: 'AQEdbCookie' });
    h.win.ops('event', 'early');
    h.win.ops('page');
    expect(h.calls).toHaveLength(0);
    h.win.ops('consent', 'granted');
    expect(h.calls[0]!.body.li).toBe('AQEdbCookie');
    const none = run(src, {});
    none.win.ops('consent', 'granted');
    expect(none.calls[0]!.body.li).toBeUndefined();
  });
});

describe('touches', () => {
  it('touchFromSession builds a Touch and returns null for a bot session', () => {
    const t = touchFromSession({ IsBot: false, Utm: { utm_source: 'google' }, Referrer: 'https://google.com/', LandingPath: '/x',
      ClickIds: { gclid: 'g', capturedAt: NOW.toISOString() }, StartedAt: NOW.toISOString() });
    expect(t).toEqual({ utm: { utm_source: 'google' }, referrer: 'https://google.com/', landingPath: '/x', clickIds: { gclid: 'g', capturedAt: NOW.toISOString() }, at: NOW.toISOString() });
    expect(touchFromSession({ is_bot: true, utm: { utm_source: 'g' }, started_at: NOW })).toBeNull();
    expect(touchFromSession({ is_bot: false, landing_path: '/y', started_at: NOW })).toEqual({ landingPath: '/y', at: NOW.toISOString() });
  });

  it('applyTouch sets FirstTouch once and moves LatestTouch only for UTM or click ids', async () => {
    const c = await contact();
    await applyTouch(w.owner, c, { landingPath: '/plain', at: NOW.toISOString() });
    let row = await contactOf(c);
    expect(row.first_touch).toMatchObject({ landingPath: '/plain' });
    expect(row.latest_touch).toBeNull();
    await applyTouch(w.owner, c, { utm: { utm_source: 'google' }, at: plus(DAY).toISOString() });
    row = await contactOf(c);
    expect(row.first_touch).toMatchObject({ landingPath: '/plain' });
    expect(row.latest_touch).toMatchObject({ utm: { utm_source: 'google' }, at: plus(DAY).toISOString() });
    await applyTouch(w.owner, c, { clickIds: { fbclid: 'f', capturedAt: plus(2 * DAY).toISOString() }, at: plus(2 * DAY).toISOString() });
    expect((await contactOf(c)).latest_touch).toMatchObject({ clickIds: { fbclid: 'f' } });
    await applyTouch(w.owner, c, { referrer: 'https://x.test/', at: plus(3 * DAY).toISOString() });
    expect((await contactOf(c)).latest_touch).toMatchObject({ clickIds: { fbclid: 'f' } });
  });

  it('a known contact\'s later session moves LatestTouch only when it carries UTM or click ids', async () => {
    const vid = id22();
    await collect(db(), payload(vid, id22(), ['https://www.example.com/start?utm_source=newsletter']), reqOf());
    const c = await contact();
    await identify(w.owner, { visitorId: vid, contactId: c, by: 'Api', at: NOW });
    expect((await contactOf(c)).first_touch).toMatchObject({ utm: { utm_source: 'newsletter' } });

    await collect(db(), payload(vid, id22(), ['https://www.example.com/p?gclid=G1&utm_source=google']), reqOf({ now: plus(DAY) }));
    let row = await contactOf(c);
    expect(row.latest_touch).toMatchObject({ utm: { utm_source: 'google' }, clickIds: { gclid: 'G1' }, landingPath: '/p' });
    expect(row.first_touch).toMatchObject({ utm: { utm_source: 'newsletter' } });

    await collect(db(), payload(vid, id22(), ['https://www.example.com/plain']), reqOf({ now: plus(2 * DAY) }));
    row = await contactOf(c);
    expect(row.latest_touch).toMatchObject({ clickIds: { gclid: 'G1' } });
  });

  it('identify fills a blank FirstTouch from the visitor\'s first session, never a set one', async () => {
    const vid = id22();
    await collect(db(), payload(vid, id22(), ['https://www.example.com/land?wbraid=W1&utm_source=yt']), reqOf());
    await collect(db(), payload(vid, id22(), ['https://www.example.com/second?gclid=later']), reqOf({ now: plus(DAY) }));
    const c = await contact();
    await identify(w.owner, { visitorId: vid, contactId: c, by: 'Api', at: plus(DAY) });
    expect((await contactOf(c)).first_touch).toMatchObject({ utm: { utm_source: 'yt' }, landingPath: '/land', clickIds: { wbraid: 'W1' } });

    const set = await contact();
    await applyTouch(w.owner, set, { utm: { utm_source: 'earlier' }, at: NOW.toISOString() });
    const vid2 = id22();
    await collect(db(), payload(vid2, id22(), ['https://www.example.com/?gclid=x']), reqOf());
    await identify(w.owner, { visitorId: vid2, contactId: set, by: 'Api', at: NOW });
    expect((await contactOf(set)).first_touch).toMatchObject({ utm: { utm_source: 'earlier' } });
  });

  it('bot sessions never set touches', async () => {
    const vid = id22();
    await collect(db(), payload(vid, id22(), ['https://www.example.com/?utm_source=bot&gclid=B']), reqOf({ userAgent: GOOGLEBOT }));
    const c = await contact();
    await identify(w.owner, { visitorId: vid, contactId: c, by: 'Api', at: NOW });
    let row = await contactOf(c);
    expect([row.first_touch, row.latest_touch]).toEqual([null, null]);
    await collect(db(), payload(vid, id22(), ['https://www.example.com/?utm_source=bot2&fbclid=F']), reqOf({ userAgent: GOOGLEBOT, now: plus(DAY) }));
    row = await contactOf(c);
    expect([row.first_touch, row.latest_touch]).toEqual([null, null]);
  });
});

describe('forms', () => {
  const browser = (email: string, pageUrl: string) => ({
    key: form.Key as string, values: { [HONEYPOT_FIELD]: '', email, last: 'Clicker' }, renderedAt: renderToken(new Date(NOW.getTime() - 15_000)),
    clientKey: randomBytes(12).toString('base64url'), ip: '203.0.113.7', origin: LINKS, pageUrl, referrer: 'https://www.google.com/', now: NOW,
  });
  function sign(body: string, at: Date): string {
    const t = Math.floor(at.getTime() / 1000);
    return `t=${t},v1=${createHmac('sha256', process.env.OPS_FORM_INTAKE_SECRET!).update(`${t}.${body}`).digest('hex')}`;
  }

  it('submitForm takes click ids from pageUrl into FirstTouch and LatestTouch', async () => {
    const email = addr();
    await submitForm(db(), browser(email, `${LINKS}/p/f/${String(form.Key)}?utm_source=google&gclid=FORMG#x`));
    const c = await byEmail(email);
    expect(c.first_touch).toMatchObject({ utm: { utm_source: 'google' }, clickIds: { gclid: 'FORMG' } });
    expect(c.latest_touch).toMatchObject({ utm: { utm_source: 'google' }, clickIds: { gclid: 'FORMG', capturedAt: NOW.toISOString() } });
    // A plain submission later does not move LatestTouch.
    await submitForm(db(), { ...browser(email, `${LINKS}/p/f/${String(form.Key)}`), now: plus(60_000) });
    expect((await byEmail(email)).latest_touch).toMatchObject({ clickIds: { gclid: 'FORMG' } });
  });

  it('submitIntake accepts an optional clickIds object and drops unknown keys', async () => {
    const email = addr();
    const body = JSON.stringify({ formKey: form.Key, values: { email, last: 'Intake' }, pageUrl: 'https://www.example.com/contact',
      clickIds: { gclid: 'IG', li_fat_id: 'L'.repeat(900), evil: 'x', capturedAt: 'nonsense' }, submittedAt: NOW.toISOString() });
    await submitIntake(db(), body, sign(body, NOW), { now: NOW });
    const c = await byEmail(email);
    expect(Object.keys(c.latest_touch.clickIds).sort()).toEqual(['capturedAt', 'gclid', 'li_fat_id']);
    expect(c.latest_touch.clickIds.gclid).toBe('IG');
    expect(c.latest_touch.clickIds.li_fat_id).toHaveLength(512);
    expect(c.latest_touch.clickIds.capturedAt).toBe(NOW.toISOString());

    const plain = addr();
    const b2 = JSON.stringify({ formKey: form.Key, values: { email: plain, last: 'Plain' }, clickIds: 'not an object' });
    await submitIntake(db(), b2, sign(b2, NOW), { now: NOW });
    expect((await byEmail(plain)).latest_touch).toBeNull();
  });

  it('matchOrCreateContact also writes LatestTouch', async () => {
    const email = addr();
    const { contactId } = await matchOrCreateContact(w.owner, { email, last: 'Direct' }, form, { utm: { utm_source: 'li' }, clickIds: { li_fat_id: 'LF', capturedAt: NOW.toISOString() }, at: NOW.toISOString() });
    const c = await contactOf(contactId);
    expect(c.first_touch).toMatchObject({ utm: { utm_source: 'li' } });
    expect(c.latest_touch).toMatchObject({ utm: { utm_source: 'li' }, clickIds: { li_fat_id: 'LF' } });
    const e2 = addr();
    const r2 = await matchOrCreateContact(w.owner, { email: e2, last: 'Legacy' }, form, { utm_source: 'x', gclid: 'LG' });
    expect((await contactOf(r2.contactId)).latest_touch).toMatchObject({ utm: { utm_source: 'x' }, clickIds: { gclid: 'LG' } });
  });
});
