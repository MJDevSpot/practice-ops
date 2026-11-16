import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { withTx } from '../src/platform/context';
import { col } from '../src/platform/fields';
import { append, LEDGER_CHUNK } from '../src/platform/ledger';
import { OBJECT_LIST } from '../src/platform/objects';
import { create } from '../src/platform/records';
import { world, type World } from './helpers';

let w: World;
beforeAll(async () => { w = await world(); });
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

// information_schema udt_name for each registry field kind (mirrors SQL_TYPE in src/db/ddl.ts).
const UDT: Record<string, string> = {
  Id: 'text', Text: 'text', LongText: 'text', Email: 'text', Phone: 'text', Url: 'text', Picklist: 'text', Lookup: 'text',
  Boolean: 'bool', Integer: 'int4', Currency: 'int8', Duration: 'int8', Quantity: 'int8',
  Date: 'date', DateTime: 'timestamptz', Json: 'jsonb', IdList: 'jsonb',
};
const NOT_NULL_SYSTEM = new Set(['Id', 'Name', 'CreatedDate', 'LastModifiedDate', 'SystemModstamp', 'IsDeleted']);

interface ColInfo { table_name: string; column_name: string; udt_name: string; is_nullable: string }

describe('schema drift', () => {
  let cols: ColInfo[];
  let fks: { table_name: string; column_name: string; ref_table: string }[];
  let uniqueIdx: { table_name: string; index_name: string; def: string }[];
  let triggers: { table_name: string; tgtype: number }[];

  beforeAll(async () => {
    const db = w.handle.db;
    cols = await rows<ColInfo>(db, sql`select table_name, column_name, udt_name, is_nullable from information_schema.columns where table_schema = 'public'`);
    fks = await rows(db, sql`
      select c.conrelid::regclass::text as table_name, a.attname as column_name, c.confrelid::regclass::text as ref_table
      from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
      where c.contype = 'f'`);
    uniqueIdx = await rows(db, sql`
      select t.relname as table_name, i.relname as index_name, pg_get_indexdef(x.indexrelid) as def
      from pg_index x join pg_class i on i.oid = x.indexrelid join pg_class t on t.oid = x.indrelid
      where x.indisunique`);
    triggers = await rows(db, sql`
      select c.relname as table_name, g.tgtype::int as tgtype
      from pg_trigger g join pg_class c on c.oid = g.tgrelid where not g.tgisinternal`);
  });

  const unq = (s: string) => s.replace(/"/g, '');

  it('has a table for every registry object', () => {
    for (const o of OBJECT_LIST) expect(cols.some((c) => c.table_name === o.table), o.name).toBe(true);
  });

  it('gives every field a column of the right SQL type and nullability', () => {
    for (const o of OBJECT_LIST) {
      for (const [name, fd] of Object.entries(o.fields)) {
        const c = cols.find((x) => x.table_name === o.table && x.column_name === col(name));
        expect(c, `${o.name}.${name} column`).toBeDefined();
        expect(c!.udt_name, `${o.name}.${name} type`).toBe(UDT[fd.kind]);
        const notNull = !!fd.required || NOT_NULL_SYSTEM.has(name);
        expect(c!.is_nullable, `${o.name}.${name} nullability`).toBe(notNull ? 'NO' : 'YES');
      }
    }
  });

  it('gives every Lookup a foreign key to the target table', () => {
    for (const o of OBJECT_LIST) {
      for (const [name, fd] of Object.entries(o.fields)) {
        if (fd.kind !== 'Lookup') continue;
        const target = OBJECT_LIST.find((x) => x.name === fd.ref);
        const hit = fks.find((k) => unq(k.table_name) === o.table && k.column_name === col(name));
        expect(hit, `${o.name}.${name} foreign key`).toBeDefined();
        expect(unq(hit!.ref_table), `${o.name}.${name} target`).toBe(target!.table);
      }
    }
  });

  it('gives every uniques entry a unique index over its columns', () => {
    for (const o of OBJECT_LIST) {
      for (const u of o.uniques ?? []) {
        // Match on the definition, not the name: Postgres truncates long index names.
        const hit = uniqueIdx.find((i) => i.table_name === o.table && !/\(id\)/.test(unq(i.def))
          && u.every((n) => new RegExp(`\\b${col(n)}\\b`).test(unq(i.def).replace(/^.*? USING \w+ /, ''))));
        expect(hit, `${o.name} unique (${u.join(', ')})`).toBeDefined();
      }
    }
  });

  it('keeps is_deleted off ledger tables', () => {
    const ledgers = OBJECT_LIST.filter((o) => o.ledger);
    expect(ledgers.map((o) => o.name)).toContain('WebhookDelivery');
    for (const o of ledgers) {
      expect(cols.some((c) => c.table_name === o.table && c.column_name === 'is_deleted'), o.name).toBe(false);
    }
  });

  it('gives customFields objects a custom jsonb column', () => {
    const withCustom = OBJECT_LIST.filter((o) => o.customFields);
    expect(withCustom.length).toBeGreaterThan(0);
    for (const o of withCustom) {
      const c = cols.find((x) => x.table_name === o.table && x.column_name === 'custom');
      expect(c?.udt_name, o.name).toBe('jsonb');
    }
  });

  it('puts a before-update-or-delete trigger on every appendOnly table', () => {
    const appendOnly = OBJECT_LIST.filter((o) => o.appendOnly);
    expect(appendOnly.map((o) => o.name).sort()).toEqual(['AuditEvent', 'AutomationStepLog', 'ConsentEvent', 'DealStageHistory', 'MessageEvent', 'ScoreEvent', 'TextConsentEvent', 'WebhookDelivery']);
    const BEFORE = 2, DELETE = 8, UPDATE = 16;
    for (const o of appendOnly) {
      const ok = triggers.some((t) => t.table_name === o.table && (t.tgtype & BEFORE) && (t.tgtype & DELETE) && (t.tgtype & UPDATE));
      expect(ok, `${o.name} append-only trigger`).toBe(true);
    }
  });
});

describe('ledger.append', () => {
  let endpointId: string;
  type Hit = { id: string; event: string; attempt: number; outcome: string; created_date: Date | string };
  const mk = (event: string, extra: Record<string, unknown> = {}) => ({ WebhookEndpointId: endpointId, Event: event, Attempt: 1, Outcome: 'Delivered', ...extra });
  const readBack = (event: string) => rows<Hit>(w.handle.db, sql`select id, event, attempt, outcome, created_date from webhook_delivery where event = ${event}`);
  const countLike = async (pattern: string) =>
    Number((await rows<{ n: string }>(w.handle.db, sql`select count(*)::text as n from webhook_delivery where event like ${pattern}`))[0]!.n);

  beforeAll(async () => {
    const ep = await create(w.owner, 'WebhookEndpoint', {
      Name: 'Ledger test hook', Url: 'https://example.test/hook', Events: ['*'], OwnerUserId: w.owner.actor.userId,
    }, { system: true });
    endpointId = ep.Id;
  });

  it('assigns prefixed Ids and ctx.now as CreatedDate, and stores the values', async () => {
    const ids = await append(w.owner, 'WebhookDelivery', [mk('basic.one', { StatusCode: 200, DurationMs: 12 })]);
    expect(ids).toHaveLength(1);
    expect(ids[0]!.startsWith('whd')).toBe(true);
    const got = await rows<Hit & { status_code: number; duration_ms: number }>(
      w.handle.db, sql`select id, event, attempt, outcome, status_code, duration_ms, created_date from webhook_delivery where id = ${ids[0]!}`);
    expect(got).toHaveLength(1);
    expect(got[0]!.event).toBe('basic.one');
    expect(got[0]!.status_code).toBe(200);
    expect(got[0]!.duration_ms).toBe(12);
    expect(new Date(got[0]!.created_date).toISOString()).toBe(w.owner.now.toISOString());
  });

  it('appends 1 201 rows in chunks and returns Ids in input order', async () => {
    expect(LEDGER_CHUNK).toBe(500);
    const input = Array.from({ length: 1201 }, (_, i) => mk(`bulk.${i}`, { Attempt: (i % 5) + 1 }));
    const ids = await append(w.owner, 'WebhookDelivery', input);
    expect(ids).toHaveLength(1201);
    expect(new Set(ids).size).toBe(1201);
    expect(await countLike('bulk.%')).toBe(1201);
    const byId = new Map((await rows<Hit>(w.handle.db, sql`select id, event, attempt from webhook_delivery where event like 'bulk.%'`)).map((r) => [r.id, r]));
    for (const i of [0, 1, 499, 500, 501, 999, 1000, 1200]) {
      expect(byId.get(ids[i]!)?.event, `row ${i}`).toBe(`bulk.${i}`);
      expect(byId.get(ids[i]!)?.attempt, `row ${i} attempt`).toBe((i % 5) + 1);
    }
  });

  it('rejects a bad value with VALIDATION and writes nothing', async () => {
    expect(await code(append(w.owner, 'WebhookDelivery', [mk('bad.value', { Attempt: 'not a number' })]))).toBe('VALIDATION');
    expect(await code(append(w.owner, 'WebhookDelivery', [mk('bad.pick', { Outcome: 'Maybe' })]))).toBe('VALIDATION');
    expect(await countLike('bad.%')).toBe(0);
  });

  it('rejects an unknown field with VALIDATION', async () => {
    expect(await code(append(w.owner, 'WebhookDelivery', [mk('bad.field', { Bogus: 1 })]))).toBe('VALIDATION');
    expect(await countLike('bad.%')).toBe(0);
  });

  it('rejects a missing required field with VALIDATION', async () => {
    const { Event: _event, ...noEvent } = mk('bad.required');
    void _event;
    expect(await code(append(w.owner, 'WebhookDelivery', [noEvent]))).toBe('VALIDATION');
    expect(await code(append(w.owner, 'WebhookDelivery', [{ Event: 'bad.required' }]))).toBe('VALIDATION');
    expect(await countLike('bad.%')).toBe(0);
  });

  it('refuses a non-ledger object with UNSUPPORTED', async () => {
    expect(await code(append(w.owner, 'Account', [{ Name: 'Ledger Nope Co' }]))).toBe('UNSUPPORTED');
    const n = await rows<{ n: string }>(w.handle.db, sql`select count(*)::text as n from account where name = 'Ledger Nope Co'`);
    expect(Number(n[0]!.n)).toBe(0);
  });

  it('joins the caller transaction: a throw after append removes the rows', async () => {
    await expect(withTx(w.owner, async (tx) => {
      const ids = await append(tx, 'WebhookDelivery', [mk('tx.one'), mk('tx.two')]);
      expect(ids).toHaveLength(2);
      expect(Number((await rows<{ n: string }>(tx.db, sql`select count(*)::text as n from webhook_delivery where event like 'tx.%'`))[0]!.n)).toBe(2);
      throw new Error('roll it back');
    })).rejects.toThrow('roll it back');
    expect(await countLike('tx.%')).toBe(0);
  });

  it('keeps rows when the caller transaction commits', async () => {
    await withTx(w.owner, async (tx) => { await append(tx, 'WebhookDelivery', [mk('tx.commit')]); });
    expect(await readBack('tx.commit')).toHaveLength(1);
  });

  it('makes UPDATE and DELETE on webhook_delivery raise P0001', async () => {
    const [id] = await append(w.owner, 'WebhookDelivery', [mk('frozen.one')]);
    const sqlState = async (q: ReturnType<typeof sql>): Promise<string> => {
      try { await rows(w.handle.db, q); return 'OK'; } catch (e) {
        const err = e as { code?: string; cause?: { code?: string } };
        return err.cause?.code ?? err.code ?? String(e);
      }
    };
    expect(await sqlState(sql`update webhook_delivery set attempt = 9 where id = ${id!}`)).toBe('P0001');
    expect(await sqlState(sql`delete from webhook_delivery where id = ${id!}`)).toBe('P0001');
    const still = await readBack('frozen.one');
    expect(still).toHaveLength(1);
    expect(still[0]!.attempt).toBe(1);
  });
});
