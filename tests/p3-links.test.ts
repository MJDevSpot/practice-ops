/** Package 3.5: tracked links and file downloads on the links host. */
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { createTrackedLink, followLink } from '../src/marketing/links';
import { uploadAsset } from '../src/marketing/assets';
import { setBlobStore, type BlobStore } from '../src/platform/collab';
import * as ledger from '../src/platform/ledger';
import { create, get } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

let w: World;
let seq = 0;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const uniq = (p: string) => `${p}${++seq}-${Date.now().toString(36)}`;
const db = () => w.handle.db;
const NOW = new Date('2026-11-12T15:00:00Z');
const RAW_IP = '203.0.113.77';
const BROWSER = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const BOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const env = { ...process.env };
const mem = new Map<string, Uint8Array>();
const store: BlobStore = {
  async put(k, b) { mem.set(k, b); },
  async get(k) { return mem.get(k) ?? null; },
  async delete(k) { mem.delete(k); },
};
const newVid = () => randomBytes(16).toString('base64url').slice(0, 22);
const eventsOf = (linkId: string) => rows<Row>(db(), sql`select * from "web_event" where "properties"->>'linkId' = ${linkId} order by "occurred_at"`);
const clicks = async (id: string) => Number((await get(w.owner, 'TrackedLink', id)).Clicks);
const go = (c: string, over: Partial<{ cookieVisitorId: string; userAgent: string; now: Date }> = {}) =>
  followLink(db(), c, { userAgent: BROWSER, ip: RAW_IP, now: NOW, ...over });
const png = () => {
  const b = new Uint8Array(40);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 4, 0, 0, 0, 4, 8, 6, 0, 0, 0]);
  return b;
};

beforeAll(async () => {
  w = await world();
  setBlobStore(store);
  process.env.OPS_BASE_URL = 'https://ops.example.test';
});
afterAll(() => { setBlobStore(null); process.env = { ...env }; });

describe('createTrackedLink', () => {
  it('makes a unique 8-character code from an unambiguous alphabet', async () => {
    const codes = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const l = await createTrackedLink(w.owner, { name: uniq('L'), kind: 'Link', targetUrl: 'https://example.com/a' });
      expect(String(l.Code)).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789]{8}$/);
      expect(l.Clicks).toBe(0);
      codes.add(String(l.Code));
    }
    expect(codes.size).toBe(40);
  });

  it('needs marketing.edit, an https target for a Link and an asset for a File', async () => {
    const reader = await addUser(w, 'Contri', 'Contributor');
    expect(await code(createTrackedLink(reader.ctx, { name: uniq('L'), kind: 'Link', targetUrl: 'https://example.com' }))).toBe('PERMISSION_DENIED');
    for (const targetUrl of ['http://example.com', 'javascript:alert(1)', 'ftp://example.com/x', undefined, 'not a url']) {
      expect(await code(createTrackedLink(w.owner, { name: uniq('L'), kind: 'Link', targetUrl }))).toBe('VALIDATION');
    }
    expect(await code(createTrackedLink(w.owner, { name: uniq('F'), kind: 'File' }))).toBe('VALIDATION');
  });
});

describe('followLink', () => {
  it('redirects only to the stored target and appends UTM, keeping utm_* already on the target', async () => {
    const l = await createTrackedLink(w.owner, {
      name: uniq('L'), kind: 'Link', targetUrl: 'https://example.com/page?ref=a&utm_source=keep', utm: { utm_source: 'newsletter', utm_medium: 'email', utm_campaign: 'fall' },
    });
    const { location } = await go(String(l.Code));
    const u = new URL(location);
    expect(`${u.origin}${u.pathname}`).toBe('https://example.com/page');
    expect(u.searchParams.get('ref')).toBe('a');
    expect(u.searchParams.get('utm_source')).toBe('keep');
    expect(u.searchParams.get('utm_medium')).toBe('email');
    expect(u.searchParams.get('utm_campaign')).toBe('fall');
  });

  it('ignores anything on the incoming request: the code is the only input', async () => {
    const l = await createTrackedLink(w.owner, { name: uniq('L'), kind: 'Link', targetUrl: 'https://example.com/safe' });
    // A code carrying a query or a URL is simply an unknown code.
    expect(await code(go(`${String(l.Code)}?to=https://evil.example`))).toBe('NOT_FOUND');
    expect(await code(go('https://evil.example'))).toBe('NOT_FOUND');
    expect((await go(String(l.Code))).location.startsWith('https://example.com/safe')).toBe(true);
  });

  it('answers NOT_FOUND for an unknown code', async () => {
    expect(await code(go('ZZZZZZZZ'))).toBe('NOT_FOUND');
    expect(await code(go(''))).toBe('NOT_FOUND');
  });

  it('serves the asset URL for a File link and records a Download', async () => {
    const a = await uploadAsset(w.owner, { fileName: 'sheet.png', contentType: 'image/png', bytes: png() });
    const l = await createTrackedLink(w.owner, { name: uniq('F'), kind: 'File', assetId: String(a.Id) });
    const { location } = await go(String(l.Code));
    expect(location).toBe(`https://ops.example.test/p/mkt/a/${a.Id}`);
    const [e] = await eventsOf(String(l.Id));
    expect([e!.type, e!.source, e!.name]).toEqual(['Download', 'Link', l.Code]);
  });

  it('records a LinkClick with the link code as name, counts it and attaches the fo_vid visitor and contact', async () => {
    const contactId = (await create(w.owner, 'Contact', { LastName: uniq('Clicker'), Email: `${uniq('c')}@example.com` })).Id as string;
    const vid = newVid();
    await ledger.upsert(w.owner, 'Visitor', [{ VisitorId: vid, ContactId: contactId, FirstSeenAt: NOW.toISOString() }], ['VisitorId']);
    const l = await createTrackedLink(w.owner, { name: uniq('L'), kind: 'Link', targetUrl: 'https://example.com/x' });
    await go(String(l.Code), { cookieVisitorId: vid });
    const [e] = await eventsOf(String(l.Id));
    expect([e!.type, e!.name, e!.source, e!.visitor_id, e!.contact_id, e!.is_bot]).toEqual(['LinkClick', l.Code, 'Link', vid, contactId, false]);
    expect(await clicks(String(l.Id))).toBe(1);
  });

  it('records an anonymous click without a visitor', async () => {
    const l = await createTrackedLink(w.owner, { name: uniq('L'), kind: 'Link', targetUrl: 'https://example.com/x' });
    await go(String(l.Code));
    const [e] = await eventsOf(String(l.Id));
    expect(e!.visitor_id).toBeNull();
    expect(e!.contact_id).toBeNull();
  });

  it('records bots flagged IsBot, redirects them, and does not count them', async () => {
    const l = await createTrackedLink(w.owner, { name: uniq('L'), kind: 'Link', targetUrl: 'https://example.com/x' });
    const { location } = await go(String(l.Code), { userAgent: BOT });
    expect(location.startsWith('https://example.com/x')).toBe(true);
    const evs = await eventsOf(String(l.Id));
    expect(evs).toHaveLength(1);
    expect(evs[0]!.is_bot).toBe(true);
    expect(await clicks(String(l.Id))).toBe(0);
  });

  it('gives every click its own random EventKey but treats a repeat within 2 seconds from one visitor as one event', async () => {
    const vid = newVid();
    await ledger.upsert(w.owner, 'Visitor', [{ VisitorId: vid, FirstSeenAt: NOW.toISOString() }], ['VisitorId']);
    const l = await createTrackedLink(w.owner, { name: uniq('L'), kind: 'Link', targetUrl: 'https://example.com/x' });
    await go(String(l.Code), { cookieVisitorId: vid, now: NOW });
    await go(String(l.Code), { cookieVisitorId: vid, now: new Date(NOW.getTime() + 1500) });
    expect(await eventsOf(String(l.Id))).toHaveLength(1);
    expect(await clicks(String(l.Id))).toBe(1);
    await go(String(l.Code), { cookieVisitorId: vid, now: new Date(NOW.getTime() + 5000) });
    const evs = await eventsOf(String(l.Id));
    expect(evs).toHaveLength(2);
    expect(new Set(evs.map((e) => e.event_key)).size).toBe(2);
    expect(await clicks(String(l.Id))).toBe(2);
    // A different visitor within the window is a separate event.
    await go(String(l.Code), { cookieVisitorId: newVid(), now: new Date(NOW.getTime() + 5200) });
    expect(await eventsOf(String(l.Id))).toHaveLength(3);
  });

  it('writes no audit event for the click counter and stores no raw IP', async () => {
    const l = await createTrackedLink(w.owner, { name: uniq('L'), kind: 'Link', targetUrl: 'https://example.com/x' });
    const before = await rows(db(), sql`select 1 from "audit_event" where "record_id" = ${String(l.Id)}`);
    await go(String(l.Code));
    await go(String(l.Code), { now: new Date(NOW.getTime() + 60_000) });
    const after = await rows(db(), sql`select 1 from "audit_event" where "record_id" = ${String(l.Id)}`);
    expect(after.length).toBe(before.length);
    const dump = JSON.stringify(await rows(db(), sql`select * from "web_event" where "properties"->>'linkId' = ${String(l.Id)}`));
    expect(dump).not.toContain(RAW_IP);
  });
});
