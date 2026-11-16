/** Package 4.3: text consent per number, number suppression, keyword effects, the opt-in confirmation (Addition A). */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { consentState, liveSuppressions, recordConsent, suppress } from '../src/marketing/consent';
import {
  applyKeyword, liftNumberSuppression, liveNumberSuppressions, queueConfirmation, recordTextConsent, suppressNumber, textConsentState,
} from '../src/marketing/sms-consent';
import type { Ctx } from '../src/platform/context';
import { systemCtx } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

let w: World;
let sys: Ctx;
let sales: Ctx;
let seq = 0;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const at = (iso: string, c: Ctx = sys): Ctx => ({ ...c, now: new Date(iso) });
const phone = () => `+1202555${String(1000 + ++seq).padStart(4, '0')}`;
const itx = () => `itx_${String(++seq).padStart(20, '0')}`;
const db = () => w.handle.db;
const FORM_WORDING = 'Yes, text me Example Co news and event updates. Up to 2 msgs every 7 days. Msg & data rates may apply. Reply STOP to opt out.';

async function contact(textNumber: string, email?: string): Promise<string> {
  const c = await create(w.owner, 'Contact', { LastName: `Texter${++seq}`, Email: email ?? `texter${seq}@example.com` });
  await db().execute(sql`update "contact" set "text_number" = ${textNumber} where "id" = ${c.Id}`);
  return c.Id as string;
}
const events = (p: string) =>
  rows<{ id: string; action: string; source: string; wording: string; evidence: string | null; confirmation_send_id: string | null; contact_id: string | null; inbound_text_id: string | null }>(db(),
    sql`select * from "text_consent_event" where "phone" = ${p} order by "occurred_at", "created_date"`);
const confirmations = (p: string) =>
  rows<{ id: string; status: string; medium: string; origin: string; class: string; channel: string; contact_id: string; to_phone: string }>(db(),
    sql`select * from "send" where "to_phone" = ${p} and "origin" = 'Confirmation' order by "created_date"`);
const suppressions = (p: string) =>
  rows<{ id: string; reason: string; lifted_at: unknown; source_event_id: string | null }>(db(), sql`select * from "number_suppression" where "phone" = ${p} order by "created_date"`);
const state = async (p: string) => (await textConsentState(sys, [p]))[p];
const formIn = (p: string, c: Ctx = sys, contactId?: string) =>
  recordTextConsent(c, { phone: p, contactId, action: 'OptIn', source: 'Form', wording: FORM_WORDING, evidence: 'fsb_000000000000000000001' });
const stop = (p: string, iso = '2026-11-12T16:00:00Z', body = 'STOP') => applyKeyword(at(iso), { phone: p, keyword: 'Stop', body, inboundTextId: itx(), at: new Date(iso) });
const start = (p: string, iso = '2026-11-12T17:00:00Z', body = 'START') => applyKeyword(at(iso), { phone: p, keyword: 'Start', body, inboundTextId: itx(), at: new Date(iso) });

beforeAll(async () => {
  w = await world();
  sys = await systemCtx(w.handle.db, new Date('2026-11-12T15:00:00Z'));
  sales = (await addUser(w, 'Sally', 'Sales')).ctx;
});

describe('Addition A: the opt-in confirmation', () => {
  it('a first Form OptIn queues one Confirmation Send and stores its id on the event', async () => {
    const p = phone();
    const cid = await contact(p);
    const r = await formIn(p);
    expect(r.recorded).toBe(true);
    const sends = await confirmations(p);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ status: 'Queued', medium: 'Text', origin: 'Confirmation', class: 'Operational', channel: 'Twilio', contact_id: cid, to_phone: p });
    expect(r.row!.ConfirmationSendId).toBe(sends[0]!.id);
    expect((await events(p))[0]!.confirmation_send_id).toBe(sends[0]!.id);
  });

  it('a first Manual OptIn queues one too', async () => {
    const p = phone();
    await contact(p);
    const r = await recordTextConsent(w.owner, { phone: p, action: 'OptIn', source: 'Manual', wording: 'Signed the paper sign-up sheet at the event.', evidence: 'Sheet 3, row 12, scanned to Drive' });
    expect(r.recorded).toBe(true);
    const sends = await confirmations(p);
    expect(sends).toHaveLength(1);
    expect(r.row!.ConfirmationSendId).toBe(sends[0]!.id);
  });

  it('a second tick queues none, while the first is Queued and once it is Sent', async () => {
    const p = phone();
    await contact(p);
    await formIn(p);
    const r2 = await formIn(p);
    expect(r2.recorded).toBe(true);
    expect(r2.row!.ConfirmationSendId ?? null).toBeNull();
    const [s] = await confirmations(p);
    await ledger.update(sys, 'Send', [s!.id], { Status: 'Sent', SentAt: '2026-11-12T15:01:00Z' });
    const r3 = await formIn(p);
    expect(r3.row!.ConfirmationSendId ?? null).toBeNull();
    expect(await confirmations(p)).toHaveLength(1);
  });

  it('a START after STOP queues none', async () => {
    const p = phone();
    await contact(p);
    await formIn(p);
    const [s] = await confirmations(p);
    await ledger.update(sys, 'Send', [s!.id], { Status: 'Sent', SentAt: '2026-11-12T15:01:00Z' });
    await stop(p);
    await start(p);
    expect(await confirmations(p)).toHaveLength(1);
    const ev = await events(p);
    expect(ev.map((e) => e.action)).toEqual(['OptIn', 'OptOut', 'Resubscribe']);
    expect(ev[2]!.confirmation_send_id).toBeNull();
  });

  it('a form tick after STOP queues none (state stays out)', async () => {
    const p = phone();
    await contact(p);
    await formIn(p);
    const [s] = await confirmations(p);
    await ledger.update(sys, 'Send', [s!.id], { Status: 'Blocked' });
    await stop(p);
    const r = await formIn(p, at('2026-11-12T18:00:00Z'));
    expect(r.row!.ConfirmationSendId ?? null).toBeNull();
    expect((await confirmations(p)).filter((x) => x.status === 'Queued')).toHaveLength(0);
  });

  it('queueConfirmation returns null when the number has a live one, and when no contact has the number', async () => {
    const p = phone();
    const cid = await contact(p);
    const id = await queueConfirmation(sys, { phone: p, contactId: cid });
    expect(id).toMatch(/^snd/);
    expect(await queueConfirmation(sys, { phone: p, contactId: cid })).toBeNull();
    const lone = phone();
    expect(await queueConfirmation(sys, { phone: lone })).toBeNull();
    const r = await formIn(lone);
    expect(r.recorded).toBe(true);
    expect(r.row!.ConfirmationSendId ?? null).toBeNull();
  });

  it('the unique index is the backstop: a racing insert returns null and leaves the transaction usable', async () => {
    const p = phone();
    const cid = await contact(p);
    await ledger.append(sys, 'Send', [{ ContactId: cid, Medium: 'Text', ToPhone: p, Origin: 'Confirmation', Class: 'Operational', Channel: 'Twilio', Status: 'Sending', DedupeKey: `race:${p}` }]);
    const r = await formIn(p);
    expect(r.recorded).toBe(true);
    expect(r.row!.ConfirmationSendId ?? null).toBeNull();
    expect(await confirmations(p)).toHaveLength(1);
  });
});

describe('recording consent', () => {
  it('Form OptIn opens consent; wording stored exactly; evidence capped at 500', async () => {
    const p = phone();
    await contact(p);
    const wording = `${FORM_WORDING}
  Terms: example.com/sms 📱`;
    await recordTextConsent(sys, { phone: p, action: 'OptIn', source: 'Form', wording, evidence: 'x'.repeat(900) });
    expect(await state(p)).toBe('in');
    const [e] = await events(p);
    expect(e!.wording).toBe(wording);
    expect(e!.evidence).toHaveLength(500);
    expect(e!.source).toBe('Form');
  });

  it('Keyword Resubscribe after an OptIn opens consent', async () => {
    const p = phone();
    await formIn(p);
    await stop(p);
    expect(await state(p)).toBe('out');
    const r = await start(p);
    expect(r.changed).toBe(true);
    expect(await state(p)).toBe('in');
  });

  it('Manual with evidence opens consent; Manual needs texts.recordConsent and evidence', async () => {
    const p = phone();
    const ok = await recordTextConsent(w.owner, { phone: p, action: 'OptIn', source: 'Manual', wording: 'Agreed on the sign-up card.', evidence: 'Card 44' });
    expect(ok.recorded).toBe(true);
    expect(ok.row!.ActorId).toBe(w.owner.actor.userId);
    expect(await state(p)).toBe('in');
    const q = phone();
    expect(await code(recordTextConsent(w.owner, { phone: q, action: 'OptIn', source: 'Manual', wording: 'Agreed.', evidence: '  ' }))).toBe('VALIDATION');
    expect(await code(recordTextConsent(w.owner, { phone: q, action: 'OptIn', source: 'Manual', wording: 'Agreed.' }))).toBe('VALIDATION');
    expect(await code(recordTextConsent(sales, { phone: q, action: 'OptIn', source: 'Manual', wording: 'Agreed.', evidence: 'Card 45' }))).toBe('PERMISSION_DENIED');
    expect(await events(q)).toHaveLength(0);
    expect(await state(q)).toBe('none');
  });

  it('START with no earlier OptIn records nothing', async () => {
    const p = phone();
    const r = await recordTextConsent(sys, { phone: p, action: 'Resubscribe', source: 'Keyword', wording: 'START', inboundTextId: itx() });
    expect(r.recorded).toBe(false);
    expect(r.note).toBeTruthy();
    expect(await events(p)).toHaveLength(0);
    const k = await start(p);
    expect(k.changed).toBe(false);
    expect(await events(p)).toHaveLength(0);
    expect(await state(p)).toBe('none');
  });

  it('a form tick after STOP is recorded and state stays out until START', async () => {
    const p = phone();
    await formIn(p);
    await stop(p);
    const r = await formIn(p, at('2026-11-12T18:00:00Z'));
    expect(r.recorded).toBe(true);
    expect(r.note).toMatch(/START/);
    expect(r.row!.Wording).toBe(FORM_WORDING);
    expect(await state(p)).toBe('out');
    await start(p, '2026-11-12T19:00:00Z');
    expect(await state(p)).toBe('in');
  });

  it('refuses sources that are not express written consent, malformed numbers and blank wording', async () => {
    const p = phone();
    const bad = (input: Parameters<typeof recordTextConsent>[1]) => code(recordTextConsent(sys, input));
    expect(await bad({ phone: p, action: 'OptIn', source: 'Keyword', wording: 'START' })).toBe('VALIDATION');
    expect(await bad({ phone: p, action: 'OptIn', source: 'Carrier', wording: 'x' })).toBe('VALIDATION');
    expect(await bad({ phone: p, action: 'Resubscribe', source: 'Form', wording: 'x' })).toBe('VALIDATION');
    expect(await bad({ phone: p, action: 'Resubscribe', source: 'Manual', wording: 'x', evidence: 'y' })).toBe('VALIDATION');
    expect(await bad({ phone: p, action: 'OptOut', source: 'Form', wording: 'x' })).toBe('VALIDATION');
    expect(await bad({ phone: p, action: 'OptIn', source: 'Form', wording: '   ' })).toBe('VALIDATION');
    for (const n of ['2025550123', '+0123456789', '+1 202 555 0123', '+1202', '(202) 555-0123', '+12025550123x9']) {
      expect(await bad({ phone: n, action: 'OptIn', source: 'Form', wording: FORM_WORDING }), n).toBe('VALIDATION');
    }
    expect(await code(textConsentState(sys, ['202-555-0123']))).toBe('VALIDATION');
    expect(await events(p)).toHaveLength(0);
  });

  it('only the system paths record Form, Keyword and Carrier sources', async () => {
    const p = phone();
    expect(await code(formIn(p, w.owner))).toBe('PERMISSION_DENIED');
    const mcp = await w.as('owner@example.test', 'MCP');
    expect(await code(formIn(p, mcp))).toBe('PERMISSION_DENIED');
    expect(await code(applyKeyword(w.owner, { phone: p, keyword: 'Stop', body: 'STOP', inboundTextId: itx(), at: w.owner.now }))).toBe('PERMISSION_DENIED');
    expect(await events(p)).toHaveLength(0);
  });

  it('OptOut by Carrier and Manual closes consent', async () => {
    const p = phone();
    await formIn(p);
    await recordTextConsent(at('2026-11-12T16:00:00Z'), { phone: p, action: 'OptOut', source: 'Carrier', wording: 'Twilio 21610: recipient unsubscribed' });
    expect(await state(p)).toBe('out');
    const q = phone();
    await formIn(q);
    await recordTextConsent(at('2026-11-12T16:00:00Z', w.owner), { phone: q, action: 'OptOut', source: 'Manual', wording: 'Asked us on the phone to stop texting.' });
    expect(await state(q)).toBe('out');
  });
});

describe('suppression and keywords', () => {
  it('STOP from an unknown number suppresses that number and records the body as wording', async () => {
    const p = phone();
    const id = itx();
    const body = 'Stop!! 🛑 '.padEnd(1600, '.');
    const r = await applyKeyword(at('2026-11-12T16:00:00Z'), { phone: p, keyword: 'Stop', body, inboundTextId: id, at: new Date('2026-11-12T16:00:00Z') });
    expect(r.changed).toBe(true);
    expect(await liveNumberSuppressions(sys, [p])).toEqual({ [p]: ['Stop'] });
    const ev = await events(p);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ action: 'OptOut', source: 'Keyword', wording: body, contact_id: null, inbound_text_id: id });
    const [s] = await suppressions(p);
    expect(s!.source_event_id).toBe(ev[0]!.id);
    expect(await state(p)).toBe('out');
    expect((await stop(p, '2026-11-12T16:05:00Z')).changed).toBe(false);
    expect(await suppressions(p)).toHaveLength(1);
  });

  it('STOP and its consent event are one transaction', async () => {
    const p = phone();
    const r = await code(applyKeyword(at('2026-11-12T16:00:00Z'), { phone: p, keyword: 'Stop', body: '', inboundTextId: itx(), at: new Date('2026-11-12T16:00:00Z') }));
    expect(r).toBe('VALIDATION');
    expect(await suppressions(p)).toHaveLength(0);
    expect(await events(p)).toHaveLength(0);
  });

  it('START lifts only Stop, not Manual or carrier rows', async () => {
    const p = phone();
    await formIn(p);
    await suppressNumber(sys, { phone: p, reason: 'Manual', note: 'Asked by email' });
    await suppressNumber(sys, { phone: p, reason: 'CarrierBlocked', errorCode: '30007' });
    await stop(p);
    expect((await liveNumberSuppressions(sys, [p]))[p]!.sort()).toEqual(['CarrierBlocked', 'Manual', 'Stop']);
    await start(p);
    expect((await liveNumberSuppressions(sys, [p]))[p]!.sort()).toEqual(['CarrierBlocked', 'Manual']);
  });

  it('HELP changes nothing', async () => {
    const p = phone();
    await formIn(p);
    const r = await applyKeyword(sys, { phone: p, keyword: 'Help', body: 'help', inboundTextId: itx(), at: sys.now });
    expect(r.changed).toBe(false);
    expect(await events(p)).toHaveLength(1);
    expect(await liveNumberSuppressions(sys, [p])).toEqual({});
  });

  it('lifting a Stop is refused; lifting others needs texts.liftSuppression and a note', async () => {
    const p = phone();
    await contact(p);
    await stop(p);
    expect(await code(liftNumberSuppression(w.owner, { phone: p, reason: 'Stop', note: 'They asked' }))).toBe('CONFLICT');
    expect(await liveNumberSuppressions(sys, [p])).toEqual({ [p]: ['Stop'] });
    await suppressNumber(w.owner, { phone: p, reason: 'Landline' });
    expect(await code(liftNumberSuppression(sales, { phone: p, reason: 'Landline', note: 'It is a mobile now' }))).toBe('PERMISSION_DENIED');
    expect(await code(liftNumberSuppression(w.owner, { phone: p, reason: 'Landline', note: ' ' }))).toBe('VALIDATION');
    expect(await code(liftNumberSuppression(w.owner, { phone: p, reason: 'Manual', note: 'x' }))).toBe('NOT_FOUND');
    const row = await liftNumberSuppression(w.owner, { phone: p, reason: 'Landline', note: 'Ported to a mobile' });
    expect(row.LiftedAt).toBeTruthy();
    expect(row.LiftedById).toBe(w.owner.actor.userId);
    expect(await liveNumberSuppressions(sys, [p])).toEqual({ [p]: ['Stop'] });
  });

  it('suppress is idempotent per (phone, reason)', async () => {
    const p = phone();
    const a = await suppressNumber(sys, { phone: p, reason: 'Manual', note: 'one' });
    const b = await suppressNumber(sys, { phone: p, reason: 'Manual', note: 'two' });
    expect(b.Id).toBe(a.Id);
    expect(await suppressions(p)).toHaveLength(1);
    await suppressNumber(sys, { phone: p, reason: 'Landline' });
    expect(await suppressions(p)).toHaveLength(2);
    await liftNumberSuppression(w.owner, { phone: p, reason: 'Manual', note: 'Cleared' });
    const c = await suppressNumber(sys, { phone: p, reason: 'Manual', note: 'again' });
    expect(c.Id).not.toBe(a.Id);
    expect(await code(suppressNumber(sys, { phone: '5550123', reason: 'Manual' }))).toBe('VALIDATION');
    expect(await code(suppressNumber(await w.as('owner@example.test'), { phone: p, reason: 'Manual' }))).toBe('OK');
  });

  it('suppressNumber needs texts.view', async () => {
    const { ctx } = await addUser(w, 'Connie', 'Contributor');
    expect(await code(suppressNumber(ctx, { phone: phone(), reason: 'Manual' }))).toBe('PERMISSION_DENIED');
  });
});

describe('per number, separate from email', () => {
  it('two contacts on one number share state and suppression', async () => {
    const p = phone();
    const a = await contact(p);
    const b = await contact(p);
    await formIn(p, sys, a);
    expect(await state(p)).toBe('in');
    await stop(p);
    expect(await state(p)).toBe('out');
    expect(await liveNumberSuppressions(sys, [p])).toEqual({ [p]: ['Stop'] });
    expect(a).not.toBe(b);
    const q = phone();
    expect(await textConsentState(sys, [p, q])).toEqual({ [p]: 'out', [q]: 'none' });
  });

  it('a contact whose number changes has no text consent on the new number', async () => {
    const p = phone();
    const cid = await contact(p);
    await formIn(p, sys, cid);
    const q = phone();
    await db().execute(sql`update "contact" set "text_number" = ${q} where "id" = ${cid}`);
    expect(await state(q)).toBe('none');
  });

  it('email consent never affects text state and the reverse', async () => {
    const p = phone();
    const email = `both${++seq}@example.com`;
    await contact(p, email);
    await recordConsent(w.owner, { address: email, action: 'OptIn', source: 'Manual', wording: 'Email opt-in' });
    expect(await state(p)).toBe('none');
    await formIn(p);
    await stop(p);
    expect((await consentState(w.owner, [email]))[email]!.all).toBe('in');
    expect(await liveSuppressions(w.owner, [email])).toEqual({});
    await recordConsent(w.owner, { address: email, action: 'OptOut', source: 'Manual', wording: 'Email opt-out' });
    await suppress(w.owner, { address: email, reason: 'Manual' });
    await start(p);
    expect(await state(p)).toBe('in');
    expect(await liveNumberSuppressions(sys, [p])).toEqual({});
  });
});
