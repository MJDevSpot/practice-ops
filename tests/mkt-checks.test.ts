/** Package 2.11: pre-send checks, preview as a contact, test sends, operational sends. */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import { checkVersion, versionChecker } from '../src/marketing/checks';
import { previewAs, sendOperational, sendTest } from '../src/marketing/preview';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, get, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
const ADDRESS = '100 Main Street, Austin, TX 78701';

let w: World;
let ctx: Ctx;
let marta: Ctx;
let sam: Ctx;
let provider: ReturnType<typeof fakeProvider>;
let n = 0;
let typeId = '';
const env = { ...process.env };

const GOOD = (extra = '') => `<html><body><p>Hi {{ contact.FirstName | default: "there" }}</p><img src="https://img.test/a.png" alt="Logo">
<a href="https://example.com/a">Read</a>${extra}<a href="{{ links.unsubscribe }}">Unsubscribe</a>
<a href="{{ links.preferences }}">Manage subscriptions</a><p>${ADDRESS}</p></body></html>`;
const OK_FETCH = (async () => new Response('', { status: 200 })) as unknown as typeof fetch;

async function mkEmail(cls: 'Marketing' | 'Operational', html: string, v: { subject?: string; text?: string } = {}) {
  n += 1;
  const email = await create(ctx, 'Email', { Name: `Chk ${n}`, Kind: 'Plain', Class: cls, Subject: v.subject ?? `Hello ${n}`,
    ...(cls === 'Marketing' ? { SubscriptionTypeId: typeId } : {}) }, SYS);
  const version = await create(ctx, 'EmailVersion', {
    Name: `v${n}`, EmailId: email.Id, VersionNumber: 1, Document: {}, Subject: v.subject ?? `Hello ${n}`, Html: html, Text: v.text ?? 'Hi there',
  }, SYS);
  await update(ctx, 'Email', email.Id as string, { CurrentVersionId: version.Id }, SYS);
  return { emailId: email.Id as string, versionId: version.Id as string };
}
async function contact(extra: Record<string, unknown> = {}) {
  n += 1;
  return create(ctx, 'Contact', { FirstName: 'Pat', LastName: `Check${n}`, Email: `pat${n}@customer.test`, ...extra }, SYS);
}
const codes = (r: { code: string }[]) => r.map((x) => x.code).sort();
const sendCount = async (where = sql`true`) => Number((await rows<{ c: string }>(ctx.db, sql`select count(*)::text as c from "send" where ${where}`))[0]!.c);

beforeAll(async () => {
  w = await world();
  ctx = w.owner;
  marta = (await addUser(w, 'Marta', 'Marketing')).ctx;
  sam = (await addUser(w, 'Sam', 'Sales')).ctx;
  typeId = (await create(ctx, 'SubscriptionType', { Name: 'Chk news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
  await create(ctx, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS);
});
beforeEach(() => {
  provider = fakeProvider();
  setEmailChannel(provider);
  process.env.MKT_SANDBOX_INBOX = 'sandbox@example.test';
  process.env.OPS_BASE_URL = 'https://ops.example.test';
  delete process.env.VERCEL_ENV;
});
afterEach(() => {
  setEmailChannel(null);
  process.env = { ...env };
});

describe('checkVersion', () => {
  it('blocks a marketing version while the brand kit postal address is blank', async () => {
    const { versionId } = await mkEmail('Marketing', GOOD());
    const blank = await checkVersion(ctx, versionId, { fetch: OK_FETCH });
    expect(codes(blank)).toEqual(['postal_address_blank']);
    expect(blank[0]!.level).toBe('error');
    const kit = (await rows<{ id: string }>(ctx.db, sql`select "id" from "brand_kit" limit 1`))[0]!.id;
    await update(ctx, 'BrandKit', kit, { PostalAddress: ADDRESS }, SYS);
  });

  it('passes a clean marketing version and stores the results', async () => {
    const { versionId } = await mkEmail('Marketing', GOOD());
    expect(await checkVersion(ctx, versionId, { fetch: OK_FETCH })).toEqual([]);
    expect((await get(ctx, 'EmailVersion', versionId)).CheckResults).toEqual([]);
    expect(await versionChecker(ctx, versionId, { fetch: OK_FETCH })).toEqual([]);
  });

  it('flags a missing postal address in the html', async () => {
    const { versionId } = await mkEmail('Marketing', GOOD().replace(ADDRESS, 'somewhere'));
    expect(codes(await checkVersion(ctx, versionId, { fetch: OK_FETCH }))).toEqual(['postal_address_missing']);
  });

  it('flags a missing unsubscribe link and a missing manage-subscriptions link separately', async () => {
    const noUnsub = await mkEmail('Marketing', GOOD().replace('{{ links.unsubscribe }}', 'https://example.com/u'));
    const u = await checkVersion(ctx, noUnsub.versionId, { fetch: OK_FETCH });
    expect(codes(u)).toEqual(['missing_unsubscribe']);
    expect(u[0]!.level).toBe('error');
    const noPrefs = await mkEmail('Marketing', GOOD().replace('{{ links.preferences }}', 'https://example.com/p'));
    const r = await checkVersion(ctx, noPrefs.versionId, { fetch: OK_FETCH });
    expect(codes(r)).toEqual(['missing_preferences']);
    expect(r[0]!.level).toBe('error');
    expect(r[0]!.message).toMatch(/manage-subscriptions/);
  });

  it('does not require marketing links on an operational email', async () => {
    const { versionId } = await mkEmail('Operational', '<html><body><p>Your invoice is ready.</p></body></html>');
    expect(await checkVersion(ctx, versionId, { fetch: OK_FETCH })).toEqual([]);
  });

  it('reports broken links: 4xx, 5xx, network failures, HEAD fallback to GET, and calls via the injected fetch', async () => {
    const calls: string[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method} ${url}`);
      if (url.endsWith('/gone')) return new Response('', { status: 404 });
      if (url.endsWith('/boom')) return new Response('', { status: 503 });
      if (url.endsWith('/down')) throw new TypeError('fetch failed');
      if (url.endsWith('/nohead')) return new Response('', { status: init?.method === 'HEAD' ? 405 : 200 });
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    const links = ['gone', 'boom', 'down', 'nohead', 'fine'].map((p) => `<a href="https://site.test/${p}">${p}</a>`).join('');
    const { versionId } = await mkEmail('Marketing', GOOD(links));
    const r = await checkVersion(ctx, versionId, { fetch: f });
    const broken = r.filter((x) => x.code === 'broken_link');
    expect(broken).toHaveLength(3);
    expect(broken.every((x) => x.level === 'error')).toBe(true);
    expect(broken.map((x) => x.message).join(' ')).toMatch(/gone[\s\S]*boom[\s\S]*down/);
    expect(calls).toContain('HEAD https://site.test/nohead');
    expect(calls).toContain('GET https://site.test/nohead');
    expect(calls).not.toContain('GET https://site.test/fine');
    expect(calls.every((c) => !c.includes('/p/mkt/'))).toBe(true);
  });

  it('times a link out and runs at most 20 checks at once', async () => {
    const hang = ((url: string) => (url.includes('slow.test') ? new Promise(() => undefined) : Promise.resolve(new Response('', { status: 200 })))) as unknown as typeof fetch;
    const one = await mkEmail('Marketing', GOOD('<a href="https://slow.test/x">slow</a>'));
    const r = await checkVersion(ctx, one.versionId, { fetch: hang, timeoutMs: 15 });
    expect(codes(r)).toEqual(['broken_link']);

    let live = 0;
    let peak = 0;
    const gauge = (async () => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise((res) => setTimeout(res, 2));
      live -= 1;
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    const many = Array.from({ length: 45 }, (_, i) => `<a href="https://many.test/${i}">l</a>`).join('');
    const big = await mkEmail('Marketing', GOOD(many));
    expect(await checkVersion(ctx, big.versionId, { fetch: gauge })).toEqual([]);
    expect(peak).toBeLessThanOrEqual(20);
    expect(peak).toBeGreaterThan(1);
  });

  it('warns on missing alt text', async () => {
    const { versionId } = await mkEmail('Marketing', GOOD('<img src="https://img.test/b.png"><img src="https://img.test/c.png" alt="">'));
    const r = await checkVersion(ctx, versionId, { fetch: OK_FETCH });
    expect(r.filter((x) => x.code === 'missing_alt')).toHaveLength(2);
    expect(r.every((x) => x.level === 'warning')).toBe(true);
  });

  it('errors on unresolved tokens, except defaults, links.* and documented merge fields', async () => {
    const html = GOOD('<p>{{ contact.Nickname }} {{ foo }} {{ contact.Title }} {{ account.Name }} {{ deal.Name }} {{ sender.Name }} {{ contact.Nope | default: "x" }}</p>');
    const { versionId } = await mkEmail('Marketing', html, { subject: 'Hi {{ company }}' });
    const r = (await checkVersion(ctx, versionId, { fetch: OK_FETCH })).filter((x) => x.code === 'unresolved_token');
    expect(r.every((x) => x.level === 'error')).toBe(true);
    const text = r.map((x) => x.message).join('\n');
    expect(text).toContain('contact.Nickname');
    expect(text).toContain('foo');
    expect(text).toContain('company');
    expect(r).toHaveLength(3);
  });

  it('errors over the 102 KB Gmail clip limit', async () => {
    const { versionId } = await mkEmail('Marketing', GOOD(`<p>${'x'.repeat(103 * 1024)}</p>`));
    const big = await checkVersion(ctx, versionId, { fetch: OK_FETCH });
    expect(codes(big)).toEqual(['too_large']);
    expect(big[0]!.level).toBe('error');
  });

  it('errors on an empty subject and warns over 70 characters', async () => {
    const empty = await mkEmail('Marketing', GOOD(), { subject: '  ' });
    await update(ctx, 'Email', empty.emailId, { Subject: '' }, SYS);
    const e = await checkVersion(ctx, empty.versionId, { fetch: OK_FETCH });
    expect(e.find((x) => x.code === 'subject_empty')?.level).toBe('error');
    const long = await mkEmail('Marketing', GOOD(), { subject: 'S'.repeat(71) });
    const l = await checkVersion(ctx, long.versionId, { fetch: OK_FETCH });
    expect(l.find((x) => x.code === 'subject_long')?.level).toBe('warning');
    expect(codes(await checkVersion(ctx, (await mkEmail('Marketing', GOOD(), { subject: 'S'.repeat(70) })).versionId, { fetch: OK_FETCH }))).toEqual([]);
  });

  it('warns about promotional words in an operational email only', async () => {
    const promo = '<html><body><p>Your receipt. Enjoy 20% off, a limited time sale!</p></body></html>';
    const ops = await mkEmail('Operational', promo);
    const r = await checkVersion(ctx, ops.versionId, { fetch: OK_FETCH });
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ code: 'promotional_content', level: 'warning' });
    const mkt = await mkEmail('Marketing', GOOD('<p>Big sale</p>'));
    expect(codes(await checkVersion(ctx, mkt.versionId, { fetch: OK_FETCH }))).toEqual([]);
  });

  it('needs marketing.view', async () => {
    const { versionId } = await mkEmail('Marketing', GOOD());
    const nobody = (await addUser(w, 'Nobody', 'Contributor')).ctx;
    expect(await code(checkVersion(nobody, versionId, { fetch: OK_FETCH }))).toBe('PERMISSION_DENIED');
  });
});

describe('previewAs', () => {
  it('merges for the contact and never sends or writes a Send', async () => {
    const c = await contact({ FirstName: 'Priya' });
    const { emailId } = await mkEmail('Marketing', GOOD('<p>Role: {{ contact.Title }}</p>'), { subject: 'News for {{ contact.FirstName }}' });
    const before = await sendCount();
    const r = await previewAs(ctx, { emailId, contactId: c.Id as string, mode: 'desktop' });
    expect(r.subject).toBe('News for Priya');
    expect(r.html).toContain('Hi Priya');
    expect(r.unresolved).toEqual(['contact.Title']);
    expect(await sendCount()).toBe(before);
    expect(provider.accepted()).toHaveLength(0);
  });

  it('supports mobile, dark and text modes', async () => {
    const c = await contact();
    const { emailId } = await mkEmail('Marketing', GOOD());
    const desktop = await previewAs(ctx, { emailId, contactId: c.Id as string, mode: 'desktop' });
    const mobile = await previewAs(ctx, { emailId, contactId: c.Id as string, mode: 'mobile' });
    expect(mobile.html).toBe(desktop.html);
    for (const r of [desktop, mobile]) expect(r.html).not.toMatch(/\/p\/mkt\/[cuo]\//);
    expect(desktop.html).toContain('href="https://example.com/a"');
    expect(desktop.html).toContain('#preview-unsubscribe');
    expect(mobile.width).toBe(375);
    const dark = await previewAs(ctx, { emailId, contactId: c.Id as string, mode: 'dark' });
    expect(dark.html).toContain('Hi Pat');
    const text = await previewAs(ctx, { emailId, contactId: c.Id as string, mode: 'text' });
    expect(text.text).toContain('Hi there');
    expect(text.html).toContain('<pre');
    expect(provider.accepted()).toHaveLength(0);
  });

  it('refuses an email with no saved version', async () => {
    const c = await contact();
    const e = await create(ctx, 'Email', { Name: 'Unsaved', Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: typeId }, SYS);
    expect(await code(previewAs(ctx, { emailId: e.Id as string, contactId: c.Id as string, mode: 'desktop' }))).toBe('VALIDATION');
  });
});

describe('sendTest', () => {
  it('blocks a non-seed address as not_seed_address without writing a Send', async () => {
    const { emailId } = await mkEmail('Marketing', GOOD());
    const before = await sendCount();
    const r = await sendTest(marta, { emailId, to: ['stranger@customer.test'] });
    expect(r).toEqual({ sent: 0, blocked: [{ to: 'stranger@customer.test', reason: 'not_seed_address' }] });
    expect(await sendCount()).toBe(before);
    expect(provider.accepted()).toHaveLength(0);
  });

  it('sends to a Practice Ops user and a SeedList address, redirected to the sandbox, subject prefixed [Test]', async () => {
    const settings = (await rows<{ id: string }>(ctx.db, sql`select "id" from "marketing_settings" limit 1`))[0]!.id;
    await update(ctx, 'MarketingSettings', settings, { SeedList: ['Seed@Outside.test'] }, SYS);
    const { emailId } = await mkEmail('Marketing', GOOD(), { subject: 'Launch' });
    const r = await sendTest(marta, { emailId, to: ['owner@example.test', 'seed@outside.test', 'nobody@elsewhere.test'] });
    expect(r.sent).toBe(2);
    expect(r.blocked).toEqual([{ to: 'nobody@elsewhere.test', reason: 'not_seed_address' }]);
    const got = provider.accepted();
    expect(got).toHaveLength(2);
    for (const g of got) {
      expect(g.msg.to).toBe('sandbox@example.test');
      expect(g.msg.subject).toContain('[Test] Launch');
    }
    const s = await rows<{ status: string; origin: string; redirected: boolean; class: string }>(ctx.db,
      sql`select "status", "origin", "redirected", "class" from "send" where "email_id" = ${emailId}`);
    expect(s).toHaveLength(2);
    expect(s.every((x) => x.status === 'Sent' && x.origin === 'Test' && x.redirected && x.class === 'Marketing')).toBe(true);
  });

  it('merges as a chosen contact and never counts toward the cap', async () => {
    const c = await contact({ FirstName: 'Zoe' });
    const { emailId } = await mkEmail('Marketing', GOOD());
    for (let i = 0; i < 6; i += 1) expect((await sendTest(ctx, { emailId, to: ['owner@example.test'], asContactId: c.Id as string })).sent).toBe(1);
    expect(provider.accepted().at(-1)!.msg.html).toContain('Hi Zoe');
  });

  it('records a gate block on the Send row (suppressed seed address)', async () => {
    await ledger.append(ctx, 'Suppression', [{ EmailAddress: 'owner@example.test', Reason: 'Manual' }]);
    const { emailId } = await mkEmail('Marketing', GOOD());
    const r = await sendTest(ctx, { emailId, to: ['owner@example.test'] });
    expect(r.blocked).toEqual([{ to: 'owner@example.test', reason: 'suppressed_manual' }]);
    const [row] = await rows<{ status: string; block_reason: string }>(ctx.db, sql`select "status", "block_reason" from "send" where "email_id" = ${emailId}`);
    expect(row).toEqual({ status: 'Blocked', block_reason: 'suppressed_manual' });
    await ledger.update(ctx, 'Suppression', (await rows<{ id: string }>(ctx.db, sql`select "id" from "suppression" where "email_address" = 'owner@example.test'`)).map((x) => x.id), { LiftedAt: new Date().toISOString() });
  });

  it('needs marketing.edit', async () => {
    const { emailId } = await mkEmail('Marketing', GOOD());
    expect(await code(sendTest(sam, { emailId, to: ['owner@example.test'] }))).toBe('PERMISSION_DENIED');
  });
});

describe('sendOperational', () => {
  const ops = () => mkEmail('Operational', '<html><body><p>Your invoice {{ contact.FirstName }} is ready.</p></body></html>', { subject: 'Invoice ready' });

  it('reaches a contact who unsubscribed from marketing, redirected to the sandbox', async () => {
    const c = await contact();
    await ledger.append(ctx, 'ConsentEvent', [{ ContactId: c.Id, EmailAddress: c.Email, Action: 'OptOut', Source: 'OneClick', Wording: 'Unsubscribed from all.', OccurredAt: '2026-11-01T00:00:00Z' }]);
    const { emailId } = await ops();
    const send = await sendOperational(ctx, { emailId, contactId: c.Id as string, recordType: 'Invoice', recordId: 'inv_1' });
    expect(send).toMatchObject({ Status: 'Sent', Origin: 'Operational', Class: 'Operational', Redirected: true });
    expect(provider.accepted()).toHaveLength(1);
    expect(provider.accepted()[0]!.msg.to).toBe('sandbox@example.test');
    expect(provider.accepted()[0]!.msg.headers['List-Unsubscribe']).toBeUndefined();
  });

  it('does not reach a suppressed contact', async () => {
    const c = await contact();
    await ledger.append(ctx, 'Suppression', [{ EmailAddress: c.Email, Reason: 'HardBounce' }]);
    const { emailId } = await ops();
    const send = await sendOperational(ctx, { emailId, contactId: c.Id as string, recordType: 'Invoice', recordId: 'inv_2' });
    expect(send).toMatchObject({ Status: 'Blocked', BlockReason: 'suppressed_hard_bounce' });
    expect(provider.accepted()).toHaveLength(0);
  });

  it('refuses a Marketing email', async () => {
    const c = await contact();
    const { emailId } = await mkEmail('Marketing', GOOD());
    const before = await sendCount();
    expect(await code(sendOperational(ctx, { emailId, contactId: c.Id as string, recordType: 'Invoice', recordId: 'inv_3' }))).toBe('VALIDATION');
    expect(await sendCount()).toBe(before);
    expect(provider.accepted()).toHaveLength(0);
  });

  it('is idempotent per record and email, and needs marketing.configure', async () => {
    const c = await contact();
    const { emailId } = await ops();
    const a = await sendOperational(ctx, { emailId, contactId: c.Id as string, recordType: 'Invoice', recordId: 'inv_4' });
    const b = await sendOperational(ctx, { emailId, contactId: c.Id as string, recordType: 'Invoice', recordId: 'inv_4' });
    expect(b.Id).toBe(a.Id);
    expect(provider.accepted()).toHaveLength(1);
    expect(await code(sendOperational(marta, { emailId, contactId: c.Id as string, recordType: 'Invoice', recordId: 'inv_5' }))).toBe('PERMISSION_DENIED');
  });
});
