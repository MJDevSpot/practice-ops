/**
 * Outbound webhooks (package 0.7). A write listener enqueues job 'webhook.deliver' in the same transaction for each
 * active endpoint subscribed to the event. Delivery builds the body as the endpoint owner (their field visibility),
 * signs it, POSTs with a 10 s timeout, records each attempt in the WebhookDelivery ledger, and throws to retry
 * (5 attempts, jobs backoff). Event names: "<Object>.created|updated|deleted|undeleted".
 * Body: {id: <delivery id>, event, occurredAt, object, recordId, data: <record as owner sees it> | null}.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { sql } from 'drizzle-orm';
import { rows, type Row } from '../db/client';
import { loadActor } from '../domain/access';
import { has, makeCtx, need, type Ctx } from '../platform/context';
import { invalid } from '../platform/errors';
import { append } from '../platform/ledger';
import { enqueue, register, type JobInfo } from '../platform/jobs';
import { OBJECT_LIST, OBJECTS } from '../platform/objects';
import { assertReadable, create, get, loadRaw, registerWriteListener, remove, update, type WriteEvent } from '../platform/records';
import { decryptSecret, encryptSecret } from '../public/crypto';
import { isBlockedAddress } from './net';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
export type LookupLike = (host: string) => Promise<string[]>;

export interface DeliverPayload { endpointId: string; event: string; object: string; recordId: string; occurredAt: string }

const KIND = 'webhook.deliver';
const TIMEOUT_MS = 10_000;
const ACTIONS = { Create: 'created', Update: 'updated', Delete: 'deleted', Undelete: 'undeleted' } as const;
const isProduction = () => process.env.NODE_ENV === 'production';

const defaultFetch: FetchLike = (url, init) => fetch(url, init);
const defaultLookup: LookupLike = async (host) => (await dnsLookup(host, { all: true })).map((a) => a.address);
let transport: { fetch: FetchLike; lookup: LookupLike } = { fetch: defaultFetch, lookup: defaultLookup };

/** Objects that raise events: not internal, not ledger, outside the Platform and Integration groups, and not Notification. */
const EVENT_OBJECTS = new Set(OBJECT_LIST
  .filter((o) => !o.internal && !o.ledger && o.group !== 'Platform' && o.group !== 'Integration' && o.name !== 'Notification')
  .map((o) => o.name));
const VALID_EVENTS = new Set([...EVENT_OBJECTS].flatMap((n) => Object.values(ACTIONS).map((a) => `${n}.${a}`)));

function checkEvents(events: unknown): string[] {
  if (!Array.isArray(events) || events.length === 0) throw invalid('A webhook needs at least one event.', 'Use names such as "Account.created", or ["*"] for everything.');
  const list = [...new Set(events.map(String))];
  if (list.includes('*')) {
    if (list.length > 1) throw invalid('"*" cannot be combined with other events.', 'Use ["*"] alone, or list the events you want.');
    return list;
  }
  const bad = list.filter((e) => !VALID_EVENTS.has(e));
  if (bad.length) throw invalid(`Unknown webhook event: ${bad.slice(0, 3).join(', ')}.`, 'Events look like "Account.created"; the actions are created, updated, deleted and undeleted.', { unknown: bad });
  return list;
}

const newSecret = () => `whsec_${randomBytes(32).toString('hex')}`;
const publicRow = (r: Row): Row => { const { SecretCiphertext: _s, ...rest } = r; return rest; };

async function loadEndpoint(ctx: Ctx, id: string): Promise<Row> {
  const o = OBJECTS.WebhookEndpoint!;
  assertReadable(ctx, o);
  const r = await loadRaw(ctx, o, id);
  if (!r) throw invalid('That webhook does not exist.', 'List webhooks to find the right one.');
  return r;
}

/** Needs integrations.manageWebhooks. OwnerUserId = caller. Secret stored with encryptSecret, returned once. */
export async function createWebhook(ctx: Ctx, input: { name: string; url: string; events: string[]; description?: string }): Promise<{ endpoint: Row; secret: string }> {
  need(ctx, 'integrations.manageWebhooks');
  const events = checkEvents(input.events);
  await assertDeliverableUrl(input.url, isProduction());
  const secret = newSecret();
  const endpoint = await create(ctx, 'WebhookEndpoint', {
    Name: input.name, Url: input.url, Events: events, Description: input.description ?? null, IsActive: true,
    OwnerUserId: ctx.actor.userId, SecretCiphertext: encryptSecret(secret),
  }, { system: true });
  return { endpoint: publicRow(endpoint), secret };
}

/**
 * Needs integrations.manageWebhooks. Only the endpoint's owner may change its URL, events, name or description, because
 * payloads carry the owner's view of the data: anyone else may only switch it off.
 */
export async function updateWebhook(ctx: Ctx, id: string, patch: { name?: string; url?: string; events?: string[]; isActive?: boolean; description?: string }): Promise<Row> {
  need(ctx, 'integrations.manageWebhooks');
  const current = await loadEndpoint(ctx, id);
  const mine = current.OwnerUserId === ctx.actor.userId;
  const others = Object.entries(patch).filter(([k, v]) => v !== undefined && !(k === 'isActive' && v === false));
  if (!mine && others.length) throw invalid('Only the owner of a webhook can change it.', 'You can turn it off or delete it; ask its owner to edit it.');
  const next: Row = {};
  if (patch.name !== undefined) next.Name = patch.name;
  if (patch.description !== undefined) next.Description = patch.description;
  if (patch.isActive !== undefined) next.IsActive = patch.isActive;
  if (patch.events !== undefined) next.Events = checkEvents(patch.events);
  if (patch.url !== undefined) { await assertDeliverableUrl(patch.url, isProduction()); next.Url = patch.url; }
  return publicRow(await update(ctx, 'WebhookEndpoint', id, next, { system: true }));
}

/** Owner only (a new secret for someone else's endpoint would hand the caller a way to read the owner's view of the data). */
export async function rotateWebhookSecret(ctx: Ctx, id: string): Promise<{ endpoint: Row; secret: string }> {
  need(ctx, 'integrations.manageWebhooks');
  const current = await loadEndpoint(ctx, id);
  if (current.OwnerUserId !== ctx.actor.userId) throw invalid('Only the owner of a webhook can rotate its secret.', 'Ask the owner, or delete this webhook and create your own.');
  const secret = newSecret();
  const endpoint = await update(ctx, 'WebhookEndpoint', id, { SecretCiphertext: encryptSecret(secret) }, { system: true });
  return { endpoint: publicRow(endpoint), secret };
}

export async function deleteWebhook(ctx: Ctx, id: string): Promise<Row> {
  need(ctx, 'integrations.manageWebhooks');
  await loadEndpoint(ctx, id);
  return remove(ctx, 'WebhookEndpoint', id, { system: true });
}

/** "t=<unix seconds>,v1=<hex HMAC-SHA256 of `${t}.${body}`>". */
export function signPayload(secret: string, body: string, timestamp: number): string {
  return `t=${timestamp},v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

/**
 * https only (http allowed outside production). In production, resolves the hostname with the (injectable) lookup
 * and checks every returned address; IP literals are checked directly. Refused: loopback (127/8, ::1), private
 * (10/8, 172.16/12, 192.168/16), CGNAT (100.64/10), link-local (169.254/16, fe80::/10), unique-local (fc00::/7),
 * unspecified (0.0.0.0, ::) and IPv4-mapped IPv6 (::ffff:0:0/96). Throws VALIDATION. Checked again at delivery.
 */
export async function assertDeliverableUrl(url: string, production: boolean): Promise<void> {
  const hint = 'Use a public https address, such as https://example.com/hooks/ops.';
  let u: URL;
  try { u = new URL(url); } catch { throw invalid('That is not a valid web address.', hint); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && !production)) {
    throw invalid(production ? 'Webhook addresses must start with https://.' : 'Webhook addresses must start with https:// or http://.', hint);
  }
  if (u.username || u.password) throw invalid('Webhook addresses cannot contain a user name or password.', hint);
  if (!production) return;
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost')) throw invalid('Webhooks cannot point at this machine or a private network.', hint);
  const refuse = () => invalid('Webhooks cannot point at this machine or a private network.', hint);
  if (isIP(host)) { if (isBlockedAddress(host)) throw refuse(); return; }
  let addrs: string[];
  try { addrs = await transport.lookup(host); } catch { throw invalid('That web address could not be found.', 'Check the host name and try again.'); }
  if (addrs.length === 0 || addrs.some(isBlockedAddress)) throw refuse();
}

/** Test seam: replaces fetch and DNS lookup. Returns a function that restores the defaults. */
export function setWebhookTransport(t: { fetch?: FetchLike; lookup?: LookupLike }): () => void {
  transport = { fetch: t.fetch ?? transport.fetch, lookup: t.lookup ?? transport.lookup };
  return () => { transport = { fetch: defaultFetch, lookup: defaultLookup }; };
}

// ── Fan-out ────────────────────────────────────────────────────────────────────────────────────────

/** Cheap by design: returns at once for objects that raise no events, else one query and one insert per matching endpoint. */
async function onWrite(ctx: Ctx, e: WriteEvent): Promise<void> {
  if (!EVENT_OBJECTS.has(e.object)) return;
  const action = ACTIONS[e.action];
  const event = `${e.object}.${action}`;
  const hits = await rows<{ id: string }>(ctx.db, sql`
    select "id" from "webhook_endpoint"
    where "is_active" and not "is_deleted" and ("events" @> ${JSON.stringify([event])}::jsonb or "events" @> '["*"]'::jsonb)`);
  for (const h of hits) {
    const payload: DeliverPayload = { endpointId: h.id, event, object: e.object, recordId: e.id, occurredAt: ctx.now.toISOString() };
    await enqueue(ctx, KIND, payload, { dedupeKey: `wh:${h.id}:${ctx.requestId}:${e.id}:${action}`, maxAttempts: 5 });
  }
}

// ── Delivery ───────────────────────────────────────────────────────────────────────────────────────

/** A failed delivery attempt: non-2xx, redirect, timeout or network error. Its message is written for people and is safe to store. */
export class DeliveryFailed extends Error {
  constructor(message: string, readonly durationMs: number, readonly statusCode?: number) { super(message); this.name = 'DeliveryFailed'; }
}

const message = (e: unknown) => (e instanceof Error ? e.message || e.name : String(e)).slice(0, 500) || 'Unknown error';

/**
 * The record as the endpoint owner sees it. null for a deleted record the owner could see; undefined when the owner
 * may not read it (or it is gone), in which case nothing is sent.
 */
async function dataFor(owner: Ctx, p: DeliverPayload): Promise<Row | null | undefined> {
  const o = OBJECTS[p.object];
  if (!o || !EVENT_OBJECTS.has(o.name)) return undefined;
  try {
    assertReadable(owner, o);
    if (p.event.endsWith('.deleted')) return (await loadRaw(owner, o, p.recordId, { deleted: true })) ? null : undefined;
    return await get(owner, o.name, p.recordId);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'NOT_FOUND' || code === 'PERMISSION_DENIED') return undefined;
    throw e;
  }
}

async function deliver(ctx: Ctx, p: DeliverPayload, job: JobInfo): Promise<void> {
  const record = (outcome: 'Delivered' | 'Failed' | 'Skipped', extra: { status?: number; ms?: number; error?: string } = {}) =>
    append(ctx, 'WebhookDelivery', [{
      WebhookEndpointId: p.endpointId, Event: p.event, ObjectType: p.object, RecordId: p.recordId, JobId: job.id, Attempt: job.attempt,
      Outcome: outcome, StatusCode: extra.status ?? null, DurationMs: extra.ms ?? null, Error: extra.error ?? null,
    }]);
  const skip = async (why: string) => { await record('Skipped', { error: why }); };

  const endpoint = await loadRaw(ctx, OBJECTS.WebhookEndpoint!, p.endpointId, { deleted: true, unscoped: true });
  if (!endpoint || endpoint.IsDeleted || !endpoint.IsActive) return skip('The webhook was deleted or switched off.');
  const actor = await loadActor(ctx.db, { userId: String(endpoint.OwnerUserId) });
  if (!actor) return skip('The webhook owner is no longer an active user.');
  const owner: Ctx = { ...makeCtx(ctx.db, actor, 'Job'), now: ctx.now, inTx: ctx.inTx };
  if (!has(owner, 'integrations.manageWebhooks')) return skip('The webhook owner may no longer manage webhooks.');
  const data = await dataFor(owner, p);
  if (data === undefined) return skip('The webhook owner cannot see this record.');

  const body = JSON.stringify({ id: job.id, event: p.event, occurredAt: p.occurredAt, object: p.object, recordId: p.recordId, data });
  const started = Date.now();
  const fail = (message: string, statusCode?: number): never => { throw new DeliveryFailed(message, Date.now() - started, statusCode); };
  let status: number;
  try {
    const url = String(endpoint.Url);
    await assertDeliverableUrl(url, isProduction()); // the address may have changed since it was saved
    const secret = decryptSecret(String(endpoint.SecretCiphertext));
    const res = await transport.fetch(url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS), body,
      headers: {
        'content-type': 'application/json', 'user-agent': 'Practice-Ops-Webhooks/1',
        'x-ops-event': p.event, 'x-ops-delivery': job.id,
        'x-ops-signature': signPayload(secret, body, Math.floor(ctx.now.getTime() / 1000)),
      },
    });
    status = res.status;
    void res.body?.cancel().catch(() => undefined); // the response body is never read or kept
  } catch (e) {
    return fail(message(e)); // timeout, network error or a refused address: no status code
  }
  if (status < 200 || status >= 300) return fail(`The receiver answered ${status}.`, status);
  await record('Delivered', { status, ms: Date.now() - started });
}

/** Runs in its own transaction after the handler has rolled back, so the Failed row survives. */
async function recordFailure(ctx: Ctx, p: DeliverPayload, job: JobInfo, error: unknown): Promise<void> {
  const typed = error instanceof DeliveryFailed;
  await append(ctx, 'WebhookDelivery', [{
    WebhookEndpointId: p.endpointId, Event: p.event, ObjectType: p.object, RecordId: p.recordId, JobId: job.id, Attempt: job.attempt,
    Outcome: 'Failed', StatusCode: typed ? error.statusCode ?? null : null, DurationMs: typed ? error.durationMs : null,
    Error: typed ? message(error) : 'The delivery failed unexpectedly.', // other errors may carry internals: never stored
  }]);
}

register<DeliverPayload>(KIND, deliver, { onFailure: recordFailure });
registerWriteListener(onWrite);
