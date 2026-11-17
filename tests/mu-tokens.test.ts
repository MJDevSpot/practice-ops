/** Phase 7 B.5 (#36): personalisation token catalogue, required fallbacks, MergeDefaults; block schema refuses unknown keys. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Row } from '../src/db/client';
import { checkVersion, versionChecker } from '../src/marketing/checks';
import { saveVersion, setVersionChecker } from '../src/marketing/content';
import { mergeForRecipient } from '../src/marketing/merge';
import { blockDocumentSchema } from '../src/marketing/render';
import { createSequence, saveStep } from '../src/marketing/sequences';
import { brandKitRow, settingsRow } from '../src/marketing/setup';
import { fallbackProblem, mergeDefaults, saveMergeDefaults, stepFallbackWarnings, tokenCatalog, tokensWithoutFallback } from '../src/marketing/tokens-catalog';
import type { BlockDocument, CheckResult } from '../src/marketing/types';
import { MU_TOOLS } from '../src/mcp/mu-tools';
import type { Ctx } from '../src/platform/context';
import type { PermissionKey } from '../src/platform/permissions';
import { create, loadRaw, obj, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z');
const SYS = { system: true } as const;
const OK_FETCH = (async () => new Response('', { status: 200 })) as unknown as typeof fetch;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: { code?: string }) => e.code ?? String(e));
const env = { ...process.env };

let w: World;
let ctx: Ctx;
let sender: Row;
let subId: string;
let n = 0;
const uniq = (s: string) => `${s} ${++n}`;

const footer = { type: 'footer', props: {} } as const;
const textDoc = (html: string): BlockDocument => ({ version: 1, root: ['p', 'f'], blocks: { p: { type: 'text', props: { html } }, f: footer } });

async function designed(html: string, opts: { cls?: 'Marketing' | 'Operational'; subject?: string } = {}): Promise<{ email: Row; version: Row }> {
  const email = await create(ctx, 'Email', {
    Name: uniq('Tok email'), Kind: 'Designed', Class: opts.cls ?? 'Marketing', SubscriptionTypeId: opts.cls === 'Operational' ? null : subId,
    Subject: opts.subject ?? 'Plain subject', Document: textDoc(html),
  }, SYS);
  const version = await saveVersion(ctx, email.Id as string);
  return { email: (await loadRaw(ctx, obj('Email'), email.Id as string))!, version };
}
const sendRow = (email: Row, version: Row, c: Row): Row => ({
  Id: `snd_TOK${String(++n).padStart(23, '0')}`, ContactId: c.Id, ToAddress: c.Email, Origin: 'Broadcast', EmailId: email.Id, EmailVersionId: version.Id,
  Class: email.Class, Channel: 'Ses',
});
const codes = (r: CheckResult[], level?: 'error' | 'warning') => r.filter((x) => !level || x.level === level).map((x) => x.code);
const withGrants = (c: Ctx, perms: PermissionKey[]): Ctx => ({ ...c, actor: { ...c.actor, grants: new Map(perms.map((p) => [p, 'All' as const])) } });

beforeAll(async () => {
  w = await world(NOW.toISOString());
  ctx = w.owner;
  process.env.OPS_BASE_URL = 'https://ops.example.test';
  sender = (await loadRaw(ctx, obj('User'), ctx.actor.userId, { unscoped: true }))!;
  subId = (await create(ctx, 'SubscriptionType', { Name: 'Tok news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
  await create(ctx, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS);
  await update(ctx, 'BrandKit', (await brandKitRow(ctx)).Id as string, { PostalAddress: '1 High St, London', CompanyName: 'Example Co' }, SYS);
  await create(ctx, 'CustomField', { ObjectName: 'Contact', ApiName: 'Tier', Label: 'Tier', Kind: 'Text' });
  await create(ctx, 'CustomField', { ObjectName: 'Contact', ApiName: 'AltPhone', Label: 'Other phone', Kind: 'Phone' });
  await create(ctx, 'CustomField', { ObjectName: 'Contact', ApiName: 'AltEmail', Label: 'Other email', Kind: 'Email' });
  await create(ctx, 'CustomField', { ObjectName: 'Account', ApiName: 'Region', Label: 'Region', Kind: 'Picklist', Options: ['North', 'South'] });
  await create(ctx, 'CustomField', { ObjectName: 'Contact', ApiName: 'Retired', Label: 'Retired', Kind: 'Text', IsActive: false });
});
beforeEach(() => { setVersionChecker((c, id) => versionChecker(c, id, { fetch: OK_FETCH })); });
afterEach(async () => {
  setVersionChecker(null);
  const s = await settingsRow(ctx);
  await update(ctx, 'MarketingSettings', s.Id as string, { MergeDefaults: null }, SYS);
});
afterAll(() => { process.env = { ...env }; });

describe('token catalogue', () => {
  it('groups Contact, Company, Deal and Sender and widens the allowlist without phone numbers, other people\'s addresses or secrets', async () => {
    const cat = await tokenCatalog(ctx);
    const paths = cat.map((t) => t.path);
    for (const p of ['contact.FirstName', 'contact.Title', 'contact.LifecycleStage', 'contact.OwnerName', 'contact.OwnerEmail',
      'account.Name', 'account.Industry', 'account.Website', 'deal.Name', 'deal.CloseDate', 'sender.Name', 'sender.Email']) expect(paths).toContain(p);
    for (const p of ['contact.Phone', 'contact.MobilePhone', 'contact.TextNumber', 'account.Phone', 'contact.Custom.AltPhone', 'contact.Custom.AltEmail',
      'contact.Custom.Retired', 'contact.ImportKey', 'contact.FirstTouch']) expect(paths).not.toContain(p);
    expect(cat.find((t) => t.path === 'contact.FirstName')).toMatchObject({ group: 'Contact', custom: false });
    expect(cat.find((t) => t.path === 'account.Name')).toMatchObject({ group: 'Company' });
    expect(cat.find((t) => t.path === 'deal.Name')).toMatchObject({ group: 'Deal' });
    expect(cat.find((t) => t.path === 'sender.Name')).toMatchObject({ group: 'Sender' });
    expect(cat.find((t) => t.path === 'contact.Custom.Tier')).toMatchObject({ group: 'Contact', custom: true, label: 'Tier' });
    expect(cat.find((t) => t.path === 'account.Custom.Region')).toMatchObject({ group: 'Company', custom: true });
    expect(new Set(paths).size).toBe(paths.length);
    for (const t of cat) expect(t.label.trim()).not.toBe('');
  });

  it('never lists a secret field, and re-applies the caller\'s field and object visibility', async () => {
    const title = obj('Contact').fields.Title!;
    const industry = obj('Account').fields.Industry!;
    try {
      (title as { secret?: boolean }).secret = true;
      (industry as { readPerm?: PermissionKey }).readPerm = 'money.viewRevenue';
      const owner = (await tokenCatalog(ctx)).map((t) => t.path);
      expect(owner).not.toContain('contact.Title');
      expect(owner).toContain('account.Industry');
      const mkt = await addUser(w, `Tokmkt${++n}`, 'Marketing');
      const theirs = (await tokenCatalog(mkt.ctx)).map((t) => t.path);
      expect(theirs).not.toContain('account.Industry');
      expect(theirs).not.toContain('contact.Title');
      expect(theirs).toContain('account.Name');
    } finally {
      delete (title as { secret?: boolean }).secret;
      delete (industry as { readPerm?: PermissionKey }).readPerm;
    }
    const noCrm = (await tokenCatalog(withGrants(ctx, ['marketing.view', 'marketing.edit']))).map((t) => t.path);
    expect(noCrm.some((p) => p.startsWith('contact.') || p.startsWith('account.') || p.startsWith('deal.'))).toBe(false);
    expect(noCrm).toContain('sender.Name');
  });

  it('list_tokens returns the caller\'s catalogue and is a read tool', async () => {
    const t = MU_TOOLS.find((x) => x.name === 'list_tokens');
    expect(t?.kind).toBe('read');
    const out = (await t!.run(ctx, {} as never)) as { tokens: { path: string }[] };
    expect(out.tokens.map((x) => x.path)).toEqual((await tokenCatalog(ctx)).map((x) => x.path));
  });
});

describe('fallbacks', () => {
  it('tokensWithoutFallback finds tokens with neither an inline default nor a default in settings', () => {
    const src = 'Hi {{ contact.FirstName }} at {{account.Name|upcase}}, {{ contact.FirstName }} {{ contact.LastName | default: "friend" }} '
      + '{{ links.unsubscribe }} {{ sender.Name | default: &quot;Example Co&quot; }} {{ contact.Custom.Tier }}';
    expect(tokensWithoutFallback(src, {}).sort()).toEqual(['account.Name', 'contact.Custom.Tier', 'contact.FirstName']);
    expect(tokensWithoutFallback(src, { 'contact.FirstName': 'there', 'account.Name': 'your team', 'contact.Custom.Tier': 'member' })).toEqual([]);
    expect(tokensWithoutFallback('No tokens here', {})).toEqual([]);
  });

  it('a fallback is plain text of at most 100 characters, never markup or Liquid', () => {
    expect(fallbackProblem('there')).toBeNull();
    expect(fallbackProblem('Tom & Jerry\'s team')).toBeNull();
    expect(fallbackProblem('x'.repeat(100))).toBeNull();
    expect(fallbackProblem('x'.repeat(101))).not.toBeNull();
    expect(fallbackProblem('   ')).not.toBeNull();
    for (const bad of ['<b>there</b>', '{{ contact.Email }}', '{% if x %}', 'say "hi"', 'a\\b', 'line\nbreak']) expect(fallbackProblem(bad)).not.toBeNull();
  });

  it('saveMergeDefaults stores plain-text defaults for catalogue tokens and refuses anything else', async () => {
    const saved = await saveMergeDefaults(ctx, { 'contact.FirstName': ' there ', 'contact.Custom.Tier': 'member' });
    expect(saved).toEqual({ 'contact.FirstName': 'there', 'contact.Custom.Tier': 'member' });
    expect(await mergeDefaults(ctx)).toEqual(saved);
    expect(await code(saveMergeDefaults(ctx, { 'contact.FirstName': 'x'.repeat(101) }))).toBe('VALIDATION');
    expect(await code(saveMergeDefaults(ctx, { 'contact.FirstName': '<b>hi</b>' }))).toBe('VALIDATION');
    expect(await code(saveMergeDefaults(ctx, { 'contact.FirstName': '{{ contact.Email }}' }))).toBe('VALIDATION');
    expect(await code(saveMergeDefaults(ctx, { 'contact.Phone': '000' }))).toBe('VALIDATION');
    expect(await code(saveMergeDefaults(ctx, { 'links.unsubscribe': 'x' }))).toBe('VALIDATION');
    const mkt = await addUser(w, `Tokedit${++n}`, 'Marketing');
    expect(await code(saveMergeDefaults(mkt.ctx, { 'contact.FirstName': 'there' }))).toBe('PERMISSION_DENIED');
    expect(await mergeDefaults(ctx)).toEqual(saved);
    expect(await saveMergeDefaults(ctx, {})).toEqual({});
  });
});

describe('pre-send check', () => {
  it('a marketing email with a token that has no fallback is blocked; an inline default or a settings default satisfies it', async () => {
    const bare = await designed('<p>Hi {{ contact.FirstName }}</p>', { subject: 'For {{ account.Name }}' });
    const r1 = await checkVersion(ctx, bare.version.Id as string, { fetch: OK_FETCH });
    expect(codes(r1, 'error')).toContain('missing_fallback');
    const msg = r1.filter((x) => x.code === 'missing_fallback').map((x) => x.message).join(' ');
    expect(msg).toContain('contact.FirstName');
    expect(msg).toContain('account.Name');

    const inline = await designed('<p>Hi {{ contact.FirstName | default: "there" }}</p>', { subject: 'For {{ account.Name | default: "you" }}' });
    expect(codes(await checkVersion(ctx, inline.version.Id as string, { fetch: OK_FETCH }))).not.toContain('missing_fallback');

    await saveMergeDefaults(ctx, { 'contact.FirstName': 'there', 'account.Name': 'your team' });
    expect(codes(await checkVersion(ctx, bare.version.Id as string, { fetch: OK_FETCH }))).not.toContain('missing_fallback');
  });

  it('an operational email and an email used by a sales sequence step only warn', async () => {
    const op = await designed('<p>Hi {{ contact.FirstName }}</p>', { cls: 'Operational' });
    const r = await checkVersion(ctx, op.version.Id as string, { fetch: OK_FETCH });
    expect(codes(r, 'warning')).toContain('missing_fallback');
    expect(codes(r, 'error')).not.toContain('missing_fallback');

    const sales = await designed('<p>Hi {{ contact.FirstName }}</p>');
    const seq = await createSequence(ctx, { name: uniq('Tok sales'), kind: 'Sales' });
    await saveStep(ctx, seq.Id as string, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, emailId: sales.email.Id as string, body: 'Hi {{ contact.FirstName }}' } as never);
    const rs = await checkVersion(ctx, sales.version.Id as string, { fetch: OK_FETCH });
    expect(codes(rs, 'warning')).toContain('missing_fallback');
    expect(codes(rs, 'error')).not.toContain('missing_fallback');
  });

  it('a sales sequence step own subject and body get warnings, never errors', () => {
    const r = stepFallbackWarnings({ subject: 'For {{ account.Name }}', body: 'Hi {{ contact.FirstName }} {{ contact.LastName | default: "x" }}' }, {});
    expect(r.length).toBe(2);
    expect(r.every((x) => x.level === 'warning' && x.code === 'missing_fallback')).toBe(true);
    expect(r.map((x) => x.message).join(' ')).toContain('account.Name');
    expect(r.map((x) => x.message).join(' ')).toContain('contact.FirstName');
    expect(stepFallbackWarnings({ subject: 'Hi', body: 'Hi {{ contact.FirstName }}' }, { 'contact.FirstName': 'there' })).toEqual([]);
  });

  it('saving a sales step with a token without a fallback still saves and returns a warning', async () => {
    const seq = await createSequence(ctx, { name: uniq('Tok sales step'), kind: 'Sales' });
    const saved = await saveStep(ctx, seq.Id as string, { stepNumber: 1, type: 'AutoEmail', delayMinutes: 0, subject: 'For {{ account.Name }}', body: 'Hi {{ contact.FirstName }}' } as never);
    expect(saved.Id).toBeTruthy();
    expect((await loadRaw(ctx, obj('SequenceStep'), saved.Id as string, { unscoped: true }))?.Body).toBe('Hi {{ contact.FirstName }}');
    const warnings = saved.FallbackWarnings as CheckResult[];
    expect(warnings.length).toBe(2);
    expect(warnings.every((x) => x.level === 'warning' && x.code === 'missing_fallback')).toBe(true);
    const ok = await saveStep(ctx, seq.Id as string, { stepNumber: 2, type: 'AutoEmail', delayMinutes: 0, subject: 'Hi', body: 'Hi {{ contact.FirstName | default: "there" }}' } as never);
    expect(ok.FallbackWarnings).toEqual([]);
  });

  it('an inline fallback that is markup, Liquid or over 100 characters blocks a marketing email', async () => {
    const liquid = await designed('<p>Hi {{ contact.FirstName | default: "{{ contact.Email }}" }}</p>');
    expect(codes(await checkVersion(ctx, liquid.version.Id as string, { fetch: OK_FETCH }), 'error')).toContain('invalid_fallback');
    const long = await designed(`<p>Hi {{ contact.FirstName | default: "${'x'.repeat(101)}" }}</p>`);
    expect(codes(await checkVersion(ctx, long.version.Id as string, { fetch: OK_FETCH }), 'error')).toContain('invalid_fallback');
  });
});

describe('merge', () => {
  it('a merged value containing {{ or {% stays literal and is escaped', async () => {
    const c = await create(ctx, 'Contact', { FirstName: '{{ contact.Email }}{% if true %}<b>x</b>{% endif %}', LastName: 'Lit', Email: `lit${++n}@example.test` }, SYS);
    const { email, version } = await designed('<p>Hi {{ contact.FirstName | default: "there" }}!</p>', { subject: 'Hey {{ contact.FirstName | default: "you" }}' });
    const m = await mergeForRecipient(ctx, { version, send: sendRow(email, version, c), contact: c, sender });
    expect(m.subject).toBe('Hey {{ contact.Email }}{% if true %}<b>x</b>{% endif %}');
    expect(m.html).toContain('Hi {{ contact.Email }}{% if true %}&lt;b&gt;x&lt;/b&gt;{% endif %}!');
    expect(m.html).not.toContain(String(c.Email));
  });

  it('a settings default fills a missing value, an inline default wins over it, and both are escaped like any value', async () => {
    await saveMergeDefaults(ctx, { 'contact.FirstName': 'Tom & Jerry', 'account.Name': 'your team' });
    const c = await create(ctx, 'Contact', { LastName: 'NoFirst', Email: `nofirst${++n}@example.test` }, SYS);
    const { email, version } = await designed('<p>Hi {{ contact.FirstName }} from {{ account.Name | default: "inline co" }}</p>', { subject: 'Hi {{ contact.FirstName }}' });
    const m = await mergeForRecipient(ctx, { version, send: sendRow(email, version, c), contact: c, sender });
    expect(m.subject).toBe('Hi Tom & Jerry');
    expect(m.html).toContain('Hi Tom &amp; Jerry from inline co');
    const named = await create(ctx, 'Contact', { FirstName: 'Ada', LastName: 'Named', Email: `named${++n}@example.test` }, SYS);
    const m2 = await mergeForRecipient(ctx, { version, send: sendRow(email, version, named), contact: named, sender });
    expect(m2.subject).toBe('Hi Ada');
  });

  it('merges the widened fields: lifecycle stage, owner name and email, company fields and readable custom fields; never a phone', async () => {
    const acc = await create(ctx, 'Account', { Name: uniq('Tok Co'), Industry: null, Website: 'https://tok.example', Phone: '+15555550100', Custom: { Region: 'North' } }, SYS);
    const c = await create(ctx, 'Contact', {
      FirstName: 'Wide', LastName: 'Fields', Email: `wide${++n}@example.test`, AccountId: acc.Id, LifecycleStage: 'Customer', Phone: '+15555550111',
      OwnerId: ctx.actor.userId, Custom: { Tier: 'Gold', AltPhone: '+15555550122' },
    }, SYS);
    const html = '<p>[{{ contact.LifecycleStage }}] [{{ contact.OwnerName }}] [{{ contact.OwnerEmail }}] [{{ account.Website }}] [{{ account.Custom.Region }}] '
      + '[{{ contact.Custom.Tier }}] [{{ contact.Phone }}] [{{ account.Phone }}] [{{ contact.Custom.AltPhone }}]</p>';
    const { email, version } = await designed(html);
    const m = await mergeForRecipient(ctx, { version, send: sendRow(email, version, c), contact: c, sender });
    expect(m.html).toContain(`[Customer] [${String(sender.Name)}] [${String(sender.Email)}] [https://tok.example] [North] [Gold] [] [] []`);
  });
});

describe('block schema refuses unknown keys', () => {
  it('a misspelled block key is refused with a message naming it; valid keys still parse', () => {
    const bad = blockDocumentSchema.safeParse({ version: 1, root: ['a'], blocks: { a: { type: 'text', props: { html: '<p>x</p>' }, visiblity: { show: { segmentIds: ['seg_1'] } } } } });
    expect(bad.success).toBe(false);
    expect(JSON.stringify(bad.error?.issues.map((i) => i.message))).toContain('visiblity');
    const bad2 = blockDocumentSchema.safeParse({ version: 1, root: ['a'], blocks: { a: { type: 'text', props: { html: '<p>x</p>' }, variant: [] } } });
    expect(JSON.stringify(bad2.error?.issues.map((i) => i.message))).toContain('variant');
    const badDoc = blockDocumentSchema.safeParse({ version: 1, root: [], blocks: {}, subjectVariant: [] });
    expect(JSON.stringify(badDoc.error?.issues.map((i) => i.message))).toContain('subjectVariant');
    const ok = blockDocumentSchema.safeParse({
      version: 1, root: ['a', 'cols', 'f'],
      blocks: {
        a: { type: 'text', props: { html: '<p>x</p>' }, mobile: { align: 'left' }, showFor: 'seg_1', hideFor: 'seg_2', visibility: { show: { segmentIds: ['seg_1'] } } },
        cols: { type: 'columns', props: {}, columns: [['l'], ['r']] },
        l: { type: 'heading', props: { text: 'L', level: 2 }, variants: [{ key: 'v', when: { lifecycleStages: ['Lead'] }, props: { text: 'Lead' } }] },
        r: { type: 'text', props: { html: '<p>r</p>' } },
        f: footer,
      },
      subjectVariants: [{ key: 's', when: { listIds: ['lst_1'] }, subject: 'Hi' }],
    });
    expect(ok.success).toBe(true);
  });

  it('saving an email whose document has a misspelled key is refused, naming the key', async () => {
    const doc = { version: 1, root: ['p', 'f'], blocks: { p: { type: 'text', props: { html: '<p>x</p>' }, visiblity: { show: { segmentIds: ['seg_1'] } } }, f: footer } };
    const p = create(ctx, 'Email', { Name: uniq('Tok bad'), Kind: 'Designed', Class: 'Marketing', SubscriptionTypeId: subId, Subject: 'S', Document: doc }, SYS);
    const err = await p.then(() => null, (e: { code?: string; message?: string }) => e);
    expect(err?.code).toBe('VALIDATION');
    expect(err?.message).toContain('visiblity');
    const t = MU_TOOLS.length; // tools file loads
    expect(t).toBeGreaterThan(0);
  });
});
