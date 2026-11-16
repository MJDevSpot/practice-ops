/**
 * Acceptance check 5 (package 2.16): agent limits, all through runTool as an MCP actor. An agent drafts an email with
 * AI (Claude reached through an injected fetch) and builds a segment without any confirm. A send above
 * AgentSendThreshold, and any broadcast schedule, returns confirmation_required and changes nothing until the token is
 * used. record_opt_out stores Source Agent; recipient_outcome and sender_health return no secret fields.
 */
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { rows, type Row } from '../../src/db/client';
import { setMailboxProvider } from '../../src/integrations/mailbox';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { snapshotBroadcast } from '../../src/marketing/broadcast';
import { dispatchDue } from '../../src/marketing/dispatch';
import { rollupSenderHealth } from '../../src/marketing/events';
import { addToList } from '../../src/marketing/lists';
import { activateSequence, createSequence, saveStep, tickSequences } from '../../src/marketing/sequences';
import { MARKETING_TOOLS } from '../../src/mcp/marketing-tools';
import { runTool } from '../../src/mcp/tools';
import type { Ctx } from '../../src/platform/context';
import { OBJECTS } from '../../src/platform/objects';
import { create, get, update } from '../../src/platform/records';
import { code, contact, gm, gmailTo, MARKETING_TABLES, MIN, NOW, readyEmail, restoreEnv, setEnv, setup, SYS, tableHashes, type Kit } from './kit';

let k: Kit;
let mcp: Ctx;
const fake = fakeProvider();
const KEY = `sk-ant-api03-${'Qm7'.repeat(30)}AA`;
const tool = (name: string) => MARKETING_TOOLS.find((t) => t.name === name)!;
const run = (name: string, args: Record<string, unknown> = {}): Promise<any> => runTool(mcp, tool(name), args);
/** Marketing state the confirm protects: every marketing table and contact (ConfirmationToken rows are the tool's own). */
const state = () => tableHashes(k.w.handle.db, [...MARKETING_TABLES, 'contact']);
/** Every secret field name in the registry: none may appear in a read tool's answer. */
const SECRET_FIELDS = Object.values(OBJECTS).flatMap((o) => Object.entries(o.fields).filter(([, f]) => f.secret).map(([name]) => name));
function keysOf(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => keysOf(x, out));
  else if (v && typeof v === 'object') for (const [key, x] of Object.entries(v)) { out.add(key); keysOf(x, out); }
  return out;
}

beforeAll(async () => {
  setEnv();
  k = await setup({ mailbox: true });
  setEmailChannel(fake);
  mcp = await k.w.as('owner@example.test', 'MCP');
  expect(mcp.channel).toBe('MCP');
});
afterEach(() => { vi.unstubAllGlobals(); delete process.env.ANTHROPIC_API_KEY; });
afterAll(() => { setEmailChannel(null); setMailboxProvider(null); restoreEnv(); });

describe('agent limits', () => {
  it('drafts an email with AI and builds a segment with no confirm', async () => {
    process.env.ANTHROPIC_API_KEY = KEY;
    const calls: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
      return new Response(JSON.stringify({
        id: 'msg_01XFDUDYJgAACzvnptvVoYEL', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5', stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify({ subject: 'Plan your quarter calmly', blocks: [
          { type: 'heading', props: { text: 'Plan the quarter calmly', level: 1 } },
          { type: 'text', props: { html: '<p>Three things we learned this year.</p>' } },
        ] }) }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const email = (await run('create_email', { name: 'Agent quarterly', kind: 'Designed' })).result;
    const drafted = await run('draft_email_with_ai', { brief: 'Quarterly planning tips for operations leads', mode: 'draft', emailId: email.Id });
    expect(drafted.status).toBeUndefined();
    expect(drafted.result.subject).toBe('Plan your quarter calmly');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toMatch(/^https:\/\/api\.anthropic\.com\//);
    expect(JSON.stringify(drafted)).not.toContain(KEY);
    const stored = await get(k.ctx, 'Email', email.Id as string);
    expect(JSON.stringify(stored.Document)).toContain('Plan the quarter calmly');
    expect(stored.Status).not.toBe('Ready'); // drafting never schedules or readies a send

    const seg = await run('create_segment', { name: 'Agent ops leads', rules: { field: 'Title', op: 'contains', value: 'Operations' } });
    expect(seg.status).toBeUndefined();
    expect(seg.result.Name).toBe('Agent ops leads');
    expect(await rows(k.w.handle.db, sql`select 1 from "broadcast"`)).toHaveLength(0);
  });

  it('a sales enrolment above AgentSendThreshold waits for a confirm and changes nothing until the token is used', async () => {
    await update(k.ctx, 'MarketingSettings', k.ids.settings!, { AgentSendThreshold: 2 }, SYS);
    const s = await createSequence(k.ctx, { name: 'Agent outbound', kind: 'Sales' });
    await saveStep(k.ctx, s.Id as string, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, subject: 'Quick question', body: 'Hi {{ contact.FirstName }}' });
    await activateSequence(k.ctx, s.Id as string);
    const small = [await contact(k.ctx, {}, 'prospect.example'), await contact(k.ctx, {}, 'prospect.example')];
    const big = [await contact(k.ctx, {}, 'prospect.example'), await contact(k.ctx, {}, 'prospect.example'), await contact(k.ctx, {}, 'prospect.example')];

    // At the threshold: runs at once.
    const direct = await run('enroll_in_sequence', { sequenceId: s.Id, contactIds: small.map((c) => c.id), mailboxConnectionId: k.ids.mailbox });
    expect(direct.status).toBeUndefined();
    expect(direct.result.enrolled).toBe(2);

    // Above it: a summary and a token; nothing changes, and a tick sends nothing to them.
    const args = { sequenceId: s.Id, contactIds: big.map((c) => c.id), mailboxConnectionId: k.ids.mailbox };
    const before = await state();
    const prepared = await run('enroll_in_sequence', args);
    expect(prepared.status).toBe('confirmation_required');
    expect(typeof prepared.confirmation_token).toBe('string');
    expect(JSON.stringify(prepared.summary)).toContain('3');
    expect(await state()).toEqual(before);
    expect(await code(run('enroll_in_sequence', { ...args, confirmation_token: 'cft_not_a_real_token' }))).toBe('CONFIRMATION_INVALID');
    expect(await state()).toEqual(before);
    gm.clock = NOW;
    await tickSequences({ ...k.ctx, now: new Date(NOW.getTime() + 30 * MIN) }, { now: new Date(NOW.getTime() + 30 * MIN) });
    for (const c of big) expect(gmailTo(c.email)).toEqual([]);
    expect(await rows(k.w.handle.db, sql`select 1 from "enrollment" where "contact_id" in (${sql.join(big.map((c) => sql`${c.id}`), sql`, `)})`)).toHaveLength(0);

    // The person confirms: now it runs, once.
    const done = await run('enroll_in_sequence', { ...args, confirmation_token: prepared.confirmation_token });
    expect(done.status).toBe('done');
    expect(done.result.enrolled).toBe(3);
    expect(await code(run('enroll_in_sequence', { ...args, confirmation_token: prepared.confirmation_token }))).toBe('CONFIRMATION_INVALID');
    await update(k.ctx, 'MarketingSettings', k.ids.settings!, { AgentSendThreshold: 0 }, SYS);
  });

  it('a broadcast schedule always waits for a confirm; record_opt_out is Source Agent; read tools return no secrets', async () => {
    const people = [await contact(k.ctx), await contact(k.ctx), await contact(k.ctx)];
    const { emailId } = await readyEmail(k.ctx, k.ids.news);
    const l = await create(k.ctx, 'List', { Name: 'Agent list', Kind: 'Static' }, SYS);
    await addToList(k.ctx, l.Id as string, people.map((p) => p.id));
    const b = (await run('create_broadcast', { name: 'Agent broadcast', emailId, listId: l.Id })).result;
    await run('update_broadcast', { broadcastId: b.Id, scheduledAt: NOW.toISOString() });

    const optOut = (await run('record_opt_out', { address: people[2]!.email, wording: 'Replied STOP to the last email' })).result;
    expect([optOut.Action, optOut.Source]).toEqual(['OptOut', 'Agent']);
    const [ev] = await rows<Row>(k.w.handle.db, sql`select "source", "action", "subscription_type_id" from "consent_event" where "email_address" = ${people[2]!.email}`);
    expect([ev!.source, ev!.action, ev!.subscription_type_id]).toEqual(['Agent', 'OptOut', null]);

    const before = await state();
    const prepared = await run('schedule_broadcast', { broadcastId: b.Id });
    expect(prepared.status).toBe('confirmation_required');
    expect(await state()).toEqual(before);
    expect((await get(k.ctx, 'Broadcast', b.Id as string)).Status).toBe('Draft');
    await snapshotBroadcast(k.ctx, b.Id as string, NOW);
    await dispatchDue(k.ctx, { now: NOW });
    expect(fake.accepted()).toHaveLength(0);

    const done = await run('schedule_broadcast', { broadcastId: b.Id, confirmation_token: prepared.confirmation_token });
    expect(done.status).toBe('done');
    await snapshotBroadcast(k.ctx, b.Id as string, NOW);
    await dispatchDue(k.ctx, { now: NOW });
    expect(fake.accepted()).toHaveLength(2);
    await rollupSenderHealth(k.ctx, NOW.toISOString().slice(0, 10));

    process.env.ANTHROPIC_API_KEY = KEY;
    const outcome = await run('recipient_outcome', { broadcastId: b.Id });
    expect(outcome.outcomes).toHaveLength(3);
    expect(outcome.outcomes.find((o: Row) => o.ContactId === people[2]!.id).Reason).toMatch(/unsubscribed/i);
    const health = await run('sender_health', { domainId: k.ids.domain, days: 7 });
    expect(health.length).toBeGreaterThan(0);
    expect(health[0].Sent).toBe(2);
    expect(SECRET_FIELDS.length).toBeGreaterThan(0);
    for (const out of [outcome, health]) {
      const text = JSON.stringify(out);
      for (const f of SECRET_FIELDS) expect(keysOf(out).has(f), f).toBe(false);
      expect(text).not.toContain(KEY);
      expect(text).not.toMatch(/secret|ciphertext|password|api[_-]?key|access_?token|refresh_?token/i);
      expect(text).not.toMatch(/\/p\/mkt\/(u|c|o|pref)\//); // no signed unsubscribe, click or open tokens either
    }
  });
});
