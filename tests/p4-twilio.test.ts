/** Package 4.1: Twilio adapter, webhook signature, fake provider, deliverText, sandbox redirect. */
import { createHmac } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Ctx } from '../src/platform/context';
import type { GateTicket } from '../src/marketing/types';
import type { OutboundText } from '../src/marketing/p4-types';
import { deliverText, sandboxRedirectText, type TextChannel } from '../src/integrations/outbound/text';
import {
  FAKE_TWILIO_AUTH_TOKEN, fakeTextProvider, getTextChannel, setTextChannel, signTwilio, twilioChannel, verifyTwilioSignature,
} from '../src/integrations/twilio';
import { DeliveryOutcomeUnknown } from '../src/integrations/ses';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const syncCode = (f: () => unknown) => { try { f(); return 'OK'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };
const env0 = { ...process.env };
afterEach(() => { process.env = { ...env0 }; setTextChannel(null); });

const NOW = new Date('2026-11-12T15:00:00Z');
const ctx = { now: NOW } as unknown as Ctx;
const ACCOUNT = 'AC0123456789abcdef0123456789abcdef';
const TOKEN = 'f3c1a9d2b7e84c05a6d19e2b3c4d5e6f';
const MG = 'MG9f8e7d6c5b4a39281706f5e4d3c2b1a0';
const SM = 'SM4c1f5e7a9b2d4e6f8a0b1c2d3e4f5a6b';
const env = { TWILIO_ACCOUNT_SID: ACCOUNT, TWILIO_AUTH_TOKEN: TOKEN };
// 1,600 characters with emoji: Twilio's maximum body (UCS-2, 25 segments).
const LONG = `Example Co update 🚀 ${'Your training dates are confirmed. '.repeat(46)}`.padEnd(1599, '.') + '✅';
const text = (over: Partial<OutboundText> = {}): OutboundText => ({
  from: '+18885550100', to: '+14155550123', body: 'Example Co: your session starts at 10am. Reply STOP to opt out.',
  statusCallback: 'https://ops.example.com/p/sms/status', tags: { send_id: 'snd_1' }, ...over,
});
const ticket = (sendId: string, address: string, issuedAt = NOW.toISOString()) => ({ sendId, address, issuedAt }) as unknown as GateTicket;

type Call = { url: string; init: RequestInit };
function mockFetch(status: number, body: unknown, calls: Call[] = []): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}
/** Twilio's 201 Created body for POST Messages.json. */
const created = (to: string, from: string, body: string) => ({
  account_sid: ACCOUNT, api_version: '2010-04-01', body, date_created: 'Thu, 12 Nov 2026 15:00:00 +0000', date_sent: null, date_updated: 'Thu, 12 Nov 2026 15:00:00 +0000',
  direction: 'outbound-api', error_code: null, error_message: null, from, messaging_service_sid: null, num_media: '0', num_segments: '1', price: null, price_unit: null,
  sid: SM, status: 'queued', subresource_uris: { media: `/2010-04-01/Accounts/${ACCOUNT}/Messages/${SM}/Media.json` }, to,
  uri: `/2010-04-01/Accounts/${ACCOUNT}/Messages/${SM}.json`,
});
/** Twilio's documented REST error shape. */
const twilioErr = (c: number, status: number, message: string) => ({ code: c, message, more_info: `https://www.twilio.com/docs/errors/${c}`, status });

describe('Twilio REST adapter', () => {
  it('posts a form-encoded message with To, From, Body, StatusCallback and basic auth, and returns the sid', async () => {
    const calls: Call[] = [];
    const m = text({ body: LONG });
    const r = await twilioChannel({ fetch: mockFetch(201, created(m.to, m.from, m.body), calls), env }).send(m);
    expect(r.providerMessageId).toBe(SM);
    expect(r.providerMessageId).toHaveLength(34);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/Messages.json`);
    expect(calls[0]!.init.method).toBe('POST');
    const h = new Headers(calls[0]!.init.headers);
    expect(h.get('content-type')).toBe('application/x-www-form-urlencoded');
    expect(h.get('authorization')).toBe(`Basic ${Buffer.from(`${ACCOUNT}:${TOKEN}`).toString('base64')}`);
    const form = new URLSearchParams(String(calls[0]!.init.body));
    expect(Object.fromEntries(form)).toEqual({ To: m.to, From: m.from, Body: LONG, StatusCallback: m.statusCallback });
    expect(form.get('Body')).toHaveLength(LONG.length);
  });

  it('sends a Messaging Service sid as MessagingServiceSid instead of From', async () => {
    const calls: Call[] = [];
    await twilioChannel({ fetch: mockFetch(201, created('+14155550123', MG, 'hi'), calls), env }).send(text({ from: MG }));
    const form = new URLSearchParams(String(calls[0]!.init.body));
    expect(form.get('MessagingServiceSid')).toBe(MG);
    expect(form.has('From')).toBe(false);
  });

  it('reads credentials from process.env when no env is given, and refuses when they are missing', async () => {
    process.env.TWILIO_ACCOUNT_SID = ACCOUNT;
    process.env.TWILIO_AUTH_TOKEN = TOKEN;
    const calls: Call[] = [];
    await twilioChannel({ fetch: mockFetch(201, created('+14155550123', '+18885550100', 'hi'), calls) }).send(text());
    expect(calls[0]!.url).toContain(ACCOUNT);
    expect(await code(twilioChannel({ fetch: mockFetch(201, {}), env: {} }).send(text()))).toBe('UNAVAILABLE');
  });

  const cases: [number, number, string, string][] = [
    [21211, 400, "The 'To' number +1415555012 is not a valid phone number.", 'VALIDATION'],
    [21610, 400, 'Attempt to send to unsubscribed recipient', 'VALIDATION'],
    [21614, 400, "'To' number is not a valid mobile number", 'VALIDATION'],
    [20003, 401, 'Authenticate', 'UNAVAILABLE'],
    [20429, 429, 'Too Many Requests', 'RATE_LIMITED'],
  ];
  for (const [twilioCode, status, message, ops] of cases) {
    it(`turns Twilio error ${twilioCode} into an OpsError carrying the code, without Twilio's text or the token`, async () => {
      const e = await twilioChannel({ fetch: mockFetch(status, twilioErr(twilioCode, status, message)), env }).send(text()).catch((x) => x);
      expect(e).toMatchObject({ name: 'OpsError', code: ops });
      expect(e.details).toMatchObject({ twilioCode: String(twilioCode), status });
      const all = JSON.stringify(e) + String(e.message) + String(e.hint);
      expect(all).not.toContain(message);
      expect(all).not.toContain(TOKEN);
    });
  }

  it('reports a network failure, a 5xx or a 2xx without a sid as outcome unknown (never a retryable OpsError)', async () => {
    const down = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    for (const f of [down, mockFetch(503, twilioErr(20500, 503, 'Service Unavailable')), mockFetch(500, '<html>oops</html>'), mockFetch(201, { status: 'queued' })]) {
      const e = await twilioChannel({ fetch: f, env }).send(text()).catch((x) => x);
      expect(e).toBeInstanceOf(DeliveryOutcomeUnknown);
      expect(e.name).not.toBe('OpsError');
    }
  });
});

describe('channel seam', () => {
  it('is the fake unless MKT_SMS_PROVIDER=twilio; setTextChannel injects and null resets', async () => {
    delete process.env.MKT_SMS_PROVIDER;
    const a = getTextChannel();
    expect(a.name).toBe('Twilio');
    expect('accepted' in a).toBe(true);
    const mine: TextChannel = { name: 'Twilio', send: async () => ({ providerMessageId: SM }) };
    setTextChannel(mine);
    expect(getTextChannel()).toBe(mine);
    setTextChannel(null);
    expect(getTextChannel()).not.toBe(mine);
    process.env.MKT_SMS_PROVIDER = 'twilio';
    expect('accepted' in getTextChannel()).toBe(false);
  });
});

describe('Twilio webhook signature', () => {
  const url = 'https://mycompany.com/myapp.php?foo=1&bar=2';
  const params = { CallSid: 'CA1234567890ABCDE', Caller: '+12349013030', Digits: '1234', From: '+12349013030', To: '+18005551212' };
  const documented = '0/KCTR6DLpKmkAf8muzZqo1nDgQ=';

  it("matches Twilio's documented example", () => {
    expect(signTwilio(url, params, '12345')).toBe(documented);
    expect(verifyTwilioSignature({ url, params, signature: documented, authToken: '12345' })).toBe(true);
  });

  it('fails on one changed parameter, an added parameter, a changed URL, a wrong token and a malformed signature', () => {
    const ok = (o: Partial<{ url: string; params: Record<string, string>; signature: string; authToken: string }>) =>
      verifyTwilioSignature({ url, params, signature: documented, authToken: '12345', ...o });
    expect(ok({ params: { ...params, Digits: '1235' } })).toBe(false);
    expect(ok({ params: { ...params, Body: 'STOP' } })).toBe(false);
    expect(ok({ url: 'https://mycompany.com/myapp.php?foo=1&bar=3' })).toBe(false);
    expect(ok({ url: 'http://mycompany.com/myapp.php?foo=1&bar=2' })).toBe(false);
    expect(ok({ authToken: '12346' })).toBe(false);
    expect(ok({ signature: '' })).toBe(false);
    expect(ok({ signature: documented.slice(0, -1) })).toBe(false);
    expect(ok({ signature: 'not base64 at all, and much longer than an HMAC-SHA1 signature would ever be' })).toBe(false);
  });

  it('sorts parameters by name and handles 1,600-character bodies with emoji', () => {
    const p = { To: '+18885550100', Body: LONG, From: '+14155550123', AccountSid: ACCOUNT };
    const expected = createHmac('sha1', TOKEN).update(`https://ops.example.com/p/sms/in` + `AccountSid${ACCOUNT}Body${LONG}From+14155550123To+18885550100`, 'utf8').digest('base64');
    expect(signTwilio('https://ops.example.com/p/sms/in', p, TOKEN)).toBe(expected);
  });

  it('compares in constant time (timingSafeEqual on equal-length buffers)', () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'integrations', 'twilio', 'signature.ts'), 'utf8');
    expect(src).toMatch(/timingSafeEqual\s*\(/);
    expect(src).not.toMatch(/signature\s*===|===\s*signature|expected\s*===|===\s*expected/);
  });
});

describe('fake provider', () => {
  it('accepts sends with 34-character SM sids and records them', async () => {
    const f = fakeTextProvider();
    const a = await f.send(text());
    const b = await f.send(text({ body: LONG }));
    for (const r of [a, b]) expect(r.providerMessageId).toMatch(/^SM[0-9a-f]{32}$/);
    expect(a.providerMessageId).not.toBe(b.providerMessageId);
    expect(f.accepted().map((m) => m.body)).toEqual([text().body, LONG]);
  });

  it('failWith(n) throws the Twilio error code for the nth send, as the real adapter would', async () => {
    const f = fakeTextProvider({ failWith: (n) => (n === 2 ? '21610' : n === 3 ? '21211' : null) });
    expect(await code(f.send(text()))).toBe('OK');
    const e = await f.send(text()).catch((x) => x);
    expect(e).toMatchObject({ name: 'OpsError', code: 'VALIDATION', details: { twilioCode: '21610' } });
    expect((await f.send(text()).catch((x) => x)).details.twilioCode).toBe('21211');
    expect(await code(f.send(text()))).toBe('OK');
    expect(f.accepted()).toHaveLength(2);
  });

  it("inbound() builds every parameter Twilio posts, signed over the real URL with the fake's token", () => {
    delete process.env.OPS_BASE_URL;
    const f = fakeTextProvider();
    const r = f.inbound('+14155550123', 'STOP', { optOutType: 'STOP' });
    expect(r.url).toBe('http://localhost:3000/p/sms/in');
    expect(Object.keys(r.params).sort()).toEqual(['AccountSid', 'ApiVersion', 'Body', 'From', 'FromCity', 'FromCountry', 'FromState', 'FromZip', 'MessageSid',
      'MessagingServiceSid', 'NumMedia', 'NumSegments', 'OptOutType', 'SmsMessageSid', 'SmsSid', 'SmsStatus', 'To', 'ToCity', 'ToCountry', 'ToState', 'ToZip']);
    expect(r.params).toMatchObject({ From: '+14155550123', Body: 'STOP', OptOutType: 'STOP', NumMedia: '0', SmsStatus: 'received', ApiVersion: '2010-04-01', NumSegments: '1' });
    expect(r.params.MessageSid).toMatch(/^SM[0-9a-f]{32}$/);
    expect(r.params.SmsSid).toBe(r.params.MessageSid);
    expect(r.params.SmsMessageSid).toBe(r.params.MessageSid);
    expect(r.params.AccountSid).toMatch(/^AC[0-9a-f]{32}$/);
    expect(r.params.MessagingServiceSid).toMatch(/^MG[0-9a-f]{32}$/);
    expect(verifyTwilioSignature({ url: r.url, params: r.params as Record<string, string>, signature: r.signature, authToken: FAKE_TWILIO_AUTH_TOKEN })).toBe(true);
    expect('OptOutType' in f.inbound('+14155550123', 'Thanks!').params).toBe(false);
  });

  it('inbound() counts segments for a long emoji body and uses OPS_BASE_URL', () => {
    process.env.OPS_BASE_URL = 'https://ops.example.com/';
    const r = fakeTextProvider().inbound('+14155550123', LONG);
    expect(r.url).toBe('https://ops.example.com/p/sms/in');
    expect(r.params.Body).toBe(LONG);
    expect(Number(r.params.NumSegments)).toBeGreaterThan(20);
    expect(signTwilio(r.url, r.params as Record<string, string>, FAKE_TWILIO_AUTH_TOKEN)).toBe(r.signature);
  });

  it("status() builds Twilio's status callback for an accepted message, with ErrorCode on failure", async () => {
    const f = fakeTextProvider();
    const { providerMessageId } = await f.send(text());
    const ok = f.status(providerMessageId, 'delivered');
    expect(ok.url).toBe('http://localhost:3000/p/sms/status');
    expect(Object.keys(ok.params).sort()).toEqual(['AccountSid', 'ApiVersion', 'From', 'MessageSid', 'MessageStatus', 'SmsSid', 'SmsStatus', 'To']);
    expect(ok.params).toMatchObject({ MessageSid: providerMessageId, SmsSid: providerMessageId, MessageStatus: 'delivered', SmsStatus: 'delivered', To: '+14155550123', From: '+18885550100' });
    const bad = f.status(providerMessageId, 'undelivered', '30007');
    expect(bad.params.ErrorCode).toBe('30007');
    expect(verifyTwilioSignature({ url: bad.url, params: bad.params as Record<string, string>, signature: bad.signature, authToken: FAKE_TWILIO_AUTH_TOKEN })).toBe(true);
    expect(verifyTwilioSignature({ url: bad.url, params: { ...bad.params, ErrorCode: '30003' } as Record<string, string>, signature: bad.signature, authToken: FAKE_TWILIO_AUTH_TOKEN })).toBe(false);
  });
});

describe('sandbox redirect for texts', () => {
  it('outside production every text goes to the sandbox number with the original in the prefix', () => {
    for (const VERCEL_ENV of [undefined, 'preview', 'development', 'Production', ' production']) {
      const r = sandboxRedirectText(text(), { VERCEL_ENV, MKT_SMS_SANDBOX_NUMBER: '+16175550199' });
      expect(r.redirected).toBe(true);
      expect(r.msg.to).toBe('+16175550199');
      expect(r.msg.body).toBe(`[to +14155550123] ${text().body}`);
      expect(r.msg.tags).toMatchObject({ send_id: 'snd_1', redirectedFrom: '+14155550123' });
      expect(r.msg.from).toBe(text().from);
    }
  });

  it('refuses when the sandbox number is unset, and no setting disables it', () => {
    expect(syncCode(() => sandboxRedirectText(text(), { VERCEL_ENV: 'preview' }))).toBe('UNAVAILABLE');
    expect(syncCode(() => sandboxRedirectText(text(), { VERCEL_ENV: 'preview', MKT_SMS_SANDBOX_NUMBER: '  ' }))).toBe('UNAVAILABLE');
    const r = sandboxRedirectText(text(), { VERCEL_ENV: 'preview', MKT_SMS_SANDBOX_NUMBER: '+16175550199', MKT_SANDBOX_DISABLED: 'true', MKT_SMS_SANDBOX: 'off', MKT_SANDBOX: 'off' });
    expect(r.redirected).toBe(true);
  });

  it('passes texts through unchanged in production', () => {
    const m = text();
    expect(sandboxRedirectText(m, { VERCEL_ENV: 'production' })).toEqual({ msg: m, redirected: false });
  });

  it('defaults to process.env', () => {
    process.env.VERCEL_ENV = 'preview';
    delete process.env.MKT_SMS_SANDBOX_NUMBER;
    expect(syncCode(() => sandboxRedirectText(text()))).toBe('UNAVAILABLE');
  });
});

describe('deliverText', () => {
  it('checks the ticket against the real number, redirects, then sends', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.MKT_SMS_SANDBOX_NUMBER = '+16175550199';
    const f = fakeTextProvider();
    const r = await deliverText(ctx, ticket('snd_t1', '+14155550123'), 'snd_t1', f, text());
    expect(r.redirected).toBe(true);
    expect(r.providerMessageId).toMatch(/^SM[0-9a-f]{32}$/);
    expect(f.accepted()).toEqual([expect.objectContaining({ to: '+16175550199', body: `[to +14155550123] ${text().body}` })]);
    expect(f.accepted()[0]!.tags).toMatchObject({ send_id: 'snd_t1', redirectedFrom: '+14155550123' });
  });

  it('refuses a missing, stale, other-send, other-number or email ticket, and sends nothing', async () => {
    process.env.VERCEL_ENV = 'production';
    const f = fakeTextProvider();
    const stale = new Date(NOW.getTime() - 5 * 60_000 - 1000).toISOString();
    const bad = [
      undefined as unknown as GateTicket, ticket('snd_t2', '+14155550123', stale), ticket('snd_other', '+14155550123'),
      ticket('snd_t2', '+14155550124'), ticket('snd_t2', 'dana@prospect.example'),
    ];
    for (const t of bad) expect(await code(deliverText(ctx, t, 'snd_t2', f, text()))).toBe('PERMISSION_DENIED');
    expect(f.accepted()).toEqual([]);
    expect(await code(deliverText(ctx, ticket('snd_t2', '+14155550123'), 'snd_t2', f, text()))).toBe('OK');
    expect(f.accepted()[0]!.to).toBe('+14155550123');
  });

  it('refuses outside production without a sandbox number, before the channel is called', async () => {
    process.env.VERCEL_ENV = 'preview';
    delete process.env.MKT_SMS_SANDBOX_NUMBER;
    const f = fakeTextProvider();
    expect(await code(deliverText(ctx, ticket('snd_t3', '+14155550123'), 'snd_t3', f, text()))).toBe('UNAVAILABLE');
    expect(f.accepted()).toEqual([]);
  });
});

describe('static: only outbound/text.ts reaches Twilio', () => {
  const root = join(__dirname, '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name)) files.push(relative(root, p).replace(/\\/g, '/'));
    }
  };
  walk(join(root, 'src'));

  it('only src/integrations/outbound/text.ts imports src/integrations/twilio from outside it', () => {
    expect(files.length).toBeGreaterThan(100);
    const importers = files.filter((f) => !f.startsWith('src/integrations/twilio/'))
      .filter((f) => /(from|import\()\s*['"][^'"]*integrations\/twilio(\/[^'"]*)?['"]|['"]\.\.\/twilio(\/[^'"]*)?['"]/.test(readFileSync(join(root, f), 'utf8')));
    expect(importers).toEqual(['src/integrations/outbound/text.ts']);
  });

  it('nothing in src names the Twilio API host except the adapter', () => {
    expect(files.filter((f) => readFileSync(join(root, f), 'utf8').includes('api.twilio.com'))).toEqual(['src/integrations/twilio/index.ts']);
  });
});
