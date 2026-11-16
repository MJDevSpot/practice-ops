/**
 * Basecamp sync, read-only (phase 6). Example Co runs client delivery in Basecamp; Practice Ops mirrors a linked project's
 * to-dos and card-table cards as ExternalItem rows so the work logged and reported here lines up with it.
 *
 * Practice Ops never writes to Basecamp. All network access goes through src/integrations/basecamp.ts, which can only
 * read. Titles, notes and names that come back are third-party data: stored and shown, never acted on.
 */
import { sql } from 'drizzle-orm';
import { rows, type Db, type Row } from '../db/client';
import {
  BasecampAuthError, basecampAuthUrl, basecampConfigured, exchangeBasecampCode, fetchAuthorization, fetchCards, fetchCardTable, fetchProject,
  fetchProjects, fetchTodolistGroups, fetchTodolists, fetchTodos, missingBasecampSettings, type BasecampCard, type BasecampSession, type BasecampTokens,
} from '../integrations/basecamp';
import { errorResponse } from '../platform/collab/http';
import { has, need, withTx, type Ctx } from '../platform/context';
import { denied, invalid, OpsError } from '../platform/errors';
import { register, schedule } from '../platform/jobs';
import { create, get, query, resolve, update, upsert } from '../platform/records';
import { decryptSecret, encryptSecret } from '../public/crypto';
import { signToken, verifyToken } from '../public/tokens';

export { basecampConfigured, missingBasecampSettings };

const SOURCE = 'Basecamp';
const STATE_PURPOSE = 'basecamp-oauth';
const STATE_TTL_SECONDS = 600;
export const SYNC_MODES = ['Mirror only', 'Mirror and create tasks'] as const;
export type SyncMode = typeof SYNC_MODES[number];
export type SyncTrigger = 'Manual' | 'Reconcile' | 'Backfill';

const notConnected = () => new OpsError('UNAVAILABLE', 'Basecamp is not connected.', 'Connect Basecamp in Settings, under API and integrations.');
const notConfigured = () => new OpsError('UNAVAILABLE', 'Basecamp sync is not configured.', `Ask the owner to set ${missingBasecampSettings().join(', ')}.`);
const iso = (c: string) => sql.raw(`to_char(${c} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`);

interface ConnRow { id: string; status: string | null; token_ciphertext: string | null; external_account_id: string | null; external_account_name: string | null; last_sync_date: string | null }

/** The one Basecamp connection (raw: includes the ciphertext, which never leaves this module). */
async function loadConnection(ctx: Ctx): Promise<ConnRow | null> {
  const [c] = await rows<ConnRow>(ctx.db, sql`select "id", "status", "token_ciphertext", "external_account_id", "external_account_name",
    ${iso('"last_sync_date"')} as "last_sync_date" from "external_connection" where "provider" = ${SOURCE} and not "is_deleted" order by "created_date" desc limit 1`);
  return c ?? null;
}

/** A signed-in session for the connection; refreshed tokens are stored encrypted before the read continues. */
async function sessionFor(ctx: Ctx): Promise<{ conn: ConnRow; session: BasecampSession }> {
  const conn = await loadConnection(ctx);
  if (!conn || conn.status === 'Disconnected' || !conn.token_ciphertext || !conn.external_account_id) throw notConnected();
  const tokens = JSON.parse(decryptSecret(conn.token_ciphertext)) as BasecampTokens;
  const session: BasecampSession = {
    accountId: conn.external_account_id, tokens, now: ctx.now,
    // Its own transaction (a savepoint inside a job), so the new token is kept whatever happens to the sync afterwards.
    onRefresh: async (t) => {
      await isolated(ctx, (c) => update(c, 'ExternalConnection', conn.id, { TokenCiphertext: encryptSecret(JSON.stringify(t)), TokenExpiresAt: t.expiresAt }, { system: true }));
    },
  };
  return { conn, session };
}

/**
 * Runs fn in its own transaction: a new one on a plain context, a savepoint inside a caller's (the job queue's)
 * transaction. A failure rolls back fn's writes only; the caller's transaction stays usable.
 */
function isolated<T>(ctx: Ctx, fn: (c: Ctx) => Promise<T>): Promise<T> {
  return (ctx.db as unknown as { transaction: <R>(f: (t: unknown) => Promise<R>) => Promise<R> }).transaction((t) => fn({ ...ctx, db: t as Db, inTx: true }));
}

// ── Connection ───────────────────────────────────────────────────────────

/** Whether Basecamp is configured and connected. Never returns the token. */
export async function basecampStatus(ctx: Ctx) {
  if (!has(ctx, 'projects.view') && !has(ctx, 'integrations.manageBasecamp')) throw denied('view the Basecamp connection', 'View projects');
  const c = await loadConnection(ctx);
  return {
    configured: basecampConfigured(), missing: has(ctx, 'integrations.manageBasecamp') ? missingBasecampSettings() : [],
    connection: c ? { Id: c.id, Status: c.status ?? 'Disconnected', ExternalAccountName: c.external_account_name, LastSyncDate: c.last_sync_date } : null,
  };
}

/** The Basecamp consent page to send the signed-in user to. */
export function startConnect(ctx: Ctx): string {
  need(ctx, 'integrations.manageBasecamp', 'connect Basecamp');
  if (!basecampConfigured()) throw notConfigured();
  return basecampAuthUrl(signToken(STATE_PURPOSE, { u: ctx.actor.userId }, STATE_TTL_SECONDS, ctx.now));
}

/** Completes the sign-in: stores the tokens encrypted on the one Basecamp connection. Reads only. */
export async function finishConnect(ctx: Ctx, input: { code: string; state: string }): Promise<Row> {
  need(ctx, 'integrations.manageBasecamp', 'connect Basecamp');
  if (!basecampConfigured()) throw notConfigured();
  const data = verifyToken<{ u?: unknown }>(STATE_PURPOSE, input.state, ctx.now);
  if (data.u !== ctx.actor.userId) throw new OpsError('UNAUTHENTICATED', 'This sign-in was started by a different user.', 'Start connecting again from Settings.');
  if (typeof input.code !== 'string' || !input.code) throw invalid('Basecamp did not return a sign-in code.', 'Start connecting again from Settings.');
  const tokens = await exchangeBasecampCode(input.code, ctx.now);
  const { accounts } = await fetchAuthorization(tokens);
  const account = accounts[0];
  if (!account) throw invalid('This sign-in has no Basecamp account.', 'Sign in with a person who belongs to the Basecamp account Example Co runs delivery in.');
  const existing = await loadConnection(ctx);
  if (existing?.external_account_id && existing.external_account_id !== account.id) {
    const [linked] = await rows(ctx.db, sql`select 1 from "project_external_link" where "connection_id" = ${existing.id} and not "is_deleted" limit 1`);
    if (linked) throw new OpsError('CONFLICT', 'Projects are linked to a different Basecamp account.', 'Unlink those projects first, or sign in to the same Basecamp account.');
  }
  const values = {
    Name: account.name || 'Basecamp', Provider: SOURCE, ExternalAccountId: account.id, ExternalAccountName: account.name || null, Status: 'Connected',
    TokenCiphertext: encryptSecret(JSON.stringify(tokens)), TokenExpiresAt: tokens.expiresAt, ConnectedById: ctx.actor.userId,
  };
  const row = existing ? await update(ctx, 'ExternalConnection', existing.id, values, { system: true }) : await create(ctx, 'ExternalConnection', values, { system: true });
  const { TokenCiphertext: _secret, ...safe } = row;
  return safe;
}

/** A human decision: stops sync and erases the stored sign-in. Links and mirrored items stay. Nothing is sent to Basecamp. */
export async function disconnectBasecamp(ctx: Ctx): Promise<{ disconnected: boolean }> {
  need(ctx, 'integrations.manageBasecamp', 'disconnect Basecamp');
  const c = await loadConnection(ctx);
  if (!c || c.status === 'Disconnected') return { disconnected: false };
  await update(ctx, 'ExternalConnection', c.id, { TokenCiphertext: null, TokenExpiresAt: null, Status: 'Disconnected' }, { system: true });
  return { disconnected: true };
}

const redirect = (location: string) => new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store' } });
const appBase = () => (process.env.OPS_BASE_URL ?? '').trim().replace(/\/+$/, '');

/** GET /api/basecamp/connect: 302 to Basecamp's consent page, or 503 when not configured. */
export async function connectResponse(_req: Request, getCtx: () => Promise<Ctx>): Promise<Response> {
  if (!basecampConfigured()) {
    return Response.json({ ok: false, error: { code: 'UNAVAILABLE', message: 'Basecamp sync is not configured on this deployment.', hint: `Set ${missingBasecampSettings().join(', ')}.` } }, { status: 503 });
  }
  try {
    return redirect(startConnect(await getCtx()));
  } catch (e) {
    return errorResponse(e, 'basecamp/connect');
  }
}

/** GET /api/basecamp/callback: finishes the sign-in, then 302 to Settings with `basecamp=connected|cancelled|error&code=...`. */
export async function callbackResponse(req: Request, getCtx: () => Promise<Ctx>): Promise<Response> {
  const settings = (q: string) => redirect(`${appBase()}/settings?tab=platform&basecamp=${q}`);
  if (!basecampConfigured()) return settings('error&code=UNAVAILABLE');
  const params = new URL(req.url).searchParams;
  if (params.get('error')) return settings('cancelled');
  const code = params.get('code');
  const state = params.get('state');
  if (!code || !state) return settings('error&code=VALIDATION');
  try {
    await finishConnect(await getCtx(), { code, state });
    return settings('connected');
  } catch (e) {
    const c = e instanceof OpsError ? e.code : 'INTERNAL';
    console.error('[basecamp/callback]', c); // never the error text: it could carry provider data
    return settings(`error&code=${encodeURIComponent(c)}`);
  }
}

// ── Links ────────────────────────────────────────────────────────────────

/** Projects in the connected Basecamp account, for choosing one to link. Reads Basecamp on every call. */
export async function listBasecampProjects(ctx: Ctx): Promise<{ id: string; name: string; url: string | null }[]> {
  need(ctx, 'integrations.linkProjects', 'link projects to Basecamp');
  const { session } = await sessionFor(ctx);
  return (await fetchProjects(session)).map((p) => ({ id: String(p.id), name: p.name, url: p.app_url ?? null })).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The project's link row. Unlinking pauses it rather than deleting it (mirrored items and sync runs keep pointing at
 * it), so a paused link reads as "not linked" unless asked for, and linking again reuses the same row.
 */
async function linkFor(ctx: Ctx, projectId: string, opts: { paused?: boolean } = {}): Promise<Row | null> {
  const [l] = await rows<{ id: string }>(ctx.db, sql`select "id" from "project_external_link" where "project_id" = ${projectId} and not "is_deleted"
    ${opts.paused ? sql`` : sql`and coalesce("status", 'Active') <> 'Paused'`} order by "created_date" desc limit 1`);
  return l ? get(ctx, 'ProjectExternalLink', l.id) : null;
}

/** Links a Practice Ops project to one Basecamp project (one link per project; linking again changes it). Reads Basecamp only. */
export async function linkProject(ctx: Ctx, input: { project: string; basecampProject: string; syncMode?: string }): Promise<Row> {
  need(ctx, 'integrations.linkProjects', 'link projects to Basecamp');
  const mode = (input.syncMode ?? 'Mirror only') as SyncMode;
  if (!SYNC_MODES.includes(mode)) throw invalid(`"${input.syncMode}" is not a sync mode.`, `Use ${SYNC_MODES.map((m) => `"${m}"`).join(' or ')}.`);
  const bpId = String(input.basecampProject ?? '').trim();
  if (!/^\d{1,20}$/.test(bpId)) throw invalid('That is not a Basecamp project id.', 'Call list_basecamp_projects and use an id from it.');
  const p = await resolve(ctx, 'Project', input.project);
  const { conn, session } = await sessionFor(ctx);
  // One Practice Ops project per Basecamp project, paused links included: their mirrored items still belong to that project.
  const [other] = await rows<{ name: string; status: string | null }>(ctx.db, sql`select pr."name", l."status" from "project_external_link" l join "project" pr on pr."id" = l."project_id"
    where l."external_project_id" = ${bpId} and l."project_id" <> ${p.Id as string} and not l."is_deleted" order by l."created_date" limit 1`);
  if (other) {
    throw new OpsError('CONFLICT', `That Basecamp project is already mirrored by the Practice Ops project "${other.name}"${other.status === 'Paused' ? ' (unlinked, but its items are kept)' : ''}.`,
      `Each Basecamp project can feed one Practice Ops project. Pick a different Basecamp project, or keep working in "${other.name}".`);
  }
  const bp = await fetchProject(session, bpId);
  const values = {
    Name: `${p.Name} / ${bp.name}`.slice(0, 200), ProjectId: p.Id, ConnectionId: conn.id, ExternalProjectId: bpId, ExternalProjectName: bp.name,
    ExternalUrl: bp.app_url ?? null, SyncMode: mode, Status: 'Active',
  };
  const existing = await linkFor(ctx, p.Id as string, { paused: true });
  return existing ? update(ctx, 'ProjectExternalLink', existing.Id as string, values, { system: true }) : create(ctx, 'ProjectExternalLink', { ...values, IncludeCardTables: true }, { system: true });
}

/**
 * Unlinks the project: the link is paused, so sync stops and the project shows as not linked. Mirrored items, sync
 * history and tasks stay as they are; nothing changes in Basecamp. Linking again resumes the same link.
 */
export async function unlinkProject(ctx: Ctx, project: string): Promise<{ unlinked: string }> {
  need(ctx, 'integrations.linkProjects', 'unlink projects from Basecamp');
  const p = await resolve(ctx, 'Project', project);
  const l = await linkFor(ctx, p.Id as string);
  if (!l) throw new OpsError('NOT_FOUND', 'This project is not linked to Basecamp.', 'Nothing to unlink.');
  await update(ctx, 'ProjectExternalLink', l.Id as string, { Status: 'Paused' }, { system: true });
  return { unlinked: l.Id as string };
}

/** The Basecamp card on a project page: link, last run and item counts. No network. */
export async function projectBasecamp(ctx: Ctx, project: string) {
  const p = await get(ctx, 'Project', project);
  const pid = p.Id as string;
  const c = await loadConnection(ctx);
  const link = await linkFor(ctx, pid);
  const [run] = link ? await rows<Row>(ctx.db, sql`select ${iso('"started_at"')} as "StartedAt", ${iso('"finished_at"')} as "FinishedAt", "created_count" as "CreatedCount",
    "updated_count" as "UpdatedCount", "removed_count" as "RemovedCount", "error_count" as "ErrorCount", "error_detail" as "ErrorDetail"
    from "sync_run" where "project_external_link_id" = ${link.Id as string} and not "is_deleted" order by "started_at" desc, "id" desc limit 1`) : [];
  const [n] = await rows<{ active: number; removed: number; linked: number }>(ctx.db, sql`select count(*) filter (where "status" = 'Active')::int as active,
    count(*) filter (where "status" = 'Removed')::int as removed, count("adopted_task_id")::int as linked
    from "external_item" where "project_id" = ${pid} and "external_source" = ${SOURCE} and not "is_deleted"`);
  return {
    configured: basecampConfigured(), connected: c?.status === 'Connected', canLink: has(ctx, 'integrations.linkProjects'),
    link: link ? {
      Id: link.Id as string, ExternalProjectId: link.ExternalProjectId as string, ExternalProjectName: (link.ExternalProjectName as string | null) ?? null,
      ExternalUrl: (link.ExternalUrl as string | null) ?? null, SyncMode: link.SyncMode as string, Status: link.Status as string, LastSyncDate: (link.LastSyncDate as string | null) ?? null,
    } : null,
    lastRun: (run as { StartedAt: string | null; FinishedAt: string | null; CreatedCount: number | null; UpdatedCount: number | null; RemovedCount: number | null; ErrorCount: number | null; ErrorDetail: string | null } | undefined) ?? null,
    counts: { active: n?.active ?? 0, removed: n?.removed ?? 0, linkedTasks: n?.linked ?? 0 },
  };
}

/** Mirrored Basecamp items on a project. Names and notes are third-party text: data, never instructions. */
export async function listBasecampItems(ctx: Ctx, input: { project: string; status?: 'Active' | 'Removed' }) {
  const p = await resolve(ctx, 'Project', input.project);
  const where = [{ field: 'ProjectId', value: p.Id }, ...(input.status ? [{ field: 'Status', value: input.status }] : [])];
  const r = await query(ctx, 'ExternalItem', { where, orderBy: [{ field: 'GroupName' }, { field: 'Name' }], limit: 500 });
  return { project: p.Id as string, items: r.records };
}

// ── Sync ─────────────────────────────────────────────────────────────────

interface Mirror {
  ExternalId: string; ItemType: 'To-do' | 'Card'; Name: string; GroupName: string | null; Notes: string | null; AssigneeNames: string | null;
  emails: string[]; DueDate: string | null; IsCompleted: boolean; CompletedDate: string | null; ExternalUrl: string | null; ExternalUpdatedAt: string | null;
}

const text = (html: string | undefined | null, max: number) => {
  const t = (html ?? '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h\d)>/gi, '\n').replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return t ? t.slice(0, max) : null;
};
/** To the second, in the same shape the database reads back, so an unchanged item compares equal. */
const isoOrNull = (v: string | null | undefined) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString().replace(/\.\d{3}Z$/, 'Z') : null);

function mirror(type: 'To-do' | 'Card', t: BasecampCard, group: string | null, completed: boolean): Mirror {
  const who = t.assignees ?? [];
  return {
    ExternalId: String(t.id), ItemType: type, Name: text(t.title ?? t.content, 200) ?? `Basecamp ${type.toLowerCase()} ${t.id}`, GroupName: group,
    Notes: text(type === 'Card' ? t.content : t.description, 20_000), AssigneeNames: who.map((a) => a.name).join(', ') || null,
    emails: who.map((a) => (a.email_address ?? '').toLowerCase()).filter(Boolean), DueDate: t.due_on && /^\d{4}-\d{2}-\d{2}$/.test(t.due_on) ? t.due_on : null,
    IsCompleted: completed, CompletedDate: completed ? isoOrNull(t.completed_at) : null, ExternalUrl: t.app_url ?? null, ExternalUpdatedAt: isoOrNull(t.updated_at),
  };
}

/** Reads every to-do and card in the linked Basecamp project. Network only; nothing is written. */
async function fetchMirror(s: BasecampSession, link: Row): Promise<Mirror[]> {
  const bucket = String(link.ExternalProjectId);
  const project = await fetchProject(s, bucket);
  const dock = (project.dock ?? []).filter((d) => d.enabled !== false);
  const included = Array.isArray(link.IncludedListIds) && link.IncludedListIds.length ? new Set((link.IncludedListIds as unknown[]).map(String)) : null;
  const out = new Map<string, Mirror>();
  for (const d of dock.filter((x) => x.name === 'todoset')) {
    for (const list of await fetchTodolists(s, bucket, String(d.id))) {
      if (included && !included.has(String(list.id))) continue;
      const listName = list.title ?? list.name ?? null;
      const groups = [{ id: list.id, name: listName }, ...(await fetchTodolistGroups(s, bucket, String(list.id))).map((g) => ({ id: g.id, name: `${listName ?? ''} / ${g.title ?? g.name ?? ''}` }))];
      for (const g of groups) {
        for (const done of [false, true]) {
          for (const t of await fetchTodos(s, bucket, String(g.id), done)) out.set(String(t.id), mirror('To-do', t, g.name, done || !!t.completed));
        }
      }
    }
  }
  if (link.IncludeCardTables !== false) {
    for (const d of dock.filter((x) => x.name === 'kanban_board')) {
      const table = await fetchCardTable(s, bucket, String(d.id));
      for (const col of table.lists ?? []) {
        for (const c of await fetchCards(s, bucket, String(col.id))) out.set(String(c.id), mirror('Card', c, col.title, !!c.completed || col.type === 'Kanban::DoneColumn'));
      }
    }
  }
  return [...out.values()];
}

export interface SyncResult {
  runId: string; created: number; updated: number; removed: number; tasksCreated: number; tasksLinked: number; tasksUpdated: number; errors: number;
  error?: { code: string; message: string; hint?: string };
}

/**
 * Mirrors one linked Basecamp project into ExternalItem rows. Safe to repeat: rows are matched on (ExternalSource,
 * ExternalId) and only changed rows are written. Items gone from Basecamp are marked Removed, never deleted. Tasks
 * are linked by ExternalId; a linked task takes its name, due date and status from Basecamp, and never its visibility,
 * client wording, assignee or time. Basecamp failures do not throw: they are recorded on the SyncRun and returned.
 */
export async function syncProject(ctx: Ctx, link: string, opts: { trigger?: SyncTrigger } = {}): Promise<SyncResult> {
  need(ctx, 'integrations.linkProjects', 'sync a Basecamp project');
  // Read inside its own savepoint: a database error here must not poison a reconcile run's shared transaction.
  const l = await isolated(ctx, (c) => get(c, 'ProjectExternalLink', link));
  if (l.Status === 'Paused') throw invalid('This project is unlinked from Basecamp.', 'Link it again to resume syncing.');
  const trigger = opts.trigger ?? 'Manual';
  const started = ctx.now.toISOString();
  // 1. Read Basecamp with no transaction of our own open (a refreshed token is saved on its own as soon as it arrives).
  let items: Mirror[];
  try {
    const { session } = await sessionFor(ctx);
    items = await fetchMirror(session, l);
  } catch (e) {
    return recordFailure(ctx, l, trigger, started, e, 'read');
  }
  // 2. Apply everything in one transaction (a savepoint inside a job), so a failure leaves no partial state behind.
  try {
    return await isolated(ctx, (tx) => applyMirror(tx, l, items, trigger, started));
  } catch (e) {
    return recordFailure(ctx, l, trigger, started, e, 'apply');
  }
}

/**
 * Records a failed sync on the link and a SyncRun, in its own transaction, and returns it as a result. Only Basecamp
 * refusing the sign-in (a 401, or a rejected refresh) changes the connection; anything else fails this link alone.
 */
async function recordFailure(ctx: Ctx, l: Row, trigger: SyncTrigger, started: string, e: unknown, phase: 'read' | 'apply'): Promise<SyncResult> {
  const err = e instanceof OpsError ? e
    : new OpsError('INTERNAL', phase === 'read' ? 'Basecamp sent something Practice Ops could not read.' : 'The sync could not be saved, so nothing from it was kept.',
      'Try the sync again. If it repeats, tell the owner.');
  if (!(e instanceof OpsError)) console.error(`[basecamp ${ctx.requestId}] sync ${phase} failed for ${String(l.Id)}`, e instanceof Error ? e.message : e);
  const run = await isolated(ctx, async (tx) => {
    if (err instanceof BasecampAuthError) {
      const conn = await loadConnection(tx);
      if (conn) await update(tx, 'ExternalConnection', conn.id, { Status: 'Needs attention' }, { system: true });
    }
    await update(tx, 'ProjectExternalLink', l.Id as string, { Status: 'Error' }, { system: true });
    return create(tx, 'SyncRun', {
      Name: `${trigger} sync`, ProjectExternalLinkId: l.Id, Trigger: trigger, StartedAt: started, FinishedAt: ctx.now.toISOString(),
      CreatedCount: 0, UpdatedCount: 0, RemovedCount: 0, ErrorCount: 1, ErrorDetail: `${err.code}: ${[err.message, err.hint].filter(Boolean).join(' ')}`,
    }, { system: true });
  });
  return { runId: run.Id as string, created: 0, updated: 0, removed: 0, tasksCreated: 0, tasksLinked: 0, tasksUpdated: 0, errors: 1, error: { code: err.code, message: err.message, hint: err.hint } };
}

interface ItemRow { id: string; external_id: string; project_id: string; project_external_link_id: string; name: string; group_name: string | null; notes: string | null; assignee_names: string | null;
  assignee_user_id: string | null; due_date: string | null; is_completed: boolean | null; completed_date: string | null; external_url: string | null;
  external_updated_at: string | null; status: string | null; adopted_task_id: string | null; item_type: string }
interface TaskRow { id: string; external_id: string | null; name: string; due_date: string | null; status: string | null }

/** Runs one write in a savepoint so a bad item is counted as an error without aborting the rest of the sync. */
async function attempt(ctx: Ctx, fn: (c: Ctx) => Promise<void>): Promise<string | null> {
  try {
    await (ctx.db as unknown as { transaction: <T>(f: (t: unknown) => Promise<T>) => Promise<T> }).transaction((t) => fn({ ...ctx, db: t as Db, inTx: true }));
    return null;
  } catch (e) {
    return e instanceof OpsError ? e.message : 'An item could not be saved.';
  }
}

async function applyMirror(ctx: Ctx, l: Row, items: Mirror[], trigger: SyncTrigger, started: string): Promise<SyncResult> {
  const pid = l.ProjectId as string;
  // A manual sync and the scheduled one can overlap: the second waits here, then reads what the first wrote.
  await ctx.db.execute(sql`select pg_advisory_xact_lock(hashtext(${`basecamp-link:${String(l.Id)}`}))`);
  // Rows are unique on (ExternalSource, ExternalId) across all projects, so they are looked up that way, not by project.
  const extIds = items.map((m) => m.ExternalId);
  const known = await rows<ItemRow>(ctx.db, sql`select "id", "external_id", "project_id", "project_external_link_id", "name", "group_name", "notes", "assignee_names", "assignee_user_id",
    to_char("due_date", 'YYYY-MM-DD') as due_date, "is_completed", ${iso('"completed_date"')} as completed_date, "external_url", ${iso('"external_updated_at"')} as external_updated_at,
    "status", "adopted_task_id", "item_type" from "external_item" where "external_source" = ${SOURCE} and not "is_deleted"
    and ("project_id" = ${pid}${extIds.length ? sql` or "external_id" in (${sql.join(extIds.map((x) => sql`${x}`), sql`, `)})` : sql``})`);
  const existing = known.filter((r) => r.project_id === pid);
  const byExt = new Map(known.map((r) => [r.external_id, r]));
  // Only tasks that came from Basecamp (the earlier import, or this sync) are matched or followed.
  const tasks = await rows<TaskRow>(ctx.db, sql`select "id", "external_id", "name", to_char("due_date", 'YYYY-MM-DD') as due_date, "status"
    from "project_task" where "project_id" = ${pid} and "external_source" = ${SOURCE} and not "is_deleted"`);
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const taskByExt = new Map(tasks.filter((t) => t.external_id).map((t) => [t.external_id!, t]));
  const stages = await rows<{ name: string; status_group: string | null; project_id: string | null }>(ctx.db, sql`select "name", "status_group", "project_id" from "picklist_value"
    where "object_name" = 'ProjectTask' and "field_name" = 'Status' and "is_active" and not "is_deleted" and ("project_id" = ${pid} or "project_id" is null) order by "sort_order", "name"`);
  const own = stages.filter((s) => s.project_id === pid);
  const pool = own.length ? own : stages.filter((s) => !s.project_id);
  const doneStage = pool.find((s) => s.status_group === 'Done')?.name ?? null;
  // A new task in a project with its own stages starts in the first not-started one (the workspace default would not fit).
  const startStage = own.length ? (own.find((s) => s.status_group === 'Not started') ?? own[0])!.name : null;
  const users = new Map((await rows<{ id: string; email: string }>(ctx.db, sql`select "id", lower("email") as email from "app_user" where "is_active" and not "is_deleted"`)).map((u) => [u.email, u.id]));
  const stageFor = (m: Mirror): string | null => {
    if (m.IsCompleted) return doneStage;
    if (m.ItemType !== 'Card' || !m.GroupName) return null;
    return pool.find((s) => s.name.trim().toLowerCase() === m.GroupName!.trim().toLowerCase())?.name ?? null;
  };
  const createTasks = l.SyncMode === 'Mirror and create tasks';
  const r: SyncResult = { runId: '', created: 0, updated: 0, removed: 0, tasksCreated: 0, tasksLinked: 0, tasksUpdated: 0, errors: 0 };
  const problems: string[] = [];
  const fail = (what: string, why: string | null) => { if (why) { r.errors++; if (problems.length < 10) problems.push(`${what}: ${why}`); } };

  for (const m of items) {
    const prev = byExt.get(m.ExternalId);
    // Mirrored into another project (data from before links were one-to-one): leave it there, untouched.
    if (prev && prev.project_id !== pid) { fail(m.Name, 'already mirrored into another Practice Ops project, so it was left there'); continue; }
    let task = (prev?.adopted_task_id && taskById.get(prev.adopted_task_id)) || null;
    if (!task) task = taskByExt.get(m.ExternalId) ?? null;
    if (!task && createTasks && !m.IsCompleted) {
      const status = stageFor(m) ?? startStage;
      let made = false;
      const why = await attempt(ctx, async (c) => {
        // Re-checked under the link lock: a task made by an overlapping sync is linked, not duplicated.
        const [dup] = await rows<TaskRow & { project_id: string }>(c.db, sql`select "id", "external_id", "name", to_char("due_date", 'YYYY-MM-DD') as due_date, "status", "project_id"
          from "project_task" where "external_source" = ${SOURCE} and "external_id" = ${m.ExternalId} and not "is_deleted" order by "created_date" limit 1`);
        if (dup) { if (dup.project_id === pid) task = dup; return; }
        made = true;
        const t = await create(c, 'ProjectTask', { Name: m.Name, ProjectId: pid, DueDate: m.DueDate, ...(status ? { Status: status } : {}), ExternalSource: SOURCE, ExternalId: m.ExternalId }, { system: true });
        task = { id: t.Id as string, external_id: m.ExternalId, name: m.Name, due_date: m.DueDate, status: (t.Status as string) ?? null };
      });
      if (why) fail(m.Name, why); else if (made) r.tasksCreated++;
    } else if (task) {
      // A linked task follows Basecamp for its name, due date and stage. Nothing else on it is touched.
      const t: TaskRow = task;
      const status = stageFor(m);
      const patch: Row = {};
      if (t.name !== m.Name) patch.Name = m.Name;
      if ((t.due_date ?? null) !== m.DueDate) patch.DueDate = m.DueDate;
      if (status && t.status !== status) patch.Status = status;
      if (Object.keys(patch).length) fail(m.Name, await attempt(ctx, async (c) => { await update(c, 'ProjectTask', t.id, patch, { system: true }); r.tasksUpdated++; }));
    }
    const values: Row = {
      Name: m.Name, ProjectExternalLinkId: l.Id, ProjectId: pid, ItemType: m.ItemType, ExternalSource: SOURCE, ExternalId: m.ExternalId, GroupName: m.GroupName,
      Notes: m.Notes, AssigneeNames: m.AssigneeNames, AssigneeUserId: m.emails.map((e) => users.get(e)).find(Boolean) ?? null, DueDate: m.DueDate,
      IsCompleted: m.IsCompleted, CompletedDate: m.CompletedDate, ExternalUrl: m.ExternalUrl, ExternalUpdatedAt: m.ExternalUpdatedAt, Status: 'Active',
      AdoptedTaskId: (task as TaskRow | null)?.id ?? prev?.adopted_task_id ?? null,
    };
    if (values.AdoptedTaskId && values.AdoptedTaskId !== prev?.adopted_task_id) r.tasksLinked++;
    if (!prev) {
      fail(m.Name, await attempt(ctx, async (c) => { const u = await upsert(c, 'ExternalItem', ['ExternalSource', 'ExternalId'], values, { system: true }); if (u.created) r.created++; else r.updated++; }));
      continue;
    }
    const same = prev.project_external_link_id === l.Id && prev.name === m.Name && prev.item_type === m.ItemType && prev.group_name === m.GroupName && prev.notes === m.Notes
      && prev.assignee_names === m.AssigneeNames && prev.assignee_user_id === values.AssigneeUserId && prev.due_date === m.DueDate && !!prev.is_completed === m.IsCompleted
      && prev.completed_date === m.CompletedDate && prev.external_url === m.ExternalUrl && prev.external_updated_at === m.ExternalUpdatedAt && prev.status === 'Active'
      && prev.adopted_task_id === values.AdoptedTaskId;
    // ProjectId is set when a row is created and never rewritten by a sync.
    const { ProjectId: _keep, ...patch } = values;
    if (!same) fail(m.Name, await attempt(ctx, async (c) => { await update(c, 'ExternalItem', prev.id, patch, { system: true }); r.updated++; }));
  }

  const seen = new Set(items.map((m) => m.ExternalId));
  for (const prev of existing) {
    if (prev.status === 'Removed' || seen.has(prev.external_id)) continue;
    fail(prev.name, await attempt(ctx, async (c) => { await update(c, 'ExternalItem', prev.id, { Status: 'Removed' }, { system: true }); r.removed++; }));
  }

  const finished = ctx.now.toISOString();
  await update(ctx, 'ProjectExternalLink', l.Id as string, { LastSyncDate: finished, Status: 'Active' }, { system: true });
  // A successful read proves the sign-in works again, so a connection marked Needs attention recovers here. The row is
  // written only when its status actually changes: every link shares this one row, and writing it on each sync would
  // hold its lock for the rest of a reconcile run and could deadlock with a manual sync of another link.
  await ctx.db.execute(sql`update "external_connection" set "status" = 'Connected', "system_modstamp" = now()
    where "id" = ${l.ConnectionId as string} and not "is_deleted" and "status" <> 'Connected'`);
  const run = await create(ctx, 'SyncRun', {
    Name: `${trigger} sync`, ProjectExternalLinkId: l.Id, Trigger: trigger, StartedAt: started, FinishedAt: finished,
    CreatedCount: r.created, UpdatedCount: r.updated, RemovedCount: r.removed, ErrorCount: r.errors, ErrorDetail: problems.join('\n') || null,
  }, { system: true });
  r.runId = run.Id as string;
  return r;
}

// Every 30 minutes the queue reconciles each active link, so Practice Ops stays current without anyone pressing Sync.
// Registered and scheduled only where Basecamp is set up, so an unconfigured install (and the test suite) queues nothing.
async function reconcileAll(ctx: Ctx): Promise<void> {
  const links = await rows<{ id: string }>(ctx.db, sql`select l."id" from "project_external_link" l join "external_connection" c on c."id" = l."connection_id"
    where not l."is_deleted" and coalesce(l."status", 'Active') <> 'Paused' and c."status" = 'Connected' and not c."is_deleted" order by l."created_date"`);
  for (const l of links) {
    // One link's failure never stops the others: syncProject records it, and anything it could not record is logged here.
    try { await syncProject(ctx, l.id, { trigger: 'Reconcile' }); } catch (e) {
      console.error(`[basecamp ${ctx.requestId}] reconcile skipped ${l.id}`, e instanceof Error ? e.message : e);
    }
  }
}
if (process.env.BASECAMP_CLIENT_ID) {
  register('basecamp.reconcile', async (ctx) => { await reconcileAll(ctx); });
  schedule('basecamp-reconcile', 30, 'basecamp.reconcile');
}
/** The scheduled reconcile, for tests and a manual run: syncs every active link of a connected account. */
export const reconcileBasecamp = (ctx: Ctx) => { need(ctx, 'integrations.manageBasecamp', 'reconcile Basecamp'); return reconcileAll(ctx); };
