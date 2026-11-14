/**
 * Package 1.10: CRM MCP tools (src/mcp/crm-tools.ts), over real JSON-RPC as the owner on channel MCP.
 * A write tool's output is under data.result; a confirmed human tool's output is under data.result after
 * { status: 'done', confirmed }.
 */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { addDealLine } from '../src/crm/quotes';
import { handleMcp } from '../src/mcp/server';
import { TOOLS } from '../src/mcp/tools';
import { create, get } from '../src/platform/records';
import { world, type World } from './helpers';

let w: World;
let pipelineId: string;
let stages: Record<string, string>;
let seq = 0;
beforeAll(async () => {
  w = await world();
  const found = await rows<{ pid: string; sid: string; name: string }>(w.handle.db, sql`select p."id" as pid, s."id" as sid, s."name" from "pipeline" p
    join "pipeline_stage" s on s."pipeline_id" = p."id" where p."is_default" and not s."is_deleted"`);
  pipelineId = found[0]!.pid;
  stages = Object.fromEntries(found.map((r) => [r.name, r.sid]));
});

type McpCtx = Awaited<ReturnType<World['as']>>;
async function rpc(ctx: McpCtx, method: string, params: unknown = {}) {
  const res = await handleMcp(ctx, new Request('http://localhost/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }));
  const body = await res.json();
  if (body.error) throw new Error(JSON.stringify(body.error));
  return body.result;
}
const call = async (ctx: McpCtx, name: string, args: unknown = {}) => (await rpc(ctx, 'tools/call', { name, arguments: args })).structuredContent;
/** Calls a tool that must succeed and returns its data. */
async function ok(ctx: McpCtx, name: string, args: unknown = {}) {
  const r = await call(ctx, name, args);
  expect(r.ok, `${name}: ${JSON.stringify(r.error)}`).toBe(true);
  return r.data;
}
const done = (data: any): any => data.result ?? data;
/** Prepares a human tool twice (summaries must match) then confirms. */
async function confirmed(ctx: McpCtx, name: string, args: Record<string, unknown>) {
  const a = await ok(ctx, name, args);
  const b = await ok(ctx, name, args);
  expect(a.status, name).toBe('confirmation_required');
  expect(b.status, name).toBe('confirmation_required');
  expect(JSON.stringify(b.summary), `${name} summary is deterministic`).toBe(JSON.stringify(a.summary));
  const fin = await ok(ctx, name, { ...args, confirmation_token: a.confirmation_token });
  expect(fin.status, name).toBe('done');
  return { summary: a.summary, final: fin.result };
}

let owner: McpCtx;
beforeAll(async () => { owner = await w.as('owner@example.test', 'MCP'); });

async function newDeal(extra: Record<string, unknown> = {}, stage = 'Qualification'): Promise<string> {
  const acct = await create(w.owner, 'Account', { Name: `Tools Account ${++seq}` });
  return (await create(w.owner, 'Deal', { Name: `Tools Deal ${seq}`, AccountId: acct.Id, PipelineId: pipelineId, StageId: stages[stage], CloseDate: '2026-12-31', ...extra })).Id as string;
}

const READ = ['pipeline_summary', 'forecast', 'timeline', 'find_duplicates', 'list_views', 'run_view', 'deal_related', 'my_tasks'];
const WRITE = ['create_pipeline', 'move_deal', 'log_activity', 'complete_task', 'add_deal_contact', 'add_deal_line', 'create_quote', 'add_quote_line', 'set_quote_status', 'save_view'];
const HUMAN = ['merge_records', 'convert_deal_to_contract', 'import_csv', 'bulk_update'];

describe('CRM tools: listing', () => {
  it('lists all 22 tools with the right kind and honest annotations', async () => {
    const { tools } = await rpc(owner, 'tools/list');
    const byName = new Map<string, { annotations: { readOnlyHint: boolean }; inputSchema: { properties: Record<string, unknown> } }>(tools.map((t: { name: string }) => [t.name, t]));
    for (const n of [...READ, ...WRITE, ...HUMAN]) {
      const t = byName.get(n);
      expect(t, n).toBeTruthy();
      expect(t!.annotations.readOnlyHint, n).toBe(READ.includes(n));
      if (HUMAN.includes(n)) expect(Object.keys(t!.inputSchema.properties), n).toContain('confirmation_token');
    }
    expect(TOOLS.filter((t) => t.kind === 'human' && HUMAN.includes(t.name))).toHaveLength(4);
  });

  it('descriptions state units where money, percent or quantity appear', () => {
    const d = (n: string) => TOOLS.find((t) => t.name === n)!.description.toLowerCase();
    for (const n of ['pipeline_summary', 'forecast', 'add_deal_line', 'add_quote_line', 'create_quote', 'convert_deal_to_contract']) expect(d(n), n).toContain('cents');
    for (const n of ['add_deal_line', 'add_quote_line']) expect(d(n), n).toContain('hundredths');
    for (const n of ['pipeline_summary', 'create_pipeline']) expect(d(n), n).toContain('percent');
    expect(d('move_deal')).toContain('pipeline_summary');
  });
});

describe('CRM tools: deals and pipelines', () => {
  it('create_pipeline, then pipeline_summary and forecast see deals in it', async () => {
    const name = `Tools Pipe ${++seq}`;
    const made = done(await ok(owner, 'create_pipeline', {
      name, stages: [
        { name: 'Lead in', probability: 10, group: 'Open', forecastCategory: 'Pipeline' },
        { name: 'Closed won', probability: 100, group: 'Won', forecastCategory: 'Closed' },
      ],
    }));
    expect(made.stages).toHaveLength(2);

    const deal = await newDeal();
    const sum = await ok(owner, 'pipeline_summary', { closedWithinDays: 30 });
    expect(sum.stages.find((s: { name: string }) => s.name === 'Qualification').count).toBeGreaterThan(0);
    const empty = await ok(owner, 'pipeline_summary', { pipeline: name });
    expect(empty.stages.map((s: { name: string }) => s.name)).toEqual(['Lead in', 'Closed won']);

    await ok(owner, 'move_deal', { deal, stage: 'Discovery', values: { Amount: 100000 } });
    const fc = await ok(owner, 'forecast', { from: '2026-12-01', to: '2026-12-31' });
    expect(fc.rows.some((r: { period: string; pipeline: number }) => r.period === '2026-12' && r.pipeline >= 100000)).toBe(true);
  });

  it('move_deal moves a deal and writes the supplied values', async () => {
    const deal = await newDeal();
    const contact = await create(w.owner, 'Contact', { LastName: `Mover ${++seq}` });
    const moved = done(await ok(owner, 'move_deal', { deal, stage: 'Proposal', values: { Amount: 250000, PrimaryContactId: contact.Id } }));
    expect(moved).toMatchObject({ StageId: stages.Proposal, Amount: 250000, Probability: 50 });
  });

  it('a stage-requirement failure reaches the agent with the missing field names', async () => {
    const deal = await newDeal();
    const r = await call(owner, 'move_deal', { deal, stage: 'Proposal' });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe('VALIDATION');
    expect([...r.error.details.missing].sort()).toEqual(['Amount', 'PrimaryContactId']);
    expect((await get(w.owner, 'Deal', deal)).StageId).toBe(stages.Qualification);
  });

  it('a deal needs an AccountId or a PrimaryContactId', async () => {
    const acct = await create(w.owner, 'Account', { Name: `Lonely ${++seq}` });
    const deal = (await create(w.owner, 'Deal', { Name: `Lonely deal ${seq}`, AccountId: acct.Id, PipelineId: pipelineId, StageId: stages.Qualification, CloseDate: '2026-12-31' })).Id as string;
    // Clearing the account: the bulk_update dry run reports the refusal for that deal and would change nothing.
    const prep = await ok(owner, 'bulk_update', { object: 'Deal', ids: [deal], values: { AccountId: null } });
    expect(prep.status).toBe('confirmation_required');
    expect(prep.summary.wouldChange).toBe(0);
    expect(JSON.stringify(prep.summary.errors)).toContain('account or a primary contact');
    // Creating one with neither is refused with the missing field named.
    const err = await create(w.owner, 'Deal', { Name: 'Orphan', PipelineId: pipelineId, StageId: stages.Qualification, CloseDate: '2026-12-31' }).catch((e) => e);
    expect(err.details.missing).toEqual(['AccountId or PrimaryContactId']);
    expect((await get(w.owner, 'Deal', deal)).AccountId).toBe(acct.Id);
  });
});

describe('CRM tools: activities, contacts, lines, quotes', () => {
  it('log_activity, timeline, my_tasks and complete_task', async () => {
    const deal = await newDeal();
    const task = done(await ok(owner, 'log_activity', { type: 'Task', subject: 'Send proposal', links: [{ type: 'Deal', ref: deal }], dueDate: '2026-11-12' }));
    expect(task).toMatchObject({ Type: 'Task', Status: 'Open' });
    await ok(owner, 'log_activity', { type: 'Note', subject: 'Called them', links: [{ type: 'Deal', ref: deal }], body: 'Went well' });

    const tl = await ok(owner, 'timeline', { type: 'Deal', id: deal });
    expect(tl.items.filter((i: { kind: string }) => i.kind === 'activity')).toHaveLength(2);
    expect(tl.items.some((i: { kind: string }) => i.kind === 'stage')).toBe(true);

    const mine = await ok(owner, 'my_tasks', { due: 'today' });
    expect(mine.map((t: { Id: string }) => t.Id)).toContain(task.Id);

    const finished = done(await ok(owner, 'complete_task', { activity: task.Id, outcome: 'Connected' }));
    expect(finished).toMatchObject({ Status: 'Completed', Outcome: 'Connected' });
    expect((await ok(owner, 'my_tasks', {})).map((t: { Id: string }) => t.Id)).not.toContain(task.Id);
  });

  it('add_deal_contact, add_deal_line, create_quote, add_quote_line, set_quote_status and deal_related', async () => {
    const deal = await newDeal();
    const contact = await create(w.owner, 'Contact', { LastName: `Buyer ${++seq}` });
    const dc = done(await ok(owner, 'add_deal_contact', { deal, contact: contact.Id, role: 'Champion' }));
    expect(dc).toMatchObject({ ContactId: contact.Id, Role: 'Champion' });

    const line = done(await ok(owner, 'add_deal_line', { deal, name: 'Design', unit: 'Hour', quantity: 150, unitPrice: 20000 }));
    expect(line).toMatchObject({ Quantity: 150, UnitPrice: 20000, TotalPrice: 30000, LineNumber: 1 });

    const quote = done(await ok(owner, 'create_quote', { deal, fromDealLines: true }));
    expect(quote).toMatchObject({ Status: 'Draft', TotalAmount: 30000 });
    const ql = done(await ok(owner, 'add_quote_line', { quote: quote.Id, name: 'Support', unit: 'Month', quantity: 300, unitPrice: 5000 }));
    expect(ql).toMatchObject({ TotalPrice: 15000, LineNumber: 2 });
    const sent = done(await ok(owner, 'set_quote_status', { quote: quote.Id, status: 'Sent' }));
    expect(sent.Status).toBe('Sent');

    const related = await ok(owner, 'deal_related', { deal });
    expect(related.contacts).toHaveLength(1);
    expect(related.lines).toHaveLength(1);
    expect(related.quotes[0]).toMatchObject({ Status: 'Sent', TotalAmount: 45000 });
    expect(related.quotes[0].lines).toHaveLength(2);
  });

  it('a Draft-only rule reaches the agent: lines cannot be added to a sent quote', async () => {
    const deal = await newDeal();
    const quote = done(await ok(owner, 'create_quote', { deal }));
    await ok(owner, 'set_quote_status', { quote: quote.Id, status: 'Sent' });
    const r = await call(owner, 'add_quote_line', { quote: quote.Id, name: 'Late', unit: 'Each', quantity: 100, unitPrice: 100 });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe('VALIDATION');
  });
});

describe('CRM tools: views and duplicates', () => {
  it('save_view, list_views and run_view', async () => {
    const deal = await newDeal({ Amount: 777700 });
    const view = done(await ok(owner, 'save_view', {
      object: 'Deal', name: `Big deals ${++seq}`, viewType: 'List', visibility: 'Private',
      filters: [{ field: 'Amount', op: 'gte', value: 777700 }], columns: ['Name', 'Amount'], sort: [{ field: 'Name' }],
    }));
    expect(view).toMatchObject({ ObjectName: 'Deal', ViewType: 'List' });
    const listed = await ok(owner, 'list_views', { object: 'Deal' });
    expect(listed.map((v: { Id: string }) => v.Id)).toContain(view.Id);
    const run = await ok(owner, 'run_view', { view: view.Id, limit: 50 });
    expect(run.rows.map((r: { Id: string }) => r.Id)).toContain(deal);
    expect(run.rows.every((r: { Amount: number }) => r.Amount >= 777700)).toBe(true);
  });

  it('find_duplicates finds a contact with the same email', async () => {
    const email = `dupe${++seq}@example.com`;
    const existing = await create(w.owner, 'Contact', { LastName: 'Dupe', Email: email });
    const found = await ok(owner, 'find_duplicates', { object: 'Contact', values: { LastName: 'Dupe', Email: email } });
    expect(found.map((d: { id: string }) => d.id)).toContain(existing.Id);
    expect(found[0].reason).toBe('email');
    const none = await ok(owner, 'find_duplicates', { object: 'Contact', values: { LastName: 'Dupe', Email: email }, excludeId: existing.Id });
    expect(none).toEqual([]);
  });
});

describe('CRM tools: human decisions', () => {
  it('merge_records: confirmation first, deterministic summary with child counts, then merged', async () => {
    const acct = await create(w.owner, 'Account', { Name: `Merge Co ${++seq}` });
    const survivor = await create(w.owner, 'Contact', { LastName: `Keep ${seq}` });
    const victim = await create(w.owner, 'Contact', { LastName: `Drop ${seq}`, AccountId: acct.Id });
    const deal = await newDeal({ PrimaryContactId: victim.Id });
    const args = { object: 'Contact', survivor: survivor.Id, victim: victim.Id };

    const first = await ok(owner, 'merge_records', args);
    expect(first.status).toBe('confirmation_required');
    expect(first.summary.keeps.Id).toBe(survivor.Id);
    expect(first.summary.removes.Id).toBe(victim.Id);
    expect(first.summary.childrenToMove['Deal.PrimaryContactId']).toBe(1);
    expect((await get(w.owner, 'Contact', victim.Id as string)).MergedIntoId ?? null).toBeNull(); // the dry run changed nothing

    const { final } = await confirmed(owner, 'merge_records', args);
    expect(final.repointed['Deal.PrimaryContactId']).toBe(1);
    expect((await get(w.owner, 'Deal', deal)).PrimaryContactId).toBe(survivor.Id);
  });

  it('convert_deal_to_contract: preview first, deterministic, then the contract exists', async () => {
    const deal = await newDeal({ Amount: 50000 }, 'Qualification');
    await addDealLine(w.owner, { deal, name: 'Build', unit: 'Fixed', quantity: 100, unitPrice: 50000, startDate: '2027-01-01', endDate: '2027-03-31' });
    await ok(owner, 'move_deal', { deal, stage: 'Won', values: { Amount: 50000, CloseDate: '2026-12-15' } });
    const args = { deal, startDate: '2027-01-01' };
    const prep = await ok(owner, 'convert_deal_to_contract', args);
    expect(prep.status).toBe('confirmation_required');
    expect(prep.summary.summary).toContain('Creates contract');
    expect(prep.summary.lineCount).toBe(1);
    const { final } = await confirmed(owner, 'convert_deal_to_contract', args);
    expect(final).toMatchObject({ created: true, contract: { OriginatingDealId: deal } });
    expect((await get(w.owner, 'Deal', deal)).ConvertedContractId).toBe(final.contract.Id);
  });

  it('import_csv: the prepare is a dry run report, nothing is written until confirmed', async () => {
    const tag = `imp${++seq}`;
    const csv = `Last,Email\nOne,${tag}a@example.com\nTwo,${tag}b@example.com\n`;
    const args = { object: 'Contact', csv, mapping: { Last: 'LastName', Email: 'Email' }, onDuplicate: 'skip' };
    const prep = await ok(owner, 'import_csv', args);
    expect(prep.status).toBe('confirmation_required');
    expect(prep.summary).toMatchObject({ rows: 2, wouldCreate: 2, errorCount: 0 });
    const before = await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as n from "contact" where "email" like ${`${tag}%`}`);
    expect(before[0]!.n).toBe(0);
    const { final } = await confirmed(owner, 'import_csv', args);
    expect(final).toMatchObject({ dryRun: false, created: 2 });
    const after = await rows<{ n: number }>(w.handle.db, sql`select count(*)::int as n from "contact" where "email" like ${`${tag}%`}`);
    expect(after[0]!.n).toBe(2);
  });

  it('import_csv takes Contact, Account and Deal only', async () => {
    const { tools } = await rpc(owner, 'tools/list');
    const schema = JSON.stringify(tools.find((t: { name: string }) => t.name === 'import_csv').inputSchema.properties.object);
    expect(schema).toContain('Contact');
    expect(schema).toContain('Deal');
    expect(schema).not.toContain('Product');
    const res = await rpc(owner, 'tools/call', { name: 'import_csv', arguments: { object: 'Product', csv: 'Name\nx\n', mapping: { Name: 'Name' }, onDuplicate: 'skip' } });
    expect(res.isError).toBe(true);
  });

  it('bulk_update: the prepare is a dry run, then the values land on every record', async () => {
    const a = await newDeal();
    const b = await newDeal();
    const args = { object: 'Deal', ids: [a, b], values: { Amount: 123400 } };
    const prep = await ok(owner, 'bulk_update', args);
    expect(prep.status).toBe('confirmation_required');
    expect(prep.summary).toMatchObject({ wouldChange: 2, errors: [] });
    expect((await get(w.owner, 'Deal', a)).Amount ?? null).toBeNull();
    const { final } = await confirmed(owner, 'bulk_update', args);
    expect(final).toMatchObject({ changed: 2, errors: [] });
    expect((await get(w.owner, 'Deal', b)).Amount).toBe(123400);
  });
});
