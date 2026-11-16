import { beforeAll, describe, expect, it } from 'vitest';
import { honeypotCheck, setBotVerifier, turnstileVerifier } from '../src/integrations/turnstile';
import {
  archiveForm, createForm, embedSnippet, formForRender, publishForm, updateForm, validateFields,
} from '../src/marketing/forms';
import type { FormField } from '../src/marketing/p3-types';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { signToken } from '../src/public/tokens';
import { addUser, world, type World } from './helpers';

let w: World;
let seq = 0;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const throws = (fn: () => unknown): { code?: string; message: string } => {
  try { fn(); } catch (e) { return e as { code?: string; message: string }; }
  return { message: 'did not throw' };
};
const uniq = (p: string) => `${p}${++seq}-${Date.now().toString(36)}`;
const email: FormField = { id: 'email', type: 'email', label: 'Work email', maps: 'Email', required: true };
const phone: FormField = { id: 'phone', type: 'phone', label: 'Phone', maps: 'Phone' };
const title: FormField = { id: 'title', type: 'text', label: 'Job title', maps: 'Title', progressive: { replaces: 'phone' } };

beforeAll(async () => { w = await world(); });

describe('validateFields', () => {
  it('returns a clean copy and drops unknown keys', () => {
    const input = [{ ...email, junk: 'x' }, { id: 'topic', type: 'select', label: 'Topic', options: ['A', 'B'] }];
    const out = validateFields(input);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual(email);
    expect(out[0]).not.toBe(input[0]);
    expect('junk' in out[0]!).toBe(false);
  });
  it('names the path of a bad field', () => {
    const e = throws(() => validateFields([email, { id: 'name', type: 'text', label: '' }]));
    expect(e.code).toBe('VALIDATION');
    expect(e.message).toContain('fields[1]');
    expect(e.message).toContain('label');
  });
  it('rejects non-arrays, unknown types, duplicate ids and bad ids', () => {
    expect(throws(() => validateFields('nope')).code).toBe('VALIDATION');
    expect(throws(() => validateFields([email, { id: 'x', type: 'banana', label: 'X' }])).message).toContain('fields[1].type');
    expect(throws(() => validateFields([email, { ...phone, id: 'email' }])).message).toContain('fields[1].id');
    expect(throws(() => validateFields([{ ...email, id: 'has space' }])).message).toContain('fields[0].id');
  });
  it('requires exactly one email field', () => {
    expect(throws(() => validateFields([phone])).code).toBe('VALIDATION');
    expect(throws(() => validateFields([email, { ...email, id: 'email2' }])).code).toBe('VALIDATION');
  });
  it('requires non-empty options on a select', () => {
    const e = throws(() => validateFields([email, { id: 'topic', type: 'select', label: 'Topic' }]));
    expect(e.message).toContain('fields[1].options');
    expect(throws(() => validateFields([email, { id: 'topic', type: 'select', label: 'Topic', options: [] }])).code).toBe('VALIDATION');
    expect(throws(() => validateFields([email, { id: 'topic', type: 'select', label: 'Topic', options: ['A', ''] }])).code).toBe('VALIDATION');
  });
  it('checks progressive.replaces, hiddenSource and maxLength', () => {
    expect(throws(() => validateFields([email, { ...title, progressive: { replaces: 'ghost' } }])).message).toContain('fields[1].progressive.replaces');
    expect(throws(() => validateFields([email, { ...title, progressive: { replaces: 'title' } }])).code).toBe('VALIDATION');
    expect(throws(() => validateFields([email, { id: 'h', type: 'hidden', label: 'h', hiddenSource: 'cookie' }])).message).toContain('hiddenSource');
    expect(throws(() => validateFields([email, { id: 'n', type: 'text', label: 'n', maxLength: -1 }])).message).toContain('maxLength');
    expect(validateFields([email, phone, title])).toHaveLength(3);
  });
});

describe('form lifecycle', () => {
  it('creates a Draft form with a 22-character url-safe key and a default email field', async () => {
    const f = await createForm(w.owner, { name: uniq('Newsletter') });
    expect(f.Status).toBe('Draft');
    expect(f.Key).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(validateFields(f.Fields)).toHaveLength(1);
    const g = await createForm(w.owner, { name: uniq('Second'), fields: [email, phone] });
    expect(g.Key).not.toBe(f.Key);
    expect((g.Fields as FormField[]).map((x) => x.id)).toEqual(['email', 'phone']);
  });
  it('needs marketing.edit and rejects invalid fields and blank names on create', async () => {
    const u = await addUser(w, uniq('Reader'), 'Bookkeeper');
    expect(await code(createForm(u.ctx, { name: uniq('Nope') }))).toBe('PERMISSION_DENIED');
    expect(await code(createForm(w.owner, { name: uniq('Bad'), fields: [phone] }))).toBe('VALIDATION');
    expect(await code(createForm(w.owner, { name: '  ' }))).toBe('VALIDATION');
  });
  it('re-validates fields on update and keeps Key and Status out of reach', async () => {
    const f = await createForm(w.owner, { name: uniq('Upd') });
    const u = await updateForm(w.owner, f.Id, { Fields: [email, phone], SubmitLabel: 'Go' });
    expect(u.SubmitLabel).toBe('Go');
    expect((u.Fields as FormField[]).length).toBe(2);
    expect(await code(updateForm(w.owner, f.Id, { Fields: [phone] }))).toBe('VALIDATION');
    expect(await code(updateForm(w.owner, f.Id, { Key: 'x'.repeat(22) }))).toBe('VALIDATION');
    expect(await code(updateForm(w.owner, f.Id, { Status: 'Live' }))).toBe('VALIDATION');
    expect((await updateForm(w.owner, f.Id, {})).Key).toBe(f.Key);
  });
  it('publish refuses a consent field without wording, then goes Live', async () => {
    const consent: FormField = { id: 'consent', type: 'consent', label: 'Agree', required: true };
    const f = await createForm(w.owner, { name: uniq('Consent'), fields: [email, consent] });
    expect(await code(publishForm(w.owner, f.Id))).toBe('VALIDATION');
    await updateForm(w.owner, f.Id, { ConsentWording: '   ' });
    expect(await code(publishForm(w.owner, f.Id))).toBe('VALIDATION');
    await updateForm(w.owner, f.Id, { ConsentWording: 'Send me Example Co news.' });
    expect((await publishForm(w.owner, f.Id)).Status).toBe('Live');
    expect((await updateForm(w.owner, f.Id, { SubmitLabel: 'Join' })).Status).toBe('Live');
  });
  it('archives, and an archived form cannot be edited or published', async () => {
    const f = await createForm(w.owner, { name: uniq('Arch') });
    await publishForm(w.owner, f.Id);
    expect((await archiveForm(w.owner, f.Id)).Status).toBe('Archived');
    expect(await code(updateForm(w.owner, f.Id, { SubmitLabel: 'x' }))).toBe('VALIDATION');
    expect(await code(publishForm(w.owner, f.Id))).toBe('VALIDATION');
  });
});

describe('formForRender', () => {
  async function liveForm(fields: FormField[], progressive = true) {
    const f = await createForm(w.owner, { name: uniq('Render'), fields });
    await updateForm(w.owner, f.Id, { ProgressiveFields: progressive });
    return publishForm(w.owner, f.Id);
  }
  async function visitor(contactId?: string) {
    const visitorId = uniq('v').padEnd(22, 'x').slice(0, 22);
    await ledger.append(w.owner, 'Visitor', [{ VisitorId: visitorId, ContactId: contactId ?? null, FirstSeenAt: '2026-11-12T15:00:00.000Z' }]);
    return visitorId;
  }

  it('shows every non-progressive field to an anonymous visitor', async () => {
    const f = await liveForm([email, phone, title]);
    const r = await formForRender(w.handle.db, f.Key as string);
    expect(r.form.Id).toBe(f.Id);
    expect(r.fields.map((x) => x.id)).toEqual(['email', 'phone']);
    expect(r.prefill).toEqual({});
  });
  it('replaces a known field with its progressive field for a stitched visitor', async () => {
    const f = await liveForm([email, phone, title]);
    const c = await create(w.owner, 'Contact', { LastName: uniq('Known'), Email: `${uniq('k')}@example.com`, Phone: '+1 555 0100' });
    const v = await visitor(c.Id);
    const r = await formForRender(w.handle.db, f.Key as string, { visitorId: v });
    expect(r.fields.map((x) => x.id)).toEqual(['email', 'title']);
    expect(r.fields.find((x) => x.id === 'title')?.progressive).toBeUndefined();
  });
  it('keeps the original field when the contact does not have the value', async () => {
    const f = await liveForm([email, phone, title]);
    const c = await create(w.owner, 'Contact', { LastName: uniq('Unknown'), Email: `${uniq('u')}@example.com` });
    const r = await formForRender(w.handle.db, f.Key as string, { visitorId: await visitor(c.Id) });
    expect(r.fields.map((x) => x.id)).toEqual(['email', 'phone']);
  });
  it('treats an unknown or unbound visitor as anonymous and never returns contact values', async () => {
    const f = await liveForm([email, phone, title]);
    const secret = '+1 555 0199-private';
    const c = await create(w.owner, 'Contact', { LastName: uniq('Other'), Email: `${uniq('o')}@example.com`, Phone: secret });
    const anon = await visitor();
    for (const vid of [anon, 'doesnotexist0000000000']) {
      const r = await formForRender(w.handle.db, f.Key as string, { visitorId: vid });
      expect(r.fields.map((x) => x.id)).toEqual(['email', 'phone']);
    }
    const known = await formForRender(w.handle.db, f.Key as string, { visitorId: await visitor(c.Id) });
    expect(JSON.stringify(known)).not.toContain(secret);
    expect(JSON.stringify(known)).not.toContain(c.Email as string);
    expect(known.prefill).toEqual({});
  });
  it('returns no data from contact B to a visitor bound to contact A', async () => {
    const f = await liveForm([email, phone, title]);
    const a = await create(w.owner, 'Contact', { LastName: uniq('ContactA'), Email: `${uniq('a')}@example.com` });
    const bPhone = '+1 555 0177-bbb';
    const b = await create(w.owner, 'Contact', { LastName: uniq('ContactB'), Email: `${uniq('b')}@example.com`, Phone: bPhone, Title: 'Chief Secret Officer' });
    await visitor(b.Id);
    const r = await formForRender(w.handle.db, f.Key as string, { visitorId: await visitor(a.Id) });
    const out = JSON.stringify(r);
    for (const leak of [bPhone, 'Chief Secret Officer', b.Email as string, b.LastName as string]) expect(out).not.toContain(leak);
    expect(r.fields.map((x) => x.id)).toEqual(['email', 'phone']);
    expect(r.prefill).toEqual({});
  });
  it('does nothing progressive when the form has ProgressiveFields off', async () => {
    const f = await liveForm([email, phone, title], false);
    const c = await create(w.owner, 'Contact', { LastName: uniq('Off'), Email: `${uniq('f')}@example.com`, Phone: '+1 555 0101' });
    const r = await formForRender(w.handle.db, f.Key as string, { visitorId: await visitor(c.Id) });
    expect(r.fields.map((x) => x.id)).toEqual(['email', 'phone']);
  });
  it('answers NOT_FOUND for a draft or unknown key and UNAVAILABLE for an archived form', async () => {
    const d = await createForm(w.owner, { name: uniq('Draft') });
    expect(await code(formForRender(w.handle.db, d.Key as string))).toBe('NOT_FOUND');
    expect(await code(formForRender(w.handle.db, 'z'.repeat(22)))).toBe('NOT_FOUND');
    const a = await liveForm([email]);
    await archiveForm(w.owner, a.Id);
    expect(await code(formForRender(w.handle.db, a.Key as string))).toBe('UNAVAILABLE');
  });
});

describe('embedSnippet', () => {
  it('builds a script tag and an iframe from the links base and key', () => {
    const s = embedSnippet({ Key: 'AbC123_-AbC123_-AbC123' }, 'https://links.example.test');
    expect(s.script).toContain('<script');
    expect(s.script).toContain('src="https://links.example.test/p/f/embed.js?k=AbC123_-AbC123_-AbC123"');
    expect(s.iframe).toContain('<iframe');
    expect(s.iframe).toContain('src="https://links.example.test/p/f/AbC123_-AbC123_-AbC123"');
  });
  it('escapes a hostile key', () => {
    const hostile = `"><script>alert('x')</script>&`;
    const escaped = '&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&amp;';
    const s = embedSnippet({ Key: hostile }, 'https://links.example.test');
    const safe = embedSnippet({ Key: 'SAFEKEY' }, 'https://links.example.test');
    for (const name of ['script', 'iframe'] as const) {
      const html = s[name];
      expect(html).toContain(escaped);
      // Swapping the escaped key for a safe one must give exactly the safe snippet: no raw character from the key survives.
      expect(html.replace(escaped, 'SAFEKEY')).toBe(safe[name]);
      for (const ch of ['<', '>', '"', "'"]) expect(html.split(ch).length).toBe(safe[name].split(ch).length);
    }
  });
});

describe('turnstile verifier', () => {
  const token = `0.${'a1B2c3D4'.repeat(150)}`;
  const mkFetch = (reply: unknown, status = 200) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fn = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(reply), { status, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    return { fn, calls };
  };
  const bodyOf = (init: RequestInit) => new URLSearchParams(String(init.body));

  it('is null without a secret', () => {
    expect(turnstileVerifier({ env: {} })).toBeNull();
    expect(turnstileVerifier({ env: { TURNSTILE_SECRET_KEY: '   ' } })).toBeNull();
    expect(turnstileVerifier({ env: { TURNSTILE_SECRET_KEY: '' } })).toBeNull();
  });
  it('posts secret, response and remoteip to siteverify and accepts success', async () => {
    const { fn, calls } = mkFetch({ success: true, 'error-codes': [], hostname: 'example.com' });
    const v = turnstileVerifier({ fetch: fn, env: { TURNSTILE_SECRET_KEY: 'test-secret-not-real' } })!;
    expect(await v.verify(token, '203.0.113.9')).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
    expect(calls[0]!.init.method).toBe('POST');
    const b = bodyOf(calls[0]!.init);
    expect(b.get('secret')).toBe('test-secret-not-real');
    expect(b.get('response')).toBe(token);
    expect(b.get('remoteip')).toBe('203.0.113.9');
  });
  it('maps Cloudflare failure codes to a reason', async () => {
    const { fn } = mkFetch({ success: false, 'error-codes': ['timeout-or-duplicate'] });
    const v = turnstileVerifier({ fetch: fn, env: { TURNSTILE_SECRET_KEY: 's' } })!;
    const r = await v.verify(token, '203.0.113.9');
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('timeout-or-duplicate');
  });
  it('fails closed on an empty token without calling Cloudflare', async () => {
    const { fn, calls } = mkFetch({ success: true });
    const v = turnstileVerifier({ fetch: fn, env: { TURNSTILE_SECRET_KEY: 's' } })!;
    expect((await v.verify('', '203.0.113.9')).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
  it('fails closed on a network error, an HTTP error and a malformed reply', async () => {
    const env = { TURNSTILE_SECRET_KEY: 's' };
    const boom = (async () => { throw new Error('network down'); }) as unknown as typeof fetch;
    expect((await turnstileVerifier({ fetch: boom, env })!.verify(token, '203.0.113.9')).ok).toBe(false);
    const http = mkFetch({ success: true }, 500);
    expect((await turnstileVerifier({ fetch: http.fn, env })!.verify(token, '203.0.113.9')).ok).toBe(false);
    const junk = (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch;
    const r = await turnstileVerifier({ fetch: junk, env })!.verify(token, '203.0.113.9');
    expect(r.ok).toBe(false);
    expect(r.reason).toBeTruthy();
  });
  it('never puts the secret or the ip in a reason', async () => {
    const { fn } = mkFetch({ success: false, 'error-codes': ['invalid-input-response'] });
    const r = await turnstileVerifier({ fetch: fn, env: { TURNSTILE_SECRET_KEY: 'sekret-value' } })!.verify(token, '203.0.113.9');
    expect(JSON.stringify(r)).not.toContain('sekret-value');
    expect(JSON.stringify(r)).not.toContain('203.0.113.9');
  });
  it('setBotVerifier is a test seam that null restores', () => {
    setBotVerifier({ verify: async () => ({ ok: true }) });
    setBotVerifier(null);
  });
});

describe('honeypotCheck', () => {
  const t0 = new Date('2026-11-12T15:00:00.000Z');
  const rendered = () => signToken('p3.render', { at: t0.getTime() }, 3600, t0);
  const after = (ms: number) => new Date(t0.getTime() + ms);

  it('passes a human-paced submission with an empty honeypot', () => {
    expect(honeypotCheck({ email: 'a@example.com', fo_hp: '' }, rendered(), after(5000))).toEqual({ ok: true });
    expect(honeypotCheck({ email: 'a@example.com' }, rendered(), after(2000))).toEqual({ ok: true });
  });
  it('flags a filled honeypot', () => {
    expect(honeypotCheck({ fo_hp: 'http://spam.example' }, rendered(), after(9000))).toEqual({ ok: false, reason: 'Honeypot' });
  });
  it('flags a submission under 2 seconds as TooFast', () => {
    expect(honeypotCheck({ fo_hp: '' }, rendered(), after(1999))).toEqual({ ok: false, reason: 'TooFast' });
    expect(honeypotCheck({ fo_hp: '' }, rendered(), after(0))).toEqual({ ok: false, reason: 'TooFast' });
  });
  it('treats a missing, forged or wrong-purpose render token as TooFast', () => {
    expect(honeypotCheck({}, '', after(9000)).reason).toBe('TooFast');
    expect(honeypotCheck({}, 'abc.def', after(9000)).reason).toBe('TooFast');
    expect(honeypotCheck({}, signToken('other', { at: t0.getTime() }, 3600, t0), after(9000)).reason).toBe('TooFast');
  });
});
