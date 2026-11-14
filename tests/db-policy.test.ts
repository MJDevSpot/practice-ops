import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { databasePolicy, PREVIEW_BLOCKED_REASON } from '../src/db/policy';
import { database } from '../src/services';

afterEach(() => { vi.unstubAllEnvs(); });

/** Runs scripts/migrate.mts in a child process with exactly the given extra env, as the Vercel build does. */
function runMigrate(env: Record<string, string>): { status: number; out: string } {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(DATABASE_URL|VERCEL_ENV|OPS_)/.test(k)));
  try {
    const out = execFileSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/migrate.mts'], { env: { ...base, ...env } as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] as const });
    return { status: 0, out };
  } catch (e) {
    const err = e as { status?: number; stdout?: string; stderr?: string };
    return { status: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

describe('databasePolicy', () => {
  it('blocks a preview without a declared isolated database', () => {
    expect(databasePolicy({ VERCEL_ENV: 'preview' })).toEqual({ allowed: false, reason: PREVIEW_BLOCKED_REASON });
    expect(databasePolicy({ VERCEL_ENV: 'preview', OPS_PREVIEW_DATABASE: 'yes' }).allowed).toBe(false);
  });
  it('allows production, local development, and a preview that declares an isolated database', () => {
    for (const env of [{ VERCEL_ENV: 'production' }, { VERCEL_ENV: 'development' }, {}, { VERCEL_ENV: 'preview', OPS_PREVIEW_DATABASE: 'isolated' }]) {
      expect(databasePolicy(env), JSON.stringify(env)).toEqual({ allowed: true });
    }
  });
});

describe('the app refuses to open a database on a blocked preview', () => {
  it('database() throws UNAVAILABLE before connecting, migrating or seeding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ops-preview-'));
    const pglite = join(dir, 'pglite');
    try {
      vi.stubEnv('VERCEL_ENV', 'preview');
      vi.stubEnv('DATABASE_URL', '');
      vi.stubEnv('PGLITE_DIR', pglite);
      const err = await database().then(() => null, (e) => e);
      expect(err?.code).toBe('UNAVAILABLE');
      expect(existsSync(pglite)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('scripts/migrate.mts', () => {
  it('skips a blocked preview build without connecting, and exits 0', () => {
    // An unreachable address: any connection attempt would fail the run.
    const r = runMigrate({ VERCEL_ENV: 'preview', DATABASE_URL: 'postgres://u:p@127.0.0.1:1/none' });
    expect(r.status).toBe(0);
    expect(r.out).toContain('preview build: skipping migrations; no isolated preview database is declared');
  });
  it('behaves as before outside a preview: no DATABASE_URL skips with the original message', () => {
    const r = runMigrate({ VERCEL_ENV: 'production' });
    expect(r.status).toBe(0);
    expect(r.out).toContain('migrate: DATABASE_URL is not set');
  });
  it('an isolated preview runs the normal path (and so tries to connect)', () => {
    const r = runMigrate({ VERCEL_ENV: 'preview', OPS_PREVIEW_DATABASE: 'isolated', DATABASE_URL: 'postgres://u:p@127.0.0.1:1/none' });
    expect(r.status).not.toBe(0);
    expect(r.out).not.toContain('preview build: skipping migrations');
  });
});
