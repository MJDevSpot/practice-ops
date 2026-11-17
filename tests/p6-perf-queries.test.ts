/**
 * Package 6.LF1: query fixes found by the load test (docs/build/reports/load-test.md, P1, P2, P3, P8). Each fix is checked
 * two ways on a seeded set: the service returns exactly what the pre-fix query returned (written here as an oracle,
 * including `not`, visitor-stitched events and minCount boundaries), and the SQL it runs has the index-friendly shape.
 */
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeAll, describe, expect, it } from 'vitest';
import { mergeRecords } from '../src/crm/data';
import { timeline } from '../src/crm/timeline';
import { rows, type Db, type Row } from '../src/db/client';
import { sql0160P62IndexSendAddress } from '../src/db/migrations/0160_p6_2_index_send_address';
import { recordEvent } from '../src/marketing/events';
import { webActivity } from '../src/marketing/identity';
import { compileSegment } from '../src/marketing/segments';
import type { SegmentRule } from '../src/marketing/types';
import { countRows, findBatch, PERSON_HANDLERS } from '../src/ops/person-data';
import type { PersonKeys } from '../src/ops/p6-types';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { world, type World } from './helpers';

const D = 86_400_000;
const dialect = new PgDialect();
const text = (q: SQL) => dialect.sqlToQuery(q).sql;

let w: World;
let o: Ctx;
let n = 0;
const tag = () => `q${++n}x${Math.random().toString(36).slice(2, 7)}`;
const ago = (days: number) => new Date(o.now.getTime() - days * D).toISOString();
const sorted = (xs: string[]) => [...xs].sort();

beforeAll(async () => {
  w = await world();
  o = w.owner;
}, 60_000);

/** A ctx whose db records every statement it executes (text and the SQL object). */
function recording(ctx: Ctx): { ctx: Ctx; seen: SQL[] } {
  const seen: SQL[] = [];
  const db = new Proxy(ctx.db as object, {
    get(t, k) {
      if (k === 'execute') return (q: SQL) => { seen.push(q); return (t as Db).execute(q); };
      const v = Reflect.get(t, k, t) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  }) as Db;
  return { ctx: { ...ctx, db }, seen };
}

const contact = async (title: string, extra: Row = {}) => (await create(o, 'Contact', { LastName: `C ${tag()}`, Email: `${tag()}@example.test`, Title: title, ...extra })).Id as string;
async function visitor(contactId: string | null): Promise<string> {
  const vid = `v${tag()}`.padEnd(22, '0').slice(0, 22);
  await ledger.append(o, 'Visitor', [{ VisitorId: vid, ContactId: contactId, FirstSeenAt: ago(60) }]);
  return vid;
}
async function event(input: { contactId?: string | null; visitorId?: string | null; type?: string; path?: string; bot?: boolean; days?: number; session?: string | null }) {
  const type = input.type ?? 'PageView';
  const path = input.path ?? '/pricing';
  const when = ago(input.days ?? 1);
  return (await ledger.append(o, 'WebEvent', [{
    VisitorId: input.visitorId ?? null, ContactId: input.contactId ?? null, SessionId: input.session ?? null, Type: type, Name: type,
    Url: `https://www.example.com${path}`, Path: path, Properties: null, IsBot: input.bot ?? false, Source: 'Script', EventKey: `k:${tag()}`,
    OccurredAt: when, ReceivedAt: when,
  }]))[0]!;
}

// ── P1: web rule as one set-based semi-join ────────────────────────────────────────────────────────────────────────

/** The pre-fix web rule: a correlated count per contact. */
function oldWeb(title: string, r: NonNullable<SegmentRule['web']>, negate: boolean): SQL {
  const since = new Date(o.now.getTime() - r.days * D).toISOString();
  const path = r.match.pathPrefix ? sql` and e."path" like ${`${r.match.pathPrefix}%`}` : sql``;
  const cond = sql`coalesce((select count(*) from "web_event" e where (e."contact_id" = c."id" or e."visitor_id" in
      (select v."visitor_id" from "visitor" v where v."contact_id" = c."id")) and not coalesce(e."is_bot", false) and e."type" = ${r.match.type}
      and e."occurred_at" >= ${since}::timestamptz and e."occurred_at" <= ${o.now.toISOString()}::timestamptz${path}) >= ${r.minCount}::int, false)`;
  return sql`select c."id" from "contact" c where not c."is_deleted" and c."title" = ${title} and ${negate ? sql`not ${cond}` : cond}`;
}

describe('P1 web segment rule', () => {
  let title: string;
  const c: Record<string, string> = {};

  beforeAll(async () => {
    title = `web ${tag()}`;
    for (const k of ['own2', 'mixed', 'both', 'giver', 'taker', 'noise', 'none', 'twoVis', 'deleted']) c[k] = await contact(title);
    // own2: two events by its own ContactId.
    await event({ contactId: c.own2 }); await event({ contactId: c.own2, days: 3 });
    // mixed: one own, one through its identified visitor.
    const vm = await visitor(c.mixed!);
    await event({ contactId: c.mixed }); await event({ visitorId: vm });
    // both: one event carrying both its ContactId and its visitor counts once.
    const vb = await visitor(c.both!);
    await event({ contactId: c.both, visitorId: vb });
    // giver/taker: an event with giver's ContactId on taker's visitor counts for each; taker has one more of its own.
    const vt = await visitor(c.taker!);
    await event({ contactId: c.giver, visitorId: vt }); await event({ visitorId: vt, days: 2 });
    // noise: one good event; a bot, one outside 30 days, one on another path, one of another type.
    await event({ contactId: c.noise }); await event({ contactId: c.noise, bot: true }); await event({ contactId: c.noise, days: 45 });
    await event({ contactId: c.noise, path: '/blog' }); await event({ contactId: c.noise, type: 'FormSubmit' });
    // twoVis: one event on each of two visitors.
    await event({ visitorId: await visitor(c.twoVis!) }); await event({ visitorId: await visitor(c.twoVis!) });
    // An anonymous visitor's events count for nobody; a deleted contact never matches.
    const anon = await visitor(null);
    await event({ visitorId: anon }); await event({ visitorId: anon });
    await event({ contactId: c.deleted }); await event({ contactId: c.deleted });
    await o.db.execute(sql`update "contact" set "is_deleted" = true where "id" = ${c.deleted}`);
  });

  const rule = (minCount: number, days = 30, pathPrefix: string | undefined = '/pricing') =>
    ({ match: { type: 'PageView', ...(pathPrefix ? { pathPrefix } : {}) }, minCount, days }) as NonNullable<SegmentRule['web']>;
  const now = async (r: SegmentRule) => sorted((await rows<{ id: string }>(o.db, compileSegment(o, { all: [{ field: 'Title', op: 'eq', value: title }, r] }))).map((x) => x.id));
  const before = async (r: NonNullable<SegmentRule['web']>, negate = false) => sorted((await rows<{ id: string }>(o.db, oldWeb(title, r, negate))).map((x) => x.id));

  it('matches the pre-fix rule at every minCount boundary, with and without not', async () => {
    for (const min of [1, 2, 3]) {
      for (const [days, prefix] of [[30, '/pricing'], [60, '/pricing'], [30, undefined]] as const) {
        const r = rule(min, days, prefix);
        expect(await now({ web: r }), `min ${min} days ${days} ${prefix}`).toEqual(await before(r));
        expect(await now({ not: { web: r } }), `not min ${min} days ${days} ${prefix}`).toEqual(await before(r, true));
      }
    }
  });

  it('counts stitched events once per contact', async () => {
    expect(await now({ web: rule(2) })).toEqual(sorted([c.own2!, c.mixed!, c.taker!, c.twoVis!]));
    expect(await now({ web: rule(1) })).toEqual(sorted([c.own2!, c.mixed!, c.both!, c.giver!, c.taker!, c.noise!, c.twoVis!]));
    expect(await now({ not: { web: rule(1) } })).toEqual([c.none!]);
    expect(await now({ any: [{ web: rule(3) }, { not: { web: rule(2) } }] })).toEqual(sorted([c.both!, c.giver!, c.noise!, c.none!]));
  });

  it('compiles to one uncorrelated grouped subquery', () => {
    const q = text(compileSegment(o, { web: rule(2) }));
    expect(q).not.toMatch(/"contact"\."id"/);
    expect(q).toMatch(/group by [^)]*having count\(\*\) >=/i);
    expect(q).toMatch(/union/i);
  });
});

// ── P2: engagement rule from message_event.contact_id ──────────────────────────────────────────────────────────────

function oldEngagement(title: string, e: NonNullable<SegmentRule['engagement']>, negate: boolean): SQL {
  const since = ago(e.days);
  const email = e.emailId ? sql` and s."email_id" = ${e.emailId}` : sql``;
  const types = e.kind === 'none' ? ['Opened', 'Clicked'] : [e.kind === 'opened' ? 'Opened' : 'Clicked'];
  const human = sql`select s."contact_id" from "message_event" m join "send" s on s."id" = m."send_id"
    where m."type" in (${sql.join(types.map((t) => sql`${t}`), sql`, `)}) and not coalesce(m."is_bot", false) and not coalesce(m."is_machine_open", false)
    and m."occurred_at" >= ${since}::timestamptz and m."occurred_at" <= ${o.now.toISOString()}::timestamptz and s."contact_id" is not null${email}`;
  const cond = e.kind === 'none' ? sql`c."id" not in (${human})` : sql`c."id" in (${human})`;
  return sql`select c."id" from "contact" c where not c."is_deleted" and c."title" = ${title} and ${negate ? sql`not (${cond})` : cond}`;
}

describe('P2 engagement segment rule', () => {
  let title: string;

  beforeAll(async () => {
    title = `eng ${tag()}`;
    const [a, b, cc, d, e] = await Promise.all([1, 2, 3, 4, 5].map(() => contact(title)));
    const send = (con: string, days: number, emailId: string) => ({
      ContactId: con, ToAddress: 'p@x.test', Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent', SentAt: ago(days),
      EmailId: emailId, DedupeKey: `${tag()}-${con}`,
    });
    const [sa, sb, sc, sd, sd2] = await ledger.append(o, 'Send', [send(a!, 3, 'eml_one'), send(b!, 40, 'eml_one'), send(cc!, 2, 'eml_two'),
      send(d!, 5, 'eml_two'), send(d!, 6, 'eml_one')]);
    // As events.ts writes them: the event's ContactId is the Send's.
    const ev = (sendId: string, con: string, type: string, days: number, extra: Row = {}) => ({
      SendId: sendId, ContactId: con, Type: type, Source: 'Own', ProviderEventId: `${tag()}-${type}`, OccurredAt: ago(days), ...extra,
    });
    await ledger.append(o, 'MessageEvent', [
      ev(sa!, a!, 'Opened', 2), ev(sa!, a!, 'Clicked', 2),
      ev(sb!, b!, 'Opened', 39),
      ev(sc!, cc!, 'Opened', 1, { IsMachineOpen: true }), ev(sc!, cc!, 'Clicked', 1, { IsBot: true }),
      ev(sd!, d!, 'Opened', 4), ev(sd2!, d!, 'Clicked', 5), ev(sd!, d!, 'Delivered', 4),
    ]);
    void e;
  });

  const now = async (r: SegmentRule) => sorted((await rows<{ id: string }>(o.db, compileSegment(o, { all: [{ field: 'Title', op: 'eq', value: title }, r] }))).map((x) => x.id));
  const before = async (e: NonNullable<SegmentRule['engagement']>, negate = false) => sorted((await rows<{ id: string }>(o.db, oldEngagement(title, e, negate))).map((x) => x.id));

  it('matches the pre-fix rule for every kind, window and email, with and without not', async () => {
    for (const kind of ['opened', 'clicked', 'none'] as const) {
      for (const days of [1, 3, 30, 60]) {
        for (const emailId of [undefined, 'eml_one', 'eml_two']) {
          const e = { kind, days, ...(emailId ? { emailId } : {}) };
          const label = JSON.stringify(e);
          const want = await before(e);
          expect(await now({ engagement: e }), label).toEqual(want);
          expect(await now({ not: { engagement: e } }), `not ${label}`).toEqual(await before(e, true));
        }
      }
    }
    expect((await before({ kind: 'opened', days: 30 })).length).toBe(2);
  });

  it('reads only message_event when no email is named', () => {
    for (const kind of ['opened', 'clicked', 'none'] as const) expect(text(compileSegment(o, { engagement: { kind, days: 30 } }))).not.toMatch(/"send"/);
  });

  const KINDS = ['opened', 'clicked', 'none'] as const;
  const fail = (p: Promise<unknown>) => p.then(() => 'OK', (e: unknown) => (e as { code?: string }).code ?? 'ERR');
  const emailSend = (con: string, extra: Row = {}) => ({
    ContactId: con, ToAddress: 'p@x.test', Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent', SentAt: ago(3),
    EmailId: 'eml_one', DedupeKey: tag(), ...extra,
  });
  const compare = async (t: string) => {
    for (const kind of KINDS) {
      for (const emailId of [undefined, 'eml_one']) {
        const e = { kind, days: 30, ...(emailId ? { emailId } : {}) };
        const run = async (r: SegmentRule) => sorted((await rows<{ id: string }>(o.db, compileSegment(o, { all: [{ field: 'Title', op: 'eq', value: t }, r] }))).map((x) => x.id));
        const old = async (neg: boolean) => sorted((await rows<{ id: string }>(o.db, oldEngagement(t, e, neg))).map((x) => x.id));
        expect(await run({ engagement: e }), JSON.stringify(e)).toEqual(await old(false));
        expect(await run({ not: { engagement: e } }), `not ${JSON.stringify(e)}`).toEqual(await old(true));
      }
    }
  };

  it('a Send without a contact cannot exist, so no event has a null-contact Send', async () => {
    expect(await fail(ledger.append(o, 'Send', [emailSend(await contact(`x ${tag()}`), { ContactId: null })]))).not.toBe('OK');
    expect(await fail(o.db.execute(sql`insert into "send" ("id", "created_date", "contact_id", "to_address", "origin", "class", "channel", "status", "dedupe_key")
      values (${`snd_${tag()}`}, now(), null, 'p@x.test', 'Broadcast', 'Marketing', 'Ses', 'Sent', ${tag()})`))).not.toBe('OK');
  });

  it("the only writer copies the Send's contact onto every event, and an event's contact never changes", async () => {
    const con = await contact(`w ${tag()}`);
    const [sid] = await ledger.append(o, 'Send', [emailSend(con)]);
    for (const [type, extra] of [['Opened', {}], ['Clicked', { LinkIndex: 0 }], ['Bounced', { BounceType: 'Hard' }], ['Delivered', {}]] as const) {
      await recordEvent(o.db, { SendId: sid!, Type: type, Source: 'Ses', ProviderEventId: `w-${tag()}`, OccurredAt: ago(1), ...extra }, { now: o.now });
    }
    const evs = await rows<{ contact_id: string | null; type: string }>(o.db, sql`select "contact_id", "type" from "message_event" where "send_id" = ${sid}`);
    expect(evs.length).toBeGreaterThanOrEqual(3);
    for (const e of evs) expect(e.contact_id, e.type).toBe(con);
    // Append-only: a later null (or another contact) is refused, so an event with a null contact on a Send with one cannot arise.
    expect(await fail(o.db.execute(sql`update "message_event" set "contact_id" = null where "send_id" = ${sid}`))).not.toBe('OK');
    expect((await rows(o.db, sql`select 1 from "message_event" where "contact_id" is null`)).length).toBe(0);
  });

  it('a Bounced event matches nobody, before and after', async () => {
    const t = `bnc ${tag()}`;
    const con = await contact(t);
    const [sid] = await ledger.append(o, 'Send', [emailSend(con)]);
    await ledger.append(o, 'MessageEvent', [{ SendId: sid, ContactId: con, Type: 'Bounced', BounceType: 'Hard', Source: 'Ses', ProviderEventId: tag(), OccurredAt: ago(1) }]);
    await compare(t);
    const ids = async (kind: (typeof KINDS)[number]) => (await rows<{ id: string }>(o.db, compileSegment(o, { all: [{ field: 'Title', op: 'eq', value: t }, { engagement: { kind, days: 30 } }] }))).map((x) => x.id);
    expect(await ids('opened')).toEqual([]);
    expect(await ids('none')).toEqual([con]);
  });

  it("after a contact merge the victim's events are not credited to the survivor and the victim is excluded, as before", async () => {
    const t = `mrg ${tag()}`;
    const survivor = await contact(t);
    const victim = await contact(t);
    const [sv] = await ledger.append(o, 'Send', [emailSend(victim)]);
    await ledger.append(o, 'MessageEvent', [
      { SendId: sv, ContactId: victim, Type: 'Opened', Source: 'Ses', ProviderEventId: tag(), OccurredAt: ago(1) },
      { SendId: sv, ContactId: victim, Type: 'Clicked', Source: 'Ses', ProviderEventId: tag(), OccurredAt: ago(1) },
    ]);
    await mergeRecords(o, { object: 'Contact', survivor, victim });
    await compare(t);
    const ids = async (kind: (typeof KINDS)[number]) => (await rows<{ id: string }>(o.db, compileSegment(o, { all: [{ field: 'Title', op: 'eq', value: t }, { engagement: { kind, days: 30 } }] }))).map((x) => x.id);
    expect(await ids('opened')).toEqual([]);
    expect(await ids('clicked')).toEqual([]);
    expect(await ids('none')).toEqual([survivor]);
  });
});

// ── P3: contact-or-visitor lookups as = any(array(...)) ───────────────────────────────────────────────────────────

const ANY_VISITOR = /"visitor_id" = any\(array\(select/i;
const IN_VISITOR = /"visitor_id" in \(select/i;

describe('P3 contact-or-visitor lookups', () => {
  let acc: string;
  let c1: string;
  let c2: string;
  let other: string;

  beforeAll(async () => {
    const title = `vis ${tag()}`;
    acc = (await create(o, 'Account', { Name: `Acme ${tag()}` })).Id as string;
    c1 = await contact(title, { AccountId: acc });
    c2 = await contact(title, { AccountId: acc });
    other = await contact(title);
    const v1 = await visitor(c1);
    const v1b = await visitor(c1);
    const v2 = await visitor(c2);
    const vo = await visitor(other);
    const s = () => `s${tag()}`.padEnd(22, '0').slice(0, 22);
    const [sa, sb, sc, sd] = [s(), s(), s(), s()];
    await event({ contactId: c1, session: sa, path: '/a', days: 1 });
    await event({ visitorId: v1, session: sa, path: '/b', days: 1 });
    await event({ contactId: c1, visitorId: v1b, session: sb, path: '/c', days: 2 });
    await event({ visitorId: v1b, session: sb, path: '/d', days: 2, bot: true });
    await event({ visitorId: v2, session: sc, path: '/e', days: 3 });
    await event({ contactId: other, visitorId: v2, session: sc, path: '/f', days: 3 });
    await event({ visitorId: vo, session: sd, path: '/g', days: 4 });
    await event({ visitorId: v1, type: 'FormSubmit', path: '/h', days: 5 });
    await event({ visitorId: v1, session: null, path: '/i', days: 5 });
    for (const [vid, sess] of [[v1, sa], [v1b, sb], [v2, sc], [vo, sd]] as const) {
      await ledger.append(o, 'WebSession', [{ SessionId: sess, VisitorId: vid, StartedAt: ago(5), LastAt: ago(1) }]);
    }
    const form = `frm_${tag()}`;
    const sub = (con: string | null, vid: string | null) => ({ FormId: form, ContactId: con, VisitorId: vid, Channel: 'Hosted', Status: 'Accepted',
      SubmittedAt: ago(2), DedupeKey: tag() });
    await ledger.append(o, 'FormSubmission', [sub(c1, null), sub(null, v1), sub(null, v2), sub(other, null), sub(null, vo)]);
  });

  it('web activity returns the pre-fix events and uses = any(array(...))', async () => {
    for (const id of [c1, c2, other]) {
      const want = await rows<{ id: string }>(o.db, sql`select e."id" from "web_event" e where (e."contact_id" = ${id} or e."visitor_id" in
        (select "visitor_id" from "visitor" where "contact_id" = ${id})) and not coalesce(e."is_bot", false) order by e."occurred_at" desc, e."id" collate "C" desc`);
      const r = recording(o);
      expect((await webActivity(r.ctx, id, { limit: 200 })).map((x) => x.Id)).toEqual(want.map((x) => x.id));
      const q = r.seen.map(text).find((t) => t.includes('"web_event" e where'))!;
      expect(q).toMatch(ANY_VISITOR);
      expect(q).not.toMatch(IN_VISITOR);
    }
  });

  it('the web-sessions timeline source returns the pre-fix sessions and uses = any(array(...))', async () => {
    for (const [type, id, members] of [['Account', acc, [c1, c2]], ['Contact', c1, [c1]], ['Contact', other, [other]]] as const) {
      const ids = sql.join(members.map((m) => sql`${m}`), sql`, `);
      const want = await rows<{ s: string; n: number }>(o.db, sql`select e."session_id" as s, count(*)::int as n from "web_event" e
        where e."type" = 'PageView' and e."session_id" is not null and not coalesce(e."is_bot", false)
          and (e."contact_id" in (${ids}) or e."visitor_id" in (select "visitor_id" from "visitor" where "contact_id" in (${ids})))
        group by e."session_id"`);
      const r = recording(o);
      const got = (await timeline(r.ctx, { type, id })).items.filter((i) => i.kind === 'web-session');
      expect(got.map((i) => [i.id, (i.record as Row).PageViews]).sort(), `${type} ${id}`).toEqual(want.map((x) => [x.s, x.n]).sort());
      const q = r.seen.map(text).find((t) => t.includes('as "SessionId"'))!;
      expect(q).toMatch(ANY_VISITOR);
      expect(q).not.toMatch(IN_VISITOR);
    }
  });

  it('erase handlers find, count and batch the pre-fix rows and use = any(array(...))', async () => {
    const old: Record<string, (p: PersonKeys) => SQL> = {
      WebEvent: (p) => sql`select "id" from "web_event" where "contact_id" = ${p.contactId} or "visitor_id" in (select "visitor_id" from "visitor" where "contact_id" = ${p.contactId})`,
      WebSession: (p) => sql`select "id" from "web_session" where "visitor_id" in (select "visitor_id" from "visitor" where "contact_id" = ${p.contactId})`,
      FormSubmission: (p) => sql`select "id" from "form_submission" where "contact_id" = ${p.contactId} or "visitor_id" in (select "visitor_id" from "visitor" where "contact_id" = ${p.contactId})
        or ("external_id" is not null and false)`,
    };
    for (const id of [c1, c2, other]) {
      const p: PersonKeys = { contactId: id, emails: [], phones: [], names: [] };
      for (const [object, q] of Object.entries(old)) {
        const h = PERSON_HANDLERS.find((x) => x.object === object)!;
        const want = sorted((await rows<{ id: string }>(o.db, q(p))).map((x) => x.id));
        expect(want.length, `${object} ${id}`).toBeGreaterThan(0);
        const r = recording(o);
        expect(sorted(await h.find(r.ctx, p)), `${object} find`).toEqual(want);
        expect(await countRows(h, r.ctx, p), `${object} count`).toBe(want.length);
        expect(sorted(await findBatch(h, r.ctx, p, 500)), `${object} batch`).toEqual(want);
        for (const t of r.seen.map(text).filter((s) => s.includes('"visitor"'))) {
          expect(t).toMatch(ANY_VISITOR);
          expect(t).not.toMatch(IN_VISITOR);
        }
      }
    }
  });
});

// ── P8: Send handler find with = any(array(...)) and an index on lower(to_address) ───────────────────────────────

describe('P8 erase find for Send', () => {
  let me: string;
  let p: PersonKeys;
  const ERASED = '@erased.invalid';

  beforeAll(async () => {
    const title = `snd ${tag()}`;
    me = await contact(title);
    const someone = await contact(title);
    const email = `Mixed.${tag()}@Example.test`;
    const phone = '+15125550147';
    p = { contactId: me, emails: [email.toLowerCase(), `alt.${tag()}@example.test`], phones: [phone], names: ['Pat Person'] };
    const base = { Origin: 'Operational', Class: 'Operational', Status: 'Sent', SentAt: ago(1) };
    await ledger.append(o, 'Send', [
      { ...base, ContactId: me, ToAddress: 'own@example.test', Channel: 'Ses', DedupeKey: tag() },
      { ...base, ContactId: someone, ToAddress: email, Channel: 'Ses', DedupeKey: tag() },
      { ...base, ContactId: someone, ToAddress: email.toUpperCase(), Channel: 'Ses', DedupeKey: tag() },
      { ...base, ContactId: someone, Medium: 'Text', ToPhone: phone, Channel: 'Twilio', TextBody: 'Hi there', DedupeKey: tag() },
      { ...base, ContactId: someone, Medium: 'Text', ToPhone: '+15125550999', Channel: 'Twilio', DedupeKey: tag() },
      { ...base, ContactId: someone, ToAddress: 'stranger@example.test', Channel: 'Ses', DedupeKey: tag() },
      { ...base, ContactId: me, ToAddress: `erased-x${ERASED}`, Channel: 'Ses', DedupeKey: tag() },
    ]);
  });

  /** The pre-fix where clause. */
  const oldWhere = (k: PersonKeys) => {
    const inn = (expr: SQL, xs: string[]) => (xs.length ? sql`${expr} in (${sql.join(xs.map((x) => sql`${x}`), sql`, `)})` : sql`false`);
    const holds = sql`(("to_address" is not null and "to_address" not like ${'%' + ERASED}) or ("to_phone" is not null and "to_phone" not like 'erased:%')
      or "text_body" is not null or "block_detail" is not null)`;
    return sql`select "id" from "send" where ("contact_id" = ${k.contactId} or ${inn(sql`lower("to_address")`, k.emails.map((x) => x.toLowerCase()))}
      or ${inn(sql`"to_phone"`, k.phones)}) and ${holds}`;
  };

  it('finds and counts the pre-fix rows, with and without emails and phones', async () => {
    const h = PERSON_HANDLERS.find((x) => x.object === 'Send')!;
    for (const k of [p, { ...p, emails: [] }, { ...p, phones: [] }, { ...p, emails: [], phones: [] }, { ...p, emails: p.emails.map((e) => e.toUpperCase()) }]) {
      const want = sorted((await rows<{ id: string }>(o.db, oldWhere(k))).map((x) => x.id));
      const r = recording(o);
      expect(sorted(await h.find(r.ctx, k)), JSON.stringify({ e: k.emails.length, p: k.phones.length })).toEqual(want);
      expect(await countRows(h, r.ctx, k)).toBe(want.length);
      const q = r.seen.map(text).filter((t) => t.includes('from "send"')).join('\n');
      if (k.emails.length) expect(q).toMatch(/lower\("to_address"\) = any\(array\(select/i);
      if (k.phones.length) expect(q).toMatch(/"to_phone" = any\(array\(select/i);
      expect(q).not.toMatch(/lower\("to_address"\) in \(select/i);
    }
    expect((await h.find(o, p)).length).toBe(4);
  });

  it('adds an index on lower(to_address) that the address lookup uses', async () => {
    expect(sql0160P62IndexSendAddress).not.toMatch(/\b(alter|drop|insert|update|delete)\b/i);
    const statements = sql0160P62IndexSendAddress.split(';').map((x) => x.trim()).filter(Boolean);
    for (let i = 0; i < 2; i++) for (const st of statements) await o.db.execute(sql.raw(st)); // if not exists: re-running is a no-op
    const [ix] = await rows<{ def: string }>(o.db, sql`select indexdef as def from pg_indexes where tablename = 'send' and indexdef ilike '%lower(to_address)%'`);
    expect(ix?.def).toBeDefined();
    await o.db.execute(sql`set enable_seqscan = off`);
    try {
      const plan = (await rows<Row>(o.db, sql`explain select "id" from "send"
        where lower("to_address") = any(array(select jsonb_array_elements_text(${JSON.stringify(p.emails)}::jsonb)))`)).map((r) => Object.values(r)[0]).join('\n');
      expect(plan).toMatch(/ix_send_to_address_lower/);
    } finally {
      await o.db.execute(sql`reset enable_seqscan`);
    }
  });
});
