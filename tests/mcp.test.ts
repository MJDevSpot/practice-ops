import { beforeAll, describe, expect, it } from 'vitest';
import { handleMcp } from '../src/mcp/server';
import { TOOLS } from '../src/mcp/tools';
import { OBJECT_LIST } from '../src/platform/objects';
import { addUser, world, type World } from './helpers';

let w: World;
beforeAll(async () => { w = await world(); });

/** Speaks real JSON-RPC over the Streamable HTTP transport, as an MCP client would. */
async function rpc(ctx: Awaited<ReturnType<World['as']>>, method: string, params: unknown = {}) {
  const res = await handleMcp(ctx, new Request('http://localhost/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));
  const body = await res.json();
  if (body.error) throw new Error(JSON.stringify(body.error));
  return body.result;
}
const call = async (ctx: Awaited<ReturnType<World['as']>>, name: string, args: unknown = {}) => (await rpc(ctx, 'tools/call', { name, arguments: args })).structuredContent;

describe('MCP contract', () => {
  it('initializes statelessly and lists every tool with honest annotations', async () => {
    const agent = await w.as('owner@example.test', 'MCP');
    const init = await rpc(agent, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'vitest', version: '1' } });
    expect(init.serverInfo.name).toBe('practice-ops');
    const { tools } = await rpc(agent, 'tools/list');
    expect(tools.map((t: { name: string }) => t.name).sort()).toEqual(TOOLS.map((t) => t.name).sort());
    for (const t of tools) {
      const def = TOOLS.find((d) => d.name === t.name)!;
      expect(t.annotations.readOnlyHint, t.name).toBe(def.kind === 'read');
      expect(t.outputSchema, t.name).toBeTruthy();
      if (def.kind !== 'read') expect(Object.keys(t.inputSchema.properties), t.name).toEqual(expect.arrayContaining(['dry_run', 'idempotency_key']));
      if (def.kind === 'human') expect(Object.keys(t.inputSchema.properties), t.name).toContain('confirmation_token');
    }
    expect((await rpc(agent, 'prompts/list')).prompts.map((p: { name: string }) => p.name)).toEqual(['log-my-day', 'weekly-review', 'run-the-close']);
  });

  it('runs the practice by conversation: contract, time, summary, audit', async () => {
    const agent = await w.as('owner@example.test', 'MCP');
    expect((await call(agent, 'create_record', { object: 'Account', values: { Name: 'Harbor Demo Co' } })).ok).toBe(true);
    const made = await call(agent, 'create_contract', {
      account: 'harbor demo', name: 'Harbor onboarding', startDate: '2026-11-01', endDate: '2027-01-31',
      lines: [{ name: 'Retainer', unit: 'Month', quantity: 300, unitPrice: 300000 }],
    });
    expect(made.ok).toBe(true);
    const logged = await call(agent, 'log_time', { project: 'Harbor onboarding', duration: '2h', category: 'Build', date: '2026-11-11', description: 'Workflow build' });
    expect(logged.data.result.entry).toMatchObject({ DurationMinutes: 120, CostAmount: 20000, Source: 'Agent' });
    const summary = await call(agent, 'get_contract_summary', { contract: 'Harbor onboarding' });
    expect(summary.data).toMatchObject({ totalContractValue: 900000, scheduledRevenue: 900000 });
    expect(summary.data.toDate).toMatchObject({ laborCost: 20000, minutes: 120 });
    const log = await call(agent, 'get_audit_log', { record: logged.data.result.entry.Id });
    expect(log.data.records[0]).toMatchObject({ Channel: 'MCP', ClientName: 'vitest-client', Action: 'Create', ObjectType: 'TimeEntry' });
  });

  it('dry run changes nothing; an idempotency key writes once', async () => {
    const agent = await w.as('owner@example.test', 'MCP');
    const dry = await call(agent, 'log_time', { project: 'Admin', minutes: 30, category: 'Admin', date: '2026-11-10', dry_run: true });
    expect(dry.data).toMatchObject({ dryRun: true, wouldChange: { entry: { DurationMinutes: 30 } } });
    const args = { project: 'Admin', minutes: 45, category: 'Admin', date: '2026-11-10', idempotency_key: 'k-1' };
    const first = await call(agent, 'log_time', args);
    const again = await call(agent, 'log_time', args);
    expect(again.data.replayed).toBe(true);
    expect(again.data.result.entry.Id).toBe(first.data.result.entry.Id);
    const day = await call(agent, 'list_time_entries', { from: '2026-11-10', to: '2026-11-10' });
    expect(day.data.totalMinutes).toBe(45);
    expect((await call(agent, 'log_time', { ...args, minutes: 50 })).error.code).toBe('CONFLICT');
  });

  it('human decisions take two steps and the token is single-use and bound to the arguments', async () => {
    const agent = await w.as('owner@example.test', 'MCP');
    const args = { user: 'owner@example.test', hourlyCost: 11000, effectiveStartDate: '2026-12-01' };
    const users = await call(agent, 'list_users');
    const who = { ...args, user: users.data[0].Id };
    const prep = await call(agent, 'set_cost_rate', who);
    expect(prep.data).toMatchObject({ status: 'confirmation_required', summary: { currentHourlyCostCents: 10000, newHourlyCostCents: 11000 } });
    expect((await call(agent, 'query_records', { object: 'CostRate' })).data.records).toHaveLength(1); // nothing changed yet
    const token = prep.data.confirmation_token;
    expect((await call(agent, 'set_cost_rate', { ...who, hourlyCost: 99000, confirmation_token: token })).error.code).toBe('CONFIRMATION_INVALID');
    const done = await call(agent, 'set_cost_rate', { ...who, confirmation_token: token });
    expect(done.data.status).toBe('done');
    expect((await call(agent, 'set_cost_rate', { ...who, confirmation_token: token })).error.code).toBe('CONFIRMATION_INVALID');
  });

  it('gives an agent exactly its user\'s permissions on every tool', async () => {
    const { user } = await addUser(w, 'Riley', 'Contributor');
    const riley = await w.as(user.Email, 'MCP');
    for (const [tool, args] of [
      ['set_cost_rate', { user: user.Id, hourlyCost: 1, effectiveStartDate: '2026-11-01' }], ['grant_permission', { user: user.Id, permission: 'money.viewCost' }],
      ['create_contract', { account: 'Example Co', name: 'x', startDate: '2026-11-01' }], ['get_audit_log', {}], ['query_records', { object: 'CostRate' }],
      ['update_setting', { key: 'autoApprove', value: false }], ['create_record', { object: 'Account', values: { Name: 'Nope' } }],
    ] as const) {
      const res = await call(riley, tool, args);
      expect(res.error?.code, tool).toBe('PERMISSION_DENIED');
    }
    // Money never leaks through any read tool: no cost, rate or margin key carries a value.
    const money = /"(CostAmount|CostRateSnapshot|HourlyCost|BudgetedCost|UnitPrice|TotalPrice)":/;
    for (const o of OBJECT_LIST.filter((d) => !d.internal)) {
      const res = await call(riley, 'query_records', { object: o.name });
      expect(JSON.stringify(res), o.name).not.toMatch(money);
    }
    const fin = await call(riley, 'get_profitability', {});
    expect(fin.data.total).toMatchObject({ revenue: null, totalCost: null, margin: null });
  });

  it('returns a stable code, a plain sentence and a next step on failure', async () => {
    const agent = await w.as('owner@example.test', 'MCP');
    const res = await call(agent, 'log_time', { project: 'No such project', minutes: 30 });
    expect(res).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(res.error.hint).toBeTruthy();
    expect((await call(agent, 'query_records', { object: 'TimeEntry', where: [{ field: 'x; drop table', value: 1 }] })).error.code).toBe('VALIDATION');
  });
});
