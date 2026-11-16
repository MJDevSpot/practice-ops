/** Package 3.4: custom events API (Ruling 4) and the shared web-event insert. */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { contactLinkToken } from '../src/marketing/identity';
import { saveScoreRule } from '../src/marketing/scoring';
import { handleEvents, ingestEvents, recordWebEvent } from '../src/marketing/web-events';
import { createApiKey } from '../src/platform/api-keys';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

let w: World;
let seq = 0;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const uniq = (p: string) => `${p}${++seq}-${Date.now().toString(36)}`;
const db = () => w.handle.db;
const NOW = new Date('2026-11-12T15:00:00Z');
const newId22 = () => randomBytes(16).toString('base64url').slice(0, 22);
const RAW_IP = '203.0.113.58';

const eventByKey = async (key: string) => (await rows<Row>(db(), sql`select * from "web_event" where "event_key" = ${key}`))[0];
const eventsLike = (pattern: string) => rows<Row>(db(), sql`select * from "web_event" where "event_key" like ${pattern} order by "event_key"`);
const signalOf = async (dedupe: string) => (await rows<Row>(db(), sql`select * from "automation_signal" where "dedupe_key" = ${dedupe}`))[0];
const scoreEventsOf = (sourceKey: string) => rows<Row>(db(), sql`select * from "score_event" where "source_key" = ${sourceKey}`);
const contact = async (email = `${uniq('c')}@example.com`) => (await create(w.owner, 'Contact', { LastName: uniq('Person'), Email: email })).Id as string;
const defaultModel = async () => (await rows<{ id: string }>(db(), sql`select "id" from "scoring_model" where "is_default" and not "is_deleted"`))[0]!.id;
const customRule = async (name: string, points = 5) =>
  saveScoreRule(w.owner, { modelId: await defaultModel(), name: uniq('rule'), dimension: 'Engagement', rule: { type: 'Custom', name }, points });

let ownerKey = '';
let marketer: Awaited<ReturnType<typeof addUser>>;
let emailId = '';
let versionId = '';

async function sendTo(contactId: string): Promise<string> {
  const [id] = await ledger.append(w.owner, 'Send', [{
    ContactId: contactId, ToAddress: `${uniq('to')}@example.com`, Origin: 'Broadcast', EmailId: emailId, EmailVersionId: versionId,
    Class: 'Marketing', Channel: 'Ses', Status: 'Sent', SentAt: NOW.toISOString(), DedupeKey: uniq('dk'),
  }]);
  return id!;
}

function post(secret: string | null, body: unknown, ip = RAW_IP): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-forwarded-for': ip };
  if (secret) headers.authorization = `Bearer ${secret}`;
  return new Request('https://ops.example.com/api/v1/events', { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
}
const call = async (secret: string | null, body: unknown) => {
  const res = await handleEvents(post(secret, body), { db: db(), now: NOW });
  return { status: res.status, json: (await res.json()) as { ok: boolean; data?: Row; error?: { code: string } } };
};

beforeAll(async () => {
  w = await world();
  ownerKey = (await createApiKey(w.owner, { name: uniq('Site') })).secret;
  marketer = await addUser(w, 'Marketa', 'Marketing');
  const [t] = await rows<{ id: string }>(db(), sql`select "id" from "subscription_type" where "name" = 'News and insights'`);
  emailId = (await create(w.owner, 'Email', { Name: 'Events news', Kind: 'Designed', Class: 'Marketing', SubscriptionTypeId: t!.id }, { system: true })).Id;
  versionId = (await create(w.owner, 'EmailVersion', { Name: 'v1', EmailId: emailId, VersionNumber: 1, Document: { blocks: [] }, Links: [] }, { system: true })).Id;
});

describe('recordWebEvent (shared insert)', () => {
  const base = (over: Row = {}): Row => ({
    Type: 'Custom', Name: 'demo', Url: 'https://www.example.com/x', Source: 'Api', EventKey: uniq('rk'),
    OccurredAt: NOW.toISOString(), ReceivedAt: NOW.toISOString(), ...over,
  });

  it('inserts once; a second insert with the same EventKey returns inserted:false', async () => {
    const e = base();
    expect(await recordWebEvent(w.owner, e)).toEqual({ inserted: true });
    expect(await recordWebEvent(w.owner, { ...e, Name: 'other' })).toEqual({ inserted: false });
    const row = await eventByKey(e.EventKey as string);
    expect(row?.name).toBe('demo');
  });

  it('caps strings and cleans URLs (no query except utm_*, no fragment)', async () => {
    const e = base({
      Name: 'n'.repeat(500), Url: `https://www.example.com/${'p'.repeat(5000)}?email=a%40b.com&utm_source=li#frag`,
      Referrer: 'https://www.example.com/from?token=secret', Properties: { blob: 'x'.repeat(5000) },
    });
    expect((await recordWebEvent(w.owner, e)).inserted).toBe(true);
    const row = (await eventByKey(e.EventKey as string))!;
    expect(String(row.name).length).toBeLessThanOrEqual(64);
    expect(String(row.url).length).toBeLessThanOrEqual(2048);
    expect(String(row.url)).not.toContain('email=');
    expect(String(row.url)).not.toContain('#');
    expect(String(row.path).length).toBeLessThanOrEqual(512);
    expect(String(row.referrer)).toBe('https://www.example.com/from');
    expect(JSON.stringify(row.properties ?? null).length).toBeLessThanOrEqual(2048);
  });

  it('refuses a field that is not on WebEvent (no raw IP column can be written)', async () => {
    expect(await code(recordWebEvent(w.owner, base({ Ip: RAW_IP })))).toBe('VALIDATION');
  });

  it('with a ContactId: emits event.received once and applies scoring with sourceKey = EventKey', async () => {
    const name = uniq('signup');
    await customRule(name, 7);
    const cid = await contact();
    const e = base({ Name: name, ContactId: cid, Url: 'https://www.example.com/pricing', Properties: { formId: 'frm_1', linkId: 'tlk_2' } });
    await recordWebEvent(w.owner, e);
    const s = (await signalOf(`ev:${e.EventKey as string}`))!;
    expect(s).toBeDefined();
    expect(s.kind).toBe('event.received');
    expect(s.subject_type).toBe('Contact');
    expect(s.subject_id).toBe(cid);
    expect(s.payload).toEqual({ type: 'Custom', name, path: '/pricing', formId: 'frm_1', linkId: 'tlk_2' });
    const se = await scoreEventsOf(e.EventKey as string);
    expect(se).toHaveLength(1);
    expect(se[0]!.points).toBe(7);
    expect(se[0]!.contact_id).toBe(cid);
    // replay: no second signal, no second score event
    expect((await recordWebEvent(w.owner, e)).inserted).toBe(false);
    expect(await scoreEventsOf(e.EventKey as string)).toHaveLength(1);
    expect((await rows(db(), sql`select 1 from "automation_signal" where "dedupe_key" = ${`ev:${e.EventKey as string}`}`)).length).toBe(1);
  });

  it('takes the contact from the Visitor when the event has none', async () => {
    const cid = await contact();
    const vid = newId22();
    await ledger.upsert(w.owner, 'Visitor', [{ VisitorId: vid, ContactId: cid, FirstSeenAt: NOW.toISOString() }], ['VisitorId']);
    const e = base({ VisitorId: vid });
    await recordWebEvent(w.owner, e);
    expect((await eventByKey(e.EventKey as string))!.contact_id).toBe(cid);
    expect((await signalOf(`ev:${e.EventKey as string}`))?.subject_id).toBe(cid);
  });

  it('bots: the event is stored but no signal and no scoring', async () => {
    const name = uniq('botty');
    await customRule(name, 3);
    const cid = await contact();
    const e = base({ Name: name, ContactId: cid, IsBot: true });
    expect((await recordWebEvent(w.owner, e)).inserted).toBe(true);
    expect(await signalOf(`ev:${e.EventKey as string}`)).toBeUndefined();
    expect(await scoreEventsOf(e.EventKey as string)).toHaveLength(0);
  });

  it('anonymous event with no known contact emits nothing', async () => {
    const e = base({ VisitorId: newId22() });
    await recordWebEvent(w.owner, e);
    expect(await signalOf(`ev:${e.EventKey as string}`)).toBeUndefined();
  });
});

describe('ingestEvents (Ruling 4)', () => {
  it('a key owner without marketing.sendEvents is denied', async () => {
    const sales = await addUser(w, 'Salvo', 'Sales');
    expect(await code(ingestEvents(sales.ctx, { events: [{ eventKey: 'a', name: 'x', visitorId: newId22() }] }, NOW))).toBe('PERMISSION_DENIED');
    const key = (await createApiKey(w.owner, { name: uniq('SalesKey'), userId: sales.user.Id as string })).secret;
    const r = await call(key, { events: [{ eventKey: uniq('e'), name: 'x', visitorId: newId22() }] });
    expect(r.status).toBe(403);
    expect(r.json.error?.code).toBe('PERMISSION_DENIED');
  });

  it('the Marketing preset holds marketing.sendEvents', async () => {
    const r = await ingestEvents(marketer.ctx, { events: [{ eventKey: uniq('m'), name: 'hello', visitorId: newId22() }] }, NOW);
    expect(r.accepted).toBe(1);
  });

  it('101 events are refused whole and nothing is stored', async () => {
    const tag = uniq('big');
    const events = Array.from({ length: 101 }, (_, i) => ({ eventKey: `${tag}-${i}`, name: 'x', visitorId: newId22() }));
    expect(await code(ingestEvents(w.owner, { events }, NOW))).toBe('VALIDATION');
    expect(await eventsLike(`%${tag}%`)).toHaveLength(0);
    const ok = await ingestEvents(w.owner, { events: events.slice(0, 100) }, NOW);
    expect(ok.accepted).toBe(100);
  });

  it('a body that is not {events: [...]} is refused', async () => {
    expect(await code(ingestEvents(w.owner, null, NOW))).toBe('VALIDATION');
    expect(await code(ingestEvents(w.owner, { events: 'no' }, NOW))).toBe('VALIDATION');
  });

  it('per-event errors are reported without failing the batch', async () => {
    const tag = uniq('mix');
    const cid = await contact();
    const r = await ingestEvents(w.owner, { events: [
      { eventKey: `${tag}-ok`, name: 'fine', visitorId: newId22() },
      { name: 'no key', visitorId: newId22() },
      { eventKey: `${tag}-cid`, name: 'by id', contactId: cid },
      { eventKey: `${tag}-big`, name: 'big', visitorId: newId22(), properties: { blob: 'x'.repeat(2100) } },
      { eventKey: `${tag}-anon`, name: 'nobody' },
      { eventKey: `${tag}-type`, type: 'Nonsense', name: 'bad', visitorId: newId22() },
      'not an object',
    ] }, NOW);
    expect(r.accepted).toBe(1);
    expect(r.errors.map((e) => e.index)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const e of r.errors) expect(e.message.length).toBeGreaterThan(0);
    const stored = await eventsLike(`%${tag}%`);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.source).toBe('Api');
  });

  it('a contactId field is refused, in any casing, even next to an email', async () => {
    const email = `${uniq('cid')}@example.com`;
    const cid = await contact(email);
    const r = await ingestEvents(w.owner, { events: [
      { eventKey: uniq('c1'), name: 'x', email, contactId: cid },
      { eventKey: uniq('c2'), name: 'x', email, ContactId: cid },
      { eventKey: uniq('c3'), name: 'x', email, contact_id: cid },
    ] }, NOW);
    expect(r.accepted).toBe(0);
    expect(r.errors.map((e) => e.index)).toEqual([0, 1, 2]);
  });

  it('an email names an existing contact: the event carries it and emits event.received', async () => {
    const email = `${uniq('known')}@Example.com`;
    const cid = await contact(email);
    const key = uniq('known');
    const r = await ingestEvents(w.owner, { events: [{ eventKey: key, name: 'webinar', email: email.toUpperCase(), url: 'https://www.example.com/w?x=1' }] }, NOW);
    expect(r).toMatchObject({ accepted: 1, unmatched: 0, errors: [] });
    const row = (await eventsLike(`%:${key}`))[0]!;
    expect(row.contact_id).toBe(cid);
    expect(row.url).toBe('https://www.example.com/w');
    expect((await signalOf(`ev:${row.event_key as string}`))?.subject_id).toBe(cid);
  });

  it('an unknown email is unmatched and no contact is created', async () => {
    const email = `${uniq('ghost')}@example.com`;
    const before = (await rows<{ n: number }>(db(), sql`select count(*)::int as "n" from "contact"`))[0]!.n;
    const r = await ingestEvents(w.owner, { events: [{ eventKey: uniq('g'), name: 'x', email }] }, NOW);
    expect(r).toMatchObject({ accepted: 0, unmatched: 1, errors: [] });
    expect((await rows(db(), sql`select 1 from "contact" where lower("email") = ${email}`)).length).toBe(0);
    expect((await rows<{ n: number }>(db(), sql`select count(*)::int as "n" from "contact"`))[0]!.n).toBe(before);
  });

  it('an identify token names the send\'s contact; a tampered token is unmatched', async () => {
    const cid = await contact();
    const token = contactLinkToken(await sendTo(cid));
    const key = uniq('tok');
    const r = await ingestEvents(w.owner, { events: [
      { eventKey: key, name: 'x', token },
      { eventKey: uniq('bad'), name: 'x', token: `${token.slice(0, -2)}zz` },
    ] }, NOW);
    expect(r).toMatchObject({ accepted: 1, unmatched: 1, errors: [] });
    expect((await eventsLike(`%:${key}`))[0]!.contact_id).toBe(cid);
  });

  it('an email with a visitorId binds the visitor to the contact (IdentifiedBy Api)', async () => {
    const email = `${uniq('bind')}@example.com`;
    const cid = await contact(email);
    const vid = newId22();
    await ingestEvents(w.owner, { events: [{ eventKey: uniq('b'), name: 'x', email, visitorId: vid }] }, NOW);
    const [v] = await rows<Row>(db(), sql`select * from "visitor" where "visitor_id" = ${vid}`);
    expect(v?.contact_id).toBe(cid);
    expect(v?.identified_by).toBe('Api');
  });

  it('a replayed batch changes nothing', async () => {
    const name = uniq('replay');
    await customRule(name, 4);
    const email = `${uniq('rp')}@example.com`;
    await contact(email);
    const tag = uniq('rp');
    const body = { events: [
      { eventKey: `${tag}-1`, name, email },
      { eventKey: `${tag}-2`, name, visitorId: newId22() },
      { eventKey: `${tag}-2`, name, visitorId: newId22() },
    ] };
    const first = await ingestEvents(w.owner, body, NOW);
    expect(first).toMatchObject({ accepted: 2, duplicate: 1 });
    const snap = async () => ({
      ev: (await eventsLike(`%${tag}%`)).length,
      sig: (await rows(db(), sql`select 1 from "automation_signal" where "dedupe_key" like ${`ev:%${tag}%`}`)).length,
      sc: (await rows(db(), sql`select 1 from "score_event" where "source_key" like ${`%${tag}%`}`)).length,
    });
    const s1 = await snap();
    expect(s1).toEqual({ ev: 2, sig: 1, sc: 1 });
    const again = await ingestEvents(w.owner, body, NOW);
    expect(again).toMatchObject({ accepted: 0, duplicate: 3, unmatched: 0, errors: [] });
    expect(await snap()).toEqual(s1);
  });

  it('events from different key owners with the same eventKey do not collide', async () => {
    const k = uniq('shared');
    expect((await ingestEvents(w.owner, { events: [{ eventKey: k, name: 'x', visitorId: newId22() }] }, NOW)).accepted).toBe(1);
    expect((await ingestEvents(marketer.ctx, { events: [{ eventKey: k, name: 'x', visitorId: newId22() }] }, NOW)).accepted).toBe(1);
  });
});

describe('POST /api/v1/events', () => {
  it('needs a valid API key', async () => {
    expect((await call(null, { events: [] })).status).toBe(401);
    expect((await call('fo_AAAAAAAA_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', { events: [] })).status).toBe(401);
  });

  it('returns the counts in the envelope', async () => {
    const r = await call(ownerKey, { events: [{ eventKey: uniq('r'), name: 'x', visitorId: newId22() }] });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, data: { accepted: 1, duplicate: 0, unmatched: 0, errors: [] } });
  });

  it('refuses a body that is not JSON', async () => {
    const r = await call(ownerKey, 'not json');
    expect(r.status).toBe(400);
    expect(r.json.error?.code).toBe('VALIDATION');
  });

  it('rate limits per key at 600 events a minute; another key is unaffected', async () => {
    const a = (await createApiKey(w.owner, { name: uniq('RateA') })).secret;
    const b = (await createApiKey(w.owner, { name: uniq('RateB') })).secret;
    const batch = (tag: string) => ({ events: Array.from({ length: 100 }, (_, i) => ({ eventKey: `${tag}-${i}`, name: 'r', visitorId: 'AAAAAAAAAAAAAAAAAAAAAA' })) });
    for (let i = 0; i < 6; i++) expect((await call(a, batch(uniq('ra')))).status).toBe(200);
    const tag = uniq('over');
    const over = await call(a, batch(tag));
    expect(over.status).toBe(429);
    expect(over.json.error?.code).toBe('RATE_LIMITED');
    expect(await eventsLike(`%${tag}%`)).toHaveLength(0);
    expect((await call(b, batch(uniq('rb')))).status).toBe(200);
  });

  it('stores no raw IP anywhere it writes', async () => {
    await call(ownerKey, { events: [{ eventKey: uniq('ip'), name: 'x', visitorId: newId22() }] });
    for (const t of ['web_event', 'visitor', 'rate_limit', 'automation_signal']) {
      const hits = await rows(db(), sql`select 1 from ${sql.raw(`"${t}"`)} x where x::text like ${`%${RAW_IP}%`}`);
      expect(hits, t).toHaveLength(0);
    }
  });
});
