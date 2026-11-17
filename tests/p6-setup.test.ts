/** Phase 6 wave 0 (package 6.0): registry, migrations, guards (ruling R3), defaults, permissions. */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { ensureP6Setup } from '../src/ops/setup';
import { ALERT_DEFAULTS, P6_OBJECTS, RETENTION_DEFAULTS, RETENTION_TARGETS } from '../src/ops/p6-objects';
import { withTx, type Ctx } from '../src/platform/context';
import { col } from '../src/platform/fields';
import * as ledger from '../src/platform/ledger';
import { OBJECTS } from '../src/platform/objects';
import { PERMISSIONS, PRESETS } from '../src/platform/permissions';
import { describeObject, query } from '../src/platform/records';
import { world, type World } from './helpers';

const fails = (p: Promise<unknown>) => p.then(() => 'OK', (e: unknown) => String((e as { cause?: unknown }).cause ?? e));

let w: World;
beforeAll(async () => { w = await world(); });
const at = () => w.owner.now.toISOString();
const has = async (table: string, column: string) =>
  (await rows(w.handle.db, sql`select 1 from information_schema.columns where table_name = ${table} and column_name = ${column}`)).length;
/** Runs `fn` in one transaction with the erasure setting on, as privacy.ts and retention.ts will. */
const erasing = (fn: (t: Ctx) => Promise<unknown>) => withTx(w.owner, async (t) => {
  await t.db.execute(sql`set local ops.erasure = 'on'`);
  await fn(t);
});
const exec = (t: Ctx, q: ReturnType<typeof sql>) => t.db.execute(q);
const n = { i: 0 };
const uniq = (p: string) => `${p}-${++n.i}-${Date.now()}`;

describe('registry and migrations', () => {
  it('describes and migrates every new object', async () => {
    expect(P6_OBJECTS.map((o) => o.name)).toEqual(['RetentionPolicy', 'DeletionRequest', 'AlertThreshold', 'AlertState', 'MarketingRollupDaily']);
    for (const o of P6_OBJECTS) {
      expect(OBJECTS[o.name], o.name).toBe(o);
      expect((await describeObject(w.owner, o.name)).name).toBe(o.name);
      for (const f of Object.keys(o.fields)) expect(await has(o.table, col(f)), `${o.name}.${f}`).toBe(1);
    }
    expect(OBJECTS.DeletionRequest!.genericWrite).toBe(false);
    expect(RETENTION_TARGETS).not.toContain('Suppression');
    expect(RETENTION_TARGETS).not.toContain('ConsentEvent');
    expect(RETENTION_TARGETS).not.toContain('TextConsentEvent');
  });

  it('adds the permissions, holds them back from every preset but Owner', () => {
    for (const k of ['privacy.manage', 'privacy.confirm', 'ops.configure']) expect(PERMISSIONS, k).toHaveProperty(k);
    expect(PERMISSIONS['privacy.confirm'].human).toBe(true);
    for (const [name, p] of Object.entries(PRESETS)) {
      if (name === 'Owner') expect(p.permissions).toEqual(expect.arrayContaining(['privacy.manage', 'privacy.confirm', 'ops.configure']));
      else for (const k of ['privacy.manage', 'privacy.confirm', 'ops.configure']) expect(p.permissions, `${name} ${k}`).not.toContain(k);
    }
  });
});

describe('defaults', () => {
  it('seeds retention policies disabled and alert thresholds once', async () => {
    const policies = await query(w.owner, 'RetentionPolicy', { limit: 50 });
    expect(policies.records.map((r) => r.Target).sort()).toEqual(RETENTION_DEFAULTS.map((r) => r.target).sort());
    expect(policies.records.every((r) => r.Enabled === false)).toBe(true);
    const thresholds = await query(w.owner, 'AlertThreshold', { limit: 50 });
    expect(thresholds.records).toHaveLength(ALERT_DEFAULTS.length);
    expect((await ensureP6Setup(w.handle.db)).seeded).toBe(false);
    expect((await query(w.owner, 'RetentionPolicy', { limit: 50 })).records).toHaveLength(RETENTION_DEFAULTS.length);
  });
});

describe('guards (R3)', () => {
  const messageEvent = async () => {
    const [id] = await ledger.append(w.owner, 'MessageEvent', [{ SendId: 'snd_x', Type: 'Delivered', Source: 'Own', ProviderEventId: uniq('pe'), OccurredAt: at() }]);
    return id!;
  };
  const consentEvent = async () => {
    const [id] = await ledger.append(w.owner, 'ConsentEvent', [{ ContactId: 'con_x', EmailAddress: 'guard@example.test', Action: 'OptIn', Source: 'Manual', Wording: 'Yes please', ActorId: 'usr_x', OccurredAt: at() }]);
    return id!;
  };

  it('append-only ledgers refuse UPDATE and DELETE without the erasure setting', async () => {
    const id = await messageEvent();
    expect(await fails(withTx(w.owner, (t) => exec(t, sql`update "message_event" set "type" = 'Opened' where "id" = ${id}`)))).toMatch(/append-only/);
    expect(await fails(withTx(w.owner, (t) => exec(t, sql`delete from "message_event" where "id" = ${id}`)))).toMatch(/append-only/);
  });

  it('allows them with the setting set locally, and the setting does not outlive its transaction', async () => {
    const id = await messageEvent();
    await erasing((t) => exec(t, sql`delete from "message_event" where "id" = ${id}`));
    expect(await rows(w.handle.db, sql`select 1 from "message_event" where "id" = ${id}`)).toHaveLength(0);
    const [s] = await rows<{ v: string | null }>(w.handle.db, sql`select current_setting('ops.erasure', true) as v`);
    expect(s?.v ?? '').not.toBe('on');
    const other = await messageEvent();
    expect(await fails(withTx(w.owner, (t) => exec(t, sql`delete from "message_event" where "id" = ${other}`)))).toMatch(/append-only/);
  });

  it('the audit log refuses even under erasure', async () => {
    expect(await fails(erasing((t) => exec(t, sql`delete from "audit_event" where true`)))).toMatch(/append-only/);
    expect(await fails(erasing((t) => exec(t, sql`update "audit_event" set "record_name" = 'x' where true`)))).toMatch(/append-only/);
  });

  it('consent rows are never deleted, and erasure may only clear non-identifying fields', async () => {
    const id = await consentEvent();
    expect(await fails(erasing((t) => exec(t, sql`delete from "consent_event" where "id" = ${id}`)))).toMatch(/consent record/);
    expect(await fails(withTx(w.owner, (t) => exec(t, sql`update "consent_event" set "contact_id" = null where "id" = ${id}`)))).toMatch(/consent record/);
    for (const change of [sql`"email_address" = 'other@example.test'`, sql`"wording" = 'changed'`, sql`"action" = 'OptOut'`, sql`"source" = 'Agent'`, sql`"occurred_at" = now()`]) {
      expect(await fails(erasing((t) => exec(t, sql`update "consent_event" set ${change} where "id" = ${id}`)))).toMatch(/non-identifying/);
    }
    expect(await fails(erasing((t) => exec(t, sql`update "consent_event" set "contact_id" = 'con_other' where "id" = ${id}`)))).toMatch(/not set them/);
    await erasing((t) => exec(t, sql`update "consent_event" set "contact_id" = null, "actor_id" = null where "id" = ${id}`));
    const [row] = await rows<{ contact_id: string | null; email_address: string; wording: string }>(w.handle.db, sql`select * from "consent_event" where "id" = ${id}`);
    expect(row).toMatchObject({ contact_id: null, email_address: 'guard@example.test', wording: 'Yes please' });
  });

  it('text consent rows follow the same guard', async () => {
    const [id] = await ledger.append(w.owner, 'TextConsentEvent', [{ Phone: '+14155550123', ContactId: 'con_x', Action: 'OptIn', Source: 'Manual', Wording: 'Yes', Evidence: 'paper form', OccurredAt: at() }]);
    expect(await fails(erasing((t) => exec(t, sql`delete from "text_consent_event" where "id" = ${id!}`)))).toMatch(/consent record/);
    expect(await fails(erasing((t) => exec(t, sql`update "text_consent_event" set "phone" = '+14155550000' where "id" = ${id!}`)))).toMatch(/non-identifying/);
    await erasing((t) => exec(t, sql`update "text_consent_event" set "contact_id" = null, "evidence" = null where "id" = ${id!}`));
  });

  it('suppression rows are never deleted, with or without erasure', async () => {
    const [id] = await ledger.append(w.owner, 'Suppression', [{ EmailAddress: `${uniq('s')}@example.test`, Reason: 'Manual' }]);
    const [nid] = await ledger.append(w.owner, 'NumberSuppression', [{ Phone: '+14155550199', Reason: 'Manual' }]);
    expect(await fails(erasing((t) => exec(t, sql`delete from "suppression" where "id" = ${id!}`)))).toMatch(/cannot be deleted/);
    expect(await fails(withTx(w.owner, (t) => exec(t, sql`delete from "number_suppression" where "id" = ${nid!}`)))).toMatch(/cannot be deleted/);
  });
});

describe('audit redaction guard (R10)', () => {
  const redacting = (fn: (t: Ctx) => Promise<unknown>) => withTx(w.owner, async (t) => {
    await t.db.execute(sql`set local ops.audit_redact = 'on'`);
    await fn(t);
  });
  const auditRow = async () => {
    const id = uniq('aud');
    await w.handle.db.execute(sql`insert into "audit_event" ("id","name","created_date","last_modified_date","system_modstamp","is_deleted","action","object_type","record_id","record_name","before","after","event_date")
      values (${id}, 'Update Contact', now(), now(), now(), false, 'Update', 'Contact', 'con_r', 'Ada Lovelace',
        ${JSON.stringify({ FirstName: 'Ada', Email: 'ada@example.test', Score: 3 })}::jsonb, ${JSON.stringify({ FirstName: 'Ada L', Email: 'ada@example.test', Score: 4 })}::jsonb, now())`);
    return id;
  };
  const get = async (id: string) => (await rows<Record<string, unknown>>(w.handle.db, sql`select * from "audit_event" where "id" = ${id}`))[0]!;

  it('redacts values to the marker, keeping field names, actor, action, object, record id and time', async () => {
    const id = await auditRow();
    const before = await get(id);
    await redacting((t) => exec(t, sql`update "audit_event" set "record_name" = '[redacted]',
      "before" = jsonb_set(jsonb_set("before", '{FirstName}', '"[redacted]"'), '{Email}', '"[redacted]"'),
      "after" = jsonb_set(jsonb_set("after", '{FirstName}', '"[redacted]"'), '{Email}', '"[redacted]"') where "id" = ${id}`));
    const after = await get(id);
    expect(after.record_name).toBe('[redacted]');
    expect(after.before).toEqual({ FirstName: '[redacted]', Email: '[redacted]', Score: 3 });
    expect(after.after).toEqual({ FirstName: '[redacted]', Email: '[redacted]', Score: 4 });
    for (const k of ['action', 'object_type', 'record_id', 'event_date', 'actor_user_id', 'created_date']) expect(after[k], k).toEqual(before[k]);
  });

  it('refuses any other column, any non-marker value, a removed key, and every delete', async () => {
    const id = await auditRow();
    expect(await fails(redacting((t) => exec(t, sql`update "audit_event" set "action" = 'x' where "id" = ${id}`)))).toMatch(/only the record name/);
    expect(await fails(redacting((t) => exec(t, sql`update "audit_event" set "record_name" = 'Someone else' where "id" = ${id}`)))).toMatch(/marker/);
    expect(await fails(redacting((t) => exec(t, sql`update "audit_event" set "before" = jsonb_set("before", '{FirstName}', '"Grace"') where "id" = ${id}`)))).toMatch(/marker/);
    expect(await fails(redacting((t) => exec(t, sql`update "audit_event" set "before" = "before" - 'Email' where "id" = ${id}`)))).toMatch(/field name/);
    expect(await fails(redacting((t) => exec(t, sql`delete from "audit_event" where "id" = ${id}`)))).toMatch(/append-only/);
    expect(await fails(erasing((t) => exec(t, sql`update "audit_event" set "record_name" = '[redacted]' where "id" = ${id}`)))).toMatch(/append-only/);
    expect(await fails(withTx(w.owner, (t) => exec(t, sql`update "audit_event" set "record_name" = '[redacted]' where "id" = ${id}`)))).toMatch(/append-only/);
  });

  it('the setting does not outlive its transaction', async () => {
    await redacting(async () => undefined);
    const [s] = await rows<{ v: string | null }>(w.handle.db, sql`select current_setting('ops.audit_redact', true) as v`);
    expect(s?.v ?? '').not.toBe('on');
  });
});

describe('the erasure and audit-redaction settings are set only where allowed (R3, R10)', () => {
  const sourcesMentioning = (needle: string) => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|mts)$/.test(name) && readFileSync(p, 'utf8').includes(needle)) hits.push(p.replace(/\\/g, '/'));
      }
    };
    walk('src');
    return hits;
  };
  it('ops.erasure appears only in privacy.ts, retention.ts and the guard migrations', () => {
    const allowed = new Set(['src/ops/privacy.ts', 'src/ops/retention.ts', 'src/db/migrations/0160_p6_guards.ts']);
    expect(sourcesMentioning('ops.erasure').filter((h) => !allowed.has(h))).toEqual([]);
  });
  it('ops.audit_redact appears only in privacy.ts and its guard migration', () => {
    const allowed = new Set(['src/ops/privacy.ts', 'src/db/migrations/0160_p6_guards2.ts']);
    expect(sourcesMentioning('ops.audit_redact').filter((h) => !allowed.has(h))).toEqual([]);
  });
});
