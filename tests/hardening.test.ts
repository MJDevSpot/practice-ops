import { beforeAll, describe, expect, it } from 'vitest';
import nextConfig from '../next.config';
import { openPglite, unappliedMigrations } from '../src/db/client';
import { world, type World } from './helpers';

let w: World;
beforeAll(async () => { w = await world(); });

describe('deep health check', () => {
  it('reports no unapplied migrations on a migrated database', async () => {
    expect(await unappliedMigrations(w.handle.db)).toEqual([]);
  });

  it('reports every migration on a database that was never migrated', async () => {
    const empty = await openPglite();
    const pending = await unappliedMigrations(empty.db);
    expect(pending.length).toBeGreaterThan(5);
    expect(pending[0]).toBe('0001_init');
  });
});

describe('security headers', () => {
  it('sends HSTS, nosniff, frame denial, a referrer policy, a permissions policy and a CSP that allows Clerk', async () => {
    const rules = await nextConfig.headers!();
    const all = rules.find((r) => r.source === '/:path*')!;
    const h = Object.fromEntries(all.headers.map((x) => [x.key, x.value]));
    expect(h['Strict-Transport-Security']).toMatch(/max-age=\d{7,}/);
    expect(h['X-Content-Type-Options']).toBe('nosniff');
    expect(h['X-Frame-Options']).toBe('DENY');
    expect(h['Referrer-Policy']).toBeTruthy();
    expect(h['Permissions-Policy']).toContain('camera=()');
    const csp = h['Content-Security-Policy-Report-Only'] ?? h['Content-Security-Policy'];
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain('https://clerk.example.com');
    expect(csp).toContain("object-src 'none'");
  });
});
