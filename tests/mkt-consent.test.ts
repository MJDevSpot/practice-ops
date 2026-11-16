import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { preferencesGet, preferencesPost } from '../src/app/p/mkt/pref/handlers';
import { unsubscribeGet, unsubscribePost } from '../src/app/p/mkt/u/handlers';
import { rows } from '../src/db/client';
import {
  applyUnsubscribe, consentState, liftSuppression, liveSuppressions, noteEngagement, noteSoftBounce, preferences, recordConsent,
  savePreferences, suppress,
} from '../src/marketing/consent';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { publicRoute } from '../src/public/route';
import { signToken } from '../src/public/tokens';
import { addUser, world, type World } from './helpers';

let w: World;
let news = '';
let events = '';
let seq = 0;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const at = (iso: string, c?: Ctx): Ctx => ({ ...(c ?? w.owner), now: new Date(iso) });
const uniq = (p: string) => `${p}${++seq}-${Date.now().toString(36)}`;
const addr = (p: string) => `${uniq(p)}@example.com`;

async function contact(email: string) {
  return create(w.owner, 'Contact', { LastName: uniq('Person'), Email: email });
}
async function sendTo(address: string, contactId?: string): Promise<string> {
  const cid = contactId ?? (await contact(address)).Id;
  const [id] = await ledger.append(w.owner, 'Send', [{
    ContactId: cid, ToAddress: address, Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent', DedupeKey: uniq('dk'),
  }]);
  return id!;
}
const unsubToken = (sendId: string, address: string) => signToken('mkt.unsub', { sendId, address }, 400 * 86400, new Date('2026-11-12T15:00:00Z'));
const db = () => w.handle.db;
const route = (h: Parameters<typeof publicRoute>[0]) => publicRoute(h, { getDb: async () => db(), limit: 1000 });
const form = (body: Record<string, string>) => new URLSearchParams(body).toString();
const post = (path: string, body: string) =>
  new Request(`https://go.example.test${path}`, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '203.0.113.9' } });
const get = (path: string) => new Request(`https://go.example.test${path}`, { headers: { 'x-forwarded-for': '203.0.113.9' } });
const consentRows = (address: string) =>
  rows<{ action: string; source: string; wording: string; subscription_type_id: string | null; actor_id: string | null }>(db(),
    sql`select * from "consent_event" where lower("email_address") = ${address.toLowerCase()} order by "occurred_at", "created_date"`);

beforeAll(async () => {
  w = await world();
  const t = await rows<{ id: string; name: string }>(w.handle.db, sql`select "id", "name" from "subscription_type"`);
  news = t.find((r) => r.name === 'News and insights')!.id;
  events = t.find((r) => r.name === 'Events')!.id;
});

describe('consent state', () => {
  it('opt-out of one type leaves the others', async () => {
    const a = addr('one');
    await recordConsent(at('2026-11-01T10:00:00Z'), { address: a, subscriptionTypeId: news, action: 'OptOut', source: 'Manual', wording: 'Asked by phone' });
    const s = (await consentState(w.owner, [a]))[a]!;
    expect(s.all).toBe('default');
    expect(s.types[news]).toBe('out');
    expect(s.types[events]).toBe('default');
  });

  it('opt-out of all wins over an older and a later type opt-in, until resubscribe', async () => {
    const a = addr('all');
    await recordConsent(at('2026-11-01T10:00:00Z'), { address: a, subscriptionTypeId: news, action: 'OptIn', source: 'Manual', wording: 'Ticked news' });
    await recordConsent(at('2026-11-02T10:00:00Z'), { address: a, action: 'OptOut', source: 'Manual', wording: 'Stop everything' });
    let s = (await consentState(w.owner, [a]))[a]!;
    expect([s.all, s.types[news], s.types[events]]).toEqual(['out', 'out', 'out']);
    await recordConsent(at('2026-11-03T10:00:00Z'), { address: a, subscriptionTypeId: events, action: 'OptIn', source: 'Manual', wording: 'Ticked events' });
    s = (await consentState(w.owner, [a]))[a]!;
    expect(s.types[events]).toBe('out');
    const wording = 'Yes, send me Example Co marketing email again.';
    await recordConsent(at('2026-11-04T10:00:00Z'), { address: a, action: 'Resubscribe', source: 'Manual', wording });
    s = (await consentState(w.owner, [a]))[a]!;
    expect([s.all, s.types[news], s.types[events]]).toEqual(['in', 'in', 'in']);
    const last = (await consentRows(a)).at(-1)!;
    expect([last.action, last.wording, last.subscription_type_id]).toEqual(['Resubscribe', wording, null]);
  });

  it('a type opt-out recorded before a resubscribe to all stays out', async () => {
    const a = addr('keep');
    await recordConsent(at('2026-11-01T10:00:00Z'), { address: a, subscriptionTypeId: events, action: 'OptOut', source: 'Manual', wording: 'No events' });
    await recordConsent(at('2026-11-02T10:00:00Z'), { address: a, action: 'OptOut', source: 'Manual', wording: 'Stop' });
    await recordConsent(at('2026-11-03T10:00:00Z'), { address: a, action: 'Resubscribe', source: 'Manual', wording: 'Back' });
    const s = (await consentState(w.owner, [a]))[a]!;
    expect([s.all, s.types[news], s.types[events]]).toEqual(['in', 'in', 'out']);
  });

  it('compares addresses case-insensitively and stores them lower-case', async () => {
    const a = addr('Case');
    const mixed = a.replace('case', 'CaSe').replace('example.com', 'Example.COM');
    await recordConsent(w.owner, { address: mixed, action: 'OptOut', source: 'Manual', wording: 'Stop' });
    const s = await consentState(w.owner, [a.toUpperCase()]);
    expect(s[a.toLowerCase()]!.all).toBe('out');
    expect((await consentRows(a))[0]).toMatchObject({ action: 'OptOut' });
    const [r] = await rows<{ email_address: string }>(db(), sql`select "email_address" from "consent_event" where lower("email_address") = ${a.toLowerCase()}`);
    expect(r!.email_address).toBe(a.toLowerCase());
  });

  it('requires wording and refuses an unknown subscription type', async () => {
    expect(await code(recordConsent(w.owner, { address: addr('w'), action: 'OptOut', source: 'Manual', wording: '  ' }))).toBe('VALIDATION');
    expect(await code(recordConsent(w.owner, { address: addr('w'), subscriptionTypeId: 'sub_nope', action: 'OptOut', source: 'Manual', wording: 'x' }))).toBe('VALIDATION');
  });

  it('checks permissions: opt-out needs manageConsent, opt-in for someone else needs liftSuppression', async () => {
    const { ctx: contrib } = await addUser(w, 'Conny', 'Contributor');
    const { ctx: mkt } = await addUser(w, 'Marla', 'Marketing');
    const a = addr('perm');
    expect(await code(recordConsent(contrib, { address: a, action: 'OptOut', source: 'Manual', wording: 'x' }))).toBe('PERMISSION_DENIED');
    expect(await code(recordConsent(at('2026-11-01T10:00:00Z', mkt), { address: a, action: 'OptOut', source: 'Manual', wording: 'x' }))).toBe('OK');
    expect(await code(recordConsent(mkt, { address: a, action: 'Resubscribe', source: 'Manual', wording: 'x' }))).toBe('PERMISSION_DENIED');
    expect(await code(recordConsent(at('2026-11-02T10:00:00Z'), { address: a, action: 'Resubscribe', source: 'Manual', wording: 'x' }))).toBe('OK');
    const r = await consentRows(a);
    expect(r.map((x) => x.actor_id)).toEqual([mkt.actor.userId, w.owner.actor.userId]);
  });

  it('ConsentEvent rows cannot be updated or deleted', async () => {
    const a = addr('immut');
    await recordConsent(w.owner, { address: a, action: 'OptOut', source: 'Manual', wording: 'x' });
    const upd = db().execute(sql`update "consent_event" set "action" = 'OptIn' where lower("email_address") = ${a}`);
    expect(await code(upd)).not.toBe('OK');
    const del = db().execute(sql`delete from "consent_event" where lower("email_address") = ${a}`);
    expect(await code(del)).not.toBe('OK');
    expect(await code(ledger.update(w.owner, 'ConsentEvent', ['x'], { Wording: 'y' }))).toBe('UNSUPPORTED');
    expect((await consentRows(a)).map((r) => r.action)).toEqual(['OptOut']);
  });
});

describe('suppression', () => {
  it('hard bounce suppresses and suppress is idempotent on a live row', async () => {
    const a = addr('hard');
    const first = await suppress(w.owner, { address: a.toUpperCase(), reason: 'HardBounce', sourceEventId: 'mev_1' });
    const again = await suppress(w.owner, { address: a, reason: 'Manual' });
    expect(again.Id).toBe(first.Id);
    expect(await liveSuppressions(w.owner, [a, addr('none')])).toEqual({ [a]: 'HardBounce' });
    const [n] = await rows<{ n: number }>(db(), sql`select count(*)::int as n from "suppression" where lower("email_address") = ${a}`);
    expect(n!.n).toBe(1);
  });

  it('complaint suppresses and opts out of all in one transaction', async () => {
    const a = addr('cmp');
    await suppress(w.owner, { address: a, reason: 'Complaint', sourceEventId: 'mev_c' });
    expect((await liveSuppressions(w.owner, [a]))[a]).toBe('Complaint');
    const r = await consentRows(a);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ action: 'OptOut', source: 'Complaint', subscription_type_id: null });
    expect((await consentState(w.owner, [a]))[a]!.all).toBe('out');
  });

  it('lifting needs liftSuppression, audits the contact, and a later suppression is a new row', async () => {
    const a = addr('lift');
    const c = await contact(a);
    await suppress(w.owner, { address: a, reason: 'Manual', note: 'asked' });
    const { ctx: mkt } = await addUser(w, 'Lena', 'Marketing');
    expect(await code(liftSuppression(mkt, { address: a, note: 'ok' }))).toBe('PERMISSION_DENIED');
    expect(await code(liftSuppression(w.owner, { address: a, note: '' }))).toBe('VALIDATION');
    const lifted = await liftSuppression(w.owner, { address: a, note: 'Confirmed by email' });
    expect(lifted.LiftedAt).toBeTruthy();
    expect(await liveSuppressions(w.owner, [a])).toEqual({});
    const audits = await rows(db(), sql`select * from "audit_event" where "record_id" = ${c.Id} and "action" = 'Update'`);
    expect(audits.length).toBeGreaterThan(0);
    expect(await code(liftSuppression(w.owner, { address: a, note: 'again' }))).toBe('NOT_FOUND');
    const next = await suppress(w.owner, { address: a, reason: 'HardBounce' });
    expect(next.Id).not.toBe(lifted.Id);
  });

  it('suppresses on the 5th soft bounce in a row; a delivery in between resets', async () => {
    const soft = async (address: string, sendId: string, iso: string) => {
      const [id] = await ledger.append(w.owner, 'MessageEvent', [{ SendId: sendId, Type: 'Bounced', BounceType: 'Soft', Source: 'Ses', ProviderEventId: uniq('pe'), OccurredAt: iso }]);
      return noteSoftBounce(w.owner, address, id!);
    };
    const a = addr('soft');
    const s1 = await sendTo(a);
    for (let i = 1; i <= 4; i++) expect(await soft(a, s1, `2026-11-0${i}T10:00:00Z`)).toEqual({ suppressed: false, count: i });
    expect(await soft(a, s1, '2026-11-05T10:00:00Z')).toEqual({ suppressed: true, count: 5 });
    expect((await liveSuppressions(w.owner, [a]))[a]).toBe('RepeatedSoftBounce');

    const b = addr('softb');
    const s2 = await sendTo(b);
    for (let i = 1; i <= 3; i++) await soft(b, s2, `2026-11-0${i}T10:00:00Z`);
    await ledger.append(w.owner, 'MessageEvent', [{ SendId: s2, Type: 'Delivered', Source: 'Ses', ProviderEventId: uniq('pe'), OccurredAt: '2026-11-04T10:00:00Z' }]);
    expect(await soft(b, s2, '2026-11-05T10:00:00Z')).toEqual({ suppressed: false, count: 1 });
    expect(await soft(b, s2, '2026-11-06T10:00:00Z')).toEqual({ suppressed: false, count: 2 });
    expect(await liveSuppressions(w.owner, [b])).toEqual({});
  });
});

describe('engagement counter', () => {
  it('counts deliveries from null as 0 and resets on engagement', async () => {
    const c = await contact(addr('eng'));
    await db().execute(sql`update "contact" set "sends_since_engagement" = null where "id" = ${c.Id}`);
    await noteEngagement(w.owner, [c.Id], 'delivered', new Date('2026-11-01T10:00:00Z'));
    await noteEngagement(w.owner, [c.Id], 'delivered', new Date('2026-11-02T10:00:00Z'));
    let [r] = await rows<{ sends_since_engagement: number; last_engaged_at: Date | null }>(db(), sql`select * from "contact" where "id" = ${c.Id}`);
    expect(r!.sends_since_engagement).toBe(2);
    await noteEngagement(w.owner, [c.Id], 'engaged', new Date('2026-11-03T10:00:00Z'));
    [r] = await rows(db(), sql`select * from "contact" where "id" = ${c.Id}`);
    expect(r!.sends_since_engagement).toBe(0);
    expect(new Date(r!.last_engaged_at!).toISOString()).toBe('2026-11-03T10:00:00.000Z');
  });
});

describe('public unsubscribe', () => {
  it('one-click POST unsubscribes from all without a session and is idempotent', async () => {
    const a = addr('oneclick');
    const sendId = await sendTo(a);
    const t = unsubToken(sendId, a);
    const POST = route(unsubscribePost);
    for (let i = 0; i < 2; i++) {
      const res = await POST(post(`/p/mkt/u/${t}`, 'List-Unsubscribe=One-Click'));
      expect(res.status).toBe(200);
    }
    const r = await consentRows(a);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ action: 'OptOut', source: 'OneClick', subscription_type_id: null, actor_id: null });
    const [s] = await rows<{ unsubscribed_at: Date | null }>(db(), sql`select "unsubscribed_at" from "send" where "id" = ${sendId}`);
    expect(s!.unsubscribed_at).toBeTruthy();
    expect((await applyUnsubscribe(db(), t, { scope: 'all', oneClick: true })).address).toBe(a);
    expect(await consentRows(a)).toHaveLength(1);
  });

  it('GET shows the page, changes nothing, and links to manage subscriptions with the same token', async () => {
    const a = addr('page');
    const t = unsubToken(await sendTo(a), a);
    const res = await route(unsubscribeGet)(get(`/p/mkt/u/${t}`));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    const html = await res.text();
    expect(html).toContain('Unsubscribe from all');
    expect(html).toContain('News and insights from Example Co');
    expect(html).toContain(`href="/p/mkt/pref/${t}"`);
    expect(html).toContain('Manage subscriptions');
    expect(await consentRows(a)).toHaveLength(0);
  });

  it('unsubscribing from one type from the page offers resubscribe and keeps the manage link', async () => {
    const a = addr('one-type');
    const t = unsubToken(await sendTo(a), a);
    const res = await route(unsubscribePost)(post(`/p/mkt/u/${t}`, form({ op: 'unsubscribe', scope: events })));
    const html = await res.text();
    expect(html).toContain('Resubscribe');
    expect(html).toContain(`href="/p/mkt/pref/${t}"`);
    let s = (await consentState(w.owner, [a]))[a]!;
    expect([s.types[news], s.types[events]]).toEqual(['default', 'out']);
    await route(unsubscribePost)(post(`/p/mkt/u/${t}`, form({ op: 'resubscribe', scope: events })));
    s = (await consentState(w.owner, [a]))[a]!;
    expect(s.types[events]).toBe('in');
    const last = (await consentRows(a)).at(-1)!;
    expect(last).toMatchObject({ action: 'Resubscribe', source: 'PreferenceCentre' });
    expect(last.wording.length).toBeGreaterThan(5);
  });

  it('refuses a tampered or wrong-purpose token', async () => {
    const a = addr('bad');
    const sendId = await sendTo(a);
    const t = unsubToken(sendId, a);
    const tampered = `${t.slice(0, -2)}${t.endsWith('A') ? 'B' : 'A'}A`;
    expect(await code(applyUnsubscribe(db(), tampered, { scope: 'all', oneClick: true }))).not.toBe('OK');
    const wrong = signToken('mkt.click', { sendId, address: a }, 3600);
    expect(await code(applyUnsubscribe(db(), wrong, { scope: 'all', oneClick: true }))).not.toBe('OK');
    const res = await route(unsubscribePost)(post(`/p/mkt/u/${tampered}`, 'List-Unsubscribe=One-Click'));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await consentRows(a)).toHaveLength(0);
  });
});

describe('preference centre', () => {
  it('lists active types with state and saves changes', async () => {
    const a = addr('pref');
    const t = unsubToken(await sendTo(a), a);
    const p = await preferences(db(), t);
    expect(p.address).toBe(a);
    expect(p.types.map((x) => [x.label, x.state])).toEqual([['News and insights from Example Co', 'in'], ['Event and webinar invitations', 'in']]);
    await savePreferences(db(), t, { types: { [news]: true, [events]: false } });
    expect((await preferences(db(), t)).types.map((x) => x.state)).toEqual(['in', 'out']);
    expect((await consentRows(a)).map((r) => [r.action, r.source])).toEqual([['OptOut', 'PreferenceCentre']]);

    const res = await route(preferencesGet)(get(`/p/mkt/pref/${t}`));
    const html = await res.text();
    expect(html).toContain('Event and webinar invitations');
    expect(html).toContain('Unsubscribe from all');
    expect(html).toContain('Resubscribe to all');
    await route(preferencesPost)(post(`/p/mkt/pref/${t}`, form({ op: 'save', [`t_${news}`]: 'on', [`t_${events}`]: 'on' })));
    expect((await preferences(db(), t)).types.map((x) => x.state)).toEqual(['in', 'in']);
  });

  it('unsubscribe from all and resubscribe to all from the preference page', async () => {
    const a = addr('prefall');
    const t = unsubToken(await sendTo(a), a);
    await route(preferencesPost)(post(`/p/mkt/pref/${t}`, form({ op: 'unsubscribeAll' })));
    let s = (await consentState(w.owner, [a]))[a]!;
    expect(s.all).toBe('out');
    expect((await preferences(db(), t)).types.every((x) => x.state === 'out')).toBe(true);
    expect((await consentRows(a)).at(-1)).toMatchObject({ action: 'OptOut', source: 'PreferenceCentre', subscription_type_id: null });
    await route(preferencesPost)(post(`/p/mkt/pref/${t}`, form({ op: 'resubscribeAll' })));
    s = (await consentState(w.owner, [a]))[a]!;
    expect(s.all).toBe('in');
    expect((await consentRows(a)).at(-1)).toMatchObject({ action: 'Resubscribe', subscription_type_id: null });
  });
});

describe('consent precedence (advisor ruling)', () => {
  const T = (d: number) => `2026-10-${String(d).padStart(2, '0')}T10:00:00Z`;
  const rec = (d: number, input: Parameters<typeof recordConsent>[1], c?: Ctx) => recordConsent(at(T(d), c), input);
  /** Writes an event directly, as an older or foreign path might have, to prove consentState ignores it. */
  const raw = (a: string, d: number, action: string, source: string, typeId?: string) =>
    ledger.append(w.owner, 'ConsentEvent', [{ EmailAddress: a, SubscriptionTypeId: typeId ?? null, Action: action, Source: source, Wording: 'raw', OccurredAt: T(d) }]);
  const state = async (a: string) => (await consentState(w.owner, [a]))[a]!;

  it('all-OptOut then a type OptIn from any source stays unsubscribed from all', async () => {
    const a = addr('prec1');
    await rec(1, { address: a, action: 'OptOut', source: 'Manual', wording: 'Stop all' });
    let d = 2;
    for (const source of ['Import', 'Agent', 'Default', 'Manual', 'PreferenceCentre', 'OneClick']) {
      await rec(d++, { address: a, subscriptionTypeId: news, action: 'OptIn', source, wording: `type opt-in via ${source}` });
    }
    await rec(d++, { address: a, subscriptionTypeId: events, action: 'Resubscribe', source: 'Manual', wording: 'type resubscribe' });
    const s = await state(a);
    expect([s.all, s.types[news], s.types[events]]).toEqual(['out', 'out', 'out']);
  });

  it('all-OptOut then all-Resubscribe is mailable; an all-scope Manual OptIn also clears it', async () => {
    const a = addr('prec2');
    await rec(1, { address: a, action: 'OptOut', source: 'Manual', wording: 'Stop' });
    await rec(2, { address: a, action: 'Resubscribe', source: 'Manual', wording: 'Back' });
    expect([(await state(a)).all, (await state(a)).types[news]]).toEqual(['in', 'in']);
    const b = addr('prec2b');
    await rec(1, { address: b, action: 'OptOut', source: 'Manual', wording: 'Stop' });
    await rec(2, { address: b, action: 'OptIn', source: 'Manual', wording: 'Confirmed in writing on 1 Oct' });
    expect((await state(b)).all).toBe('in');
  });

  it('refuses a non-person all-scope OptIn after an all OptOut, and ignores one that exists', async () => {
    const a = addr('prec3');
    await rec(1, { address: a, action: 'OptOut', source: 'Manual', wording: 'Stop' });
    for (const source of ['Import', 'Agent', 'Default']) {
      expect(await code(rec(2, { address: a, action: 'OptIn', source, wording: 'csv' }))).toBe('CONFLICT');
    }
    expect(await consentRows(a)).toHaveLength(1);
    await raw(a, 3, 'OptIn', 'Import');
    await raw(a, 4, 'OptIn', 'PreferenceCentre');
    expect((await state(a)).all).toBe('out');
  });

  it('type OptOut then an Import OptIn stays unsubscribed from the topic', async () => {
    const a = addr('prec4');
    await rec(1, { address: a, subscriptionTypeId: news, action: 'OptOut', source: 'Manual', wording: 'No news' });
    for (const source of ['Import', 'Agent', 'Default']) {
      expect(await code(rec(2, { address: a, subscriptionTypeId: news, action: 'OptIn', source, wording: 'csv' }))).toBe('CONFLICT');
    }
    expect(await consentRows(a)).toHaveLength(1);
    await raw(a, 3, 'OptIn', 'Import', news);
    await raw(a, 4, 'OptIn', 'Agent', news);
    const s = await state(a);
    expect([s.all, s.types[news], s.types[events]]).toEqual(['default', 'out', 'default']);
    // A non-person OptIn where nothing was opted out is still recorded.
    expect(await code(rec(5, { address: a, subscriptionTypeId: events, action: 'OptIn', source: 'Import', wording: 'csv' }))).toBe('OK');
    expect((await state(a)).types[events]).toBe('in');
  });

  it('forms and double opt-in (Ruling 1): Form never clears an opt-out; DoubleOptIn clears a type one but never all', async () => {
    const a = addr('prec7');
    await rec(1, { address: a, subscriptionTypeId: news, action: 'OptOut', source: 'PreferenceCentre', wording: 'No news' });
    expect(await code(rec(2, { address: a, subscriptionTypeId: news, action: 'OptIn', source: 'Form', wording: 'Ticked the box' }))).toBe('CONFLICT');
    await raw(a, 3, 'OptIn', 'Form', news);
    expect((await state(a)).types[news]).toBe('out');
    await rec(4, { address: a, subscriptionTypeId: news, action: 'OptIn', source: 'DoubleOptIn', wording: 'Confirmed by link' });
    expect((await state(a)).types[news]).toBe('in');
    const b = addr('prec7b');
    await rec(1, { address: b, action: 'OptOut', source: 'OneClick', wording: 'Stop all' });
    await rec(2, { address: b, subscriptionTypeId: news, action: 'OptIn', source: 'DoubleOptIn', wording: 'Confirmed by link' });
    await rec(3, { address: b, action: 'OptIn', source: 'DoubleOptIn', wording: 'Confirmed by link' });
    const s = await state(b);
    expect([s.all, s.types[news]]).toEqual(['out', 'out']);
  });

  it('type OptOut then the person resubscribing or opting in is mailable', async () => {
    const a = addr('prec5');
    const t = unsubToken(await sendTo(a), a);
    await rec(1, { address: a, subscriptionTypeId: news, action: 'OptOut', source: 'Manual', wording: 'No news' });
    await savePreferences(db(), t, { types: { [news]: true } });
    expect((await state(a)).types[news]).toBe('in');
    expect((await consentRows(a)).at(-1)).toMatchObject({ action: 'Resubscribe', source: 'PreferenceCentre', subscription_type_id: news });
    const b = addr('prec5b');
    await rec(1, { address: b, subscriptionTypeId: events, action: 'OptOut', source: 'Manual', wording: 'No events' });
    await raw(b, 2, 'OptIn', 'PreferenceCentre', events);
    expect((await state(b)).types[events]).toBe('in');
  });

  it('a Manual OptIn for someone else needs liftSuppression and wording, and then clears a type OptOut', async () => {
    const a = addr('prec6');
    await rec(1, { address: a, subscriptionTypeId: news, action: 'OptOut', source: 'Manual', wording: 'No news' });
    const { ctx: mkt } = await addUser(w, 'Mona', 'Marketing');
    expect(await code(rec(2, { address: a, subscriptionTypeId: news, action: 'OptIn', source: 'Manual', wording: 'asked' }, mkt))).toBe('PERMISSION_DENIED');
    expect(await code(rec(2, { address: a, subscriptionTypeId: news, action: 'OptIn', source: 'Manual', wording: ' ' }))).toBe('VALIDATION');
    await rec(3, { address: a, subscriptionTypeId: news, action: 'OptIn', source: 'Manual', wording: 'Asked us by email on 3 Oct to get news again' });
    expect((await state(a)).types[news]).toBe('in');
  });

  it('the one-click and preference-centre paths write the events these rules read', async () => {
    const a = addr('prec7');
    const t = unsubToken(await sendTo(a), a);
    await route(unsubscribePost)(post(`/p/mkt/u/${t}`, 'List-Unsubscribe=One-Click'));
    expect((await consentRows(a)).at(-1)).toMatchObject({ action: 'OptOut', source: 'OneClick', subscription_type_id: null });
    expect((await state(a)).all).toBe('out');
    expect(await code(recordConsent(w.owner, { address: a, action: 'OptIn', source: 'Import', wording: 'csv' }))).toBe('CONFLICT');
    await route(preferencesPost)(post(`/p/mkt/pref/${t}`, form({ op: 'resubscribeAll' })));
    expect((await consentRows(a)).at(-1)).toMatchObject({ action: 'Resubscribe', source: 'PreferenceCentre', subscription_type_id: null });
    expect((await state(a)).all).toBe('in');

    await route(preferencesPost)(post(`/p/mkt/pref/${t}`, form({ op: 'save', [`t_${news}`]: 'on' })));
    expect((await consentRows(a)).at(-1)).toMatchObject({ action: 'OptOut', source: 'PreferenceCentre', subscription_type_id: events });
    expect((await state(a)).types[events]).toBe('out');
    expect(await code(recordConsent(w.owner, { address: a, subscriptionTypeId: events, action: 'OptIn', source: 'Import', wording: 'csv' }))).toBe('CONFLICT');
    expect((await state(a)).types[news]).toBe('in');
  });
});
