/**
 * Package 4.5: the gate's text column, queueTexts, replies, keyword replies, the opt-in confirmation (Addition A), the
 * dispatch Text branch and registration status. One test per row and column of the text gate table; a golden test
 * that email decisions are unchanged; at-most-once delivery; Twilio refusal codes.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { getTextChannel, setTextChannel, type TextChannel } from '../src/integrations/outbound/text';
import { DeliveryOutcomeUnknown } from '../src/integrations/ses';
import { fakeTextProvider, FAKE_TEXT_NUMBER, twilioSid } from '../src/integrations/twilio';
import { dispatchDue } from '../src/marketing/dispatch';
import { evaluate, explain } from '../src/marketing/gate';
import type { OutboundText } from '../src/marketing/p4-types';
import { settingsRow } from '../src/marketing/setup';
import { recordConsent } from '../src/marketing/consent';
import { applyKeyword, recordTextConsent, suppressNumber } from '../src/marketing/sms-consent';
import { createTextTemplate, markTextReady, updateTextTemplate } from '../src/marketing/sms-content';
import { parsePhone, zoneForAreaCode } from '../src/marketing/sms-phone';
import { queueKeywordReply, queueTexts, replyToText, setRegistrationStatus } from '../src/marketing/sms-send';
import { textSettingsRow } from '../src/marketing/sms-setup';
import type { GateDecision, GateInput, SendSource } from '../src/marketing/types';
import type { Ctx } from '../src/platform/context';
import { withTx } from '../src/platform/context';
import { systemCtx, tick } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create, remove, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const NOW = new Date('2026-11-12T19:00:00Z'); // Thursday: 14:00 New York, 11:00 Los Angeles
const EARLY = new Date('2026-11-12T15:00:00Z'); // 10:00 New York, 07:00 Los Angeles
const LATE = new Date('2026-11-13T02:30:00Z'); // 21:30 New York, 18:30 Los Angeles
const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
const SYS = { system: true } as const;
const SANDBOX = '+15125559876';
const iso = (d: Date | number) => new Date(d).toISOString();
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let o: Ctx;
let sys: Ctx;
let n = 0;
const ids = {} as Record<string, string>;
const savedEnv: Record<string, string | undefined> = {};
let originalChannel: TextChannel;
let fake: ReturnType<typeof fakeTextProvider>;
let unknownZoneArea = '';

type Person = { id: string; phone: string };
const at = (d: Date, c: Ctx = sys): Ctx => ({ ...c, now: d });
const db = () => w.handle.db;
const num = (area = '512') => `+1${area}555${String(2000 + ++n).padStart(4, '0')}`;

async function person(area = '512', extra: Row = {}): Promise<Person> {
  const phone = num(area);
  const c = await create(o, 'Contact', { FirstName: 'Tex', LastName: `Gate${n}`, Email: `tex${n}@example.test`, ...extra }, SYS);
  await db().execute(sql`update "contact" set "text_number" = ${phone} where "id" = ${c.Id}`);
  return { id: c.Id as string, phone };
}
const FORM = 'Yes, text me Example Co news and event updates. Up to 2 msgs every 7 days. Msg & data rates may apply. Reply STOP to opt out.';
/** A Form opt-in (queues the confirmation). Returns the event id. */
async function optIn(p: Person, when = NOW): Promise<string> {
  const r = await recordTextConsent(at(when), { phone: p.phone, contactId: p.id, action: 'OptIn', source: 'Form', wording: FORM, evidence: 'fsb_00000000000000000001' });
  return r.row!.Id as string;
}
const confirmations = (phone: string) => rows<Row>(db(), sql`select * from "send" where "to_phone" = ${phone} and "origin" = 'Confirmation' order by "created_date", "id"`);
/** Marks the number's confirmation Sent two days ago. */
async function confirmSent(p: Person): Promise<void> {
  const [c] = await confirmations(p.phone);
  await ledger.update(sys, 'Send', [c!.id as string], { Status: 'Sent', SentAt: iso(NOW.getTime() - 2 * D), SendingAt: iso(NOW.getTime() - 2 * D) });
}
/** Opted in and confirmed: a marketing text may go. */
async function ready(area = '512', extra: Row = {}): Promise<Person & { eventId: string }> {
  const p = await person(area, extra);
  const eventId = await optIn(p);
  await confirmSent(p);
  return { ...p, eventId };
}
async function inbound(p: { id?: string | null; phone: string }, body = 'Is the event still on?', when = NOW.getTime() - H, keyword = 'None'): Promise<string> {
  const [id] = await ledger.append(sys, 'InboundText', [{
    FromPhone: p.phone, ToPhone: FAKE_TEXT_NUMBER, ContactId: p.id ?? null, Body: body, NumMedia: 0, Keyword: keyword, Status: 'New',
    ProviderMessageId: twilioSid(), ReceivedAt: iso(when),
  }]);
  return id!;
}
async function textSend(p: Person, values: Row = {}): Promise<string> {
  const [id] = await ledger.append(sys, 'Send', [{
    ContactId: p.id, Medium: 'Text', ToPhone: p.phone, Origin: 'Broadcast', BroadcastId: ids.bct3, TextTemplateId: ids.tplRepeat, Class: 'Marketing',
    Channel: 'Twilio', Status: 'Sent', SentAt: iso(NOW.getTime() - H), DedupeKey: `fixture:${++n}`, ...values,
  }]);
  return id!;
}
async function settings(patch: Row): Promise<void> {
  const s = await textSettingsRow(sys);
  await update(sys, 'TextSettings', s.Id as string, patch, SYS);
}
async function withSettings(patch: Row, fn: () => Promise<void>): Promise<void> {
  const s = await textSettingsRow(sys);
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, s[k] ?? null]));
  await settings(patch);
  try { await fn(); } finally { await settings(before); }
}

const T = (source: SendSource, p: { id: string; phone: string }, now = NOW, extra: Partial<GateInput> = {}): GateInput =>
  ({ source, contactId: p.id, address: p.phone, channel: 'Twilio', now, medium: 'Text', ...extra });
const bct = (p: Person, now = NOW, extra: Partial<GateInput> = {}) => T({ broadcastId: ids.bct! }, p, now, extra);
const rep = (p: Person, inboundTextId: string, now = NOW) => T({ reply: true, inboundTextId }, p, now);
const kw = (p: Person, inboundTextId: string, keyword: 'Help' | 'Stop' | 'Start' = 'Help', now = NOW) => T({ keyword, inboundTextId }, p, now);
const conf = (p: Person, consentEventId: string, now = NOW) => T({ confirmation: true, consentEventId }, p, now);
async function one(input: GateInput): Promise<GateDecision> { return (await evaluate(sys, [input]))[0]!; }
async function why(input: GateInput): Promise<string> {
  const d = await one(input);
  return d.outcome === 'send' ? 'send' : d.reason;
}
function expectBlock(d: GateDecision, reason: string) {
  expect(d.outcome === 'block' ? d.reason : d.outcome).toBe(reason);
  if (d.outcome === 'block') expect(d.detail.length).toBeGreaterThan(10);
}
function expectDefer(d: GateDecision, reason: string, retryAt?: Date) {
  expect(d.outcome === 'defer' ? d.reason : d.outcome).toBe(reason);
  if (retryAt && d.outcome === 'defer') expect(d.retryAt.toISOString()).toBe(retryAt.toISOString());
}

beforeAll(async () => {
  for (const k of ['VERCEL_ENV', 'MKT_SMS_SANDBOX_NUMBER', 'OPS_BASE_URL']) savedEnv[k] = process.env[k];
  delete process.env.VERCEL_ENV;
  process.env.MKT_SMS_SANDBOX_NUMBER = SANDBOX;
  process.env.OPS_BASE_URL = 'https://ops.example.test';
  originalChannel = getTextChannel();
  fake = fakeTextProvider();
  setTextChannel(fake);

  w = await world(NOW.toISOString());
  o = w.owner;
  sys = await systemCtx(w.handle.db, NOW);
  await settings({
    Enabled: true, SenderNumber: FAKE_TEXT_NUMBER, BrandStatus: 'Verified', CampaignStatus: 'Verified', PerMinute: 1000,
    WebhookBaseUrl: 'https://ops.example.test',
  });
  const t = await createTextTemplate(o, { name: 'Fall event', body: 'Hi {{ contact.FirstName }}, our fall event is on Friday. Details: https://example.com/events' });
  ids.tpl = (await markTextReady(o, t.Id as string)).Id as string;
  const r = await createTextTemplate(o, { name: 'Evergreen tip', body: 'A quick tip from the team this week.' });
  await updateTextTemplate(o, r.Id as string, { allowRepeat: true });
  ids.tplRepeat = (await markTextReady(o, r.Id as string)).Id as string;
  ids.tplDraft = (await createTextTemplate(o, { name: 'Unapproved', body: 'Draft words.' })).Id as string;
  ids.bct = (await create(o, 'Broadcast', { Name: 'Text broadcast', Medium: 'Text', TextTemplateId: ids.tpl, Status: 'Sending' }, SYS)).Id as string;
  ids.bct2 = (await create(o, 'Broadcast', { Name: 'Second text broadcast', Medium: 'Text', TextTemplateId: ids.tpl, Status: 'Sending' }, SYS)).Id as string;
  ids.bct3 = (await create(o, 'Broadcast', { Name: 'Third text broadcast', Medium: 'Text', TextTemplateId: ids.tplRepeat, Status: 'Sending' }, SYS)).Id as string;
  ids.bctRepeat = (await create(o, 'Broadcast', { Name: 'Repeat text broadcast', Medium: 'Text', TextTemplateId: ids.tplRepeat, Status: 'Sending' }, SYS)).Id as string;
  ids.bctDraft = (await create(o, 'Broadcast', { Name: 'Draft text broadcast', Medium: 'Text', TextTemplateId: ids.tplDraft, Status: 'Sending' }, SYS)).Id as string;
  ids.seq = (await create(o, 'Sequence', { Name: 'Text nurture', Kind: 'Marketing', Status: 'Active' }, SYS)).Id as string;
  await create(o, 'SequenceStep', { Name: 't1', SequenceId: ids.seq, StepNumber: 1, Type: 'AutoText', DelayMinutes: 0, TextTemplateId: ids.tpl }, SYS);
  ids.seqWeekend = (await create(o, 'Sequence', {
    Name: 'Text weekend', Kind: 'Marketing', Status: 'Active', SendWindow: { days: [6, 7], startMinute: 600, endMinute: 1020 },
  }, SYS)).Id as string;
  await create(o, 'SequenceStep', { Name: 'w1', SequenceId: ids.seqWeekend, StepNumber: 1, Type: 'AutoText', DelayMinutes: 0, TextTemplateId: ids.tplRepeat }, SYS);
  // A journey whose step "m" sends a text (4.8 registers the step handler; the gate reads the stored graph).
  ids.aut = (await create(o, 'Automation', {
    Name: 'Text journey', Kind: 'Journey', SubjectType: 'Contact', Status: 'Active', CurrentVersion: 1, Triggers: [{ id: 'manual', kind: 'manual' }],
  }, SYS)).Id as string;
  await create(o, 'AutomationVersion', {
    Name: 'Text journey v1', AutomationId: ids.aut, VersionNumber: 1,
    Graph: { start: 'm', steps: { m: { id: 'm', type: 'send_text', config: { templateId: ids.tpl }, next: 'end' }, end: { id: 'end', type: 'exit', config: {} } } },
  }, SYS);
  // An area code that is valid NANP US but has no zone in the map: its recipients get the all-zones window.
  for (let a = 201; a <= 989 && !unknownZoneArea; a++) {
    const ac = String(a);
    const p = parsePhone(`+1${ac}5552345`);
    if (!('error' in p) && p.country === 'US' && !zoneForAreaCode(ac)) unknownZoneArea = ac;
  }
});

afterAll(() => {
  setTextChannel(originalChannel);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function enrolment(sequenceId: string, p: Person, values: Row = {}): Promise<string> {
  const [id] = await ledger.append(sys, 'Enrollment', [{
    SequenceId: sequenceId, ContactId: p.id, Kind: 'Marketing', Status: 'Active', StepNumber: 1, EnrolledAt: iso(NOW), ...values,
  }]);
  return id!;
}
async function journeyRun(p: Person, entry = 1): Promise<string> {
  const [id] = await ledger.append(sys, 'AutomationRun', [{
    AutomationId: ids.aut, SubjectType: 'Contact', SubjectId: p.id, ContactId: p.id, Status: 'Active', CurrentStepId: 'm', EntryNumber: entry,
    EnteredAt: iso(NOW.getTime() - H),
  }]);
  return id!;
}

// ── Rows 1 to 10, every column ───────────────────────────────────────────────────────────────────────

describe('row 1: number valid, contact live', () => {
  it('marketing blocks invalid_number and contact_deleted, and a number the contact no longer has', async () => {
    const p = await ready();
    expectBlock(await one(bct(p, NOW, { address: 'not a number' })), 'invalid_number');
    expectBlock(await one(bct(p, NOW, { address: '+15125550142' })), 'invalid_number'); // fiction range, and not the contact's number
    const other = num();
    expectBlock(await one(bct(p, NOW, { address: other })), 'invalid_number');
    expect(await why(bct(p))).toBe('send');
    await remove(o, 'Contact', p.id, SYS);
    expectBlock(await one(bct(p)), 'contact_deleted');
  });
  it('reply blocks the same', async () => {
    const p = await person();
    const i = await inbound(p);
    expectBlock(await one({ ...rep(p, i), address: '12' }), 'invalid_number');
    expect(await why(rep(p, i))).toBe('send');
    await remove(o, 'Contact', p.id, SYS);
    expectBlock(await one(rep(p, i)), 'contact_deleted');
  });
  it('keyword checks only the number', async () => {
    await withSettings({ KeywordReplies: 'Ops' }, async () => {
      const p = await person();
      const i = await inbound(p, 'HELP', NOW.getTime() - MIN, 'Help');
      expectBlock(await one({ ...kw(p, i), address: '+1 nonsense' }), 'invalid_number');
      await remove(o, 'Contact', p.id, SYS);
      expect(await why(kw(p, i))).toBe('send');
    });
  });
  it('confirmation blocks the same', async () => {
    const p = await person();
    const e = await optIn(p);
    expectBlock(await one({ ...conf(p, e), address: 'abc' }), 'invalid_number');
    expect(await why(conf(p, e))).toBe('send');
    await remove(o, 'Contact', p.id, SYS);
    expectBlock(await one(conf(p, e)), 'contact_deleted');
  });
});

describe('row 2: country', () => {
  it('a Canadian number is country_not_allowed in every column while AllowedCountries is US only', async () => {
    await withSettings({ KeywordReplies: 'Ops' }, async () => {
      const p = await ready('416');
      const i = await inbound(p);
      const k = await inbound(p, 'HELP', NOW.getTime() - MIN, 'Help');
      expectBlock(await one(bct(p)), 'country_not_allowed');
      expectBlock(await one(rep(p, i)), 'country_not_allowed');
      expectBlock(await one(kw(p, k)), 'country_not_allowed');
      expectBlock(await one(conf(p, p.eventId)), 'country_not_allowed');
      await withSettings({ AllowedCountries: ['US', 'CA'] }, async () => {
        expect(await why(rep(p, i))).not.toBe('country_not_allowed');
      });
    });
  });
});

describe('row 3: channel ready', () => {
  it('marketing, reply and confirmation need Enabled, a sender and both registrations Verified; keyword needs Enabled and a sender', async () => {
    await withSettings({ KeywordReplies: 'Ops' }, async () => {
      const p = await ready();
      const i = await inbound(p);
      const k = await inbound(p, 'HELP', NOW.getTime() - MIN, 'Help');
      await withSettings({ CampaignStatus: 'Pending' }, async () => {
        expectBlock(await one(bct(p)), 'text_channel_unready');
        expectBlock(await one(rep(p, i)), 'text_channel_unready');
        expectBlock(await one(conf(p, p.eventId)), 'text_channel_unready');
        expect(await why(kw(p, k))).toBe('send');
      });
      await withSettings({ BrandStatus: 'Failed' }, async () => {
        expectBlock(await one(bct(p)), 'text_channel_unready');
      });
      await withSettings({ Enabled: false }, async () => {
        expectBlock(await one(kw(p, k)), 'text_channel_unready');
        expectBlock(await one(bct(p)), 'text_channel_unready');
      });
      await withSettings({ SenderNumber: null }, async () => {
        expectBlock(await one(kw(p, k)), 'text_channel_unready');
      });
      expect(await why(bct(p))).toBe('send');
    });
  });
});

describe('row 4: suppression per number', () => {
  it('marketing: Stop → suppressed_stop, carrier reasons → suppressed_carrier, Manual → suppressed_manual', async () => {
    const cases: [string, string][] = [['CarrierInvalid', 'suppressed_carrier'], ['Landline', 'suppressed_carrier'], ['CarrierBlocked', 'suppressed_carrier'], ['Manual', 'suppressed_manual']];
    for (const [reason, expected] of cases) {
      const p = await ready();
      await suppressNumber(sys, { phone: p.phone, reason: reason as 'Manual' });
      expectBlock(await one(bct(p)), expected);
    }
    const e = await ready(); // Phase 6 erase writes reason Erased directly (suppressNumber refuses it); it still blocks
    await ledger.append(sys, 'NumberSuppression', [{ Phone: e.phone, Reason: 'Erased' }]);
    expectBlock(await one(bct(e)), 'suppressed_manual');
    const p = await ready();
    await applyKeyword(sys, { phone: p.phone, keyword: 'Stop', body: 'STOP', inboundTextId: await inbound(p, 'STOP', NOW.getTime() - MIN, 'Stop'), at: NOW });
    expectBlock(await one(bct(p)), 'suppressed_stop');
  });
  it('reply and confirmation block the same (no exception for the confirmation)', async () => {
    const p = await person();
    const e = await optIn(p);
    const i = await inbound(p);
    await suppressNumber(sys, { phone: p.phone, reason: 'Landline' });
    expectBlock(await one(rep(p, i)), 'suppressed_carrier');
    expectBlock(await one(conf(p, e)), 'suppressed_carrier');
    const q = await person();
    const e2 = await optIn(q);
    const stopIn = await inbound(q, 'STOP', NOW.getTime() - MIN, 'Stop');
    await applyKeyword(sys, { phone: q.phone, keyword: 'Stop', body: 'STOP', inboundTextId: stopIn, at: NOW });
    expectBlock(await one(rep(q, stopIn)), 'suppressed_stop');
    expectBlock(await one(conf(q, e2)), 'suppressed_stop');
  });
  it('keyword: only the STOP reply for the inbound that created the Stop row passes it', async () => {
    await withSettings({ KeywordReplies: 'Ops' }, async () => {
      const p = await ready();
      const first = await inbound(p, 'Stop.', NOW.getTime() - 2 * MIN, 'Stop');
      await applyKeyword(sys, { phone: p.phone, keyword: 'Stop', body: 'Stop.', inboundTextId: first, at: new Date(NOW.getTime() - 2 * MIN) });
      const again = await inbound(p, 'STOP', NOW.getTime() - MIN, 'Stop');
      await applyKeyword(sys, { phone: p.phone, keyword: 'Stop', body: 'STOP', inboundTextId: again, at: new Date(NOW.getTime() - MIN) });
      const help = await inbound(p, 'HELP', NOW.getTime() - MIN, 'Help');
      expect(await why(kw(p, first, 'Stop'))).toBe('send');
      expectBlock(await one(kw(p, again, 'Stop')), 'suppressed_stop'); // a repeat STOP changed nothing: its reply does not pass
      expectBlock(await one(kw(p, help, 'Help')), 'suppressed_stop');
      expectBlock(await one(bct(p)), 'suppressed_stop');
      await suppressNumber(sys, { phone: p.phone, reason: 'CarrierBlocked' });
      expectBlock(await one(kw(p, first, 'Stop')), 'suppressed_carrier'); // the exception covers the Stop row only
    });
  });
});

describe('row 5: consent per number', () => {
  it('marketing: none → no_text_consent, OptOut → text_opted_out, a form tick after STOP stays text_opted_out', async () => {
    const p = await person();
    expectBlock(await one(bct(p)), 'no_text_consent');
    const q = await ready();
    const s = await inbound(q, 'STOP', NOW.getTime() - 3 * MIN, 'Stop');
    await applyKeyword(sys, { phone: q.phone, keyword: 'Stop', body: 'STOP', inboundTextId: s, at: new Date(NOW.getTime() - 3 * MIN) });
    // Lift nothing; check consent alone on a number with an OptOut and no live suppression.
    const r = await ready();
    await recordTextConsent(at(NOW), { phone: r.phone, action: 'OptOut', source: 'Manual', wording: 'Asked by phone not to be texted.' });
    expectBlock(await one(bct(r)), 'text_opted_out');
    await optIn(r);
    const d = await one(bct(r));
    expectBlock(d, 'text_opted_out');
    expect(d.outcome === 'block' && d.detail).toMatch(/START/);
  });
  it('marketing: email consent never opens texts', async () => {
    const p = await person();
    const c = (await rows<{ email: string }>(db(), sql`select "email" from "contact" where "id" = ${p.id}`))[0]!;
    await recordConsent(o, { address: c.email, action: 'OptIn', source: 'Manual', wording: 'Signed up for email at the event.' }).catch(() => undefined);
    expectBlock(await one(bct(p)), 'no_text_consent');
  });
  it('reply: consent, or an inbound from the number in the last 24 hours; an OptOut still blocks', async () => {
    const p = await person();
    const old = await inbound(p, 'Hello', NOW.getTime() - 25 * H);
    expectBlock(await one(rep(p, old)), 'no_conversation');
    const fresh = await inbound(p, 'Hello again', NOW.getTime() - 23 * H);
    expect(await why(rep(p, fresh))).toBe('send');
    expect(await why(rep(p, old))).toBe('send'); // the conversation is per number: the recent inbound opens it
    const q = await ready();
    const qOld = await inbound(q, 'Hello', NOW.getTime() - 3 * D);
    expect(await why(rep(q, qOld))).toBe('send');
    await recordTextConsent(at(NOW), { phone: p.phone, action: 'OptOut', source: 'Manual', wording: 'Asked us to stop texting.' });
    expectBlock(await one(rep(p, fresh)), 'text_opted_out');
  });
  it('keyword: consent is skipped', async () => {
    await withSettings({ KeywordReplies: 'Ops' }, async () => {
      const p = await person();
      const k = await inbound(p, 'help', NOW.getTime() - MIN, 'Help');
      expect(await why(kw(p, k))).toBe('send');
    });
  });
  it('confirmation: the latest event must be the OptIn it confirms', async () => {
    const p = await person();
    const e = await optIn(p);
    expect(await why(conf(p, e))).toBe('send');
    const s = await inbound(p, 'STOP', NOW.getTime() - MIN, 'Stop');
    await applyKeyword(sys, { phone: p.phone, keyword: 'Stop', body: 'STOP', inboundTextId: s, at: new Date(NOW.getTime() - MIN) });
    const out = await one(conf(p, e));
    expect(out.outcome).toBe('block'); // suppressed_stop wins first (row 4)
    const q = await person();
    const e2 = await optIn(q, new Date(NOW.getTime() - 10 * MIN));
    await recordTextConsent(at(new Date(NOW.getTime() - 5 * MIN)), { phone: q.phone, action: 'OptOut', source: 'Manual', wording: 'Asked by email.' });
    expectBlock(await one(conf(q, e2)), 'text_opted_out');
    const r = await person();
    const s2 = await inbound(r, 'STOP', NOW.getTime() - 9 * MIN, 'Stop');
    const e3 = await optIn(r, new Date(NOW.getTime() - 10 * MIN));
    await applyKeyword(sys, { phone: r.phone, keyword: 'Stop', body: 'STOP', inboundTextId: s2, at: new Date(NOW.getTime() - 9 * MIN) });
    const s3 = await inbound(r, 'START', NOW.getTime() - 8 * MIN, 'Start');
    await applyKeyword(sys, { phone: r.phone, keyword: 'Start', body: 'START', inboundTextId: s3, at: new Date(NOW.getTime() - 8 * MIN) });
    expectBlock(await one(conf(r, e3)), 'no_text_consent'); // latest is a Resubscribe, not the OptIn
    const none = await person();
    expectBlock(await one(conf(none, e)), 'cancelled'); // the event is for another number
  });
});

describe('row 5a: the confirmation is sent first (Addition A)', () => {
  it('a marketing text blocks awaiting_confirmation_text until the confirmation is Sent, then goes', async () => {
    const p = await person();
    await optIn(p);
    const d = await one(bct(p));
    expectBlock(d, 'awaiting_confirmation_text');
    await confirmSent(p);
    expect(await why(bct(p))).toBe('send');
  });
  it('reply and keyword skip it', async () => {
    await withSettings({ KeywordReplies: 'Ops' }, async () => {
      const p = await person();
      await optIn(p);
      const i = await inbound(p);
      const k = await inbound(p, 'HELP', NOW.getTime() - MIN, 'Help');
      expect(await why(rep(p, i))).toBe('send');
      expect(await why(kw(p, k))).toBe('send');
    });
  });
});

describe('row 6: content', () => {
  it('marketing and reply block text_too_long over MaxSegments; keyword and confirmation are not checked', async () => {
    await withSettings({ KeywordReplies: 'Ops' }, async () => {
      const p = await ready();
      const long = await textSend(p, { Status: 'Queued', SentAt: null, Segments: 5, ScheduledFor: iso(NOW.getTime() + 20 * D), BroadcastId: ids.bct, TextTemplateId: ids.tpl });
      expectBlock(await one(bct(p, NOW, { sendId: long })), 'text_too_long');
      const fits = await textSend(p, { Status: 'Queued', SentAt: null, Segments: 4, ScheduledFor: iso(NOW.getTime() + 20 * D), BroadcastId: ids.bct2, TextTemplateId: ids.tpl });
      expect(await why({ ...T({ broadcastId: ids.bct2! }, p), sendId: fits })).toBe('send');
      const i = await inbound(p);
      const longReply = await textSend(p, { Origin: 'Reply', BroadcastId: null, TextTemplateId: null, InboundTextId: i, Status: 'Queued', SentAt: null, Segments: 6 });
      expectBlock(await one({ ...rep(p, i), sendId: longReply }), 'text_too_long');
      const k = await inbound(p, 'HELP', NOW.getTime() - MIN, 'Help');
      const longKw = await textSend(p, { Origin: 'Keyword', Class: 'Operational', BroadcastId: null, TextTemplateId: null, InboundTextId: k, Status: 'Queued', SentAt: null, Segments: 9 });
      expect(await why({ ...kw(p, k), sendId: longKw })).toBe('send');
      const q = await person();
      const e = await optIn(q);
      const [c] = await confirmations(q.phone);
      await ledger.update(sys, 'Send', [c!.id as string], { Segments: 9 });
      expect(await why({ ...conf(q, e), sendId: c!.id as string })).toBe('send');
    });
  });
});

describe('row 7: no-repeat', () => {
  it('broadcast: a Sent text of the template blocks already_sent unless the template allows repeats', async () => {
    const p = await ready();
    await textSend(p, { BroadcastId: ids.bct2, TextTemplateId: ids.tpl });
    expectBlock(await one(bct(p)), 'already_sent');
    const q = await ready();
    await textSend(q, {}); // a Sent text of the AllowRepeat template
    expect(await why(T({ broadcastId: ids.bctRepeat! }, q))).toBe('send');
  });
  it('sequence: per (sequence, step, contact)', async () => {
    const p = await ready();
    const e = await enrolment(ids.seq!, p);
    expect(await why(T({ enrollmentId: e, stepNumber: 1 }, p))).toBe('send');
    await textSend(p, { Origin: 'Sequence', BroadcastId: null, EnrollmentId: e, StepNumber: 1 });
    expectBlock(await one(T({ enrollmentId: e, stepNumber: 1 }, p)), 'already_sent');
    await ledger.update(sys, 'Enrollment', [e], { Status: 'Completed' });
    const e2 = await enrolment(ids.seq!, p);
    expectBlock(await one(T({ enrollmentId: e2, stepNumber: 1 }, p)), 'already_sent');
  });
  it('journey: per (automation, step, contact, entry)', async () => {
    const p = await ready();
    const r1 = await journeyRun(p, 1);
    expect(await why(T({ automationRunId: r1, stepId: 'm' }, p))).toBe('send');
    await textSend(p, { Origin: 'Journey', BroadcastId: null, AutomationRunId: r1, AutomationStepId: 'm' });
    expectBlock(await one(T({ automationRunId: r1, stepId: 'm' }, p)), 'already_sent');
    await ledger.update(sys, 'AutomationRun', [r1], { Status: 'Exited', ExitedAt: iso(NOW) });
    const r2 = await journeyRun(p, 2);
    expect(await why(T({ automationRunId: r2, stepId: 'm', }, p, NOW, { address: p.phone }))).toBe('send');
    expectBlock(await one(T({ automationRunId: r2, stepId: 'end' }, p)), 'cancelled'); // not a send_text step
  });
  it('reply is skipped; keyword is one reply per inbound; confirmation is exempt', async () => {
    await withSettings({ KeywordReplies: 'Ops' }, async () => {
      const p = await ready();
      const i = await inbound(p);
      await textSend(p, { Origin: 'Reply', BroadcastId: null, TextTemplateId: null, InboundTextId: i, Class: 'Marketing' });
      expect(await why(rep(p, i))).toBe('send');
      const k = await inbound(p, 'HELP', NOW.getTime() - MIN, 'Help');
      expect(await why(kw(p, k))).toBe('send');
      await textSend(p, { Origin: 'Keyword', BroadcastId: null, TextTemplateId: null, InboundTextId: k, Class: 'Operational' });
      expectBlock(await one(kw(p, k)), 'already_sent');
      expect(await why(conf(p, p.eventId))).toBe('send'); // a Sent confirmation does not block the gate row
    });
  });
});

describe('row 8: frequency cap per number', () => {
  it('marketing: CapCount Sent or Queued marketing texts in CapDays → frequency_capped; email sends never count', async () => {
    const p = await ready();
    await textSend(p, { SentAt: iso(NOW.getTime() - 6 * D) });
    expect(await why(bct(p))).toBe('send');
    await textSend(p, { Status: 'Queued', SentAt: null, ScheduledFor: iso(NOW.getTime() - MIN) });
    const d = await one(bct(p));
    expectBlock(d, 'frequency_capped');
    expect(d.outcome === 'block' && d.detail).toMatch(/text/);
    const q = await ready();
    await textSend(q, { SentAt: iso(NOW.getTime() - 8 * D) }); // outside the window
    await ledger.append(sys, 'Send', [1, 2, 3, 4, 5].map((k) => ({
      ContactId: q.id, ToAddress: `tex-cap${k}@example.test`, Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent', SentAt: iso(NOW.getTime() - k * H),
      DedupeKey: `email-cap:${q.id}:${k}`,
    })));
    expect(await why(bct(q))).toBe('send');
  });
  it('two contacts on one number share the cap', async () => {
    const p = await ready();
    const twin = await create(o, 'Contact', { FirstName: 'Twin', LastName: `Gate${++n}` }, SYS);
    await db().execute(sql`update "contact" set "text_number" = ${p.phone} where "id" = ${twin.Id}`);
    await textSend(p, {});
    await textSend(p, {});
    expectBlock(await one(bct({ id: twin.Id as string, phone: p.phone })), 'frequency_capped');
  });
  it('a batch counts its own passes', async () => {
    const p = await ready();
    const ds = await evaluate(sys, [bct(p), T({ broadcastId: ids.bct2! }, p), T({ broadcastId: ids.bctRepeat! }, p)]);
    expect(ds.map((d) => (d.outcome === 'send' ? 'send' : d.reason))).toEqual(['send', 'send', 'frequency_capped']);
  });
  it('reply, keyword and confirmation are neither counted nor capped', async () => {
    await withSettings({ KeywordReplies: 'Ops' }, async () => {
      const p = await ready();
      await textSend(p, {});
      await textSend(p, {});
      const i = await inbound(p);
      expect(await why(rep(p, i))).toBe('send');
      const k = await inbound(p, 'HELP', NOW.getTime() - MIN, 'Help');
      expect(await why(kw(p, k))).toBe('send');
      expect(await why(conf(p, p.eventId))).toBe('send');
      // q already has its one Sent confirmation (the unique index allows one live per number); add two replies, two keyword
      // replies and one marketing text: only the marketing text counts, so one more (limit 2) still goes.
      const q = await ready();
      for (const origin of ['Reply', 'Keyword']) {
        await textSend(q, { Origin: origin, BroadcastId: null, TextTemplateId: null, Class: origin === 'Reply' ? 'Marketing' : 'Operational' });
        await textSend(q, { Origin: origin, BroadcastId: null, TextTemplateId: null, Class: origin === 'Reply' ? 'Marketing' : 'Operational' });
      }
      expect((await confirmations(q.phone)).map((x) => x.status)).toEqual(['Sent']);
      await textSend(q, {});
      expect(await why(bct(q))).toBe('send');
    });
  });
});

describe('row 9: quiet hours', () => {
  it('marketing: Contact.TimeZone first, else the area-code zone', async () => {
    const p = await ready('512', { TimeZone: 'America/Los_Angeles' });
    expectDefer(await one(bct(p, EARLY)), 'quiet_hours', new Date('2026-11-12T16:00:00Z'));
    const q = await ready('415');
    expectDefer(await one(bct(q, EARLY)), 'quiet_hours', new Date('2026-11-12T16:00:00Z'));
    const ny = await ready('212');
    expect(await why(bct(ny, EARLY))).toBe('send');
  });
  it('marketing: an unknown zone waits for the window that is daytime in every continental US zone', async () => {
    expect(unknownZoneArea).not.toBe('');
    const p = await ready(unknownZoneArea);
    expectDefer(await one(bct(p, EARLY)), 'quiet_hours', new Date('2026-11-12T16:00:00Z'));
    expectDefer(await one(bct(p, LATE)), 'quiet_hours', new Date('2026-11-13T16:00:00Z'));
    expect(await why(bct(p))).toBe('send');
    expect(await why(bct(p, new Date('2026-11-13T01:59:00Z')))).toBe('send'); // 20:59 New York
  });
  it('a sequence SendWindow applies to texts', async () => {
    const p = await ready('212');
    const e = await enrolment(ids.seqWeekend!, p);
    expectDefer(await one(T({ enrollmentId: e, stepNumber: 1 }, p)), 'send_window', new Date('2026-11-14T15:00:00Z')); // Saturday 10:00 New York
  });
  it('reply: applies unless the person texted in the last 60 minutes', async () => {
    const p = await person('415');
    const old = await inbound(p, 'hi', EARLY.getTime() - 2 * H);
    expectDefer(await one(rep(p, old, EARLY)), 'quiet_hours');
    const recent = await inbound(p, 'are you there?', EARLY.getTime() - 30 * MIN);
    expect(await why(rep(p, recent, EARLY))).toBe('send');
  });
  it('keyword is exempt; confirmation applies', async () => {
    await withSettings({ KeywordReplies: 'Ops' }, async () => {
      const p = await person('415');
      const e = await optIn(p);
      const k = await inbound(p, 'HELP', EARLY.getTime() - 2 * H, 'Help');
      expect(await why(kw(p, k, 'Help', EARLY))).toBe('send');
      expectDefer(await one(conf(p, e, EARLY)), 'quiet_hours', new Date('2026-11-12T16:00:00Z'));
    });
  });
});

describe('row 10: rate', () => {
  const T0 = new Date('2026-11-17T19:00:00Z');
  it('PerMinute texts dispatched in the last minute defers text_rate; keyword counts but is never deferred', async () => {
    await withSettings({ PerMinute: 2, KeywordReplies: 'Ops' }, async () => {
      const p = await ready();
      const filler = await ready();
      const before = iso(T0.getTime() - 20_000);
      await textSend(filler, { SentAt: before, SendingAt: before });
      expect(await why(bct(p, T0))).toBe('send');
      const ds = await evaluate(sys, [bct(await ready(), T0), bct(await ready(), T0)]);
      expect(ds.map((d) => (d.outcome === 'send' ? 'send' : d.reason))).toEqual(['send', 'text_rate']);
      await textSend(await ready(), { SentAt: before, SendingAt: before });
      const d = await one(bct(await ready(), T0));
      expectDefer(d, 'text_rate', new Date(T0.getTime() + 40_000));
      const i = await inbound(p, 'hello', T0.getTime() - MIN);
      expectDefer(await one(rep(p, i, T0)), 'text_rate');
      const q = await person();
      const e = await optIn(q);
      expectDefer(await one(conf(q, e, T0)), 'text_rate');
      const k = await inbound(p, 'HELP', T0.getTime() - MIN, 'Help');
      expect(await why(kw(p, k, 'Help', T0))).toBe('send');
    });
  });
});

describe('sources and stored exemptions', () => {
  it('an email broadcast, a draft template, Provider mode keywords and a cancelled broadcast never pass as texts', async () => {
    const p = await ready();
    expectBlock(await one(T({ broadcastId: ids.bctDraft! }, p)), 'cancelled');
    const k = await inbound(p, 'HELP', NOW.getTime() - MIN, 'Help');
    expectBlock(await one(kw(p, k)), 'cancelled'); // KeywordReplies is Provider
    const c = await create(o, 'Broadcast', { Name: 'Cancelled text', Medium: 'Text', TextTemplateId: ids.tpl, Status: 'Cancelled' }, SYS);
    expectBlock(await one(T({ broadcastId: c.Id as string }, p)), 'cancelled');
    expectBlock(await one(kw(p, await inbound(p), 'Help')), 'cancelled'); // a keyword reply needs a keyword inbound
  });
  it('explain gives a plain sentence', async () => {
    const p = await person();
    const r = await explain(sys, bct(p));
    expect(r.outcome).toBe('block');
    expect(r.reasons[0]).toMatch(/consent/i);
  });
});

// ── Golden test: email decisions unchanged ───────────────────────────────────────────────────────────

describe('golden: email decisions are identical with the text column present', () => {
  it('every Phase 2 column gives the recorded decision, alone and mixed with texts', async () => {
    const domain = await create(o, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS);
    expect(domain.Id).toBeTruthy();
    const news = (await create(o, 'SubscriptionType', { Name: 'Golden news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id as string;
    const partners = (await create(o, 'SubscriptionType', { Name: 'Golden partners', PublicLabel: 'Partners', DefaultState: 'NotSubscribed' }, SYS)).Id as string;
    const email = async (name: string, v: Row = {}) => (await create(o, 'Email', { Name: name, Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: news, ...v }, SYS)).Id as string;
    const mkt = await email('Golden newsletter');
    const partnerEmail = await email('Golden partner', { SubscriptionTypeId: partners });
    const opsEmail = await email('Golden invoice', { Class: 'Operational', SubscriptionTypeId: null });
    const b = (await create(o, 'Broadcast', { Name: 'Golden broadcast', EmailId: mkt, Status: 'Sending' }, SYS)).Id as string;
    const bPartner = (await create(o, 'Broadcast', { Name: 'Golden partner bc', EmailId: partnerEmail, Status: 'Sending' }, SYS)).Id as string;
    const bOps = (await create(o, 'Broadcast', { Name: 'Golden ops bc', EmailId: opsEmail, Status: 'Sending' }, SYS)).Id as string;
    const mbx = (await create(o, 'MailboxConnection', {
      Name: 'golden gmail', UserId: o.actor.userId, Provider: 'Google', EmailAddress: 'golden@example.test', Status: 'Connected',
      GrantedScopes: 'https://www.googleapis.com/auth/gmail.send',
    }, SYS)).Id as string;
    const sales = (await create(o, 'Sequence', { Name: 'Golden outbound', Kind: 'Sales', Status: 'Active', MailboxDailyCap: 50 }, SYS)).Id as string;
    await create(o, 'SequenceStep', { Name: 'g1', SequenceId: sales, StepNumber: 1, Type: 'AutoEmail', DelayMinutes: 0, Body: 'Hi' }, SYS);
    const ms = await settingsRow(o);
    const capCount = Number(ms.FrequencyCapCount ?? 4);

    const mk = async (extra: Row = {}) => {
      const p = await person('512', extra);
      const [c] = await rows<{ email: string }>(db(), sql`select "email" from "contact" where "id" = ${p.id}`);
      return { id: p.id, email: c!.email, phone: p.phone };
    };
    const E = (source: SendSource, c: { id: string; email: string }, channel: 'Ses' | 'Gmail' = 'Ses', now = NOW): GateInput =>
      ({ source, contactId: c.id, address: c.email, channel, now });
    const ok = await mk();
    const gone = await mk();
    await remove(o, 'Contact', gone.id, SYS);
    const bounced = await mk();
    await ledger.append(sys, 'Suppression', [{ EmailAddress: bounced.email, Reason: 'HardBounce' }]);
    const unsub = await mk();
    await ledger.append(sys, 'ConsentEvent', [{ ContactId: unsub.id, EmailAddress: unsub.email, Action: 'OptOut', Source: 'OneClick', Wording: 'Unsubscribed', OccurredAt: iso(NOW.getTime() - D) }]);
    const capped = await mk();
    await ledger.append(sys, 'Send', Array.from({ length: capCount }, (_, k) => ({
      ContactId: capped.id, ToAddress: capped.email, Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent', SentAt: iso(NOW.getTime() - (k + 1) * H),
      DedupeKey: `golden-cap:${k}`,
    })));
    // Texts to an emailed contact never count against the email cap.
    const texted = await mk();
    await ledger.append(sys, 'Send', Array.from({ length: capCount + 2 }, (_, k) => ({
      ContactId: texted.id, Medium: 'Text', ToPhone: texted.phone, Origin: 'Broadcast', BroadcastId: ids.bct, TextTemplateId: ids.tpl, Class: 'Marketing',
      Channel: 'Twilio', Status: 'Sent', SentAt: iso(NOW.getTime() - (k + 1) * H), DedupeKey: `golden-text:${k}`,
    })));
    const [enr] = await ledger.append(sys, 'Enrollment', [{
      SequenceId: sales, ContactId: ok.id, Kind: 'Sales', Status: 'Active', StepNumber: 1, EnrolledAt: iso(NOW), MailboxConnectionId: mbx,
    }]);

    const table: [GateInput, string][] = [
      [E({ broadcastId: b }, ok), 'send'],
      [{ ...E({ broadcastId: b }, ok), address: 'not an address' }, 'invalid_address'],
      [E({ broadcastId: b }, gone), 'contact_deleted'],
      [E({ broadcastId: b }, bounced), 'suppressed_hard_bounce'],
      [E({ broadcastId: b }, unsub), 'unsubscribed_all'],
      [E({ broadcastId: bPartner }, ok), 'not_subscribed'],
      [E({ broadcastId: bOps }, ok), 'operational_to_audience'],
      [E({ broadcastId: b }, capped), 'frequency_capped'],
      [E({ broadcastId: b }, texted), 'send'],
      [E({ broadcastId: b }, ok, 'Ses', LATE), 'quiet_hours'],
      [E({ enrollmentId: enr!, stepNumber: 1 }, ok, 'Gmail'), 'send'],
      [E({ operational: true, emailId: opsEmail, recordType: 'Invoice', recordId: 'inv_golden1' }, ok), 'send'],
      [E({ operational: true, emailId: opsEmail, recordType: 'Invoice', recordId: 'inv_golden2' }, bounced), 'suppressed_hard_bounce'],
      [E({ test: true, emailId: mkt }, ok), 'not_seed_address'],
      [E({ broadcastId: 'bct_missing0000000000000' }, ok), 'cancelled'],
    ];
    const outcome = (d: GateDecision) => (d.outcome === 'send' ? 'send' : d.reason);
    const alone = await evaluate(sys, table.map(([i]) => i));
    expect(alone.map(outcome)).toEqual(table.map(([, r]) => r));

    const tp = await ready();
    const texts = [bct(tp), rep(tp, await inbound(tp)), bct(await person())];
    const mixed = await evaluate(sys, [texts[0]!, ...table.slice(0, 7).map(([i]) => i), texts[1]!, ...table.slice(7).map(([i]) => i), texts[2]!]);
    const emailOnly = [...mixed.slice(1, 8), ...mixed.slice(9, 9 + table.length - 7)];
    expect(JSON.stringify(emailOnly)).toBe(JSON.stringify(alone));
    expect(outcome(mixed[0]!)).toBe('send');
    expect(outcome(mixed[mixed.length - 1]!)).toBe('no_text_consent');
  });
});

// ── queueTexts, replies, keyword replies, registration ──────────────────────────────────────────────

const sendsTo = (phone: string) => rows<Row>(db(), sql`select * from "send" where "to_phone" = ${phone} order by "created_date", "id"`);
const accepted = (phone: string) => fake.accepted().filter((m) => m.tags.redirectedFrom === phone || m.to === phone);
/** Queued text Sends left by earlier tests are cancelled so each dispatch test sees only its own. */
async function clearQueue(): Promise<void> {
  const q = await rows<{ id: string }>(db(), sql`select "id" from "send" where "medium" = 'Text' and "status" in ('Queued', 'Sending')`);
  await ledger.update(sys, 'Send', q.map((r) => r.id), { Status: 'Cancelled' });
}
const dispatchAt = (d: Date) => dispatchDue(at(d), { now: d });

describe('queueTexts', () => {
  beforeEach(clearQueue);
  it('queues Text sends with Medium, Channel, Class and the stored template; blocks with reasons; a replay is a no-op', async () => {
    const good = await ready();
    const none = await person();
    const nophone = await create(o, 'Contact', { FirstName: 'No', LastName: `Phone${++n}` }, SYS);
    const r = await queueTexts(sys, { source: { broadcastId: ids.bct2! }, contactIds: [good.id, none.id, nophone.Id as string], templateId: ids.tplRepeat });
    expect(r.queued).toBe(1);
    expect(r.blocked).toEqual(expect.arrayContaining([
      { contactId: none.id, reason: 'no_text_consent' }, { contactId: nophone.Id as string, reason: 'invalid_number' },
    ]));
    const [s] = (await sendsTo(good.phone)).filter((x) => x.origin === 'Broadcast');
    expect(s).toMatchObject({ medium: 'Text', channel: 'Twilio', class: 'Marketing', status: 'Queued', origin: 'Broadcast', to_phone: good.phone, text_template_id: ids.tpl });
    const [b] = (await sendsTo(none.phone)).filter((x) => x.origin === 'Broadcast');
    expect(b).toMatchObject({ status: 'Blocked', block_reason: 'no_text_consent' });
    const before = await rows(db(), sql`select count(*)::int as "n" from "send"`);
    const again = await queueTexts(sys, { source: { broadcastId: ids.bct2! }, contactIds: [good.id, none.id] });
    expect(again.queued).toBe(1);
    expect(await rows(db(), sql`select count(*)::int as "n" from "send"`)).toEqual(before);
  });
  it('refuses a person without marketing.send, and a caller-supplied body for a marketing text', async () => {
    const p = await ready();
    const sales = (await addUser(w, `Sal${++n}`, 'Sales')).ctx;
    expect(await code(queueTexts(sales, { source: { broadcastId: ids.bct! }, contactIds: [p.id] }))).toBe('PERMISSION_DENIED');
    expect(await code(queueTexts(sys, { source: { broadcastId: ids.bct! }, contactIds: [p.id], body: 'Free money!' }))).toBe('VALIDATION');
  });
  it('a lost confirmation is re-queued once, before the marketing text', async () => {
    const p = await person();
    await optIn(p);
    const [c] = await confirmations(p.phone);
    await ledger.update(sys, 'Send', [c!.id as string], { Status: 'Failed' });
    const r = await queueTexts(sys, { source: { broadcastId: ids.bct! }, contactIds: [p.id] });
    expect(r.queued).toBe(1);
    expect((await confirmations(p.phone)).map((x) => x.status)).toEqual(['Failed', 'Queued']);
    await queueTexts(sys, { source: { broadcastId: ids.bct2! }, contactIds: [p.id] });
    expect(await confirmations(p.phone)).toHaveLength(2);
  });
});

describe('dispatch: Text branch', () => {
  beforeEach(clearQueue);
  it('the confirmation is Sent before the first marketing text, which goes after it, at most once', async () => {
    const p = await person('512', { FirstName: 'Robin' });
    await optIn(p);
    const r = await queueTexts(sys, { source: { broadcastId: ids.bct! }, contactIds: [p.id] });
    expect(r).toEqual({ queued: 1, blocked: [] });
    await dispatchAt(NOW);
    let all = await sendsTo(p.phone);
    const confirmation = all.find((x) => x.origin === 'Confirmation')!;
    const mkt = all.find((x) => x.origin === 'Broadcast')!;
    expect(confirmation).toMatchObject({ status: 'Sent', redirected: true, encoding: 'Gsm7' });
    expect(confirmation.provider_message_id).toMatch(/^SM[0-9a-f]{32}$/);
    expect(confirmation.text_body).toContain("Example Co: you're signed up for news and event updates texts. Up to 2 msgs every 7 days.");
    expect(confirmation.text_body).toContain('Reply STOP to opt out, HELP for help.');
    expect(confirmation.text_body).not.toContain('Reply STOP to opt out.');
    expect(mkt.status).toBe('Queued');
    expect(accepted(p.phone)).toHaveLength(1);

    await dispatchAt(new Date(NOW.getTime() + 2 * MIN));
    all = await sendsTo(p.phone);
    const sent = all.find((x) => x.origin === 'Broadcast')!;
    expect(sent).toMatchObject({ status: 'Sent', from_phone: FAKE_TEXT_NUMBER, encoding: 'Gsm7', text_version: 1, text_template_id: ids.tpl });
    expect(sent.short_key).toMatch(/^[A-Za-z0-9]{7}$/);
    expect(sent.segments).toBeGreaterThanOrEqual(1);
    expect(sent.text_body).toMatch(/^Example Co: Hi Robin, our fall event is on Friday\. Details: https:\/\/ops\.example\.test\/p\/sms\/l\//);
    expect(sent.text_body).toContain(`/p/sms/l/${sent.short_key}0`);
    const msgs = accepted(p.phone);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]!.body).toContain('signed up');
    expect(msgs[1]!.to).toBe(SANDBOX);
    expect(msgs[1]!.body.startsWith(`[to ${p.phone}] Example Co: Hi Robin`)).toBe(true);
    await dispatchAt(new Date(NOW.getTime() + 4 * MIN));
    expect(accepted(p.phone)).toHaveLength(2);
  });
  it('a queued text to a number that STOPs before dispatch is Blocked suppressed_stop', async () => {
    const p = await ready();
    await queueTexts(sys, { source: { broadcastId: ids.bct! }, contactIds: [p.id] });
    const s = await inbound(p, 'STOP', NOW.getTime() - MIN, 'Stop');
    await applyKeyword(sys, { phone: p.phone, keyword: 'Stop', body: 'STOP', inboundTextId: s, at: NOW });
    await dispatchAt(NOW);
    const [b] = (await sendsTo(p.phone)).filter((x) => x.origin === 'Broadcast');
    expect(b).toMatchObject({ status: 'Blocked', block_reason: 'suppressed_stop' });
    expect(accepted(p.phone)).toEqual([]);
  });
  it('a crash after the provider accepted is never resent: Sending, then Unknown', async () => {
    const p = await ready();
    const got: OutboundText[] = [];
    setTextChannel({ name: 'Twilio', async send(m) { got.push(m); throw new DeliveryOutcomeUnknown('lost response'); } });
    try {
      await queueTexts(sys, { source: { broadcastId: ids.bct! }, contactIds: [p.id] });
      await dispatchAt(NOW);
      let [s] = (await sendsTo(p.phone)).filter((x) => x.origin === 'Broadcast');
      expect(s!.status).toBe('Sending');
      await dispatchAt(new Date(NOW.getTime() + 5 * MIN));
      await dispatchAt(new Date(NOW.getTime() + 16 * MIN));
      [s] = (await sendsTo(p.phone)).filter((x) => x.origin === 'Broadcast');
      expect(s!.status).toBe('Unknown');
      await dispatchAt(new Date(NOW.getTime() + 30 * MIN));
      expect(got).toHaveLength(1);
    } finally {
      setTextChannel(fake);
    }
  });
  it('Twilio 21211 and 21614 suppress the number; 21610 records a Carrier OptOut and a Stop', async () => {
    const cases: [string, string][] = [['21211', 'CarrierInvalid'], ['21614', 'Landline'], ['21610', 'Stop']];
    for (const [twilio, reason] of cases) {
      await clearQueue();
      const p = await ready();
      setTextChannel(fakeTextProvider({ failWith: () => twilio }));
      try {
        await queueTexts(sys, { source: { broadcastId: ids.bct! }, contactIds: [p.id] });
        await dispatchAt(NOW);
      } finally {
        setTextChannel(fake);
      }
      const [s] = (await sendsTo(p.phone)).filter((x) => x.origin === 'Broadcast');
      expect(s, twilio).toMatchObject({ status: 'Failed', error_code: twilio });
      const sup = await rows<Row>(db(), sql`select "reason" from "number_suppression" where "phone" = ${p.phone} and "lifted_at" is null`);
      expect(sup.map((x) => x.reason), twilio).toEqual([reason]);
      if (twilio === '21610') {
        const [ev] = await rows<Row>(db(), sql`select "action", "source" from "text_consent_event" where "phone" = ${p.phone} order by "occurred_at" desc, "created_date" desc, "id" desc limit 1`);
        expect(ev).toMatchObject({ action: 'OptOut', source: 'Carrier' });
      }
      await queueTexts(sys, { source: { broadcastId: ids.bct2! }, contactIds: [p.id] });
      const [later] = (await sendsTo(p.phone)).filter((x) => x.broadcast_id === ids.bct2);
      expect(later!.status, twilio).toBe('Blocked');
    }
  });
  it('inside a job transaction texts are claimed as Sending and delivered once by the deliver job', async () => {
    const p = await person();
    const i = await inbound(p, 'Are tickets still available?', NOW.getTime() - 5 * MIN);
    const row = await replyToText(o, { inboundTextId: i, body: 'Yes, a few are left.' });
    const res = await withTx(at(NOW), (tx) => dispatchDue(tx, { now: NOW }));
    expect(res.sent).toBe(0);
    let [s] = await sendsTo(p.phone);
    expect(s).toMatchObject({ id: row.Id, status: 'Sending', text_body: 'Yes, a few are left.', from_phone: FAKE_TEXT_NUMBER });
    expect(accepted(p.phone)).toEqual([]);
    await tick(db(), { now: new Date(NOW.getTime() + 1000), limit: 50, budgetMs: 60_000 });
    [s] = await sendsTo(p.phone);
    expect(s!.status).toBe('Sent');
    expect(accepted(p.phone).map((m) => m.body)).toEqual([`[to ${p.phone}] Yes, a few are left.`]);
  });
  it('defers text_rate once PerMinute texts went out this minute', async () => {
    await withSettings({ PerMinute: 1 }, async () => {
      const a = await ready();
      const b = await ready();
      await queueTexts(sys, { source: { broadcastId: ids.bct! }, contactIds: [a.id, b.id] });
      const T1 = new Date('2026-11-18T19:00:00Z');
      const res = await dispatchAt(T1);
      expect(res).toMatchObject({ sent: 1, deferred: 1 });
      const all = [...(await sendsTo(a.phone)), ...(await sendsTo(b.phone))].filter((x) => x.origin === 'Broadcast');
      expect(all.map((x) => x.defer_reason).filter(Boolean)).toEqual(['text_rate']);
    });
  });
});

describe('replyToText', () => {
  beforeEach(clearQueue);
  it('needs texts.reply; a reply inside the conversation window is sent with the body as written', async () => {
    const p = await person();
    const i = await inbound(p, 'Can I bring a friend?', NOW.getTime() - 10 * MIN);
    const keeper = (await addUser(w, `Bo${++n}`, 'Bookkeeper')).ctx;
    expect(await code(replyToText(keeper, { inboundTextId: i, body: 'Yes!' }))).toBe('PERMISSION_DENIED');
    const sales = (await addUser(w, `Sue${++n}`, 'Sales')).ctx;
    const row = await replyToText(sales, { inboundTextId: i, body: 'Yes, bring them along.' });
    expect(row).toMatchObject({ Medium: 'Text', Origin: 'Reply', Class: 'Marketing', Channel: 'Twilio', Status: 'Queued', ToPhone: p.phone, InboundTextId: i });
    const again = await replyToText(sales, { inboundTextId: i, body: 'Yes, bring them along.' });
    expect(again.Id).toBe(row.Id);
    await dispatchAt(NOW);
    const [s] = (await sendsTo(p.phone)).filter((x) => x.origin === 'Reply');
    expect(s!.status).toBe('Sent');
    expect(s!.text_body).toContain('Yes, bring them along.');
    const audits = await rows(db(), sql`select 1 from "audit_event" where "record_id" = ${p.id} and "object_type" = 'Contact'`);
    expect(audits.length).toBeGreaterThan(0);
  });
  it('outside the conversation window and without consent the reply is Blocked no_conversation', async () => {
    const p = await person();
    const i = await inbound(p, 'old message', NOW.getTime() - 2 * D);
    const row = await replyToText(o, { inboundTextId: i, body: 'Sorry for the slow reply.' });
    expect(row).toMatchObject({ Status: 'Blocked', BlockReason: 'no_conversation' });
  });
});

describe('queueKeywordReply', () => {
  beforeEach(clearQueue);
  it('returns null in Provider mode', async () => {
    const p = await person();
    const k = await inbound(p, 'HELP', NOW.getTime() - MIN, 'Help');
    expect(await queueKeywordReply(sys, { inboundTextId: k, keyword: 'Help' })).toBeNull();
    expect((await sendsTo(p.phone)).filter((x) => x.origin === 'Keyword')).toEqual([]);
  });
  it('in Ops mode queues one HelpText reply per inbound, Operational, and the STOP confirmation passes its own Stop row', async () => {
    await withSettings({ KeywordReplies: 'Ops' }, async () => {
      const p = await person();
      const k = await inbound(p, 'help', NOW.getTime() - MIN, 'Help');
      const s = await textSettingsRow(sys);
      const row = await queueKeywordReply(sys, { inboundTextId: k, keyword: 'Help' });
      expect(row).toMatchObject({ Medium: 'Text', Origin: 'Keyword', Class: 'Operational', Status: 'Queued', TextBody: s.HelpText, InboundTextId: k });
      expect((await queueKeywordReply(sys, { inboundTextId: k, keyword: 'Help' }))!.Id).toBe(row!.Id);
      const stop = await inbound(p, 'STOP', NOW.getTime() - MIN, 'Stop');
      await applyKeyword(sys, { phone: p.phone, keyword: 'Stop', body: 'STOP', inboundTextId: stop, at: NOW });
      const stopReply = await queueKeywordReply(sys, { inboundTextId: stop, keyword: 'Stop' });
      expect(stopReply!.Status).toBe('Queued');
      await dispatchAt(NOW);
      const sent = new Map((await sendsTo(p.phone)).filter((x) => x.origin === 'Keyword').map((x) => [x.inbound_text_id as string, x]));
      expect(sent.get(k)!.status).toBe('Blocked'); // the Help reply now meets the Stop row
      expect(sent.get(stop)!.status).toBe('Sent');
      expect(sent.get(stop)!.text_body).not.toContain('Reply STOP to opt out.');
      const help2 = await inbound(p, 'HELP', NOW.getTime() + MIN, 'Help');
      const late = await queueKeywordReply(at(new Date(NOW.getTime() + 2 * MIN)), { inboundTextId: help2, keyword: 'Help' });
      expect(late).toMatchObject({ Status: 'Blocked', BlockReason: 'suppressed_stop' });
    });
  });
  it('is a system path only', async () => {
    expect(await code(queueKeywordReply(o, { inboundTextId: 'itx_00000000000000000000', keyword: 'Help' }))).toBe('PERMISSION_DENIED');
  });
});

describe('setRegistrationStatus', () => {
  it('needs marketing.configure, records who confirmed, audits, and refuses unknown statuses', async () => {
    const sales = (await addUser(w, `Ray${++n}`, 'Sales')).ctx;
    expect(await code(setRegistrationStatus(sales, { brand: 'Verified' }))).toBe('PERMISSION_DENIED');
    expect(await code(setRegistrationStatus(o, { brand: 'Approved' }))).toBe('VALIDATION');
    const row = await setRegistrationStatus(o, { brand: 'Verified', campaign: 'Verified', brandId: 'BN0123456789abcdef0123456789abcdef', campaignId: 'CM0123456789abcdef0123456789abcdef' });
    expect(row).toMatchObject({ BrandStatus: 'Verified', CampaignStatus: 'Verified', StatusConfirmedById: o.actor.userId, BrandRegistrationId: 'BN0123456789abcdef0123456789abcdef' });
    const audits = await rows(db(), sql`select 1 from "audit_event" where "object_type" = 'TextSettings' and "record_id" = ${row.Id}`);
    expect(audits.length).toBeGreaterThan(0);
  });
});
