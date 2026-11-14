import '../src/services';
import { createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { grantPermission } from '../src/domain/access';
import { assertDeliverableUrl, createWebhook, deleteWebhook, rotateWebhookSecret, setWebhookTransport, signPayload, updateWebhook } from '../src/integrations/webhooks';
import { withTx, type Ctx } from '../src/platform/context';
import { tick } from '../src/platform/jobs';
import { create, get, query, remove, update } from '../src/platform/records';
import { decryptSecret } from '../src/public/crypto';
import { makeAccount, makeProject, uniq } from './fixtures';
import { addUser, world, type World } from './helpers';

let w: World;
beforeAll(async () => { w = await world(); });
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

interface Call { url: string; method: string; body: string; headers: Headers; redirect?: string }
let calls: Call[];
let responses: Array<number | Error>;
let addresses: Record<string, string[]>;
let restore: () => void;
let clock = Date.parse('2026-11-12T16:00:00Z');

beforeEach(async () => {
  calls = [];
  responses = [];
  addresses = {};
  restore = setWebhookTransport({
    fetch: async (url, init) => {
      calls.push({ url, method: String(init.method), body: String(init.body), headers: new Headers(init.headers as HeadersInit), redirect: init.redirect });
      const next = responses.shift() ?? 200;
      if (next instanceof Error) throw next;
      return new Response(null, { status: next, headers: next >= 300 && next < 400 ? { location: 'https://elsewhere.example.com/' } : {} });
    },
    lookup: async (host) => addresses[host] ?? ['93.184.216.34'],
  });
  // Endpoints and jobs from earlier tests must not fire in this one.
  await w.handle.db.execute(sql`update "webhook_endpoint" set "is_active" = false`);
  await w.handle.db.execute(sql`delete from "job" where "kind" = 'webhook.deliver'`);
});
afterEach(() => { restore?.(); });

/** One worker pass with the clock moved two hours on, which is past any backoff. */
async function pass(times = 1): Promise<void> {
  for (let i = 0; i < times; i++) { clock += 2 * 3_600_000; await tick(w.handle.db, { now: new Date(clock) }); }
}
const hook = (ctx = w.owner, events: string[] = ['Account.created'], url = `https://hooks.example.com/${uniq('h').replace(' ', '-')}`) =>
  createWebhook(ctx, { name: uniq('Hook'), url, events });
const jobs = (endpointId: string, db: Ctx['db'] = w.handle.db) => rows<{ status: string; attempts: number }>(db,
  sql`select "status", "attempts" from "job" where "kind" = 'webhook.deliver' and "payload"->>'endpointId' = ${endpointId}`);
const ledger = async (endpointId: string) => (await query(w.owner, 'WebhookDelivery', {
  where: [{ field: 'WebhookEndpointId', value: endpointId }], orderBy: [{ field: 'Attempt', dir: 'asc' }],
})).records;
const callsTo = (url: string) => calls.filter((c) => c.url === url);

/** A user without money.viewRevenue who may read contract lines and manage webhooks. */
async function limitedUser(first: string) {
  const { user } = await addUser(w, first, 'Contributor');
  await grantPermission(w.owner, { user: user.Id as string, permission: 'contracts.view' });
  await grantPermission(w.owner, { user: user.Id as string, permission: 'integrations.manageWebhooks' });
  return { user, ctx: await w.as(`${first.toLowerCase()}@example.test`) };
}

describe('creating and managing endpoints', () => {
  it('returns the secret once and stores only a ciphertext that decrypts to it', async () => {
    const { endpoint, secret } = await hook();
    expect(secret.length).toBeGreaterThanOrEqual(16);
    expect(JSON.stringify(endpoint)).not.toContain(secret);
    expect(endpoint.OwnerUserId).toBe(w.owner.actor.userId);
    expect(endpoint.IsActive).toBe(true);
    const [raw] = await rows<{ secret_ciphertext: string }>(w.handle.db, sql`select "secret_ciphertext" from "webhook_endpoint" where "id" = ${endpoint.Id as string}`);
    expect(raw!.secret_ciphertext).not.toContain(secret);
    expect(decryptSecret(raw!.secret_ciphertext)).toBe(secret);
    const read = await get(w.owner, 'WebhookEndpoint', endpoint.Id as string);
    expect(JSON.stringify(read)).not.toContain(secret);
    expect(read.SecretCiphertext).toBeUndefined();
  });

  it('needs integrations.manageWebhooks', async () => {
    const { ctx } = await addUser(w, uniq('Plain').replace(' ', ''), 'Contributor');
    expect(await code(createWebhook(ctx, { name: uniq('Hook'), url: 'https://hooks.example.com/x', events: ['Account.created'] }))).toBe('PERMISSION_DENIED');
  });

  it('rejects unknown event names and an empty list', async () => {
    expect(await code(hook(w.owner, ['Nope.created']))).toBe('VALIDATION');
    expect(await code(hook(w.owner, []))).toBe('VALIDATION');
    expect(await code(hook(w.owner, ['Account.exploded']))).toBe('VALIDATION');
  });

  it('rotates the secret: a new one is returned and the ciphertext follows', async () => {
    const first = await hook();
    const next = await rotateWebhookSecret(w.owner, first.endpoint.Id as string);
    expect(next.secret).not.toBe(first.secret);
    const [raw] = await rows<{ secret_ciphertext: string }>(w.handle.db, sql`select "secret_ciphertext" from "webhook_endpoint" where "id" = ${first.endpoint.Id as string}`);
    expect(decryptSecret(raw!.secret_ciphertext)).toBe(next.secret);
    expect(JSON.stringify(next.endpoint)).not.toContain(next.secret);
  });

  it('updates an endpoint and soft-deletes it', async () => {
    const { endpoint } = await hook();
    const updated = await updateWebhook(w.owner, endpoint.Id as string, { isActive: false, events: ['Contact.created'] });
    expect(updated.IsActive).toBe(false);
    expect(updated.Events).toEqual(['Contact.created']);
    await deleteWebhook(w.owner, endpoint.Id as string);
    expect(await code(get(w.owner, 'WebhookEndpoint', endpoint.Id as string))).toBe('NOT_FOUND');
    const [raw] = await rows<{ is_deleted: boolean }>(w.handle.db, sql`select "is_deleted" from "webhook_endpoint" where "id" = ${endpoint.Id as string}`);
    expect(raw!.is_deleted).toBe(true);
  });
});

describe('fan-out', () => {
  it('enqueues one job per subscribed active endpoint when a record is created', async () => {
    const a = await hook(w.owner, ['Account.created']);
    const star = await hook(w.owner, ['*']);
    const other = await hook(w.owner, ['Contact.created']);
    const off = await hook(w.owner, ['Account.created']);
    await updateWebhook(w.owner, off.endpoint.Id as string, { isActive: false });
    const account = await makeAccount(w);
    expect(await jobs(a.endpoint.Id as string)).toHaveLength(1);
    expect(await jobs(star.endpoint.Id as string)).toHaveLength(1);
    expect(await jobs(other.endpoint.Id as string)).toHaveLength(0);
    expect(await jobs(off.endpoint.Id as string)).toHaveLength(0);
    const [job] = await rows<{ payload: Record<string, string>; max_attempts: number }>(w.handle.db,
      sql`select "payload", "max_attempts" from "job" where "kind" = 'webhook.deliver' and "payload"->>'endpointId' = ${a.endpoint.Id as string}`);
    expect(job!.payload).toMatchObject({ endpointId: a.endpoint.Id, event: 'Account.created', object: 'Account', recordId: account.Id });
    expect(typeof job!.payload.occurredAt).toBe('string');
    expect(job!.max_attempts).toBe(5);
  });

  it('enqueues in the same transaction: a rolled-back write leaves no job', async () => {
    const { endpoint } = await hook();
    const boom = new Error('rolled back on purpose');
    const result = await withTx(w.owner, async (tx) => {
      await create(tx, 'Account', { Name: uniq('Ghost') });
      expect(await jobs(endpoint.Id as string, tx.db)).toHaveLength(1); // read through the open transaction
      throw boom;
    }).then(() => 'OK', (e) => e);
    expect(result).toBe(boom);
    expect(await jobs(endpoint.Id as string)).toHaveLength(0);
  });
});

describe('delivery', () => {
  it('POSTs a JSON body with id, event, occurredAt, object, recordId and data, signed and labelled', async () => {
    const { endpoint, secret } = await hook();
    const account = await makeAccount(w);
    await pass();
    const sent = callsTo(endpoint.Url as string);
    expect(sent).toHaveLength(1);
    const call = sent[0]!;
    expect(call.method).toBe('POST');
    expect(call.redirect).toBe('manual');
    expect(call.headers.get('content-type')).toContain('application/json');
    const body = JSON.parse(call.body);
    expect(body).toMatchObject({ event: 'Account.created', object: 'Account', recordId: account.Id });
    expect(typeof body.id).toBe('string');
    expect(typeof body.occurredAt).toBe('string');
    expect(body.data).toMatchObject({ Id: account.Id, Name: account.Name });
    expect(call.headers.get('x-ops-event')).toBe('Account.created');
    expect(call.headers.get('x-ops-delivery')).toBe(body.id);
    const sig = call.headers.get('x-ops-signature')!;
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig);
    expect(m).not.toBeNull();
    expect(signPayload(secret, call.body, Number(m![1]))).toBe(sig);
    expect(m![2]).toBe(createHmac('sha256', secret).update(`${m![1]}.${call.body}`).digest('hex'));
    const [row] = await ledger(endpoint.Id as string);
    expect(row).toMatchObject({ Outcome: 'Delivered', StatusCode: 200, Attempt: 1, Event: 'Account.created', RecordId: account.Id });
    expect((await jobs(endpoint.Id as string))[0]!.status).toBe('Done');
  });

  it('omits fields the endpoint owner cannot see', async () => {
    const { ctx } = await limitedUser(uniq('Lim').replace(' ', ''));
    const { endpoint } = await hook(ctx, ['ContractLineItem.created']);
    const { contract } = await makeProject(w);
    await pass();
    const sent = callsTo(endpoint.Url as string);
    expect(sent.length).toBeGreaterThanOrEqual(1);
    const body = JSON.parse(sent[0]!.body);
    expect(body.object).toBe('ContractLineItem');
    expect(body.data.ContractId).toBe(contract.Id);
    expect(body.data).not.toHaveProperty('UnitPrice');
    expect(body.data).not.toHaveProperty('TotalPrice');
    expect(sent[0]!.body).not.toContain('100000');
  });

  it('records Failed then Delivered when the first attempt gets a 500', async () => {
    const { endpoint } = await hook();
    responses.push(500, 200);
    await makeAccount(w);
    await pass();
    expect((await ledger(endpoint.Id as string)).map((r) => [r.Outcome, r.Attempt, r.StatusCode])).toEqual([['Failed', 1, 500]]);
    expect((await jobs(endpoint.Id as string))[0]!.status).toBe('Failed');
    await pass();
    const done = await ledger(endpoint.Id as string);
    expect(done.map((r) => [r.Outcome, r.Attempt])).toEqual([['Failed', 1], ['Delivered', 2]]);
    expect((await jobs(endpoint.Id as string))[0]!.status).toBe('Done');
    expect(callsTo(endpoint.Url as string)).toHaveLength(2);
  });

  it('gives up after five failures: job Dead, five Failed rows, no sixth call', async () => {
    const { endpoint } = await hook();
    responses.push(500, 500, 500, 500, 500, 200);
    await makeAccount(w);
    await pass(7);
    const rowsSeen = await ledger(endpoint.Id as string);
    expect(rowsSeen).toHaveLength(5);
    expect(rowsSeen.every((r) => r.Outcome === 'Failed')).toBe(true);
    expect(rowsSeen.map((r) => r.Attempt)).toEqual([1, 2, 3, 4, 5]);
    expect((await jobs(endpoint.Id as string))[0]!.status).toBe('Dead');
    expect(callsTo(endpoint.Url as string)).toHaveLength(5);
  });

  it('treats a network error as a failed attempt', async () => {
    const { endpoint } = await hook();
    responses.push(new Error('connection reset'));
    await makeAccount(w);
    await pass();
    const [row] = await ledger(endpoint.Id as string);
    expect(row).toMatchObject({ Outcome: 'Failed', Attempt: 1 });
    expect(String(row!.Error)).toContain('connection reset');
    expect((await jobs(endpoint.Id as string))[0]!.status).toBe('Failed');
  });

  it('counts a 302 as a failure and does not follow it', async () => {
    const { endpoint } = await hook();
    responses.push(302);
    await makeAccount(w);
    await pass();
    const [row] = await ledger(endpoint.Id as string);
    expect(row).toMatchObject({ Outcome: 'Failed', StatusCode: 302 });
    expect(callsTo(endpoint.Url as string)).toHaveLength(1);
    expect(calls.every((c) => !c.url.includes('elsewhere'))).toBe(true);
  });

  it('skips, without retry or a call, when the owner has been deactivated', async () => {
    const { user, ctx } = await limitedUser(uniq('Gone').replace(' ', ''));
    const { endpoint } = await hook(ctx, ['Account.created']);
    await makeAccount(w);
    await update(w.owner, 'User', user.Id as string, { IsActive: false });
    await pass(2);
    expect(calls).toHaveLength(0);
    const seen = await ledger(endpoint.Id as string);
    expect(seen.map((r) => r.Outcome)).toEqual(['Skipped']);
    expect((await jobs(endpoint.Id as string))[0]!.status).toBe('Done');
  });

  it('skips, without a call, when the endpoint was deleted after the job was queued', async () => {
    const { endpoint } = await hook();
    await makeAccount(w);
    await deleteWebhook(w.owner, endpoint.Id as string);
    await pass(2);
    expect(calls).toHaveLength(0);
    expect((await ledger(endpoint.Id as string)).map((r) => r.Outcome)).toEqual(['Skipped']);
    expect((await jobs(endpoint.Id as string))[0]!.status).toBe('Done');
  });

  it('sends data null for a deleted record', async () => {
    const { endpoint } = await hook(w.owner, ['Account.deleted']);
    const account = await makeAccount(w);
    await remove(w.owner, 'Account', account.Id as string);
    await pass();
    const sent = callsTo(endpoint.Url as string);
    expect(sent).toHaveLength(1);
    const body = JSON.parse(sent[0]!.body);
    expect(body).toMatchObject({ event: 'Account.deleted', recordId: account.Id, data: null });
    expect((await ledger(endpoint.Id as string))[0]!.Outcome).toBe('Delivered');
  });
});

describe('assertDeliverableUrl', () => {
  const bad = ['127.0.0.1', '::1', '10.1.2.3', '172.16.5.4', '192.168.1.1', '100.64.0.1', '169.254.169.254', 'fe80::1', 'fc00::1', 'fd12::1', '0.0.0.0', '::ffff:127.0.0.1'];
  const literal = (a: string) => (a.includes(':') ? `https://[${a}]/hook` : `https://${a}/hook`);

  it('refuses http in production', async () => {
    expect(await code(assertDeliverableUrl('http://hooks.example.com/x', true))).toBe('VALIDATION');
  });

  it('refuses things that are not URLs', async () => {
    expect(await code(assertDeliverableUrl('not a url', true))).toBe('VALIDATION');
    expect(await code(assertDeliverableUrl('ftp://hooks.example.com/x', true))).toBe('VALIDATION');
  });

  it.each(bad)('refuses the IP literal %s', async (a) => {
    expect(await code(assertDeliverableUrl(literal(a), true))).toBe('VALIDATION');
  });

  it.each(bad)('refuses a hostname that resolves to %s among good addresses', async (a) => {
    addresses['mixed.example.com'] = ['93.184.216.34', a, '2606:2800:220:1:248:1893:25c8:1946'];
    expect(await code(assertDeliverableUrl('https://mixed.example.com/hook', true))).toBe('VALIDATION');
  });

  it('accepts public addresses, as a literal and via lookup', async () => {
    expect(await code(assertDeliverableUrl('https://93.184.216.34/hook', true))).toBe('OK');
    addresses['ok.example.com'] = ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'];
    expect(await code(assertDeliverableUrl('https://ok.example.com/hook', true))).toBe('OK');
  });

  it('allows http://localhost outside production', async () => {
    expect(await code(assertDeliverableUrl('http://localhost:3000/hook', false))).toBe('OK');
  });
});
