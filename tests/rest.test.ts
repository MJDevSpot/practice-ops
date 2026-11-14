import { beforeAll, describe, expect, it } from 'vitest';
import { handleRest, STATUS_FOR, type RestParams } from '../src/api/rest';
import { grantPermission } from '../src/domain/access';
import type { Row } from '../src/db/client';
import { API_KEY_PATTERN, createApiKey, listApiKeys, revokeApiKey } from '../src/platform/api-keys';
import type { Ctx } from '../src/platform/context';
import { get, query, remove, update } from '../src/platform/records';
import { assignToProject, makeAccount, makeProject, uniq } from './fixtures';
import { addUser, world, type World } from './helpers';

let w: World;
beforeAll(async () => { w = await world(); });

const T0 = new Date('2026-11-12T15:00:00Z');
const plus = (seconds: number): Date => new Date(T0.getTime() + seconds * 1000);
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));

let ipCounter = 0;
const freshIp = (): string => `10.6.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`;

interface Out { status: number; headers: Headers; text: string; body: any }

/** Calls handleRest directly, as a route would: path after /api/v1/ is split into the params. */
async function rest(method: string, path: string, o: { secret?: string | null; auth?: string; body?: unknown; raw?: string; headers?: Record<string, string>; now?: Date; ip?: string } = {}): Promise<Out> {
  const [pathname, qs] = path.split('?');
  const seg = pathname!.split('/').filter(Boolean);
  const params: RestParams = { object: seg[0]! };
  if (seg[1]) params.id = seg[1];
  if (seg[2] === 'undelete') params.action = 'undelete';
  const headers: Record<string, string> = { 'x-forwarded-for': o.ip ?? freshIp(), ...(o.headers ?? {}) };
  if (o.auth !== undefined) headers.authorization = o.auth;
  else if (o.secret) headers.authorization = `Bearer ${o.secret}`;
  const hasBody = o.body !== undefined || o.raw !== undefined;
  if (hasBody) headers['content-type'] = 'application/json';
  const req = new Request(`http://localhost/api/v1/${pathname}${qs ? `?${qs}` : ''}`, {
    method, headers, body: hasBody ? (o.raw ?? JSON.stringify(o.body)) : undefined,
  });
  const res = await handleRest(req, params, { db: w.handle.db, now: o.now ?? T0 });
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* leave null */ }
  return { status: res.status, headers: res.headers, text, body };
}

const mint = async (ctx: Ctx = w.owner, extra: { name?: string; userId?: string; expiresAt?: string } = {}) =>
  createApiKey(ctx, { name: extra.name ?? uniq('Key'), ...extra });

const json = (v: unknown): string => encodeURIComponent(JSON.stringify(v));

describe('REST verbs', () => {
  it('queries with fields, where, orderBy, limit and cursor', async () => {
    const { secret } = await mint();
    const tag = uniq('Qry');
    for (const s of ['c', 'a', 'b']) await makeAccount(w, `${tag} ${s}`);
    const where = json([{ field: 'Name', op: 'contains', value: tag }]);
    const orderBy = json([{ field: 'Name', dir: 'asc' }]);
    const first = await rest('GET', `Account?fields=Name&where=${where}&orderBy=${orderBy}&limit=2`, { secret });
    expect(first.status).toBe(200);
    expect(first.body.ok).toBe(true);
    expect(first.body.data.records.map((r: Row) => r.Name)).toEqual([`${tag} a`, `${tag} b`]);
    expect(Object.keys(first.body.data.records[0]).sort()).toEqual(['Id', 'Name']);
    expect(first.body.data.nextCursor).toBeTruthy();
    const second = await rest('GET', `Account?fields=Name&where=${where}&orderBy=${orderBy}&limit=2&cursor=${first.body.data.nextCursor}`, { secret });
    expect(second.body.data.records.map((r: Row) => r.Name)).toEqual([`${tag} c`]);
    expect(second.body.data.nextCursor).toBeNull();
  });

  it('includeDeleted shows removed rows', async () => {
    const { secret } = await mint();
    const a = await makeAccount(w);
    await remove(w.owner, 'Account', a.Id as string);
    const where = json([{ field: 'Id', op: 'eq', value: a.Id }]);
    expect((await rest('GET', `Account?where=${where}`, { secret })).body.data.records).toHaveLength(0);
    expect((await rest('GET', `Account?where=${where}&includeDeleted=true`, { secret })).body.data.records).toHaveLength(1);
  });

  it('gets one record by Id', async () => {
    const { secret } = await mint();
    const a = await makeAccount(w);
    const r = await rest('GET', `Account/${a.Id}`, { secret });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, data: { Id: a.Id, Name: a.Name } });
  });

  it('creates with POST', async () => {
    const { secret } = await mint();
    const name = uniq('Created');
    const r = await rest('POST', 'Account', { secret, body: { Name: name, Website: 'https://example.com' } });
    expect([200, 201]).toContain(r.status);
    expect(r.body).toMatchObject({ ok: true, data: { Name: name } });
    expect((await get(w.owner, 'Account', r.body.data.Id)).Website).toBe('https://example.com');
  });

  it('upserts with PUT: insert then update on the same key', async () => {
    const { secret } = await mint();
    const name = uniq('Upsert');
    const one = await rest('PUT', 'Account', { secret, body: { keyFields: ['Name'], values: { Name: name, Website: 'https://one.example.com' } } });
    expect(one.status).toBeLessThan(300);
    const two = await rest('PUT', 'Account', { secret, body: { keyFields: ['Name'], values: { Name: name, Website: 'https://two.example.com' } } });
    expect(two.status).toBeLessThan(300);
    const rows = (await query(w.owner, 'Account', { where: [{ field: 'Name', op: 'eq', value: name }] })).records;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.Website).toBe('https://two.example.com');
  });

  it('updates with PATCH, without If-Match', async () => {
    const { secret } = await mint();
    const a = await makeAccount(w);
    const r = await rest('PATCH', `Account/${a.Id}`, { secret, body: { Website: 'https://patched.example.com' } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, data: { Id: a.Id, Website: 'https://patched.example.com' } });
  });

  it('PATCH with a current If-Match succeeds; a stale one is 409 CONFLICT', async () => {
    const { secret } = await mint();
    const a = await makeAccount(w);
    const stamp = (await rest('GET', `Account/${a.Id}`, { secret })).body.data.SystemModstamp as string;
    expect(stamp).toBeTruthy();
    const ok = await rest('PATCH', `Account/${a.Id}`, { secret, body: { Phone: '555-0100' }, headers: { 'If-Match': stamp } });
    expect(ok.status).toBe(200);
    const stale = await rest('PATCH', `Account/${a.Id}`, { secret, body: { Phone: '555-0199' }, headers: { 'If-Match': stamp } });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect((await get(w.owner, 'Account', a.Id as string)).Phone).toBe('555-0100');
  });

  it('undeletes a record removed through records.remove', async () => {
    const { secret } = await mint();
    const a = await makeAccount(w);
    await remove(w.owner, 'Account', a.Id as string);
    expect((await rest('GET', `Account/${a.Id}`, { secret })).status).toBe(404);
    const r = await rest('POST', `Account/${a.Id}/undelete`, { secret });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect((await rest('GET', `Account/${a.Id}`, { secret })).status).toBe(200);
  });

  it('DELETE is 405 UNSUPPORTED with a hint, and deletes nothing', async () => {
    const { secret } = await mint();
    const a = await makeAccount(w);
    const r = await rest('DELETE', `Account/${a.Id}`, { secret });
    expect(r.status).toBe(405);
    expect(r.body).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } });
    expect(typeof r.body.error.hint).toBe('string');
    expect(r.body.error.hint.length).toBeGreaterThan(0);
    expect((await get(w.owner, 'Account', a.Id as string)).Id).toBe(a.Id);
  });

  it('refuses writes to an object whose write permission is human (User)', async () => {
    const { secret } = await mint();
    const email = `${uniq('rest').replace(/ /g, '-')}@example.test`;
    const created = await rest('POST', 'User', { secret, body: { FirstName: 'Nope', Email: email } });
    expect(created.status).toBe(STATUS_FOR.UNSUPPORTED);
    expect(created.body).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } });
    const { user } = await addUser(w, uniq('Victim').replace(/ /g, ''), 'Contributor');
    const patched = await rest('PATCH', `User/${user.Id}`, { secret, body: { IsActive: false } });
    expect(patched.body).toMatchObject({ ok: false, error: { code: 'UNSUPPORTED' } });
    expect((await get(w.owner, 'User', user.Id as string)).IsActive).toBe(true);
    expect((await query(w.owner, 'User', { where: [{ field: 'Email', op: 'eq', value: email }] })).records).toHaveLength(0);
  });
});

describe('envelope and error statuses', () => {
  it('wraps success as {ok,data} and failure as {ok:false,error:{code,message}} with the mapped status', async () => {
    const { secret } = await mint();
    const ok = await rest('GET', 'Account?limit=1', { secret });
    expect(ok.headers.get('content-type')).toMatch(/json/);
    expect(Object.keys(ok.body).sort()).toEqual(['data', 'ok']);

    const invalid = await rest('POST', 'Account', { secret, body: {} });
    expect(invalid.status).toBe(STATUS_FOR.VALIDATION);
    expect(invalid.body.ok).toBe(false);
    expect(invalid.body.error.code).toBe('VALIDATION');
    expect(typeof invalid.body.error.message).toBe('string');
    expect(invalid.text).not.toMatch(/\bat .*\.ts:\d+/); // no stack traces

    const gone = await makeAccount(w);
    await remove(w.owner, 'Account', gone.Id as string);
    const missing = await rest('GET', `Account/${gone.Id}`, { secret });
    expect(missing.status).toBe(STATUS_FOR.NOT_FOUND);
    expect(missing.body.error.code).toBe('NOT_FOUND');
  });

  it('maps PERMISSION_DENIED to 403 for a key whose user cannot write', async () => {
    const { ctx, user } = await addUser(w, uniq('Reader').replace(/ /g, ''), 'Contributor');
    void ctx;
    const { secret } = await mint(w.owner, { userId: user.Id as string });
    const r = await rest('POST', 'Account', { secret, body: { Name: uniq('Denied') } });
    expect(r.status).toBe(STATUS_FOR.PERMISSION_DENIED);
    expect(r.body.error.code).toBe('PERMISSION_DENIED');
  });

  it('an unknown object is 404 NOT_FOUND', async () => {
    const { secret } = await mint();
    const r = await rest('GET', 'NoSuchThing', { secret });
    expect(r.status).toBe(404);
    expect(r.body).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('a body over 1 MB is 400 VALIDATION', async () => {
    const { secret } = await mint();
    const r = await rest('POST', 'Account', { secret, body: { Name: uniq('Big'), Description: 'x'.repeat(1_100_000) } });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
  });
});

describe('scope', () => {
  it('a Contributor key sees only assigned projects and no hidden fields', async () => {
    const mine = await makeProject(w);
    const theirs = await makeProject(w);
    const { user } = await addUser(w, uniq('Contrib').replace(/ /g, ''), 'Contributor');
    await assignToProject(w, user.Id as string, mine.project.Id as string);
    const contributor = await mint(w.owner, { userId: user.Id as string });
    const owner = await mint();

    const list = await rest('GET', 'Project?limit=500', { secret: contributor.secret });
    expect(list.status).toBe(200);
    const ids = list.body.data.records.map((r: Row) => r.Id);
    expect(ids).toContain(mine.project.Id);
    expect(ids).not.toContain(theirs.project.Id);
    for (const rec of list.body.data.records) expect(rec).not.toHaveProperty('InitialAmount'); // needs money.viewRevenue

    expect((await rest('GET', `Project/${theirs.project.Id}`, { secret: contributor.secret })).status).toBe(404);
    const one = await rest('GET', `Project/${mine.project.Id}`, { secret: contributor.secret });
    expect(one.body.data).not.toHaveProperty('InitialAmount');

    const asOwner = await rest('GET', `Project/${mine.project.Id}`, { secret: owner.secret });
    expect(asOwner.body.data).toHaveProperty('InitialAmount');
  });

  it('revenue fields on ContractLineItem are hidden without money.viewRevenue and the object needs contracts.view', async () => {
    const { contract } = await makeProject(w);
    const owner = await mint();
    const lines = await rest('GET', `ContractLineItem?where=${json([{ field: 'ContractId', op: 'eq', value: contract.Id }])}`, { secret: owner.secret });
    expect(lines.body.data.records[0]).toHaveProperty('UnitPrice');

    const { user } = await addUser(w, uniq('NoRev').replace(/ /g, ''), 'Contributor');
    await grantPermission(w.owner, { user: user.Id as string, permission: 'contracts.view' });
    const noRev = await mint(w.owner, { userId: user.Id as string });
    const seen = await rest('GET', `ContractLineItem?where=${json([{ field: 'ContractId', op: 'eq', value: contract.Id }])}`, { secret: noRev.secret });
    expect(seen.status).toBe(200);
    for (const rec of seen.body.data.records) expect(rec).not.toHaveProperty('UnitPrice');
  });
});

describe('authentication', () => {
  it('revoked, expired, unknown, malformed, missing and inactive-user keys all get 401 with one identical message', async () => {
    const results: Out[] = [];

    const revoked = await mint();
    await revokeApiKey(w.owner, revoked.key.Id as string);
    results.push(await rest('GET', 'Account?limit=1', { secret: revoked.secret }));

    const expiring = await mint(w.owner, { expiresAt: '2026-11-13T00:00:00Z' });
    expect((await rest('GET', 'Account?limit=1', { secret: expiring.secret })).status).toBe(200);
    results.push(await rest('GET', 'Account?limit=1', { secret: expiring.secret, now: new Date('2026-11-14T00:00:00Z') }));

    results.push(await rest('GET', 'Account?limit=1', { secret: `fo_ABCDEFGH_${'A'.repeat(32)}` }));
    results.push(await rest('GET', 'Account?limit=1', { secret: 'not-a-key' }));
    results.push(await rest('GET', 'Account?limit=1', { auth: 'Basic abc' }));
    results.push(await rest('GET', 'Account?limit=1'));

    const { user } = await addUser(w, uniq('Gone').replace(/ /g, ''), 'Contributor');
    const gone = await mint(w.owner, { userId: user.Id as string });
    expect((await rest('GET', 'Project?limit=1', { secret: gone.secret })).status).toBe(200);
    await update(w.owner, 'User', user.Id as string, { IsActive: false });
    results.push(await rest('GET', 'Account?limit=1', { secret: gone.secret }));

    for (const r of results) {
      expect(r.status).toBe(401);
      expect(r.body).toMatchObject({ ok: false, error: { code: 'UNAUTHENTICATED' } });
    }
    expect(new Set(results.map((r) => r.body.error.message)).size).toBe(1);
  });

  it('a wrong secret under a real prefix is rejected the same way', async () => {
    const real = await mint();
    const prefix = real.secret.split('_')[1]!;
    const r = await rest('GET', 'Account?limit=1', { secret: `fo_${prefix}_${'B'.repeat(32)}` });
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('rate-limits bad auth to 20 a minute per IP (the 21st is 429)', async () => {
    const ip = '198.51.100.77';
    for (let i = 0; i < 20; i++) expect((await rest('GET', 'Account?limit=1', { secret: `fo_ABCDEFGH_${'C'.repeat(32)}`, ip })).status).toBe(401);
    const r = await rest('GET', 'Account?limit=1', { secret: `fo_ABCDEFGH_${'C'.repeat(32)}`, ip });
    expect(r.status).toBe(429);
    expect(r.body.error.code).toBe('RATE_LIMITED');
    expect(Number(r.headers.get('Retry-After'))).toBeGreaterThan(0);
  });

  it('allows 120 calls a minute per key; the 121st is 429 with Retry-After', async () => {
    const { secret } = await mint();
    const a = await makeAccount(w);
    for (let i = 0; i < 120; i++) {
      const ok = await rest('GET', `Account/${a.Id}`, { secret });
      if (ok.status !== 200) throw new Error(`call ${i + 1} returned ${ok.status}`);
    }
    const over = await rest('GET', `Account/${a.Id}`, { secret });
    expect(over.status).toBe(429);
    expect(over.body).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });
    expect(Number(over.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await rest('GET', `Account/${a.Id}`, { secret, now: plus(61) })).status).toBe(200);
  });

  it('LastUsedAt does not move within a minute but does after one', async () => {
    const { key, secret } = await mint();
    const at = async () => (await get(w.owner, 'ApiKey', key.Id as string)).LastUsedAt as string | null;
    expect(await at()).toBeNull();
    await rest('GET', 'Account?limit=1', { secret, now: T0 });
    const first = await at();
    expect(first).toBeTruthy();
    await rest('GET', 'Account?limit=1', { secret, now: plus(30) });
    expect(new Date(await at() as string).getTime()).toBe(new Date(first as string).getTime());
    await rest('GET', 'Account?limit=1', { secret, now: plus(90) });
    expect(new Date(await at() as string).getTime()).toBe(plus(90).getTime());
  });
});

describe('audit', () => {
  it('writes through REST are audited on channel API with ClientName = the key name', async () => {
    const name = uniq('Zapier');
    const { secret } = await mint(w.owner, { name });
    const created = await rest('POST', 'Account', { secret, body: { Name: uniq('Audited') } });
    expect(created.body.ok).toBe(true);
    const id = created.body.data.Id as string;
    await rest('PATCH', `Account/${id}`, { secret, body: { Phone: '555-0111' } });
    const { records } = await query(w.owner, 'AuditEvent', { where: [{ field: 'RecordId', op: 'eq', value: id }], orderBy: [{ field: 'EventDate', dir: 'asc' }] });
    expect(records.length).toBeGreaterThanOrEqual(2);
    for (const e of records) expect(e).toMatchObject({ Channel: 'API', ClientName: name });
    expect(records.map((e) => e.Action)).toEqual(expect.arrayContaining(['Create', 'Update']));
  });
});

describe('idempotency', () => {
  it('replays the stored status and body with Idempotent-Replayed: true, writing once', async () => {
    const { secret } = await mint();
    const name = uniq('Idem');
    const headers = { 'Idempotency-Key': uniq('idem-key').replace(/ /g, '-') };
    const first = await rest('POST', 'Account', { secret, body: { Name: name }, headers });
    expect(first.body.ok).toBe(true);
    expect(first.headers.get('Idempotent-Replayed')).toBeNull();
    const again = await rest('POST', 'Account', { secret, body: { Name: name }, headers });
    expect(again.status).toBe(first.status);
    expect(again.text).toBe(first.text);
    expect(again.headers.get('Idempotent-Replayed')).toBe('true');
    expect((await query(w.owner, 'Account', { where: [{ field: 'Name', op: 'eq', value: name }] })).records).toHaveLength(1);
  });

  it('reusing a key with a different body is 409 CONFLICT', async () => {
    const { secret } = await mint();
    const headers = { 'Idempotency-Key': uniq('idem-key').replace(/ /g, '-') };
    const first = await rest('POST', 'Account', { secret, body: { Name: uniq('IdemA') }, headers });
    expect(first.body.ok).toBe(true);
    const other = await rest('POST', 'Account', { secret, body: { Name: uniq('IdemB') }, headers });
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
  });
});

describe('API keys', () => {
  it('returns the secret once; the key row, list and records.get never expose SecretHash', async () => {
    const name = uniq('Once');
    const { key, secret } = await mint(w.owner, { name });
    expect(secret).toMatch(API_KEY_PATTERN);
    expect(secret.slice(3, 11)).toBe(key.Prefix);
    expect(key).toMatchObject({ Name: name, UserId: w.owner.actor.userId });
    expect(key).not.toHaveProperty('SecretHash');
    expect(JSON.stringify(key)).not.toContain(secret);

    const listed = await listApiKeys(w.owner);
    expect(listed.map((k) => k.Id)).toContain(key.Id);
    for (const k of listed) expect(k).not.toHaveProperty('SecretHash');
    expect(JSON.stringify(listed)).not.toContain(secret);

    const fetched = await get(w.owner, 'ApiKey', key.Id as string);
    expect(fetched).not.toHaveProperty('SecretHash');
    expect(JSON.stringify(fetched)).not.toContain(secret);
  });

  it('is audited without the secret or hash', async () => {
    const { key, secret } = await mint();
    const { records } = await query(w.owner, 'AuditEvent', { where: [{ field: 'RecordId', op: 'eq', value: key.Id }] });
    expect(records.length).toBeGreaterThanOrEqual(1);
    const text = JSON.stringify(records);
    expect(text).not.toContain(secret);
    expect(text).not.toContain(secret.slice(12));
    expect(text).not.toContain('SecretHash');
  });

  it('needs admin.manageApiKeys; a key for another user also needs admin.manageUsers', async () => {
    const plain = await addUser(w, uniq('Plain').replace(/ /g, ''), 'Contributor');
    expect(await code(createApiKey(plain.ctx, { name: uniq('Key') }))).toBe('PERMISSION_DENIED');

    const keyAdmin = await addUser(w, uniq('KeyAdmin').replace(/ /g, ''), 'Contributor');
    await grantPermission(w.owner, { user: keyAdmin.user.Id as string, permission: 'admin.manageApiKeys' });
    const ctx = await w.as(keyAdmin.user.Email as string);
    const own = await createApiKey(ctx, { name: uniq('Own') });
    expect(own.key.UserId).toBe(keyAdmin.user.Id);
    expect(own.secret).toMatch(API_KEY_PATTERN);
    expect(await code(createApiKey(ctx, { name: uniq('Other'), userId: plain.user.Id as string }))).toBe('PERMISSION_DENIED');
    const forOther = await createApiKey(w.owner, { name: uniq('Other'), userId: plain.user.Id as string });
    expect(forOther.key.UserId).toBe(plain.user.Id);
  });

  it('revoking is idempotent and stops the key working', async () => {
    const { key, secret } = await mint();
    expect((await rest('GET', 'Account?limit=1', { secret })).status).toBe(200);
    const one = await revokeApiKey(w.owner, key.Id as string);
    expect(one.RevokedAt).toBeTruthy();
    expect(one.RevokedById).toBe(w.owner.actor.userId);
    const two = await revokeApiKey(w.owner, key.Id as string);
    expect(two.RevokedAt).toBeTruthy();
    expect((await rest('GET', 'Account?limit=1', { secret })).status).toBe(401);
    const plain = await addUser(w, uniq('NoRevoke').replace(/ /g, ''), 'Contributor');
    expect(await code(revokeApiKey(plain.ctx, key.Id as string))).toBe('PERMISSION_DENIED');
  });
});
