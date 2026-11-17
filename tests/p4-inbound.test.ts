/** Package 4.6: inbound and status webhooks, keyword routing, inbox, timeline source, reply exits, signals. */
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { timeline } from '../src/crm/timeline';
import {
  FAKE_TWILIO_ACCOUNT_SID, FAKE_TWILIO_AUTH_TOKEN, fakeTextProvider, signTwilio, twilioSid, type FakeTextControls,
} from '../src/integrations/twilio';
import type { TextChannel } from '../src/integrations/outbound/text';
import { STOP_WORDS } from '../src/marketing/p4-types';
import { recordTextConsent, textConsentState } from '../src/marketing/sms-consent';
import {
  inbox, linkInboundToContact, receiveInbound, receiveStatus, setInboxStatus,
  smsInboundPost, smsStatusPost, thread,
} from '../src/marketing/sms-inbound';
import { queueKeywordReply } from '../src/marketing/sms-send';
import type { Ctx } from '../src/platform/context';
import { systemCtx } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { publicRoute } from '../src/public/route';
import { logActivity } from '../src/crm/activity';
import { addUser, world, type World } from './helpers';

vi.mock('../src/marketing/sms-send', async (orig) => ({
  ...(await orig<typeof import('../src/marketing/sms-send')>()),
  queueKeywordReply: vi.fn(async () => null),
}));

const BASE = 'https://ops.example.test';
const NOW = new Date('2026-11-12T16:00:00Z');
const XML = '<?xml version="1.0" encoding="UTF-8"?><Response/>';

let w: World;
let sys: Ctx;
let bookkeeper: Ctx;
let fake: TextChannel & FakeTextControls;
let seq = 0;
const savedEnv: Record<string, string | undefined> = {};
const db = () => w.handle.db;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const phone = () => `+1415555${String(2000 + ++seq).padStart(4, '0')}`;
type Signed = ReturnType<FakeTextControls['inbound']>;
const asParams = (s: { params: object }) => s.params as Record<string, string>;
const deliverIn = (s: Signed, now = NOW) => receiveInbound(db(), { url: s.url, params: asParams(s), signature: s.signature, now });
const say = (from: string, body: string, opts?: { optOutType?: string; now?: Date }) => {
  const s = fake.inbound(from, body, opts);
  return deliverIn(s, opts?.now).then((r) => ({ ...r, sid: s.params.MessageSid }));
};
const inbound = async (sid: string) =>
  (await rows<Row>(db(), sql`select * from "inbound_text" where "provider_message_id" = ${sid}`))[0];
const suppressions = (p: string) =>
  rows<{ reason: string; lifted_at: unknown; error_code: string | null }>(db(), sql`select * from "number_suppression" where "phone" = ${p} order by "created_date"`);
const events = (p: string) =>
  rows<{ action: string; source: string; wording: string }>(db(), sql`select * from "text_consent_event" where "phone" = ${p} order by "occurred_at", "created_date"`);
const state = async (p: string) => (await textConsentState(sys, [p]))[p];
const contactCount = async () => (await rows<{ n: number }>(db(), sql`select count(*)::int as "n" from "contact"`))[0]!.n;

async function contact(textNumber: string | null, name?: string): Promise<string> {
  const c = await create(w.owner, 'Contact', { LastName: name ?? `Texter${++seq}`, Email: `texter${++seq}@example.com` });
  await db().execute(sql`update "contact" set "text_number" = ${textNumber} where "id" = ${c.Id}`);
  return c.Id as string;
}
const optIn = (p: string) => recordTextConsent(sys, { phone: p, action: 'OptIn', source: 'Form', wording: 'Yes, text me Example Co news.', evidence: 'fsb_000000000000000000001' });

/** A Sent text Send to the number with a Twilio sid, as dispatch leaves it. */
async function sentText(p: string, contactId: string, opts: { status?: string; sentAt?: string; enrollmentId?: string } = {}): Promise<{ id: string; sid: string }> {
  const sid = twilioSid();
  const [id] = await ledger.append(sys, 'Send', [{
    ContactId: contactId, Medium: 'Text', ToPhone: p, Origin: opts.enrollmentId ? 'Sequence' : 'Broadcast', Class: 'Marketing', Channel: 'Twilio',
    Status: opts.status ?? 'Sent', SentAt: opts.status && opts.status !== 'Sent' ? null : (opts.sentAt ?? '2026-11-12T15:30:00Z'), ProviderMessageId: sid,
    TextBody: 'Example Co: our next workshop is on Thursday. Reply STOP to opt out.', DedupeKey: `t:${sid}`, EnrollmentId: opts.enrollmentId ?? null,
  }]);
  return { id: id!, sid };
}
const sendRow = async (id: string) => (await rows<Row>(db(), sql`select * from "send" where "id" = ${id}`))[0]!;
const status = (sid: string, s: Parameters<FakeTextControls['status']>[1], errorCode?: string, now = NOW) => {
  const r = fake.status(sid, s, errorCode);
  return receiveStatus(db(), { url: r.url, params: asParams(r), signature: r.signature, now });
};
const setSettings = (patch: string) => db().execute(sql.raw(`update "text_settings" set ${patch} where "name" = 'default'`));
const formBody = (params: Record<string, string>) => new URLSearchParams(params).toString();
const post = (url: string, body: string, signature: string, headers: Record<string, string> = {}) =>
  new Request(url, { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': signature, ...headers } });

beforeAll(async () => {
  for (const k of ['OPS_BASE_URL', 'MKT_SMS_PROVIDER', 'TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID']) savedEnv[k] = process.env[k];
  process.env.OPS_BASE_URL = BASE;
  delete process.env.MKT_SMS_PROVIDER;
  w = await world();
  sys = await systemCtx(w.handle.db, new Date('2026-11-12T15:00:00Z'));
  bookkeeper = (await addUser(w, 'Bea', 'Bookkeeper')).ctx;
  fake = fakeTextProvider();
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});
beforeEach(() => vi.mocked(queueKeywordReply).mockClear());
afterEach(async () => {
  process.env.OPS_BASE_URL = BASE;
  delete process.env.MKT_SMS_PROVIDER;
  delete process.env.TWILIO_AUTH_TOKEN;
  delete process.env.TWILIO_ACCOUNT_SID;
  await setSettings(`"keyword_replies" = 'Provider', "webhook_base_url" = null`);
});

describe('signatures', () => {
  it('a valid inbound is stored and answered with empty TwiML', async () => {
    const r = await say(phone(), 'Hi, is the workshop still on?');
    expect(r).toMatchObject({ status: 200, twiml: XML });
    expect(await inbound(r.sid)).toBeTruthy();
  });

  it('a bad signature is 403 and stores nothing', async () => {
    const s = fake.inbound(phone(), 'hello');
    const r = await receiveInbound(db(), { url: s.url, params: asParams(s), signature: s.signature.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')), now: NOW });
    expect(r.status).toBe(403);
    expect(await inbound(s.params.MessageSid)).toBeUndefined();
    const changed = await receiveInbound(db(), { url: s.url, params: { ...asParams(s), Body: 'STOP' }, signature: s.signature, now: NOW });
    expect(changed.status).toBe(403);
    expect(await inbound(s.params.MessageSid)).toBeUndefined();
    expect((await receiveInbound(db(), { url: s.url, params: asParams(s), signature: '', now: NOW })).status).toBe(403);
  });

  it('a wrong AccountSid is 403 and stores nothing, even when correctly signed', async () => {
    const s = fake.inbound(phone(), 'STOP');
    const params = { ...asParams(s), AccountSid: `AC${'0'.repeat(32)}` };
    const r = await receiveInbound(db(), { url: s.url, params, signature: signTwilio(s.url, params, FAKE_TWILIO_AUTH_TOKEN), now: NOW });
    expect(r.status).toBe(403);
    expect(await inbound(s.params.MessageSid)).toBeUndefined();
    expect(await suppressions(s.params.From)).toHaveLength(0);
  });

  it('Host-header spoofing is 403: the URL comes from the configured base, never the request', async () => {
    const p = phone();
    const s = fake.inbound(p, 'STOP');
    const evil = 'https://evil.example/p/sms/in';
    const forged = signTwilio(evil, asParams(s), FAKE_TWILIO_AUTH_TOKEN);
    expect((await receiveInbound(db(), { url: evil, params: asParams(s), signature: forged, now: NOW })).status).toBe(403);
    const route = publicRoute(smsInboundPost, { getDb: async () => db(), limit: 10_000 });
    const res = await route(post(evil, formBody(asParams(s)), forged, { host: 'evil.example', 'x-forwarded-host': 'evil.example' }));
    expect(res.status).toBe(403);
    expect(await inbound(s.params.MessageSid)).toBeUndefined();
    expect(await suppressions(p)).toHaveLength(0);
    // The genuine signature (over the configured URL) is accepted whatever Host the request arrived on.
    const ok = await route(post(evil, formBody(asParams(s)), s.signature));
    expect(ok.status).toBe(200);
    expect(await inbound(s.params.MessageSid)).toBeTruthy();
  });

  it('TextSettings.WebhookBaseUrl wins over OPS_BASE_URL', async () => {
    await setSettings(`"webhook_base_url" = 'https://hooks.example.test'`);
    const s = fake.inbound(phone(), 'hello there');
    expect((await deliverIn(s)).status).toBe(403); // signed over OPS_BASE_URL
    const url = 'https://hooks.example.test/p/sms/in';
    const r = await receiveInbound(db(), { url, params: asParams(s), signature: signTwilio(url, asParams(s), FAKE_TWILIO_AUTH_TOKEN), now: NOW });
    expect(r.status).toBe(200);
  });

  it('with MKT_SMS_PROVIDER=twilio the real token and account are required', async () => {
    process.env.MKT_SMS_PROVIDER = 'twilio';
    const s = fake.inbound(phone(), 'hello');
    expect((await deliverIn(s)).status).toBe(403); // no TWILIO_AUTH_TOKEN
    process.env.TWILIO_AUTH_TOKEN = 'b'.repeat(32);
    process.env.TWILIO_ACCOUNT_SID = `AC${'1'.repeat(32)}`;
    const params = { ...asParams(s), AccountSid: process.env.TWILIO_ACCOUNT_SID };
    expect((await receiveInbound(db(), { url: s.url, params, signature: signTwilio(s.url, params, FAKE_TWILIO_AUTH_TOKEN), now: NOW })).status).toBe(403);
    const r = await receiveInbound(db(), { url: s.url, params, signature: signTwilio(s.url, params, process.env.TWILIO_AUTH_TOKEN), now: NOW });
    expect(r.status).toBe(200);
  });

  it('a status callback with a bad signature is 403 and changes nothing', async () => {
    const p = phone();
    const send = await sentText(p, await contact(p));
    const r = fake.status(send.sid, 'undelivered', '30003');
    expect((await receiveStatus(db(), { url: r.url, params: asParams(r), signature: 'x'.repeat(28), now: NOW })).status).toBe(403);
    const params = { ...asParams(r), AccountSid: `AC${'0'.repeat(32)}` };
    expect((await receiveStatus(db(), { url: r.url, params, signature: signTwilio(r.url, params, FAKE_TWILIO_AUTH_TOKEN), now: NOW })).status).toBe(403);
    expect(await suppressions(p)).toHaveLength(0);
    expect((await sendRow(send.id)).status).toBe('Sent');
  });
});

describe('routes', () => {
  it('POST /p/sms/in answers text/xml TwiML; POST /p/sms/status answers 200', async () => {
    const route = publicRoute(smsInboundPost, { getDb: async () => db(), limit: 10_000 });
    const s = fake.inbound(phone(), 'Thanks!');
    const res = await route(post(s.url, formBody(asParams(s)), s.signature));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/xml/);
    expect(await res.text()).toBe(XML);
    const p = phone();
    const send = await sentText(p, await contact(p));
    const st = fake.status(send.sid, 'delivered');
    const sres = await publicRoute(smsStatusPost, { getDb: async () => db(), limit: 10_000 })(post(st.url, formBody(asParams(st)), st.signature));
    expect(sres.status).toBe(200);
    expect((await sendRow(send.id)).delivered_at).toBeTruthy();
  });

  it('a body over 16 KB is refused and nothing is stored', async () => {
    const route = publicRoute(smsInboundPost, { getDb: async () => db(), limit: 10_000 });
    const s = fake.inbound(phone(), 'x'.repeat(17 * 1024));
    const res = await route(post(s.url, formBody(asParams(s)), s.signature));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).not.toBe(200);
    expect(await inbound(s.params.MessageSid)).toBeUndefined();
  });

  it('the route files export POST and force-dynamic', async () => {
    const inMod = await import('../src/app/p/sms/in/route');
    const stMod = await import('../src/app/p/sms/status/route');
    expect(typeof inMod.POST).toBe('function');
    expect(typeof stMod.POST).toBe('function');
    expect(inMod.dynamic).toBe('force-dynamic');
    expect(stMod.dynamic).toBe('force-dynamic');
  });
});

describe('replays', () => {
  it('a replayed inbound is a 200 no-op', async () => {
    const p = phone();
    await contact(p);
    const s = fake.inbound(p, 'STOP');
    expect((await deliverIn(s)).status).toBe(200);
    expect((await deliverIn(s)).status).toBe(200);
    const n = await rows<{ n: number }>(db(), sql`select count(*)::int as "n" from "inbound_text" where "provider_message_id" = ${s.params.MessageSid}`);
    expect(n[0]!.n).toBe(1);
    expect(await events(p)).toHaveLength(1);
    expect(await suppressions(p)).toHaveLength(1);
  });

  it('a replayed status is a 200 no-op', async () => {
    const p = phone();
    const send = await sentText(p, await contact(p));
    expect((await status(send.sid, 'delivered')).status).toBe(200);
    expect((await status(send.sid, 'delivered')).status).toBe(200);
    const ev = await rows<Row>(db(), sql`select * from "message_event" where "send_id" = ${send.id}`);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: 'Delivered', source: 'Twilio', provider_event_id: `${send.sid}:delivered` });
  });

  it('a status for an unknown message sid is a 200 no-op', async () => {
    expect((await status(twilioSid(), 'delivered')).status).toBe(200);
  });
});

describe('keywords', () => {
  const variants = (word: string) => [word, word.toLowerCase(), `${word[0]}${word.slice(1).toLowerCase()}`, `  ${word.toLowerCase()}!  `, `${word}.`, `${word}?!`];

  it('each STOP word, in any case and with trailing punctuation, suppresses the number', async () => {
    for (const word of STOP_WORDS) {
      for (const body of variants(word)) {
        const p = phone();
        const r = await say(p, body);
        expect(r.status).toBe(200);
        expect(await inbound(r.sid)).toMatchObject({ keyword: 'Stop' });
        const sup = await suppressions(p);
        expect(sup.map((x) => x.reason), `${JSON.stringify(body)}`).toEqual(['Stop']);
        const ev = await events(p);
        expect(ev).toHaveLength(1);
        expect(ev[0]).toMatchObject({ action: 'OptOut', source: 'Keyword', wording: body.trim() });
        expect(await state(p)).toBe('out');
      }
    }
  });

  it('"please stop" is not a keyword but sets PossibleOptOut; other phrases too', async () => {
    for (const body of ['please stop', 'Unsubscribe me please', 'remove me from this list', 'Wrong number, sorry', 'STOP texting me']) {
      const p = phone();
      const r = await say(p, body);
      expect(await inbound(r.sid)).toMatchObject({ keyword: 'None', possible_opt_out: true, status: 'New' });
      expect(await suppressions(p)).toHaveLength(0);
      expect(await events(p)).toHaveLength(0);
    }
    const r = await say(phone(), 'Can we stopover in Denver?');
    expect(await inbound(r.sid)).toMatchObject({ keyword: 'None', possible_opt_out: false });
  });

  it("Twilio's OptOutType alone triggers the keyword", async () => {
    const p = phone();
    const r = await say(p, 'Arrêt', { optOutType: 'STOP' });
    expect(await inbound(r.sid)).toMatchObject({ keyword: 'Stop' });
    expect((await suppressions(p)).map((x) => x.reason)).toEqual(['Stop']);
  });

  it('START after STOP resubscribes and lifts only the Stop row', async () => {
    const p = phone();
    await contact(p);
    await optIn(p);
    await say(p, 'STOP', { now: new Date('2026-11-12T16:00:00Z') });
    expect(await state(p)).toBe('out');
    const r = await say(p, 'start', { now: new Date('2026-11-12T16:05:00Z') });
    expect(await inbound(r.sid)).toMatchObject({ keyword: 'Start' });
    expect(await state(p)).toBe('in');
    const sup = await suppressions(p);
    expect(sup).toHaveLength(1);
    expect(sup[0]!.lifted_at).toBeTruthy();
    expect((await events(p)).map((e) => e.action)).toEqual(['OptIn', 'OptOut', 'Resubscribe']);
  });

  it('HELP in Provider mode sends nothing; in Ops mode queues one Keyword reply', async () => {
    const r1 = await say(phone(), 'HELP');
    expect(await inbound(r1.sid)).toMatchObject({ keyword: 'Help' });
    expect(queueKeywordReply).not.toHaveBeenCalled();
    await setSettings(`"keyword_replies" = 'Ops'`);
    const help = fake.inbound(phone(), 'help');
    await deliverIn(help);
    const row = await inbound(help.params.MessageSid);
    expect(queueKeywordReply).toHaveBeenCalledTimes(1);
    expect(vi.mocked(queueKeywordReply).mock.calls[0]![1]).toEqual({ inboundTextId: row!.id, keyword: 'Help' });
    // STOP in Ops mode queues the one STOP confirmation too; Provider mode never does.
    const p = phone();
    const r3 = await say(p, 'STOP');
    expect(queueKeywordReply).toHaveBeenCalledTimes(2);
    expect(vi.mocked(queueKeywordReply).mock.calls[1]![1]).toEqual({ inboundTextId: (await inbound(r3.sid))!.id, keyword: 'Stop' });
    expect((await suppressions(p)).map((x) => x.reason)).toEqual(['Stop']);
    // A replayed HELP queues nothing more.
    await deliverIn(help);
    expect(queueKeywordReply).toHaveBeenCalledTimes(2);
  });
});

describe('matching, exits and signals', () => {
  it('an unknown number is stored unlinked and no contact is created', async () => {
    const before = await contactCount();
    const r = await say(phone(), 'Who is this?');
    expect(await inbound(r.sid)).toMatchObject({ contact_id: null, ambiguous: false, status: 'New' });
    expect(await contactCount()).toBe(before);
    expect(await rows(db(), sql`select 1 from "automation_signal" where "dedupe_key" = ${`text:${r.sid}`}`)).toHaveLength(0);
  });

  it('one live contact on the number is linked', async () => {
    const p = phone();
    const cid = await contact(p);
    const r = await say(p, 'Yes please!');
    expect(await inbound(r.sid)).toMatchObject({ contact_id: cid, ambiguous: false });
  });

  it('several live contacts: the one with the newest activity is linked and the text is flagged Ambiguous', async () => {
    const p = phone();
    const older = await contact(p, 'Older');
    const newer = await contact(p, 'Newer');
    await logActivity(w.owner, { type: 'Call', subject: 'Called about the workshop', links: [{ type: 'Contact', ref: older }], startAt: '2026-11-11T10:00:00Z' });
    const r = await say(p, 'Is this Example Co?');
    expect(await inbound(r.sid)).toMatchObject({ contact_id: older, ambiguous: true });
    expect(newer).not.toBe(older);
    const deleted = phone();
    const live = await contact(deleted);
    const gone = await contact(deleted);
    await db().execute(sql`update "contact" set "is_deleted" = true where "id" = ${gone}`);
    expect(await inbound((await say(deleted, 'hi')).sid)).toMatchObject({ contact_id: live, ambiguous: false });
  });

  it('a reply exits a sequence with exit-on-reply and marks the latest text Send replied', async () => {
    const p = phone();
    const cid = await contact(p);
    const sq = await create(sys, 'Sequence', { Name: `Text nurture ${++seq}`, Kind: 'Marketing', Status: 'Active', ExitRules: { onReply: true } }, { system: true });
    const [enr] = await ledger.append(sys, 'Enrollment', [{
      SequenceId: sq.Id, ContactId: cid, Kind: 'Marketing', Status: 'Active', StepNumber: 2, EnrolledAt: '2026-11-10T10:00:00Z', NextStepAt: '2026-11-14T10:00:00Z',
    }]);
    const old = await sentText(p, cid, { sentAt: '2026-11-11T15:00:00Z', enrollmentId: enr });
    const latest = await sentText(p, cid, { sentAt: '2026-11-12T15:30:00Z', enrollmentId: enr });
    await say(p, 'Sounds good, see you there');
    const e = (await rows<Row>(db(), sql`select * from "enrollment" where "id" = ${enr}`))[0]!;
    expect(e).toMatchObject({ status: 'Exited', exit_reason: 'Replied' });
    expect((await sendRow(latest.id)).replied_at).toBeTruthy();
    expect((await sendRow(old.id)).replied_at).toBeNull();
  });

  it('a text reply leaves an email-only (ExitRules onReply email) sequence running and exits a text one (6.F)', async () => {
    const p = phone();
    const cid = await contact(p);
    const enrol = async (onReply: string, kind: 'Marketing' | 'Sales') => { // one live enrolment per contact and kind
      const sq = await create(sys, 'Sequence', { Name: `Reply channel ${++seq}`, Kind: kind, Status: 'Active', ExitRules: { onReply } }, { system: true });
      const [id] = await ledger.append(sys, 'Enrollment', [{
        SequenceId: sq.Id, ContactId: cid, Kind: kind, Status: 'Active', StepNumber: 1, EnrolledAt: '2026-11-10T10:00:00Z', NextStepAt: '2026-11-14T10:00:00Z',
      }]);
      return id!;
    };
    const emailOnly = await enrol('email', 'Marketing');
    const textOnly = await enrol('text', 'Sales');
    await say(p, 'Thanks, got the text');
    const st = async (id: string) => (await rows<Row>(db(), sql`select "status" from "enrollment" where "id" = ${id}`))[0]!.status;
    expect(await st(emailOnly)).toBe('Active');
    expect(await st(textOnly)).toBe('Exited');
  });

  it('a keyword is not a reply: STOP does not exit by reply nor emit TextReply', async () => {
    const p = phone();
    const cid = await contact(p);
    const r = await say(p, 'STOP');
    expect(await rows(db(), sql`select 1 from "automation_signal" where "dedupe_key" = ${`text:${r.sid}`}`)).toHaveLength(0);
    expect((await inbound(r.sid))!.contact_id).toBe(cid);
  });

  it('emits one event.received TextReply signal per message, body capped at 160', async () => {
    const p = phone();
    const cid = await contact(p);
    const body = `Count me in! ${'🎉 '.repeat(100)}`;
    const s = fake.inbound(p, body);
    await deliverIn(s);
    await deliverIn(s);
    const sig = await rows<Row>(db(), sql`select * from "automation_signal" where "dedupe_key" = ${`text:${s.params.MessageSid}`}`);
    expect(sig).toHaveLength(1);
    expect(sig[0]).toMatchObject({ kind: 'event.received', subject_type: 'Contact', subject_id: cid, contact_id: cid });
    const payload = sig[0]!.payload as Record<string, unknown>;
    expect(payload.type).toBe('TextReply');
    expect(String(payload.body).length).toBeLessThanOrEqual(160);
    expect(String(payload.body).startsWith('Count me in!')).toBe(true);
  });

  it('timeline source texts shows inbound texts and text Sends for the contact', async () => {
    const p = phone();
    const cid = await contact(p);
    const send = await sentText(p, cid, { sentAt: '2026-11-12T15:10:00Z' });
    const r = await say(p, 'Got it, thanks');
    const t = await timeline(w.owner, { type: 'Contact', id: cid });
    const mine = t.items.filter((i) => i.kind.startsWith('text'));
    expect(mine.map((i) => i.id)).toEqual([(await inbound(r.sid))!.id, send.id]);
    expect(mine[0]!.record).toMatchObject({ Direction: 'in', Body: 'Got it, thanks' });
    expect(mine[1]!.record).toMatchObject({ Direction: 'out', Status: 'Sent' });
  });
});

describe('content limits and the audit log', () => {
  it('bodies over 1,600 characters are capped, control characters stripped, no broken emoji', async () => {
    const body = `Start\u0000\u0007\u001b[31m ${'Example Co 🚀 '.repeat(260)}`;
    expect(body.length).toBeGreaterThan(2000);
    const r = await say(phone(), body);
    expect(r.status).toBe(200);
    const stored = String((await inbound(r.sid))!.body);
    expect(stored.length).toBeLessThanOrEqual(1600);
    expect(stored.length).toBeGreaterThanOrEqual(1599);
    expect(stored).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
    expect(stored.startsWith('Start[31m Example Co')).toBe(true);
    expect(/[\ud800-\udbff]$/.test(stored)).toBe(false);
  });

  it('a 1,600-character body with emoji is kept whole', async () => {
    const body = `${'a'.repeat(1598)}😀`;
    expect(body.length).toBe(1600);
    const r = await say(phone(), body);
    expect((await inbound(r.sid))!.body).toBe(body);
  });

  it('a media-only text is stored with its media count', async () => {
    const p = phone();
    const s = fake.inbound(p, '');
    const params = { ...asParams(s), NumMedia: '2', MediaUrl0: 'https://api.twilio.example/media/ME1', MediaContentType0: 'image/jpeg' };
    const r = await receiveInbound(db(), { url: s.url, params, signature: signTwilio(s.url, params, FAKE_TWILIO_AUTH_TOKEN), now: NOW });
    expect(r.status).toBe(200);
    expect(await inbound(s.params.MessageSid)).toMatchObject({ num_media: 2 });
  });

  it('inbound text never reaches the audit log', async () => {
    const marker = `zq${Date.now().toString(36)}marker`;
    const p = phone();
    const cid = await contact(p);
    await sentText(p, cid);
    const sq = await create(sys, 'Sequence', { Name: `Audit seq ${++seq}`, Kind: 'Marketing', Status: 'Active', OwnerId: w.owner.actor.userId }, { system: true });
    await ledger.append(sys, 'Enrollment', [{ SequenceId: sq.Id, ContactId: cid, Kind: 'Marketing', Status: 'Active', StepNumber: 1, EnrolledAt: '2026-11-10T10:00:00Z' }]);
    const r = await say(p, `please stop ${marker}`);
    const row = await inbound(r.sid);
    await setInboxStatus(w.owner, [row!.id as string], { status: 'Read', assignedToId: w.owner.actor.userId });
    await linkInboundToContact(w.owner, row!.id as string, cid);
    await say(p, 'STOP');
    const hits = await rows(db(), sql`select 1 from "audit_event" where coalesce("before"::text, '') || coalesce("after"::text, '') || coalesce("record_name", '') like ${`%${marker}%`}`);
    expect(hits).toHaveLength(0);
    const tasks = await rows(db(), sql`select 1 from "activity" where coalesce("body", '') || "name" like ${`%${marker}%`}`);
    expect(tasks).toHaveLength(0);
  });
});

describe('status callbacks', () => {
  it('delivered records a Delivered event and DeliveredAt; out-of-order statuses never move the Send backwards', async () => {
    const p = phone();
    const send = await sentText(p, await contact(p), { status: 'Sending' });
    await status(send.sid, 'sent');
    expect((await sendRow(send.id)).status).toBe('Sent');
    await status(send.sid, 'delivered', undefined, new Date('2026-11-12T16:00:05Z'));
    await status(send.sid, 'sent');
    await status(send.sid, 'queued');
    await status(send.sid, 'undelivered', '30003');
    const s = await sendRow(send.id);
    expect(s.status).toBe('Sent');
    expect(s.delivered_at).toBeTruthy();
    expect(s.error_code).toBeNull();
    expect(await suppressions(p)).toHaveLength(0);
    const ev = await rows<{ type: string }>(db(), sql`select "type" from "message_event" where "send_id" = ${send.id}`);
    expect(ev.map((e) => e.type)).toEqual(['Delivered']);
  });

  it('delivered beats an earlier sent even when sent arrives last', async () => {
    const p = phone();
    const send = await sentText(p, await contact(p), { status: 'Sending' });
    await status(send.sid, 'delivered');
    await status(send.sid, 'sent');
    const s = await sendRow(send.id);
    expect(s).toMatchObject({ status: 'Sent' });
    expect(s.delivered_at).toBeTruthy();
    expect(s.sent_at).toBeTruthy();
  });

  const cases: [string, string][] = [
    ['30003', 'CarrierInvalid'], ['30005', 'CarrierInvalid'], ['21211', 'CarrierInvalid'],
    ['21614', 'Landline'], ['30006', 'Landline'],
    ['30004', 'CarrierBlocked'], ['30007', 'CarrierBlocked'],
  ];
  for (const [errorCode, reason] of cases) {
    it(`error ${errorCode} marks the Send Undelivered and suppresses the number as ${reason}`, async () => {
      const p = phone();
      const send = await sentText(p, await contact(p));
      expect((await status(send.sid, 'undelivered', errorCode)).status).toBe(200);
      const s = await sendRow(send.id);
      expect(s).toMatchObject({ status: 'Failed', error_code: errorCode });
      const ev = await rows<Row>(db(), sql`select * from "message_event" where "send_id" = ${send.id}`);
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ type: 'Undelivered', source: 'Twilio', provider_event_id: `${send.sid}:undelivered` });
      const sup = await suppressions(p);
      expect(sup.map((x) => x.reason)).toEqual([reason]);
      expect(sup[0]!.error_code).toBe(errorCode);
      expect(await events(p)).toHaveLength(0);
    });
  }

  it('failed with an unlisted code marks the Send Failed only', async () => {
    const p = phone();
    const send = await sentText(p, await contact(p));
    await status(send.sid, 'failed', '30008');
    expect(await sendRow(send.id)).toMatchObject({ status: 'Failed', error_code: '30008' });
    expect(await suppressions(p)).toHaveLength(0);
  });

  it('21610 records a Carrier OptOut and a Stop suppression (the carrier holds a STOP we missed)', async () => {
    const p = phone();
    const cid = await contact(p);
    await optIn(p);
    const send = await sentText(p, cid);
    await status(send.sid, 'failed', '21610');
    const ev = await events(p);
    expect(ev.map((e) => [e.action, e.source])).toEqual([['OptIn', 'Form'], ['OptOut', 'Carrier']]);
    expect((await suppressions(p)).map((x) => x.reason)).toEqual(['Stop']);
    expect(await state(p)).toBe('out');
    await status(send.sid, 'failed', '21610');
    expect(await events(p)).toHaveLength(2);
  });

  it('suppression uses the Send number, not the redirected sandbox number Twilio reports', async () => {
    const p = phone();
    const send = await sentText(p, await contact(p));
    const r = fake.status(send.sid, 'undelivered', '30005');
    const params = { ...asParams(r), To: '+12025550199' };
    await receiveStatus(db(), { url: r.url, params, signature: signTwilio(r.url, params, FAKE_TWILIO_AUTH_TOKEN), now: NOW });
    expect((await suppressions(p)).map((x) => x.reason)).toEqual(['CarrierInvalid']);
    expect(await suppressions('+12025550199')).toHaveLength(0);
  });
});

describe('inbox, thread, status and linking', () => {
  it('need texts.view', async () => {
    expect(await code(inbox(bookkeeper, {}))).toBe('PERMISSION_DENIED');
    expect(await code(thread(bookkeeper, { phone: phone() }))).toBe('PERMISSION_DENIED');
    expect(await code(setInboxStatus(bookkeeper, ['itx_x'], { status: 'Read' }))).toBe('PERMISSION_DENIED');
    expect(await code(linkInboundToContact(bookkeeper, 'itx_x', 'con_x'))).toBe('PERMISSION_DENIED');
  });

  it('inbox lists by status newest first with a cursor; assignedToMe filters', async () => {
    await db().execute(sql`update "inbound_text" set "status" = 'Archived'`);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await say(phone(), `Question ${i}`, { now: new Date(Date.parse('2026-11-12T17:00:00Z') + i * 60_000) });
      ids.push((await inbound(r.sid))!.id as string);
    }
    const p1 = await inbox(w.owner, { status: 'New', limit: 2 });
    expect(p1.items.map((x) => x.Id)).toEqual([ids[4], ids[3]]);
    expect(p1.next).toBeTruthy();
    const p2 = await inbox(w.owner, { status: 'New', limit: 2, cursor: p1.next! });
    expect(p2.items.map((x) => x.Id)).toEqual([ids[2], ids[1]]);
    const p3 = await inbox(w.owner, { status: 'New', limit: 2, cursor: p2.next! });
    expect(p3.items.map((x) => x.Id)).toEqual([ids[0]]);
    expect(p3.next).toBeNull();
    expect(p1.items[0]).toMatchObject({ Body: 'Question 4', Status: 'New', Keyword: 'None' });
    await setInboxStatus(w.owner, [ids[1]!], { assignedToId: w.owner.actor.userId });
    expect((await inbox(w.owner, { status: 'New', assignedToMe: true })).items.map((x) => x.Id)).toEqual([ids[1]]);
    expect(await code(inbox(w.owner, { cursor: 'not-a-cursor' }))).toBe('VALIDATION');
  });

  it('thread merges inbound texts and text Sends for a number, newest first, paged', async () => {
    const p = phone();
    const cid = await contact(p);
    const out1 = await sentText(p, cid, { sentAt: '2026-11-12T14:00:00Z' });
    const in1 = await say(p, 'first reply', { now: new Date('2026-11-12T14:05:00Z') });
    const out2 = await sentText(p, cid, { sentAt: '2026-11-12T14:10:00Z' });
    const in2 = await say(p, 'second reply', { now: new Date('2026-11-12T14:15:00Z') });
    const all = await thread(w.owner, { phone: p });
    const in1Id = (await inbound(in1.sid))!.id, in2Id = (await inbound(in2.sid))!.id;
    expect(all.items.map((x) => [x.direction, x.id])).toEqual([['in', in2Id], ['out', out2.id], ['in', in1Id], ['out', out1.id]]);
    expect(all.items[0]).toMatchObject({ body: 'second reply', status: 'New', at: '2026-11-12T14:15:00.000Z' });
    expect(all.next).toBeNull();
    const a = await thread(w.owner, { phone: p, limit: 3 });
    expect(a.items).toHaveLength(3);
    const b = await thread(w.owner, { phone: p, limit: 3, before: a.next! });
    expect(b.items.map((x) => x.id)).toEqual([out1.id]);
    const formatted = await thread(w.owner, { phone: `(${p.slice(2, 5)}) ${p.slice(5, 8)}-${p.slice(8)}` });
    expect(formatted.items).toHaveLength(4);
  });

  it('setInboxStatus updates rows and writes one audit event on each linked contact, never the body', async () => {
    const p = phone();
    const cid = await contact(p);
    const a = (await inbound((await say(p, 'one secret body')).sid))!.id as string;
    const b = (await inbound((await say(p, 'two secret body')).sid))!.id as string;
    const before = await rows(db(), sql`select 1 from "audit_event" where "record_id" = ${cid}`);
    await setInboxStatus(w.owner, [a, b], { status: 'Archived' });
    const after = await rows<Row>(db(), sql`select * from "audit_event" where "record_id" = ${cid} order by "event_date"`);
    expect(after.length - before.length).toBe(1);
    expect(JSON.stringify(after.at(-1))).not.toMatch(/secret body/);
    const st = await rows<{ status: string }>(db(), sql`select "status" from "inbound_text" where "id" in (${a}, ${b})`);
    expect(st.map((x) => x.status)).toEqual(['Archived', 'Archived']);
    expect(await code(setInboxStatus(w.owner, ['itx_doesnotexist000000000'], { status: 'Read' }))).toBe('NOT_FOUND');
    expect(await code(setInboxStatus(w.owner, [a], { assignedToId: 'usr_doesnotexist000000000' }))).toBe('NOT_FOUND');
  });

  it('linkInboundToContact links an unlinked text, clears Ambiguous and audits the contact', async () => {
    const p = phone();
    const r = await say(p, 'This is Dana from Acme');
    const row = (await inbound(r.sid))!;
    const cid = await contact(null, 'Dana');
    const out = await linkInboundToContact(w.owner, row.id as string, cid);
    expect(out).toMatchObject({ Id: row.id, ContactId: cid, Ambiguous: false });
    const au = await rows<Row>(db(), sql`select * from "audit_event" where "record_id" = ${cid} and "action" = 'Update'`);
    expect(au).toHaveLength(1);
    expect(JSON.stringify(au[0])).not.toMatch(/Dana from Acme/);
    expect(await code(linkInboundToContact(w.owner, row.id as string, 'con_doesnotexist0000000000'))).toBe('NOT_FOUND');
    expect(await code(linkInboundToContact(w.owner, 'itx_doesnotexist000000000', cid))).toBe('NOT_FOUND');
  });
});
