/** Phase 7 A.3 (#37): the public pages' CSP img-src admits only a clean https logo host, whatever BlobUrl the database holds. */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { preferencesGet } from '../src/app/p/mkt/pref/handlers';
import { publicHost } from '../src/app/p/mkt/u/html';
import { unsubscribeGet } from '../src/app/p/mkt/u/handlers';
import { rows } from '../src/db/client';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { publicRoute } from '../src/public/route';
import { signToken } from '../src/public/tokens';
import { world, type World } from './helpers';

const SYS = { system: true } as const;

/** Hostile values a BlobUrl column could hold, each mapped to exactly what publicHost returns for it. */
const INJECTION: [string, string | null][] = [
  ['https://evil.test; script-src *', null],                    // space: the URL parser rejects it
  ['https://evil.test;script-src*/x', null],                     // parses, host "evil.test;script-src*", refused by the host check
  ['https://a.test b.test/x', null],                             // space
  ['https://a.test,b.test/x', null],                             // comma
  ["https://a.test'/x", null],                                   // single quote
  ['https://a.test"/x', null],                                   // double quote
  ['https://*/x', null],                                         // bare wildcard
  ['https://*.evil.test/x', null],                               // wildcard subdomain
  ['https://evil.test%3B%20script-src%20*/x', null],             // encoded "; script-src *": decodes to a space, parser rejects
  ['https://evil.test%3Bscript-src/x', null],                    // encoded semicolon: decodes to ";", refused
  ['https://a%2Cb.test/x', null],                                // encoded comma
  ['https://a%27b.test/x', null],                                // encoded single quote
  ['https://a%22b.test/x', null],                                // encoded double quote
  ['https://a%0Ab.test/x', null],                                // encoded newline: parser rejects
  ['https://a%2Ab.test/x', null],                                // encoded wildcard
  ['https://a%20b.test/x', null],                                // encoded space
  // The URL parser strips raw tab and newline before parsing, so these normalise to a plain host name.
  ['https://evil.test\n.com/x', 'evil.test.com'],
  ['https://evil.test/\nscript-src *', 'evil.test'],
  ['https://evil.test\r\n; script-src */x', null],              // after stripping CR/LF a space remains: rejected
  // An encoded dot decodes to a plain host name.
  ['https://evil%2Etest/x', 'evil.test'],
];

const NON_HTTPS: (string | null)[] = [
  'http://blob.example.test/logo.png', 'javascript:alert(1)', 'data:image/png;base64,iVBORw0KGgo=', '/p/mkt/a/logo.png', 'logo.png', '',
  'not a url at all', '://', 'https://', 'https:///x', 'ftp://blob.example.test/l', 'HTTP://blob.example.test/l', null,
];

describe('publicHost', () => {
  it('returns exactly the expected host for every hostile BlobUrl', () => {
    for (const [v, want] of INJECTION) expect([v, publicHost(v)]).toEqual([v, want]);
  });

  it('returns null for anything that is not https', () => {
    for (const v of NON_HTTPS) expect([v, publicHost(v)]).toEqual([v, null]);
  });

  it('a result is only ever a lower-case host name: letters, digits, dot and hyphen', () => {
    for (const [v] of INJECTION) {
      const h = publicHost(v);
      if (h !== null) expect(h).toMatch(/^[a-z0-9.-]+$/);
    }
  });

  it('a valid https host on a non-default port: the port is dropped, so the CSP source means port 443 only and the logo fails closed', () => {
    expect(publicHost('https://blob.example.test:8443/logo.png')).toBe('blob.example.test');
    expect(publicHost('https://blob.example.test:443/logo.png')).toBe('blob.example.test');
  });

  it('keeps a plain host, lower-cases it, drops userinfo, and refuses the app\'s own store', () => {
    expect(publicHost('https://blob.example.test/logo.png')).toBe('blob.example.test');
    expect(publicHost('https://BLOB.Example.TEST/l')).toBe('blob.example.test');
    expect(publicHost('https://u:p@blob.example.test/l')).toBe('blob.example.test');
    expect(publicHost('https://blob.ops.internal/k1')).toBeNull();
    expect(publicHost(`https://${'blob.ops.internal'.toUpperCase()}/k1`)).toBeNull();
    expect(publicHost('https://[::1]/x')).toBeNull();
  });
});

describe('public page CSP against hostile BlobUrls', () => {
  let w: World;
  let owner: Ctx;
  let token = '';
  let assetId = '';
  let kitId = '';
  const route = (h: Parameters<typeof publicRoute>[0]) => publicRoute(h, { getDb: async () => w.handle.db, limit: 100_000 });
  const get_ = (path: string) => new Request(`https://go.example.test${path}`, { headers: { 'x-forwarded-for': '203.0.113.9' } });
  const pages = () => [[unsubscribeGet, `/p/mkt/u/${token}`], [preferencesGet, `/p/mkt/pref/${token}`]] as const;
  /** Directive name to value, for a CSP header. */
  const parse = (csp: string) => new Map(csp.split(';').map((d) => d.trim()).filter(Boolean).map((d) => {
    const i = d.indexOf(' ');
    return [i < 0 ? d : d.slice(0, i), i < 0 ? '' : d.slice(i + 1)] as const;
  }));
  /** Writes the column directly, as a row from an import or an older build could hold it; the field check on create would refuse most of these. */
  const setBlob = (v: string) => w.handle.db.execute(sql`update "marketing_asset" set "blob_url" = ${v} where "id" = ${assetId}`);
  const cspsFor = async (v: string) => {
    await setBlob(v);
    const out: string[] = [];
    for (const [h, path] of pages()) {
      const res = await route(h)(get_(path));
      expect(res.status).toBe(200);
      out.push(res.headers.get('content-security-policy')!);
    }
    return out;
  };
  let baseline = new Map<string, string>();

  beforeAll(async () => {
    w = await world();
    owner = w.owner;
    const address = 'csp.hostile@example.com';
    const c = await create(owner, 'Contact', { LastName: 'Hostile', Email: address });
    const [sendId] = await ledger.append(owner, 'Send', [{ ContactId: c.Id, ToAddress: address, Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent', DedupeKey: 'csp-hostile-1' }]);
    token = signToken('mkt.unsub', { sendId: sendId!, address }, 400 * 86400, new Date('2026-11-12T15:00:00Z'));
    assetId = (await create(owner, 'MarketingAsset', { Name: 'logo.png', BlobUrl: 'https://blob.ops.internal/k1', ContentType: 'image/png', SizeBytes: 1200 }, SYS)).Id as string;
    kitId = (await rows<{ id: string }>(owner.db, sql`select "id" from "brand_kit" limit 1`))[0]!.id;
    await update(owner, 'BrandKit', kitId, { CompanyName: 'Example Co Solutions', LogoAssetId: assetId }, SYS);
    const [a, b] = await cspsFor('https://blob.ops.internal/k1');
    expect(a).toBe(b);
    baseline = parse(a!);
    expect(baseline.get('img-src')).toBe("'self'");
  });

  const check = (csps: string[], img: string) => {
    for (const csp of csps) {
      const d = parse(csp);
      expect([csp, d.get('img-src')]).toEqual([csp, img]);
      for (const k of ['default-src', 'script-src', 'style-src', 'form-action', 'frame-ancestors']) expect([k, d.get(k)]).toEqual([k, baseline.get(k)]);
      expect([...d.keys()].sort()).toEqual([...baseline.keys()].sort());
      expect(csp).not.toMatch(/[\r\n,"*]/);
    }
  };

  it('the app-held baseline has no script-src, default-src none and form-action self', () => {
    expect(baseline.get('default-src')).toBe("'none'");
    expect(baseline.has('script-src')).toBe(false);
    expect(baseline.get('form-action')).toBe("'self'");
  });

  it('img-src is exactly self, or self plus the clean host the parser normalises to, and nothing else moves', async () => {
    for (const [v, host] of INJECTION) check(await cspsFor(v), host ? `'self' https://${host}` : "'self'");
  });

  it('non-https BlobUrls give img-src self only', async () => {
    for (const v of NON_HTTPS) if (v !== null) check(await cspsFor(v), "'self'");
  });

  it('a non-default port is dropped: img-src names the host on 443 only, so the logo fails closed', async () => {
    check(await cspsFor('https://blob.example.test:8443/logo.png'), "'self' https://blob.example.test");
  });

  it('a clean public host is admitted, so the hostile cases above are not passing for want of any host at all', async () => {
    check(await cspsFor('https://blob.example.test/logo.png'), "'self' https://blob.example.test");
  });
});
