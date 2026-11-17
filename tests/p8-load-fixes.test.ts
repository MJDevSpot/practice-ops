/**
 * Phase 8 close-out: fixes from the first full-scale load run on Postgres (docs/build/reports/load-test.md, "Full-scale
 * run on Neon"). Erase finds run as a union of per-arm index-backed queries and return exactly the pre-fix rows in the
 * pre-fix order; the send gate's frequency-cap read has a partial index for queued sends.
 */
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows, type Db, type Row } from '../src/db/client';
import { sql0180P83IndexSendContactQueued } from '../src/db/migrations/0180_p8_3_index_send_contact_queued';
import { sql0180P84IndexFormSubmissionPerson } from '../src/db/migrations/0180_p8_4_index_form_submission_person';
import { sql0180P85SendAutoanalyze } from '../src/db/migrations/0180_p8_5_send_autoanalyze';
import { sql0180P86IndexSendMailbox } from '../src/db/migrations/0180_p8_6_index_send_mailbox';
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
const tag = () => `l${++n}x${Math.random().toString(36).slice(2, 7)}`;
const ago = (days: number) => new Date(o.now.getTime() - days * D).toISOString();

beforeAll(async () => {
  w = await world();
  o = w.owner;
}, 60_000);

/** A ctx whose db records every statement it executes. */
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

const contact = async () => (await create(o, 'Contact', { LastName: `C ${tag()}`, Email: `${tag()}@example.test` })).Id as string;
async function visitor(contactId: string | null): Promise<string> {
  const vid = `v${tag()}`.padEnd(22, '0').slice(0, 22);
  await ledger.append(o, 'Visitor', [{ VisitorId: vid, ContactId: contactId, FirstSeenAt: ago(60) }]);
  return vid;
}
async function events(specs: { contactId?: string | null; visitorId?: string | null }[]): Promise<void> {
  await ledger.append(o, 'WebEvent', specs.map((s) => ({
    VisitorId: s.visitorId ?? null, ContactId: s.contactId ?? null, SessionId: null, Type: 'PageView', Name: 'PageView', Url: 'https://www.example.com/a',
    Path: '/a', Properties: null, IsBot: false, Source: 'Script', EventKey: `k:${tag()}`, OccurredAt: ago(1), ReceivedAt: ago(1),
  })));
}
async function submissions(specs: { contactId?: string | null; visitorId?: string | null; externalId?: string | null; values?: Row }[]): Promise<void> {
  await ledger.append(o, 'FormSubmission', specs.map((s) => ({
    FormId: `frm_${tag()}`, ContactId: s.contactId ?? null, VisitorId: s.visitorId ?? null, Channel: s.externalId ? 'LeadGen' : 'Hosted', Status: 'Accepted',
    SubmittedAt: ago(2), DedupeKey: tag(), ExternalId: s.externalId ?? null, Values: s.values ?? null,
  })));
}

// ── A: erase find as a union of per-arm queries ─────────────────────────────────────────────────────────────────────

const visitorsSub = (p: PersonKeys) => sql`(select "visitor_id" from "visitor" where "contact_id" = ${p.contactId})`;
const ERASED = '@erased.invalid';
/** The pre-fix where clauses (an OR across arms), written out as an oracle. */
const OLD: Record<string, (p: PersonKeys) => SQL> = {
  WebEvent: (p) => sql`"contact_id" = ${p.contactId} or "visitor_id" in ${visitorsSub(p)}`,
  FormSubmission: (p) => {
    const needles = [...p.emails, ...p.phones].map((x) => x.toLowerCase());
    const mention = needles.length
      ? sql`exists (select 1 from jsonb_array_elements_text(${JSON.stringify(needles)}::jsonb) n where position(n in lower(coalesce("values"::text, ''))) > 0)` : sql`false`;
    return sql`"contact_id" = ${p.contactId} or "visitor_id" in ${visitorsSub(p)} or ("external_id" is not null and ${mention})`;
  },
  Send: (p) => {
    const inn = (expr: SQL, xs: string[]) => (xs.length ? sql`${expr} in (${sql.join(xs.map((x) => sql`${x}`), sql`, `)})` : sql`false`);
    const needles = [...p.emails, ...p.phones].map((x) => x.toLowerCase());
    const dedupe = needles.length
      ? sql`exists (select 1 from jsonb_array_elements_text(${JSON.stringify(needles)}::jsonb) n where position(n in lower(coalesce("dedupe_key"::text, ''))) > 0)` : sql`false`;
    const holds = sql`(("to_address" is not null and "to_address" not like ${'%' + ERASED}) or ("to_phone" is not null and "to_phone" not like 'erased:%')
      or "text_body" is not null or "block_detail" is not null or ${dedupe})`;
    return sql`("contact_id" = ${p.contactId} or ${inn(sql`lower("to_address")`, p.emails.map((x) => x.toLowerCase()))} or ${inn(sql`"to_phone"`, p.phones)}) and ${holds}`;
  },
};
const TABLE: Record<string, string> = { WebEvent: 'web_event', FormSubmission: 'form_submission', Send: 'send' };
/** Text that identifies each arm in the generated SQL (the visitor subquery is removed first: it names contact_id too). */
const MARKERS: Record<string, RegExp[]> = {
  WebEvent: [/"contact_id" = \$/, /"visitor_id" = any\(/],
  FormSubmission: [/"contact_id" = \$/, /"visitor_id" = any\(/, /"external_id" is not null/],
  Send: [/"contact_id" = \$/, /lower\("to_address"\) = any\(/, /"to_phone" = any\(/],
};

describe('A: erase finds for multi-arm handlers', () => {
  let p: PersonKeys;
  let none: PersonKeys;

  beforeAll(async () => {
    const me = await contact();
    const someone = await contact();
    const email = `pat.${tag()}@example.test`;
    const phone = '+15125550163';
    p = { contactId: me, emails: [email], phones: [phone], names: ['Pat Person'] };
    none = { contactId: me, emails: [], phones: [], names: [] };
    const v1 = await visitor(me);
    const v2 = await visitor(me);
    const vo = await visitor(someone);
    const anon = await visitor(null);
    // Interleaved so the arms' ids alternate: own contact only, visitor only, both, another contact on my visitor, noise.
    for (let i = 0; i < 4; i++) {
      await events([{ contactId: me }, { visitorId: v1 }, { contactId: me, visitorId: v2 }, { contactId: someone, visitorId: v1 },
        { contactId: someone, visitorId: vo }, { visitorId: anon }]);
      await submissions([{ contactId: me }, { visitorId: v2 }, { contactId: me, visitorId: v1 }, { contactId: someone, visitorId: v2 },
        { externalId: `li:${tag()}`, values: { email } }, { externalId: `li:${tag()}`, contactId: me, values: { phone } },
        { externalId: `li:${tag()}`, values: { email: 'stranger@example.test' } }, { contactId: someone, visitorId: vo }]);
      const base = { Origin: 'Operational', Class: 'Operational', Status: 'Sent', SentAt: ago(1) };
      await ledger.append(o, 'Send', [
        { ...base, ContactId: me, ToAddress: 'own@example.test', Channel: 'Ses', DedupeKey: tag() },
        { ...base, ContactId: someone, ToAddress: email.toUpperCase(), Channel: 'Ses', DedupeKey: tag() },
        { ...base, ContactId: me, ToAddress: email, Channel: 'Ses', DedupeKey: tag() },
        { ...base, ContactId: someone, Medium: 'Text', ToPhone: phone, Channel: 'Twilio', TextBody: 'Hi', DedupeKey: tag() },
        { ...base, ContactId: me, Medium: 'Text', ToPhone: phone, Channel: 'Twilio', DedupeKey: tag() },
        { ...base, ContactId: someone, ToAddress: 'stranger@example.test', Channel: 'Ses', DedupeKey: tag() },
        { ...base, ContactId: me, ToAddress: `erased-x${ERASED}`, Channel: 'Ses', DedupeKey: tag() },
      ]);
    }
  });

  it('find, batch and count return the pre-fix ids in the pre-fix order, whichever arm a row matches', async () => {
    for (const [object, where] of Object.entries(OLD)) {
      const h = PERSON_HANDLERS.find((x) => x.object === object)!;
      for (const k of [p, none]) {
        const label = `${object} ${k.emails.length ? 'keys' : 'contact only'}`;
        const all = (await rows<{ id: string }>(o.db, sql`select "id" from ${sql.raw(`"${TABLE[object]}"`)} where ${where(k)} order by "id"`)).map((x) => x.id);
        expect(all.length, label).toBeGreaterThan(4);
        expect(await h.find(o, k), label).toEqual(all);
        expect(await countRows(h, o, k), label).toBe(all.length);
        for (const limit of [1, 2, 3, 5, 7, all.length - 1, all.length, 500]) {
          expect(await findBatch(h, o, k, limit), `${label} limit ${limit}`).toEqual(all.slice(0, limit));
        }
      }
    }
  });

  it('runs one query per arm joined by union, never an OR across arms', async () => {
    for (const object of Object.keys(OLD)) {
      const h = PERSON_HANDLERS.find((x) => x.object === object)!;
      const r = recording(o);
      await h.find(r.ctx, p);
      await findBatch(h, r.ctx, p, 3);
      await countRows(h, r.ctx, p);
      const qs = r.seen.map(text).filter((t) => t.includes(`from "${TABLE[object]}"`));
      expect(qs.length, object).toBe(3);
      for (const q of qs) {
        const parts = q.replace(/array\(select "visitor_id" from "visitor" where "contact_id" = \$\d+\)/g, 'array(V)').split(/\bunion\b/i);
        expect(parts.length, `${object}: ${q}`).toBe(MARKERS[object]!.length);
        for (const part of parts) expect(MARKERS[object]!.filter((m) => m.test(part)).length, `${object} part: ${part}`).toBe(1);
      }
    }
  });

  it('adds indexes on form_submission contact_id and visitor_id, the only arms that had none', async () => {
    expect(sql0180P84IndexFormSubmissionPerson).not.toMatch(/\b(alter|drop|insert|update|delete)\b/i);
    const defs = (await rows<{ def: string }>(o.db, sql`select indexdef as def from pg_indexes where tablename = 'form_submission'`)).map((x) => x.def).join('\n');
    expect(defs).toMatch(/\(contact_id\)/);
    expect(defs).toMatch(/\(visitor_id\)/);
    const [m] = await rows(o.db, sql`select 1 from "_migration" where "id" = '0180_p8_4_index_form_submission_person'`);
    expect(m).toBeDefined();
  });
});

// ── B: partial index for queued sends in the frequency-cap read ─────────────────────────────────────────────────────

describe('B: send gate frequency-cap index', () => {
  it('adds a partial index on send(contact_id) for queued sends, registered as a migration', async () => {
    expect(sql0180P83IndexSendContactQueued).not.toMatch(/\b(alter|drop|insert|update|delete)\b/i);
    const statements = sql0180P83IndexSendContactQueued.split(';').map((x) => x.trim()).filter(Boolean);
    for (let i = 0; i < 2; i++) for (const st of statements) await o.db.execute(sql.raw(st)); // if not exists: re-running is a no-op
    const [ix] = await rows<{ def: string }>(o.db, sql`select indexdef as def from pg_indexes where tablename = 'send' and indexname = 'ix_send_contact_queued'`);
    expect(ix?.def).toMatch(/\(contact_id\) WHERE \(status = 'Queued'::text\)/);
    const [m] = await rows(o.db, sql`select 1 from "_migration" where "id" = '0180_p8_3_index_send_contact_queued'`);
    expect(m).toBeDefined();
  });

  it('the cap read can serve its queued arm from the partial index instead of every queued send', async () => {
    const contacts = [await contact(), await contact()];
    await o.db.execute(sql`set enable_seqscan = off`);
    try {
      const plan = (await rows<Row>(o.db, sql`explain select "id" from "send"
        where "contact_id" = any(array(select jsonb_array_elements_text(${JSON.stringify(contacts)}::jsonb))) and "class" = 'Marketing' and "channel" = 'Ses'
          and (("status" = 'Sent' and "sent_at" >= ${ago(7)}::timestamptz) or ("status" = 'Queued' and coalesce("scheduled_for", "created_date") >= ${ago(7)}::timestamptz
          and coalesce("scheduled_for", "created_date") < ${ago(-7)}::timestamptz))`)).map((r) => Object.values(r)[0]).join('\n');
      expect(plan).toMatch(/ix_send_contact_queued/);
      // The Sent arm's index depends on table statistics; the Queued arm must never be read by status alone.
      expect(plan).not.toMatch(/Index Cond: \(status = 'Queued'::text\)/);
    } finally {
      await o.db.execute(sql`reset enable_seqscan`);
    }
  });
});

// ── B2: auto-analyze sooner on send ─────────────────────────────────────────────────────────────────────────────────

describe('B2: send auto-analyze thresholds', () => {
  it('sets the analyze thresholds on send, guarded so an engine without storage parameters still migrates', async () => {
    expect(sql0180P85SendAutoanalyze).toMatch(/exception when feature_not_supported/);
    expect(sql0180P85SendAutoanalyze).not.toMatch(/\b(drop|insert|update|delete)\b/i);
    const [m] = await rows(o.db, sql`select 1 from "_migration" where "id" = '0180_p8_5_send_autoanalyze'`);
    expect(m).toBeDefined();
    const [r] = await rows<{ opts: string[] | null }>(o.db, sql`select reloptions as "opts" from pg_class where relname = 'send'`);
    expect(r!.opts ?? []).toEqual(expect.arrayContaining(['autovacuum_analyze_scale_factor=0.02', 'autovacuum_analyze_threshold=5000']));
  });
});

// ── M: mailbox cap reads by mailbox ─────────────────────────────────────────────────────────────────────────────────

describe('M: mailbox cap index', () => {
  const H = 3_600_000;
  let mbx: string[];

  beforeAll(async () => {
    mbx = [`mbx_${tag()}`, `mbx_${tag()}`, `mbx_${tag()}`];
    const who = await contact();
    const at = (h: number) => new Date(o.now.getTime() + h * H).toISOString();
    const base = { ContactId: who, ToAddress: 'p@x.test', Origin: 'Sequence', Class: 'Marketing', Channel: 'Gmail' };
    const rowsFor = (m: string | null) => [
      { ...base, MailboxConnectionId: m, Status: 'Sent', SentAt: at(-2) },
      { ...base, MailboxConnectionId: m, Status: 'Sent', SentAt: at(-30) },
      { ...base, MailboxConnectionId: m, Status: 'Queued', ScheduledFor: at(3) },
      { ...base, MailboxConnectionId: m, Status: 'Queued', ScheduledFor: at(40) },
      { ...base, MailboxConnectionId: m, Status: 'Queued', ScheduledFor: null },
      { ...base, MailboxConnectionId: m, Status: 'Sending', SendingAt: at(-1), ScheduledFor: at(-1) },
      { ...base, MailboxConnectionId: m, Status: 'Blocked' },
      { ...base, MailboxConnectionId: m, Status: 'Failed', SentAt: at(-1) },
    ];
    await ledger.append(o, 'Send', [...mbx.flatMap(rowsFor), ...rowsFor(null)].map((r) => ({ ...r, DedupeKey: tag() })));
    // Statistics that know mailbox sends are a small share of all sends, as in production.
    await o.db.execute(sql`analyze "send"`);
  });

  // The two reads in src/marketing/gate.ts, verbatim apart from the bound values; `old` drops the is-not-null guard (pre-fix).
  const guard = (old: boolean) => (old ? sql`` : sql`"mailbox_connection_id" is not null and `);
  const rolling = (ids: string[], old = false) => sql`select "id", "mailbox_connection_id", "status", coalesce("sent_at", "scheduled_for") as "at" from "send"
    where ${guard(old)}"mailbox_connection_id" = any(array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)))
      and (("status" = 'Sent' and "sent_at" > ${new Date(o.now.getTime() - D).toISOString()}::timestamptz) or ("status" = 'Queued' and "scheduled_for" < ${new Date(o.now.getTime() + D).toISOString()}::timestamptz))`;
  const day = (ids: string[], old = false) => sql`select "id", "mailbox_connection_id", "status",
      case when "status" = 'Sent' then "sent_at" when "status" = 'Sending' then coalesce("sending_at", "scheduled_for", "created_date")
        else coalesce("scheduled_for", "created_date") end as "at"
    from "send" where ${guard(old)}"mailbox_connection_id" = any(array(select jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)))
      and (("status" = 'Sent' and "sent_at" > ${new Date(o.now.getTime() - D).toISOString()}::timestamptz) or "status" in ('Queued', 'Sending'))`;
  const ids = async (q: SQL) => (await rows<{ id: string }>(o.db, q)).map((x) => x.id).sort();

  it('adds a partial index on send by mailbox, registered as a migration', async () => {
    expect(sql0180P86IndexSendMailbox).not.toMatch(/\b(alter|drop|insert|update|delete)\b/i);
    const [ix] = await rows<{ def: string }>(o.db, sql`select indexdef as def from pg_indexes where tablename = 'send' and indexname = 'ix_send_mailbox'`);
    expect(ix?.def).toMatch(/\(mailbox_connection_id, status, sent_at\) WHERE \(mailbox_connection_id IS NOT NULL\)/);
    const [m] = await rows(o.db, sql`select 1 from "_migration" where "id" = '0180_p8_6_index_send_mailbox'`);
    expect(m).toBeDefined();
  });

  it('both mailbox reads return the pre-fix rows (full scan) through the new index', async () => {
    for (const q of [rolling, day]) {
      for (const pick of [mbx.slice(0, 1), mbx.slice(0, 2), mbx]) {
        await o.db.execute(sql`set enable_indexscan = off`);
        await o.db.execute(sql`set enable_bitmapscan = off`);
        let want: string[];
        try { want = await ids(q(pick, true)); } finally {
          await o.db.execute(sql`reset enable_indexscan`);
          await o.db.execute(sql`reset enable_bitmapscan`);
        }
        expect(want.length).toBeGreaterThan(0);
        await o.db.execute(sql`set enable_seqscan = off`);
        try {
          expect(await ids(q(pick))).toEqual(want);
          const plan = (await rows<Row>(o.db, sql`explain ${q(pick)}`)).map((r) => Object.values(r)[0]).join('\n');
          // Which index serves the Queued arm depends on how many queued sends the statistics see (few here); the full-scale
          // plan is in load-test.md.
          expect(plan).toMatch(/ix_send_mailbox/);
        } finally {
          await o.db.execute(sql`reset enable_seqscan`);
        }
      }
    }
    // Rolling: per mailbox one recent Sent and one Queued due within a day. Day cap: plus the other Queued and the Sending.
    expect((await ids(rolling(mbx))).length).toBe(6);
    expect((await ids(day(mbx))).length).toBe(15);
  });
});
