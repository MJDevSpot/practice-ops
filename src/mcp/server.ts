import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import type { Ctx } from '../platform/context';
import { OpsError } from '../platform/errors';
import { SITE } from '../site/config';
import { inputShape, runTool, TOOLS, type ToolDef } from './tools';

const INSTRUCTIONS = `${SITE.product} is the practice-management system of ${SITE.company}: accounts, contracts, projects, tasks, time, cost and profitability;
a CRM (contacts, deals, pipelines, quotes, activities); and marketing (emails, lists and segments, broadcasts, journeys, forms, scoring, booking, texts,
ads, attribution, reports). describe_objects, describe_marketing, describe_tracking and describe_texting explain each area before you act in it.
You act as the signed-in user, with that user's permissions and nothing more. Every call is recorded in the audit trail.

Units: money is integer cents (USD), time is integer minutes, quantities are hundredths.
Names work as well as Ids; when a name matches more than one record you get the candidates back. Ask the person, do not guess.
Every write accepts dry_run (returns exactly what would change) and idempotency_key (a repeated call does not write twice).
Human decisions take two steps: approving time, deleting records, changing cost rates, granting or revoking permissions, waiving a close
item, and closing or reopening a period return a
summary and a confirmation_token. Show the summary to the person. Commit only after they explicitly confirm.
Fields you may not see (cost rates, cost, margin) are absent or null. Do not infer or estimate them.
The monthly close is a checklist the system keeps (get_close_status). Your part is to ask the person each open question in plain words and
record their own answer; you never answer a close question yourself, and only a person decides to close a month.
Marketing mail and texts go only to people who may receive them: consent, suppression and frequency rules are checked at send time and cannot be
overridden. Scheduling a broadcast and activating a journey are human decisions.`;

const ENVELOPE = {
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string(), hint: z.string().optional(), details: z.unknown().optional() }).optional(),
};

export async function callTool(ctx: Ctx, t: ToolDef, args: unknown) {
  try {
    const data = JSON.parse(JSON.stringify((await runTool(ctx, t, args)) ?? null));
    return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], structuredContent: { ok: true, data } };
  } catch (e) {
    // Unknown failures are reported without internals; the request id ties the report to the server log.
    const error = e instanceof OpsError
      ? JSON.parse(JSON.stringify(e.toJSON()))
      : { code: 'INTERNAL', message: 'Something went wrong on the server. Nothing was changed.', hint: `Try again. If it repeats, report request ${ctx.requestId}.` };
    if (!(e instanceof OpsError)) console.error(`[mcp ${ctx.requestId}] ${t.name}`, e);
    return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error }) }], structuredContent: { ok: false, error } };
  }
}

export function buildServer(ctx: Ctx): McpServer {
  const server = new McpServer({ name: 'practice-ops', title: 'Practice Ops', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  for (const t of TOOLS) {
    server.registerTool(t.name, {
      title: t.title,
      description: t.kind === 'human' ? `${t.description} Two-step: prepare, then commit with the confirmation_token.` : t.humanWhen ? `${t.description} Some calls need a person: they return confirmation_required with a summary and token; commit with the confirmation_token.` : t.description,
      inputSchema: inputShape(t),
      outputSchema: ENVELOPE,
      annotations: { readOnlyHint: t.kind === 'read', destructiveHint: !!t.destructive, idempotentHint: t.kind === 'read', openWorldHint: false },
    }, (args: unknown) => callTool(ctx, t, args));
  }
  const prompt = (name: string, title: string, description: string, text: string) =>
    server.registerPrompt(name, { title, description }, () => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] }));
  prompt('log-my-day', 'Log my day', 'Turn a description of the day into time entries.',
    `Help me log today's time in Practice Ops. Ask what I worked on if I have not said. For each piece of work, find the project (list_projects) and the task if one fits, pick a category (list_time_categories), and show me the entries as a short table before logging them. Then call log_time for each, and finish with list_time_entries for today so I can see the total.`);
  prompt('weekly-review', 'Weekly review', 'Hours, margin and loose ends for the week.',
    `Run my weekly review in Practice Ops. Use list_time_entries for this week and get_profitability for this month. Tell me: total and billable hours, hours by project, any project whose margin or realized rate looks off, tasks that are overdue (list_tasks), and days with no time logged. Keep it to what I need to act on.`);
  prompt('run-the-close', 'Run the monthly close', 'Walk through the close checklist for the oldest month that is ready, asking me each open question.',
    `Help me close the books in Practice Ops. Call list_periods and pick the oldest month that has ended and is not closed. Call run_close_checks for it, then get_close_status. Tell me in one or two sentences where the month stands. Then take the open items in step order, one at a time: say what the system found, ask me the question in plain words with the answers it offers, and wait for my reply. Record my answer with answer_close_question (include my explanation as the note). If an item is a check, tell me exactly what to fix and where, and move on; re-run the checks after I say it is fixed. Never answer for me and never waive anything unless I ask. When nothing is open, show me get_period_report for the month and ask whether to close it. Only then call close_period, show me its summary, and commit after I say yes.`);
  return server;
}

/** Stateless Streamable HTTP: a fresh server per request, nothing held between calls. */
export async function handleMcp(ctx: Ctx, req: Request): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = buildServer(ctx);
  await server.connect(transport);
  return transport.handleRequest(req);
}
