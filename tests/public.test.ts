import { randomBytes } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { decryptSecret, encryptSecret } from '../src/public/crypto';
import { hit, pruneRateLimits } from '../src/public/ratelimit';
import { assertPublicSecrets, clientIp, publicRoute } from '../src/public/route';
import { signToken, verifyToken } from '../src/public/tokens';
import { sql } from 'drizzle-orm';
import { rows } from '../src/db/client';
import { world, type World } from './helpers';

const key = () => randomBytes(32).toString('base64');
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
const b64u = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const fromB64u = (s: string) => Buffer.from(s, 'base64url').toString('utf8');
const req = (headers: Record<string, string> = {}, path = '/p/test') => new Request(`http://localhost${path}`, { headers });

const ENV_KEYS = ['NODE_ENV', 'OPS_SIGNING_SECRET', 'OPS_ENCRYPTION_KEY'] as const;
const saved: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) saved[k] = process.env[k];
const env = process.env as Record<string, string | undefined>;
const setEnv = (k: (typeof ENV_KEYS)[number], v: string | undefined) => { if (v === undefined) delete env[k]; else env[k] = v; };

afterEach(() => {
  for (const k of ENV_KEYS) setEnv(k, saved[k]);
  vi.restoreAllMocks();
});

const NOW = new Date('2026-11-12T15:00:00Z');
const later = (s: number) => new Date(NOW.getTime() + s * 1000);

describe('tokens', () => {
  it('round-trips data for the same purpose', () => {
    setEnv('OPS_SIGNING_SECRET', key());
    const t = signToken('unsubscribe', { contactId: 'abc', n: 3 }, 600, NOW);
    expect(t.split('.')).toHaveLength(2);
    expect(verifyToken('unsubscribe', t, later(10))).toEqual({ contactId: 'abc', n: 3 });
  });

  it('rejects tampered payload, tampered signature, wrong purpose and expiry with the identical error', () => {
    setEnv('OPS_SIGNING_SECRET', key());
    const t = signToken('portal', { id: 'a' }, 60, NOW);
    const [payload = '', sig = ''] = t.split('.');
    const obj = JSON.parse(fromB64u(payload)) as Record<string, unknown>;
    const forged = b64u(JSON.stringify({ ...obj, d: { id: 'b' } })) + '.' + sig;
    const otherSig = signToken('portal', { id: 'zzz' }, 60, NOW).split('.')[1] ?? '';
    const badSig = payload + '.' + otherSig;

    const attempts: Array<() => unknown> = [
      () => verifyToken('portal', forged, later(1)),
      () => verifyToken('portal', badSig, later(1)),
      () => verifyToken('other-purpose', t, later(1)),
      () => verifyToken('portal', t, later(61)),
    ];
    const messages = attempts.map((f) => {
      try { f(); } catch (e) {
        const err = e as { code?: string; message: string; name: string };
        expect(err.name).toBe('OpsError');
        expect(err.code).toBe('UNAUTHENTICATED');
        return err.message;
      }
      throw new Error('expected verifyToken to throw');
    });
    expect(new Set(messages).size).toBe(1);
  });

  it('rejects garbage tokens as UNAUTHENTICATED', () => {
    setEnv('OPS_SIGNING_SECRET', key());
    for (const bad of ['', 'nodot', 'a.b.c', '.']) {
      expect(() => verifyToken('portal', bad, NOW)).toThrowError(expect.objectContaining({ code: 'UNAUTHENTICATED' }));
    }
  });

  it('rejects a token signed with a different secret', () => {
    setEnv('OPS_SIGNING_SECRET', key());
    const t = signToken('portal', { id: 'a' }, 60, NOW);
    setEnv('OPS_SIGNING_SECRET', key());
    expect(() => verifyToken('portal', t, later(1))).toThrowError(expect.objectContaining({ code: 'UNAUTHENTICATED' }));
  });

  it('throws in production when the signing secret is missing or shorter than 32 bytes', () => {
    setEnv('OPS_SIGNING_SECRET', key());
    expect(() => signToken('portal', {}, 60, NOW)).not.toThrow();
    setEnv('NODE_ENV', 'production');
    setEnv('OPS_SIGNING_SECRET', undefined);
    expect(() => signToken('portal', {}, 60, NOW)).toThrow();
    setEnv('OPS_SIGNING_SECRET', 'too-short');
    expect(() => signToken('portal', {}, 60, NOW)).toThrow();
  });

  it('works in production with a proper secret', () => {
    setEnv('NODE_ENV', 'production');
    setEnv('OPS_SIGNING_SECRET', randomBytes(32).toString('hex'));
    const t = signToken('portal', { id: 'a' }, 60, NOW);
    expect(verifyToken('portal', t, later(1))).toEqual({ id: 'a' });
  });
});

describe('crypto', () => {
  it('is non-deterministic, starts with v1: and round-trips', () => {
    setEnv('OPS_ENCRYPTION_KEY', key());
    const a = encryptSecret('whsec_example');
    const b = encryptSecret('whsec_example');
    expect(a.startsWith('v1:')).toBe(true);
    expect(a).not.toBe(b);
    expect(a.slice(3).split('.')).toHaveLength(3);
    expect(decryptSecret(a)).toBe('whsec_example');
    expect(decryptSecret(b)).toBe('whsec_example');
    expect(decryptSecret(encryptSecret(''))).toBe('');
  });

  it('fails on tampered ciphertext with INTERNAL and no key material', () => {
    const k = key();
    setEnv('OPS_ENCRYPTION_KEY', k);
    const c = encryptSecret('hello');
    const [iv, tag, body = ''] = c.slice(3).split('.');
    const flipped = Buffer.from(body, 'base64url');
    flipped[0] = (flipped[0] ?? 0) ^ 0xff;
    const tampered = `v1:${iv}.${tag}.${flipped.toString('base64url')}`;
    for (const bad of [tampered, c.slice(0, -2), 'v1:garbage']) {
      try { decryptSecret(bad); throw new Error('expected throw'); } catch (e) {
        const err = e as { code?: string; message: string };
        expect(err.code).toBe('INTERNAL');
        expect(err.message).not.toContain(k);
      }
    }
  });

  it('fails when decrypted with a different key', () => {
    setEnv('OPS_ENCRYPTION_KEY', key());
    const c = encryptSecret('hello');
    setEnv('OPS_ENCRYPTION_KEY', key());
    expect(() => decryptSecret(c)).toThrowError(expect.objectContaining({ code: 'INTERNAL' }));
  });

  it('rejects an unknown version prefix', () => {
    setEnv('OPS_ENCRYPTION_KEY', key());
    const c = encryptSecret('hello');
    expect(decryptSecret(c)).toBe('hello');
    expect(() => decryptSecret('v2:' + c.slice(3))).toThrow();
    expect(() => decryptSecret(c.slice(3))).toThrow();
  });

  it('rejects a key that is 31 bytes or not base64', () => {
    setEnv('OPS_ENCRYPTION_KEY', key());
    expect(() => encryptSecret('x')).not.toThrow();
    setEnv('OPS_ENCRYPTION_KEY', randomBytes(31).toString('base64'));
    expect(() => encryptSecret('x')).toThrow();
    setEnv('OPS_ENCRYPTION_KEY', randomBytes(33).toString('base64'));
    expect(() => encryptSecret('x')).toThrow();
    setEnv('OPS_ENCRYPTION_KEY', '!!! not base64 !!!');
    expect(() => encryptSecret('x')).toThrow();
  });

  it('throws in production when the key is unset', () => {
    setEnv('OPS_ENCRYPTION_KEY', key());
    expect(() => encryptSecret('x')).not.toThrow();
    setEnv('NODE_ENV', 'production');
    setEnv('OPS_ENCRYPTION_KEY', undefined);
    expect(() => encryptSecret('x')).toThrow();
  });
});

describe('rate limit', () => {
  let w: World;
  beforeAll(async () => { w = await world(); });

  it('allows `limit` hits then refuses', async () => {
    const t = new Date('2026-11-12T15:00:10Z');
    const r1 = await hit(w.handle.db, 'rl-basic', 2, 60, t);
    const r2 = await hit(w.handle.db, 'rl-basic', 2, 60, t);
    const r3 = await hit(w.handle.db, 'rl-basic', 2, 60, t);
    expect([r1.allowed, r2.allowed, r3.allowed]).toEqual([true, true, false]);
    expect(r1.remaining).toBe(1);
    expect(r2.remaining).toBe(0);
    expect(r3.remaining).toBe(0);
    expect(r3.resetAt.getTime()).toBeGreaterThan(t.getTime());
    expect(r3.resetAt.getTime() - t.getTime()).toBeLessThanOrEqual(60_000);
  });

  it('counts buckets separately', async () => {
    const t = new Date('2026-11-12T15:00:10Z');
    expect((await hit(w.handle.db, 'rl-a', 1, 60, t)).allowed).toBe(true);
    expect((await hit(w.handle.db, 'rl-b', 1, 60, t)).allowed).toBe(true);
    expect((await hit(w.handle.db, 'rl-a', 1, 60, t)).allowed).toBe(false);
  });

  it('resets in the next window', async () => {
    const t = new Date('2026-11-12T15:00:10Z');
    await hit(w.handle.db, 'rl-reset', 1, 60, t);
    expect((await hit(w.handle.db, 'rl-reset', 1, 60, t)).allowed).toBe(false);
    const next = new Date(t.getTime() + 120_000);
    const r = await hit(w.handle.db, 'rl-reset', 1, 60, next);
    expect(r.allowed).toBe(true);
    expect(r.resetAt.getTime()).toBeGreaterThan(next.getTime());
  });

  it('prune removes windows that ended more than an hour before now and keeps current ones', async () => {
    await pruneRateLimits(w.handle.db, NOW);
    await hit(w.handle.db, 'rl-prune-old', 5, 60, new Date('2026-11-12T10:00:00Z'));
    await hit(w.handle.db, 'rl-prune-new', 1, 60, NOW);
    expect(await pruneRateLimits(w.handle.db, NOW)).toBe(1);
    expect(await pruneRateLimits(w.handle.db, NOW)).toBe(0);
    expect((await hit(w.handle.db, 'rl-prune-new', 1, 60, NOW)).allowed).toBe(false);
  });
});

describe('publicRoute', () => {
  let w: World;
  beforeAll(async () => { w = await world(); });
  const getDb = async () => w.handle.db;

  it('wraps a plain return value as {ok:true,data}', async () => {
    const route = publicRoute(async () => ({ status: 'ok' }), { getDb, bucket: 'pr-plain' });
    const res = await route(req({ 'x-forwarded-for': '1.1.1.1' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { status: 'ok' } });
  });

  it('passes the db, ip and a Date to the handler', async () => {
    let seen: { ip: string; now: unknown; hasDb: boolean } | undefined;
    const route = publicRoute(async (_r, h) => { seen = { ip: h.ip, now: h.now, hasDb: !!h.db }; return {}; }, { getDb, bucket: 'pr-args' });
    await route(req({ 'x-forwarded-for': '2.2.2.2, 10.0.0.1' }));
    expect(seen?.ip).toBe('2.2.2.2');
    expect(seen?.now).toBeInstanceOf(Date);
    expect(seen?.hasDb).toBe(true);
  });

  it('passes a Response through untouched', async () => {
    const route = publicRoute(async () => new Response('hello', { status: 201, headers: { 'x-test': 'yes' } }), { getDb, bucket: 'pr-resp' });
    const res = await route(req({ 'x-forwarded-for': '3.3.3.3' }));
    expect(res.status).toBe(201);
    expect(res.headers.get('x-test')).toBe('yes');
    expect(await res.text()).toBe('hello');
  });

  it('returns 429 with Retry-After after the limit, per IP', async () => {
    const route = publicRoute(async () => ({ n: 1 }), { getDb, bucket: 'pr-limit', limit: 2, windowSeconds: 60 });
    const h = { 'x-forwarded-for': '4.4.4.4' };
    expect((await route(req(h))).status).toBe(200);
    expect((await route(req(h))).status).toBe(200);
    const res = await route(req(h));
    expect(res.status).toBe(429);
    const retry = Number(res.headers.get('Retry-After'));
    expect(Number.isFinite(retry)).toBe(true);
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(60);
    const body = await res.json() as { ok: boolean; error: { code: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('RATE_LIMITED');
    expect((await route(req({ 'x-forwarded-for': '5.5.5.5' }))).status).toBe(200);
    const stored = await rows<{ bucket: string }>(w.handle.db, sql`select "bucket" from "rate_limit" where "bucket" like 'pr-limit:%'`);
    expect(stored.length).toBe(2);
    for (const r of stored) {
      expect(r.bucket).not.toContain('4.4.4.4');
      expect(r.bucket).not.toContain('5.5.5.5');
      expect(r.bucket).toMatch(/^pr-limit:[0-9a-f]{32}$/);
    }
  });

  it('turns a thrown OpsError into the error envelope without a stack', async () => {
    const { OpsError } = await import('../src/platform/errors');
    const route = publicRoute(async () => { throw new OpsError('NOT_FOUND', 'No such thing.', 'Try again.'); }, { getDb, bucket: 'pr-err' });
    const res = await route(req({ 'x-forwarded-for': '6.6.6.6' }));
    expect(res.status).toBe(404);
    const text = await res.text();
    const body = JSON.parse(text) as { ok: boolean; error: { code: string; message: string; hint?: string } };
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.error.message).toBe('No such thing.');
    expect(body.error.hint).toBe('Try again.');
    expect(text).not.toMatch(/\bat .*\(|\.ts:\d+|stack/);
  });

  it('reports unknown errors as INTERNAL without leaking the message', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const route = publicRoute(async () => { throw new Error('database password is hunter2'); }, { getDb, bucket: 'pr-boom' });
    const res = await route(req({ 'x-forwarded-for': '7.7.7.7' }));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe('INTERNAL');
    expect(text).not.toContain('hunter2');
  });

  it('answers 503 in production when the secrets are unset, without running the handler', async () => {
    setEnv('NODE_ENV', 'production');
    setEnv('OPS_SIGNING_SECRET', undefined);
    setEnv('OPS_ENCRYPTION_KEY', undefined);
    const handler = vi.fn(async () => ({ status: 'ok' }));
    const route = publicRoute(handler, { getDb, bucket: 'pr-503' });
    const res = await route(req({ 'x-forwarded-for': '8.8.8.8' }));
    expect(res.status).toBe(503);
    expect((await res.json() as { ok: boolean }).ok).toBe(false);
    expect(handler).not.toHaveBeenCalled();
  });

  it('assertPublicSecrets throws in production when either secret is missing and is a no-op elsewhere', () => {
    setEnv('NODE_ENV', 'production');
    setEnv('OPS_SIGNING_SECRET', randomBytes(32).toString('hex'));
    setEnv('OPS_ENCRYPTION_KEY', undefined);
    expect(() => assertPublicSecrets()).toThrow();
    setEnv('OPS_ENCRYPTION_KEY', key());
    expect(() => assertPublicSecrets()).not.toThrow();
    setEnv('OPS_SIGNING_SECRET', undefined);
    expect(() => assertPublicSecrets()).toThrow();
    setEnv('NODE_ENV', 'test');
    setEnv('OPS_ENCRYPTION_KEY', undefined);
    expect(() => assertPublicSecrets()).not.toThrow();
  });
});

describe('clientIp', () => {
  it('prefers the first x-forwarded-for address', () => {
    expect(clientIp(req({ 'x-forwarded-for': '9.9.9.9, 10.0.0.1', 'x-real-ip': '1.2.3.4' }))).toBe('9.9.9.9');
  });
  it('falls back to x-real-ip', () => {
    expect(clientIp(req({ 'x-real-ip': '1.2.3.4' }))).toBe('1.2.3.4');
  });
  it('returns "unknown" when neither header is present', () => {
    expect(clientIp(req())).toBe('unknown');
  });
  it('caps the value at 64 characters', () => {
    expect(clientIp(req({ 'x-forwarded-for': 'a'.repeat(500) }))).toBe('a'.repeat(64));
    expect(clientIp(req({ 'x-real-ip': 'b'.repeat(200) }))).toHaveLength(64);
  });
});
