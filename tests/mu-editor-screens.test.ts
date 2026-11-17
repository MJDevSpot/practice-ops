/** Phase 7 A.3 (#37): the editor screens' server steps and the branded public pages. No network. */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  aiStatusFor, draftWithAiFor, editorOptionsFor, newEmailFromTemplateFor, saveAsTemplateFor, saveSelectionAsSectionFor, saveSenderFor, sendTestFor,
} from '../src/app/(app)/marketing/emails/handlers';
import { preferencesGet, preferencesPost } from '../src/app/p/mkt/pref/handlers';
import { unsubscribeGet, unsubscribePost } from '../src/app/p/mkt/u/handlers';
import { extractSelection } from '../src/components/marketing/editor/canvas/model';
import { rows } from '../src/db/client';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, get, update } from '../src/platform/records';
import { publicRoute } from '../src/public/route';
import { signToken } from '../src/public/tokens';
import { addUser, world, type World } from './helpers';

const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
const env = { ...process.env };
const KEY = 'sk-ant-api03-' + 'Zq8'.repeat(30) + 'AA';

let w: World;
let owner: Ctx;
let marta: Ctx;
let sam: Ctx;
let provider: ReturnType<typeof fakeProvider>;
let typeId = '';
let n = 0;

const DOC = {
  version: 1, root: ['h', 'c'],
  blocks: {
    h: { type: 'heading', props: { text: 'Hello', level: 1 } },
    c: { type: 'columns', props: {}, columns: [['t1'], ['t2']] },
    t1: { type: 'text', props: { html: '<p>Left</p>' } },
    t2: { type: 'text', props: { html: '<p>Right</p>' } },
  },
};

async function mkEmail(extra: Record<string, unknown> = {}) {
  n += 1;
  return create(owner, 'Email', {
    Name: `Screens ${n}`, Kind: 'Designed', Class: 'Marketing', SubscriptionTypeId: typeId, Subject: `Subject ${n}`, Document: DOC, ...extra,
  }, SYS);
}
/** An email with a saved version, which is what a test send needs. */
async function mkSavedEmail() {
  const email = await mkEmail();
  const html = '<html><body><p>Hi there</p><a href="{{ links.unsubscribe }}">Unsubscribe</a><a href="{{ links.preferences }}">Prefs</a><p>1 Main St</p></body></html>';
  const v = await create(owner, 'EmailVersion', { Name: 'v1', EmailId: email.Id, VersionNumber: 1, Document: {}, Subject: 'Launch', Html: html, Text: 'Hi there' }, SYS);
  await update(owner, 'Email', email.Id as string, { CurrentVersionId: v.Id }, SYS);
  return email.Id as string;
}
const sendCount = async () => Number((await rows<{ c: string }>(owner.db, sql`select count(*)::text as c from "send"`))[0]!.c);

beforeAll(async () => {
  w = await world();
  owner = w.owner;
  marta = (await addUser(w, 'Marta', 'Marketing')).ctx;
  sam = (await addUser(w, 'Sam', 'Sales')).ctx;
  typeId = (await create(owner, 'SubscriptionType', { Name: 'Screens news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
  await create(owner, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS);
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

describe('save as template and new email from template', () => {
  it('copies the email into a template and leaves the original alone', async () => {
    const e = await mkEmail({ FromName: 'Ada at Example Co', ReplyTo: 'ada@example.test' });
    const t = await saveAsTemplateFor(marta, e.Id as string, 'Launch template');
    const row = await get(owner, 'Email', t.id);
    expect(row).toMatchObject({ Name: 'Launch template', IsTemplate: true, Kind: 'Designed', FromName: 'Ada at Example Co', ReplyTo: 'ada@example.test' });
    expect(row.Document).toEqual(DOC);
    expect((await get(owner, 'Email', e.Id as string)).IsTemplate).toBe(false);
  });

  it('refuses a blank template name and a user without marketing.edit', async () => {
    const e = await mkEmail();
    expect(await code(saveAsTemplateFor(marta, e.Id as string, '   '))).toBe('VALIDATION');
    expect(await code(saveAsTemplateFor(sam, e.Id as string, 'Nope'))).toBe('PERMISSION_DENIED');
  });

  it('makes a new email from a template: same blocks and subject, not a template, named by the person', async () => {
    const t = await saveAsTemplateFor(marta, (await mkEmail({ Subject: 'From the template' })).Id as string, 'Base');
    const made = await newEmailFromTemplateFor(marta, { templateId: t.id, name: 'October news' });
    const row = await get(owner, 'Email', made.id);
    expect(row).toMatchObject({ Name: 'October news', IsTemplate: false, Subject: 'From the template', SubscriptionTypeId: typeId });
    expect(row.Document).toEqual(DOC);
  });

  it('refuses an email that is not a template, a blank name and a user without marketing.edit', async () => {
    const plain = await mkEmail();
    expect(await code(newEmailFromTemplateFor(marta, { templateId: plain.Id as string, name: 'X' }))).toBe('VALIDATION');
    const t = await saveAsTemplateFor(marta, plain.Id as string, 'Another');
    expect(await code(newEmailFromTemplateFor(marta, { templateId: t.id, name: ' ' }))).toBe('VALIDATION');
    expect(await code(newEmailFromTemplateFor(sam, { templateId: t.id, name: 'Y' }))).toBe('PERMISSION_DENIED');
  });
});

describe('save selection as section', () => {
  it('extracts a block with the blocks inside its columns and nothing else', () => {
    const s = extractSelection(DOC as never, 'c')!;
    expect(s.root).toEqual(['c']);
    expect(Object.keys(s.blocks).sort()).toEqual(['c', 't1', 't2']);
    expect(extractSelection(DOC as never, 'h')).toEqual({ root: ['h'], blocks: { h: DOC.blocks.h } });
    expect(extractSelection(DOC as never, 'missing')).toBeNull();
  });

  it('saves the selection as a section others can use', async () => {
    const sel = extractSelection(DOC as never, 'c')!;
    const r = await saveSelectionAsSectionFor(marta, { name: 'Two columns', blocks: sel });
    const row = await get(owner, 'SavedSection', r.id);
    expect(row).toMatchObject({ Name: 'Two columns' });
    expect((row.Blocks as { root: string[] }).root).toEqual(['c']);
  });

  it('refuses a blank name, a section inside a section, an empty selection and a user without marketing.edit', async () => {
    const sel = extractSelection(DOC as never, 'h')!;
    expect(await code(saveSelectionAsSectionFor(marta, { name: ' ', blocks: sel }))).toBe('VALIDATION');
    const nested = { root: ['s'], blocks: { s: { type: 'section', props: { sectionId: 'x' } } } };
    expect(await code(saveSelectionAsSectionFor(marta, { name: 'Nested', blocks: nested }))).toBe('VALIDATION');
    expect(await code(saveSelectionAsSectionFor(marta, { name: 'Empty', blocks: { root: [], blocks: {} } }))).toBe('VALIDATION');
    expect(await code(saveSelectionAsSectionFor(sam, { name: 'Nope', blocks: sel }))).toBe('PERMISSION_DENIED');
  });
});

describe('test send', () => {
  it('to me goes through the gate to the signed-in user, subject prefixed [Test]', async () => {
    const id = await mkSavedEmail();
    const r = await sendTestFor(owner, { emailId: id, to: 'me' });
    expect(r).toMatchObject({ sent: 1, blocked: [] });
    const got = provider.accepted();
    expect(got).toHaveLength(1);
    expect(got[0]!.msg.subject).toContain('[Test] Launch');
    const [s] = await rows<{ origin: string; status: string }>(owner.db, sql`select "origin", "status" from "send" where "email_id" = ${id}`);
    expect(s).toEqual({ origin: 'Test', status: 'Sent' });
  });

  it('to the seed list sends to every seed address and reports the ones the gate blocked', async () => {
    const settings = (await rows<{ id: string }>(owner.db, sql`select "id" from "marketing_settings" limit 1`))[0]!.id;
    await update(owner, 'MarketingSettings', settings, { SeedList: ['seed.one@outside.test', 'seed.two@outside.test'] }, SYS);
    await ledger.append(owner, 'Suppression', [{ EmailAddress: 'seed.two@outside.test', Reason: 'Manual' }]);
    const id = await mkSavedEmail();
    const r = await sendTestFor(owner, { emailId: id, to: 'seed' });
    expect(r.sent).toBe(1);
    expect(r.blocked).toEqual([{ to: 'seed.two@outside.test', reason: 'suppressed_manual' }]);
  });

  it('an address outside users and the seed list is refused by the service and no Send is written', async () => {
    const id = await mkSavedEmail();
    const before = await sendCount();
    const r = await sendTestFor(owner, { emailId: id, to: ['stranger@customer.test'] });
    expect(r).toEqual({ sent: 0, blocked: [{ to: 'stranger@customer.test', reason: 'not_seed_address' }] });
    expect(await sendCount()).toBe(before);
    expect(provider.accepted()).toHaveLength(0);
  });

  it('says so in plain words when the seed list is empty, and when there is no saved version', async () => {
    const settings = (await rows<{ id: string }>(owner.db, sql`select "id" from "marketing_settings" limit 1`))[0]!.id;
    await update(owner, 'MarketingSettings', settings, { SeedList: [] }, SYS);
    expect(await code(sendTestFor(owner, { emailId: await mkSavedEmail(), to: 'seed' }))).toBe('VALIDATION');
    expect(await code(sendTestFor(owner, { emailId: (await mkEmail()).Id as string, to: 'me' }))).toBe('VALIDATION');
  });

  it('needs marketing.edit', async () => {
    expect(await code(sendTestFor(sam, { emailId: await mkSavedEmail(), to: 'me' }))).toBe('PERMISSION_DENIED');
  });
});

describe('AI draft', () => {
  const reply = () => new Response(JSON.stringify({
    content: [{ type: 'text', text: JSON.stringify({ subject: 'A quieter quarter', blocks: [{ type: 'heading', props: { text: 'Plan it', level: 1 } }, { type: 'text', props: { html: '<p>Hello.</p>' } }] }) }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  it('is available only where a key is set', () => {
    delete process.env.ANTHROPIC_API_KEY;
    expect(aiStatusFor()).toEqual({ available: false });
    process.env.ANTHROPIC_API_KEY = KEY;
    expect(aiStatusFor()).toEqual({ available: true });
  });

  it('returns the draft for the editor to apply and does not change the stored email', async () => {
    process.env.ANTHROPIC_API_KEY = KEY;
    const e = await mkEmail();
    const calls: { body: Record<string, unknown> }[] = [];
    const fetcher = (async (_u: string, init: RequestInit) => { calls.push({ body: JSON.parse(String(init.body)) }); return reply(); }) as unknown as typeof fetch;
    const r = await draftWithAiFor(marta, { emailId: e.Id as string, brief: 'Announce the autumn webinar', mode: 'draft', fetch: fetcher });
    expect(r.subject).toBe('A quieter quarter');
    expect(Object.values(r.document.blocks).map((b) => b.type)).toEqual(['heading', 'text', 'footer']);
    expect(calls).toHaveLength(1);
    expect((await get(owner, 'Email', e.Id as string)).Document).toEqual(DOC);
  });

  it('without a key it says drafting is not set up; a short brief and a user without marketing.edit are refused', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const e = await mkEmail();
    expect(await code(draftWithAiFor(marta, { emailId: e.Id as string, brief: 'Announce the webinar', mode: 'draft' }))).toBe('UNAVAILABLE');
    process.env.ANTHROPIC_API_KEY = KEY;
    expect(await code(draftWithAiFor(marta, { emailId: e.Id as string, brief: ' ', mode: 'draft' }))).toBe('VALIDATION');
    expect(await code(draftWithAiFor(sam, { emailId: e.Id as string, brief: 'Announce the webinar', mode: 'draft' }))).toBe('PERMISSION_DENIED');
  });
});

describe('sender and options', () => {
  it('saves from name, reply-to, subscription type and allow repeat', async () => {
    const e = await mkEmail();
    const other = (await create(owner, 'SubscriptionType', { Name: 'Screens events', PublicLabel: 'Events', DefaultState: 'Subscribed' }, SYS)).Id as string;
    await saveSenderFor(marta, e.Id as string, { fromName: 'Ada at Example Co', replyTo: 'ada@example.test', subscriptionTypeId: other, allowRepeat: true });
    expect(await get(owner, 'Email', e.Id as string)).toMatchObject({ FromName: 'Ada at Example Co', ReplyTo: 'ada@example.test', SubscriptionTypeId: other, AllowRepeat: true });
  });

  it('blank from name and reply-to are cleared to null', async () => {
    const e = await mkEmail({ FromName: 'Old', ReplyTo: 'old@example.test' });
    await saveSenderFor(marta, e.Id as string, { fromName: '  ', replyTo: '', allowRepeat: false });
    expect(await get(owner, 'Email', e.Id as string)).toMatchObject({ FromName: null, ReplyTo: null, AllowRepeat: false });
  });

  it('refuses an address that is not an email, an unknown or inactive subscription type, and a user without marketing.edit', async () => {
    const e = await mkEmail();
    const off = (await create(owner, 'SubscriptionType', { Name: 'Screens retired', PublicLabel: 'Old', DefaultState: 'Subscribed', IsActive: false }, SYS)).Id as string;
    expect(await code(saveSenderFor(marta, e.Id as string, { replyTo: 'not an address' }))).toBe('VALIDATION');
    expect(await code(saveSenderFor(marta, e.Id as string, { subscriptionTypeId: off }))).toBe('VALIDATION');
    expect(await code(saveSenderFor(marta, e.Id as string, { subscriptionTypeId: 'sub_missing' }))).toBe('VALIDATION');
    expect(await code(saveSenderFor(sam, e.Id as string, { fromName: 'X' }))).toBe('PERMISSION_DENIED');
    expect((await get(owner, 'Email', e.Id as string)).SubscriptionTypeId).toBe(typeId);
  });

  it('an Operational email takes no subscription type', async () => {
    const e = await mkEmail({ Class: 'Operational', SubscriptionTypeId: null });
    // Writing an Operational email needs marketing.configure, which the owner has.
    expect(await code(saveSenderFor(owner, e.Id as string, { subscriptionTypeId: typeId }))).toBe('VALIDATION');
    await saveSenderFor(owner, e.Id as string, { fromName: 'Billing' });
    expect(await code(saveSenderFor(marta, e.Id as string, { fromName: 'Nope' }))).toBe('PERMISSION_DENIED');
    expect((await get(owner, 'Email', e.Id as string)).FromName).toBe('Billing');
  });
});

describe('preference and unsubscribe pages use the brand kit', () => {
  const route = (h: Parameters<typeof publicRoute>[0]) => publicRoute(h, { getDb: async () => w.handle.db, limit: 1000 });
  const get_ = (path: string) => new Request(`https://go.example.test${path}`, { headers: { 'x-forwarded-for': '203.0.113.9' } });
  let token = '';
  beforeAll(async () => {
    const address = 'brand.person@example.com';
    const c = await create(owner, 'Contact', { LastName: 'Brandy', Email: address });
    const [sendId] = await ledger.append(owner, 'Send', [{ ContactId: c.Id, ToAddress: address, Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent', DedupeKey: 'brand-dk-1' }]);
    token = signToken('mkt.unsub', { sendId: sendId!, address }, 400 * 86400, new Date('2026-11-12T15:00:00Z'));
  });

  it('shows the company name, colours, font and logo from the kit on both pages', async () => {
    const kit = (await rows<{ id: string }>(owner.db, sql`select "id" from "brand_kit" limit 1`))[0]!.id;
    await update(owner, 'BrandKit', kit, {
      CompanyName: 'Example Co Solutions', Colors: { primary: '#1a56db', text: '#102030', background: '#fafaf7' }, Fonts: { body: 'Georgia, serif', heading: 'Trebuchet MS, sans-serif' },
      ButtonStyle: { background: '#0b3d2e', color: '#ffffff', radius: 6 },
    }, SYS);
    for (const [h, path] of [[unsubscribeGet, `/p/mkt/u/${token}`], [preferencesGet, `/p/mkt/pref/${token}`]] as const) {
      const res = await route(h)(get_(path));
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('Example Co Solutions');
      expect(html).toContain('#1a56db');
      expect(html).toContain('#fafaf7');
      expect(html).toContain('#0b3d2e');
      expect(html).toContain('Georgia, serif');
      expect(html).toMatch(/max-width:\s*\d+px|max-width:\s*\d+rem/);
    }
  });

  it('never lets a kit value break out of the style block', async () => {
    const kit = (await rows<{ id: string }>(owner.db, sql`select "id" from "brand_kit" limit 1`))[0]!.id;
    await update(owner, 'BrandKit', kit, { CompanyName: 'Evil <script>x()</script>', Colors: { primary: 'red;}</style><script>alert(1)</script>' }, Fonts: { body: 'a"}</style>' } }, SYS);
    const html = await (await route(unsubscribeGet)(get_(`/p/mkt/u/${token}`))).text();
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('</style><script');
    expect(html).toContain('Evil &lt;script&gt;');
  });

  it('keeps the page logic: GET still shows the choices and an invalid link still renders the plain page', async () => {
    const ok = await (await route(unsubscribeGet)(get_(`/p/mkt/u/${token}`))).text();
    expect(ok).toContain('Unsubscribe from all');
    const bad = await route(unsubscribeGet)(get_('/p/mkt/u/not-a-token'));
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('not valid');
  });
});

describe('editor options', () => {
  it('lists active subscription types, the seed count, and drafting only for someone who can edit and where a key is set', async () => {
    process.env.ANTHROPIC_API_KEY = KEY;
    const settings = (await rows<{ id: string }>(owner.db, sql`select "id" from "marketing_settings" limit 1`))[0]!.id;
    await update(owner, 'MarketingSettings', settings, { SeedList: ['a@outside.test', 'b@outside.test'] }, SYS);
    const o = await editorOptionsFor(marta);
    expect(o.seedCount).toBe(2);
    expect(o.aiAvailable).toBe(true);
    expect(o.types.map((t) => t.id)).toContain(typeId);
    expect(o.types.map((t) => t.name)).not.toContain('Screens retired');
    delete process.env.ANTHROPIC_API_KEY;
    expect((await editorOptionsFor(marta)).aiAvailable).toBe(false);
    process.env.ANTHROPIC_API_KEY = KEY;
    expect(await editorOptionsFor(sam)).toMatchObject({ aiAvailable: false, seedCount: 0 });
  });
});

describe('public page CSP, logo and result pages', () => {
  const route = (h: Parameters<typeof publicRoute>[0]) => publicRoute(h, { getDb: async () => w.handle.db, limit: 1000 });
  const req = (path: string, body?: string) => new Request(`https://go.example.test${path}`, {
    method: body === undefined ? 'GET' : 'POST', body, headers: { 'x-forwarded-for': '203.0.113.9', ...(body === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' }) },
  });
  let token = '';
  let logoId = '';
  beforeAll(async () => {
    const address = 'csp.person@example.com';
    const c = await create(owner, 'Contact', { LastName: 'Cspy', Email: address });
    const [sendId] = await ledger.append(owner, 'Send', [{ ContactId: c.Id, ToAddress: address, Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent', DedupeKey: 'csp-dk-1' }]);
    token = signToken('mkt.unsub', { sendId: sendId!, address }, 400 * 86400, new Date('2026-11-12T15:00:00Z'));
    const asset = await create(owner, 'MarketingAsset', { Name: 'logo.png', BlobUrl: 'https://blob.example.test/logo.png', ContentType: 'image/png', SizeBytes: 1200 }, SYS);
    logoId = asset.Id as string;
    const kit = (await rows<{ id: string }>(owner.db, sql`select "id" from "brand_kit" limit 1`))[0]!.id;
    await update(owner, 'BrandKit', kit, { CompanyName: 'Example Co Solutions', LogoAssetId: logoId, Colors: { primary: '#1a56db' } }, SYS);
  });
  const branded = (html: string) => { expect(html).toContain('Example Co Solutions'); expect(html).toContain(`src="/p/mkt/a/${logoId}"`); expect(html).toContain('#1a56db'); };

  it('img-src is self plus only the logo blob host, never a bare https:, and the logo renders from /p/mkt/a/', async () => {
    for (const [h, path] of [[unsubscribeGet, `/p/mkt/u/${token}`], [preferencesGet, `/p/mkt/pref/${token}`]] as const) {
      const res = await route(h)(req(path));
      const csp = res.headers.get('content-security-policy')!;
      expect(csp).toContain("img-src 'self' https://blob.example.test;");
      expect(csp).not.toMatch(/\shttps:(\s|;|$)/);
      branded(await res.text());
    }
  });

  it('a logo held by the app itself needs no extra host: img-src is exactly self', async () => {
    const asset = await create(owner, 'MarketingAsset', { Name: 'own.png', BlobUrl: 'https://blob.ops.internal/k1', ContentType: 'image/png', SizeBytes: 10 }, SYS);
    const kit = (await rows<{ id: string }>(owner.db, sql`select "id" from "brand_kit" limit 1`))[0]!.id;
    await update(owner, 'BrandKit', kit, { LogoAssetId: asset.Id }, SYS);
    const csp = (await route(unsubscribeGet)(req(`/p/mkt/u/${token}`))).headers.get('content-security-policy')!;
    expect(csp).toContain("img-src 'self';");
    await update(owner, 'BrandKit', kit, { LogoAssetId: logoId }, SYS);
  });

  it('the result pages render with the brand', async () => {
    const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
    const u = `/p/mkt/u/${token}`;
    branded(await (await route(unsubscribePost)(req(u, form({ op: 'unsubscribe', scope: 'all' })))).text());
    branded(await (await route(unsubscribePost)(req(u, form({ op: 'resubscribe', scope: 'all' })))).text());
    branded(await (await route(preferencesPost)(req(`/p/mkt/pref/${token}`, form({ op: 'save' })))).text());
  });
});
