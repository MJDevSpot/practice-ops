/** Phase 2 wave 0 (package 2.0): registry, defaults, preset, ledger update/upsert, humanWhen, timeline sources, links host. */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { registerTimelineSource, timeline } from '../src/crm/timeline';
import { rows } from '../src/db/client';
import { MKT_OBJECTS } from '../src/marketing/objects';
import { ensureMarketingSetup, settingsRow } from '../src/marketing/setup';
import { runTool } from '../src/mcp/tools';
import { tool } from '../src/mcp/tool-kit';
import * as ledger from '../src/platform/ledger';
import { PRESETS } from '../src/platform/permissions';
import { create, describeObject, query } from '../src/platform/records';
import { world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
beforeAll(async () => { w = await world(); });
const env = { ...process.env };
afterEach(() => { process.env = { ...env }; });

describe('registry and defaults', () => {
  it('describes every marketing object', async () => {
    expect(MKT_OBJECTS).toHaveLength(23);
    for (const o of MKT_OBJECTS) expect((await describeObject(w.owner, o.name)).name).toBe(o.name);
  });

  it('creates the defaults once', async () => {
    expect((await ensureMarketingSetup(w.handle.db)).seeded).toBe(false);
    const s = await settingsRow(w.owner);
    expect(s.FrequencyCapCount).toBe(4);
    expect(s.AiModel).toBe('claude-sonnet-5-5');
    const types = await query(w.owner, 'SubscriptionType', {});
    expect(types.records.map((t) => t.Name).sort()).toEqual(['Events', 'News and insights']);
    const kits = await query(w.owner, 'BrandKit', {});
    expect(kits.records).toHaveLength(1);
  });

  it('gives the Marketing preset exactly its keys', () => {
    expect([...PRESETS.Marketing!.permissions].sort()).toEqual([
      'agent.connect', 'crm.export', 'crm.view', 'crm.viewAll', 'marketing.edit', 'marketing.exemptCap', 'marketing.import',
      'marketing.manageConsent', 'marketing.salesSequences', 'marketing.send', 'marketing.view',
      // Phase 3 (contract 3.0): automation and the events API.
      'automation.activate', 'automation.edit', 'automation.view', 'marketing.sendEvents',
      // Phase 4 (contract 4.0): texts.
      'texts.liftSuppression', 'texts.recordConsent', 'texts.reply', 'texts.view',
      // Phase 5 (contract 5.0): ads and reports.
      'ads.connect', 'ads.view', 'reports.edit', 'reports.view',
    ].sort());
    expect(PRESETS.Sales!.permissions).toEqual(expect.arrayContaining(['marketing.view', 'marketing.salesSequences']));
    expect(PRESETS.Sales!.permissions).not.toContain('marketing.send');
  });

  it('refuses generic writes to service-only objects', async () => {
    const email = await create(w.owner, 'Email', { Name: 'Generic', Kind: 'Plain', Class: 'Marketing' });
    expect(await code(create(w.owner, 'Broadcast', { Name: 'x', EmailId: email.Id }))).not.toBe('OK');
    expect(await code(create(w.owner, 'Send', { ContactId: 'con_x' }))).not.toBe('OK');
  });
});

describe('ledger update and upsert', () => {
  it('updates a mutable ledger row and refuses an append-only one', async () => {
    const at = w.owner.now.toISOString();
    const [id] = await ledger.append(w.owner, 'Suppression', [{ EmailAddress: 'a@x.test', Reason: 'Manual' }]);
    expect(await ledger.update(w.owner, 'Suppression', [id!], { LiftedAt: at, Note: 'ok' })).toBe(1);
    const [r] = await rows<{ note: string }>(w.handle.db, sql`select "note" from "suppression" where "id" = ${id}`);
    expect(r!.note).toBe('ok');
    const [ev] = await ledger.append(w.owner, 'ConsentEvent', [{ EmailAddress: 'a@x.test', Action: 'OptOut', Source: 'Manual', Wording: 'w', OccurredAt: at }]);
    expect(await code(ledger.update(w.owner, 'ConsentEvent', [ev!], { Wording: 'changed' }))).toBe('UNSUPPORTED');
    expect(await code(ledger.update(w.owner, 'Email', ['eml_x'], { Name: 'x' }))).toBe('UNSUPPORTED');
  });

  it('upserts on a unique key', async () => {
    const row = { SendingDomainId: 'sdm_1', Day: '2026-11-12', Sent: 1 };
    await ledger.upsert(w.owner, 'SenderHealthDaily', [row], ['SendingDomainId', 'Day'], ['Sent']);
    await ledger.upsert(w.owner, 'SenderHealthDaily', [{ ...row, Sent: 7 }], ['SendingDomainId', 'Day'], ['Sent']);
    const r = await rows<{ sent: number }>(w.handle.db, sql`select "sent" from "sender_health_daily" where "sending_domain_id" = 'sdm_1'`);
    expect(r).toEqual([{ sent: 7 }]);
  });

  it('upserts against a partial unique index from the allow-list', async () => {
    const r = { EmailAddress: 'Partial@X.test', Reason: 'HardBounce' };
    await ledger.upsert(w.owner, 'Suppression', [r], ['EmailAddress'], [], { partial: true });
    await ledger.upsert(w.owner, 'Suppression', [{ ...r, EmailAddress: 'partial@x.test' }], ['EmailAddress'], [], { partial: true });
    const n = await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as n from "suppression" where lower("email_address") = 'partial@x.test'`);
    expect(n[0]!.n).toBe(1);
    expect(await code(ledger.upsert(w.owner, 'Suppression', [r], ['Reason'], [], { partial: true }))).toBe('UNSUPPORTED');
    expect(await code(ledger.upsert(w.owner, 'Send', [{}], ['ContactId'], [], { partial: true }))).toBe('UNSUPPORTED');
  });

  it('allows one active enrolment per contact per kind (amendment 1)', async () => {
    const base = { ContactId: 'con_enr', Status: 'Active', StepNumber: 1, EnrolledAt: w.owner.now.toISOString() };
    await ledger.append(w.owner, 'Enrollment', [{ ...base, SequenceId: 'sqn_m', Kind: 'Marketing' }]);
    await ledger.append(w.owner, 'Enrollment', [{ ...base, SequenceId: 'sqn_s', Kind: 'Sales' }]);
    expect(await code(ledger.append(w.owner, 'Enrollment', [{ ...base, SequenceId: 'sqn_m2', Kind: 'Marketing' }]))).not.toBe('OK');
    await ledger.append(w.owner, 'Enrollment', [{ ...base, SequenceId: 'sqn_m3', Kind: 'Marketing', Status: 'Exited' }]);
  });
});

describe('humanWhen', () => {
  const t = tool({
    name: 'test_human_when', title: 'Test', description: 'Test tool.', kind: 'write',
    input: { n: z.number().int() },
    humanWhen: async (_ctx, a) => a.n > 2,
    prepare: async (_ctx, a) => ({ will: `enrol ${a.n}` }),
    run: async (_ctx, a) => ({ did: a.n }),
  });

  it('runs at or below the threshold, and asks for a confirm above it', async () => {
    const mcp = { ...w.owner, channel: 'MCP' as const };
    expect(await runTool(mcp, t, { n: 1 })).toEqual({ result: { did: 1 } });
    const prepared = (await runTool(mcp, t, { n: 5 })) as { status: string; confirmation_token: string };
    expect(prepared.status).toBe('confirmation_required');
    const done = (await runTool(mcp, t, { n: 5, confirmation_token: prepared.confirmation_token })) as { status: string };
    expect(done.status).toBe('done');
  });
});

describe('timeline sources', () => {
  it('merges items from a registered source', async () => {
    const c = await create(w.owner, 'Contact', { LastName: 'Timeline', Email: 't@x.test' });
    registerTimelineSource('test', async (_ctx, input) => (input.type === 'Contact' && input.id === c.Id ? [{ kind: 'send', id: 'snd_1', at: '2026-11-12T10:00:00.000Z', record: { Subject: 'Hi' } }] : []));
    const t = await timeline(w.owner, { type: 'Contact', id: c.Id as string });
    expect(t.items.map((i) => i.kind)).toContain('send');
    registerTimelineSource('test', async () => []);
  });
});

describe('links host', () => {
  it('answers only /p/** on OPS_LINKS_HOST', async () => {
    process.env.OPS_LINKS_HOST = 'go.example.test';
    delete process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY;
    const { NextRequest } = await import('next/server');
    const { default: proxy } = await import('../src/proxy');
    const call = (url: string) => proxy(new NextRequest(url, { headers: { host: new URL(url).host } }), {} as never) as Response;
    expect(call('https://go.example.test/crm').status).toBe(404);
    expect(call('https://go.example.test/p/health').status).not.toBe(404);
    expect(call('https://ops.example.test/p/health').status).not.toBe(404);
  });
});
