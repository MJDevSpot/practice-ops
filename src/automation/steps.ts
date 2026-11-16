/** Step actions (package 3.9): registers every step type except send_email with `registerStep` at module load. */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { sql } from 'drizzle-orm';
import { Liquid } from 'liquidjs';
import { logActivity } from '../crm/activity';
import '../crm/deals';
import { rows, type Row } from '../db/client';
import { isBlockedAddress } from '../integrations/net';
import { evaluate } from '../marketing/gate';
import { addToList, removeFromList } from '../marketing/lists';
import { enroll, exitEnrollment } from '../marketing/sequences';
import type { Ctx } from '../platform/context';
import { invalid, notFound, OpsError } from '../platform/errors';
import * as ledger from '../platform/ledger';
import { enqueue, register, type JobInfo } from '../platform/jobs';
import { notify } from '../platform/collab/notifications';
import { OBJECTS } from '../platform/objects';
import { assertOwnerMayWrite, canSee, create, get, loadRaw, update } from '../platform/records';
import { registerStep, type StepHandler } from './engine';
import type { Step, StepType } from './types';

const MIN = 60_000;
const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

type Result = Awaited<ReturnType<StepHandler>>;
const done = (detail?: string, recordId?: string): Result => ({ outcome: 'Done', detail, recordId });
const skipped = (detail: string): Result => ({ outcome: 'Skipped', detail });

// ── Liquid over the subject (strict filters, no includes) ──────────────────────────────────────────

const LIQUID = new Liquid({ strictFilters: true, strictVariables: false, ownPropertyOnly: true, root: [], partials: [], layouts: [],
  parseLimit: 100_000, renderLimit: 1_000, memoryLimit: 5_000_000 });
const isTemplate = (s: string) => s.includes('{{') || s.includes('{%');

async function render(src: string, scope: Record<string, unknown>, what: string): Promise<string> {
  if (!isTemplate(src)) return src;
  try {
    return String(await LIQUID.parseAndRender(src, scope));
  } catch (e) {
    const inner = (e as { originalError?: unknown }).originalError;
    if (inner instanceof OpsError) throw inner;
    const msg = e instanceof Error ? e.message.split('\n')[0]!.slice(0, 160) : 'unknown error';
    throw invalid(`The ${what} could not be filled in: ${msg}`, 'Fix the merge tag in the step and save the automation again.');
  }
}

const text = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));
const need = (v: unknown, step: Step, what: string): string => {
  const s = text(v).trim();
  if (!s) throw invalid(`Step "${step.id}" needs ${what}.`, 'Fill it in and save the automation again.');
  return s;
};

/** The subject and its contact and account as the activator sees them: the Liquid scope of a step. */
async function scopeOf(ctx: Ctx, run: Row): Promise<Record<string, unknown>> {
  const type = run.SubjectType as string;
  const seen = async (t: string, id: unknown): Promise<Row | null> => {
    if (typeof id !== 'string' || !id) return null;
    try { return await get(ctx, t, id); } catch (e) { if (e instanceof OpsError && (e.code === 'NOT_FOUND' || e.code === 'PERMISSION_DENIED')) return null; throw e; }
  };
  const subject = await seen(type, run.SubjectId);
  if (!subject) throw notFound(type.toLowerCase(), String(run.SubjectId));
  const contact = type === 'Contact' ? subject : await seen('Contact', run.ContactId ?? subject.PrimaryContactId);
  const account = type === 'Account' ? subject : await seen('Account', subject.AccountId ?? contact?.AccountId);
  const out: Record<string, unknown> = { subject, contact, account };
  if (type === 'Deal') out.deal = subject;
  return out;
}

// ── Who: owner roles ───────────────────────────────────────────────────────────────────────────────

async function activeUser(ctx: Ctx, id: string): Promise<string> {
  const [u] = await rows<{ id: string }>(ctx.db, sql`select "id" from "app_user" where "id" = ${id} and "is_active" and not "is_deleted"`);
  if (!u) throw notFound('user', id);
  return u.id;
}

/** The user a role or Id names: the subject's owner, the automation's owner, or that user. */
async function userFor(ctx: Ctx, run: Row, role: unknown, step: Step): Promise<string> {
  const r = need(role, step, 'an owner');
  if (r === 'record_owner') {
    const o = OBJECTS[run.SubjectType as string]!;
    const row = await loadRaw(ctx, o, run.SubjectId as string, { unscoped: true });
    if (!row?.OwnerId) throw notFound(o.label.toLowerCase(), String(run.SubjectId));
    return activeUser(ctx, row.OwnerId as string);
  }
  if (r === 'automation_owner') {
    const [a] = await rows<{ owner_id: string }>(ctx.db, sql`select "owner_id" from "automation" where "id" = ${run.AutomationId}`);
    if (!a) throw notFound('automation', String(run.AutomationId));
    return activeUser(ctx, a.owner_id);
  }
  return activeUser(ctx, r);
}

const importKey = (run: Row, step: Step) => `auto:${String(run.Id)}:${String(run.EntryNumber)}:${step.id}`;
const contactOf = (run: Row, step: Step): string => {
  if (typeof run.ContactId !== 'string' || !run.ContactId) throw invalid(`Step "${step.id}" needs a contact, and this run has none.`, 'Use this step only in automations about contacts.');
  return run.ContactId;
};

// ── set_field ──────────────────────────────────────────────────────────────────────────────────────

const setField: StepHandler = async (ctx, run, step) => {
  const type = run.SubjectType as string;
  const o = OBJECTS[type];
  const name = need(step.config.field, step, 'a field');
  const fd = o?.fields[name];
  if (!o || !fd) throw invalid(`Step "${step.id}": ${type} has no field "${name}".`, 'Pick a field of the subject.');
  if (fd.secret || fd.computed || fd.system || fd.immutable) throw invalid(`Step "${step.id}": ${o.name}.${name} is set by the system and cannot be changed by an automation.`);
  if (!canSee(ctx, fd)) throw invalid(`Step "${step.id}": ${ctx.actor.name} cannot see ${o.name}.${name}, so the automation cannot change it.`);
  const scope = await scopeOf(ctx, run); // NOT_FOUND unless the activator can read the subject
  const row = await loadRaw(ctx, o, run.SubjectId as string, { unscoped: true });
  if (!row) throw notFound(o.label.toLowerCase(), String(run.SubjectId));
  await assertOwnerMayWrite(ctx, o, row, {});
  const raw = step.config.value;
  const value = typeof raw === 'string' ? await render(raw, scope, 'value') : raw;
  await update(ctx, type, run.SubjectId as string, { [name]: value }, { system: true });
  return done(`Set ${name}.`, run.SubjectId as string);
};

// ── create_task ────────────────────────────────────────────────────────────────────────────────────

/** The calendar date `ms` from now in the activator's time zone. */
const dateIn = (ctx: Ctx, ms: number) => new Intl.DateTimeFormat('en-CA', { timeZone: ctx.actor.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ctx.now.getTime() + ms));

async function existing(ctx: Ctx, table: 'activity' | 'deal', key: string): Promise<string | null> {
  const [r] = await rows<{ id: string }>(ctx.db, sql`select "id" from ${sql.raw(`"${table}"`)} where "import_key" = ${key} and not "is_deleted" limit 1`);
  return r?.id ?? null;
}

const createTask: StepHandler = async (ctx, run, step) => {
  const key = importKey(run, step);
  const had = await existing(ctx, 'activity', key);
  if (had) return done('The task already exists.', had);
  const scope = await scopeOf(ctx, run);
  const title = cap((await render(need(step.config.title, step, 'a title'), scope, 'title')).trim(), 200);
  if (!title) throw invalid(`Step "${step.id}" made an empty task title.`, 'Check the merge tags in the title.');
  const owner = await userFor(ctx, run, step.config.ownerRole ?? 'record_owner', step);
  const mins = step.config.dueInMinutes;
  if (mins != null && !(Number.isFinite(Number(mins)) && Number(mins) >= 0)) throw invalid(`Step "${step.id}": dueInMinutes must be 0 or more.`);
  const type = run.SubjectType as string;
  const task = await logActivity(ctx, {
    type: 'Task', subject: title, links: [{ type: type as 'Contact' | 'Account' | 'Deal', ref: run.SubjectId as string }],
    ...(mins != null ? { dueDate: dateIn(ctx, Number(mins) * MIN) } : {}),
  });
  await update(ctx, 'Activity', task.Id as string, { ImportKey: key, ...(owner !== task.OwnerId ? { OwnerId: owner } : {}) }, { system: true });
  return done('Created a task.', task.Id as string);
};

// ── create_deal ────────────────────────────────────────────────────────────────────────────────────

const createDeal: StepHandler = async (ctx, run, step) => {
  const key = importKey(run, step);
  const had = await existing(ctx, 'deal', key);
  if (had) return done('The deal already exists.', had);
  const scope = await scopeOf(ctx, run);
  const pipelineId = need(step.config.pipelineId, step, 'a pipeline');
  const stageId = need(step.config.stageId, step, 'a stage');
  const stage = await get(ctx, 'PipelineStage', stageId);
  if (stage.PipelineId !== pipelineId) throw invalid(`Step "${step.id}": the stage "${String(stage.Name)}" is not in that pipeline.`, 'Pick a stage of the chosen pipeline.');
  const name = cap((await render(need(step.config.name, step, 'a name'), scope, 'deal name')).trim(), 200);
  if (!name) throw invalid(`Step "${step.id}" made an empty deal name.`, 'Check the merge tags in the name.');
  const cents = step.config.amountCents;
  if (cents != null && !Number.isSafeInteger(Number(cents))) throw invalid(`Step "${step.id}": amountCents must be a whole number of cents.`);
  const contact = scope.contact as Row | null;
  const account = scope.account as Row | null;
  const deal = await create(ctx, 'Deal', {
    Name: name, PipelineId: pipelineId, StageId: stageId, PrimaryContactId: contact?.Id ?? null, AccountId: account?.Id ?? contact?.AccountId ?? null,
    ...(cents != null ? { Amount: Number(cents) } : {}), ImportKey: key,
  });
  return done('Created a deal.', deal.Id as string);
};

// ── notify ─────────────────────────────────────────────────────────────────────────────────────────

const notifyStep: StepHandler = async (ctx, run, step) => {
  const message = cap(need(step.config.message, step, 'a message').trim(), 500);
  const ids = new Set<string>();
  if (Array.isArray(step.config.userIds)) for (const u of step.config.userIds) ids.add(await activeUser(ctx, need(u, step, 'a user')));
  if (step.config.ownerRole) ids.add(await userFor(ctx, run, step.config.ownerRole, step));
  if (!ids.size) throw invalid(`Step "${step.id}" needs people to notify.`, 'Name users or an owner role.');
  const target = { targetType: run.SubjectType as string, targetId: run.SubjectId as string };
  for (const id of ids) {
    if (id === ctx.actor.userId) {
      // notify() skips the caller; an automation's notice to its own activator is a real notice.
      await create(ctx, 'Notification', { UserId: id, Kind: 'System', Name: message.slice(0, 200), Title: message, TargetType: target.targetType, TargetId: target.targetId }, { system: true });
    } else await notify(ctx, id, { kind: 'System', title: message, ...target });
  }
  return done(`Notified ${ids.size} ${ids.size === 1 ? 'person' : 'people'}.`);
};

// ── webhook ────────────────────────────────────────────────────────────────────────────────────────

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
type LookupLike = (host: string) => Promise<string[]>;
const defaultFetch: FetchLike = (url, init) => fetch(url, init);
const defaultLookup: LookupLike = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address);
let transport: { fetch: FetchLike; lookup: LookupLike } = { fetch: defaultFetch, lookup: defaultLookup };
/** Test seam: replaces fetch and DNS lookup for automation webhooks. Returns a function that restores the defaults. */
export function setAutomationWebhookTransport(t: { fetch?: FetchLike; lookup?: LookupLike }): () => void {
  transport = { fetch: t.fetch ?? transport.fetch, lookup: t.lookup ?? transport.lookup };
  return () => { transport = { fetch: defaultFetch, lookup: defaultLookup }; };
}

export const WEBHOOK_JOB = 'auto.webhook';
const WEBHOOK_TRIES = 3;
const WEBHOOK_TIMEOUT_MS = 10_000;
const WEBHOOK_BODY_BYTES = 512;
const WEBHOOK_REQUEST_CHARS = 20_000;
const PRIVATE_NAME = /(^|\.)(localhost|local|localdomain|internal|home|lan|corp)$/;

/** https only, no credentials, and every address the host resolves to must be public. Checked when the step runs and again at delivery. */
async function assertPublicHttps(url: string): Promise<URL> {
  const hint = 'Use a public https address, such as https://example.com/hooks/ops.';
  let u: URL;
  try { u = new URL(url); } catch { throw invalid('That is not a valid web address.', hint); }
  if (u.protocol !== 'https:') throw invalid('Webhook addresses must start with https://.', hint);
  if (u.username || u.password) throw invalid('Webhook addresses cannot contain a user name or password.', hint);
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const refuse = () => invalid('Webhooks cannot point at this machine or a private network.', hint);
  if (!host || PRIVATE_NAME.test(host)) throw refuse();
  if (isIP(host)) { if (isBlockedAddress(host)) throw refuse(); return u; }
  let addrs: string[];
  try { addrs = await transport.lookup(host); } catch { throw invalid('That web address could not be found.', 'Check the host name and try again.'); }
  if (!addrs.length || addrs.some(isBlockedAddress)) throw refuse();
  return u;
}

interface WebhookPayload {
  automationId: string; runId: string; entry: number; stepId: string; version: number; url: string; body: string; contentType: string;
}

const webhookKey = (p: Pick<WebhookPayload, 'runId' | 'entry' | 'stepId'>) => `${p.runId}:${p.entry}:${p.stepId}:wh`;

const webhookStep: StepHandler = async (ctx, run, step) => {
  const url = need(step.config.url, step, 'an address');
  const u = await assertPublicHttps(url);
  const scope = await scopeOf(ctx, run);
  let body: string;
  let contentType = 'application/json';
  if (typeof step.config.bodyTemplate === 'string' && step.config.bodyTemplate.trim()) {
    body = await render(step.config.bodyTemplate, scope, 'webhook body');
    try { JSON.parse(body); } catch { contentType = 'text/plain; charset=utf-8'; }
  } else {
    body = JSON.stringify({ automation: run.AutomationName, runId: run.Id, stepId: step.id, subjectType: run.SubjectType, subjectId: run.SubjectId, occurredAt: ctx.now.toISOString() });
  }
  if (body.length > WEBHOOK_REQUEST_CHARS) throw invalid(`Step "${step.id}": the webhook body is longer than ${WEBHOOK_REQUEST_CHARS} characters.`);
  const payload: WebhookPayload = { automationId: run.AutomationId as string, runId: run.Id as string, entry: Number(run.EntryNumber), stepId: step.id,
    version: Number(run.VersionNumber), url, body, contentType };
  await enqueue(ctx, WEBHOOK_JOB, payload, { dedupeKey: `${WEBHOOK_JOB}:${webhookKey(payload)}`, maxAttempts: WEBHOOK_TRIES });
  return done(`Queued a call to ${u.hostname}.`);
};

/** A try that did not get a 2xx: its message is the step-log detail. */
class WebhookFailed extends Error {}

/** The first `max` bytes of a response body, as text. The body is never parsed. */
async function firstBytes(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let got = 0;
  try {
    while (got < max) {
      const { done: end, value } = await reader.read();
      if (end || !value) break;
      chunks.push(value.subarray(0, max - got));
      got += Math.min(value.length, max - got);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(Buffer.concat(chunks)).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ');
}

const logWebhook = (ctx: Ctx, p: WebhookPayload, outcome: 'Done' | 'Failed', detail: string) => ledger.append(ctx, 'AutomationStepLog', [{
  RunId: p.runId, AutomationId: p.automationId, StepId: p.stepId, VersionNumber: p.version, Outcome: outcome, Detail: cap(detail, 500),
  OccurredAt: ctx.now.toISOString(), StepKey: webhookKey(p),
}]);

async function deliverWebhook(ctx: Ctx, p: WebhookPayload, _job: JobInfo): Promise<void> {
  try {
    await assertPublicHttps(p.url); // the address may resolve differently now
  } catch (e) {
    await logWebhook(ctx, p, 'Failed', `Not sent: ${e instanceof Error ? e.message : 'the address is not allowed.'}`);
    return; // retrying cannot help
  }
  let res: Response;
  try {
    res = await transport.fetch(p.url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS), body: p.body,
      headers: { 'content-type': p.contentType, 'user-agent': 'Practice-Ops-Automation/1', 'x-ops-run': p.runId },
    });
  } catch (e) {
    throw new WebhookFailed(`No answer: ${e instanceof Error ? e.message || e.name : 'network error'}`);
  }
  const seen = await firstBytes(res, WEBHOOK_BODY_BYTES);
  const detail = `HTTP ${res.status}${seen ? `: ${seen}` : ''}`;
  if (res.status < 200 || res.status >= 300) throw new WebhookFailed(detail);
  await logWebhook(ctx, p, 'Done', detail);
}

register<WebhookPayload>(WEBHOOK_JOB, deliverWebhook, {
  // Runs after the last failed try, in its own transaction.
  async onFailure(ctx, p, _job, error, final) {
    if (!final) return;
    await logWebhook(ctx, p, 'Failed', error instanceof WebhookFailed ? `${error.message} (after ${WEBHOOK_TRIES} tries)` : `The call failed after ${WEBHOOK_TRIES} tries.`);
  },
});

// ── lists ──────────────────────────────────────────────────────────────────────────────────────────

const listAdd: StepHandler = async (ctx, run, step) => {
  const r = await addToList(ctx, need(step.config.listId, step, 'a list'), [contactOf(run, step)]);
  return done(r.added ? 'Added to the list.' : 'Already on the list.');
};
const listRemove: StepHandler = async (ctx, run, step) => {
  const r = await removeFromList(ctx, need(step.config.listId, step, 'a list'), [contactOf(run, step)]);
  return done(r.removed ? 'Removed from the list.' : 'Was not on the list.');
};

// ── sequences ──────────────────────────────────────────────────────────────────────────────────────

const REASONS: Record<string, string> = { already_in_sequence: 'Already in a sequence of this kind.', invalid_address: 'The contact has no usable email address.', contact_deleted: 'The contact was deleted.' };

const sequenceEnroll: StepHandler = async (ctx, run, step) => {
  const contactId = contactOf(run, step);
  const sequenceId = need(step.config.sequenceId, step, 'a sequence');
  const res = await enroll(ctx, { sequenceId, contactIds: [contactId], now: ctx.now });
  const skip = res.skipped[0];
  if (skip) return skipped(`Not enrolled: ${REASONS[skip.reason] ?? skip.reason.replace(/_/g, ' ')}`);
  // The same gate the first send will meet (when the first step sends): a contact it blocks (suppressed, unsubscribed) is taken out again.
  const [e] = await rows<{ id: string; step_number: number; kind: string; step_type: string | null }>(ctx.db, sql`select e."id", e."step_number", e."kind", s."type" as "step_type"
    from "enrollment" e left join "sequence_step" s on s."sequence_id" = e."sequence_id" and s."step_number" = e."step_number" and not s."is_deleted"
    where e."sequence_id" = ${sequenceId} and e."contact_id" = ${contactId} and e."status" in ('Active', 'Paused') limit 1`);
  const [c] = await rows<{ email: string | null }>(ctx.db, sql`select "email" from "contact" where "id" = ${contactId}`);
  if (e && c?.email && (e.step_type === 'AutoEmail' || e.step_type === 'ManualEmail')) {
    const [d] = await evaluate(ctx, [{ source: { enrollmentId: e.id, stepNumber: e.step_number }, contactId, address: c.email, channel: e.kind === 'Sales' ? 'Gmail' : 'Ses', now: ctx.now }]);
    if (d?.outcome === 'block') {
      await exitEnrollment(ctx, e.id, `Automation ${text(run.AutomationName)}: ${d.reason}`);
      return skipped(`Not enrolled: ${d.detail}`);
    }
  }
  return done('Enrolled in the sequence.');
};

const sequenceExit: StepHandler = async (ctx, run, step) => {
  const contactId = contactOf(run, step);
  const sequenceId = need(step.config.sequenceId, step, 'a sequence');
  const [e] = await rows<{ id: string }>(ctx.db, sql`select "id" from "enrollment" where "sequence_id" = ${sequenceId} and "contact_id" = ${contactId}
    and "status" in ('Active', 'Paused') limit 1`);
  if (!e) return skipped('Not in that sequence.');
  await exitEnrollment(ctx, e.id, `Automation ${text(run.AutomationName)}`);
  return done('Exited the sequence.');
};

// ── Registry ───────────────────────────────────────────────────────────────────────────────────────

const HANDLERS: Partial<Record<StepType, StepHandler>> = {
  set_field: setField, create_task: createTask, create_deal: createDeal, notify: notifyStep, webhook: webhookStep,
  list_add: listAdd, list_remove: listRemove, sequence_enroll: sequenceEnroll, sequence_exit: sequenceExit,
};
for (const [type, handler] of Object.entries(HANDLERS) as [StepType, StepHandler][]) registerStep(type, handler);
