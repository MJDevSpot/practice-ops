/**
 * Phase 8 acceptance check 2 (package X): an email sends from an allowed sender on a chosen verified second domain, and
 * an unverified or disabled domain cannot be used. Also the P8.2 follow-ups: a blank-domain email whose sender is not
 * allowed on the default domain is refused by the gate (the same reason as a disallowed sender on a named domain), and
 * the DMARC "clean for a month" test clamps month-end dates.
 */
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../../src/db/client';
import { fakeProvider, setEmailChannel } from '../../src/integrations/ses';
import { createBroadcast, scheduleBroadcast, snapshotBroadcast, updateBroadcast } from '../../src/marketing/broadcast';
import { dispatchDue } from '../../src/marketing/dispatch';
import { disableDomain, dmarcSteps, senderOptions, setEmailSender, updateSendingDomain } from '../../src/marketing/domains';
import { evaluate } from '../../src/marketing/gate';
import { addToList } from '../../src/marketing/lists';
import type { GateDecision } from '../../src/marketing/types';
import type { Ctx } from '../../src/platform/context';
import { create, get } from '../../src/platform/records';
import { code, contact, NOW, readyEmail, restoreEnv, sesTo, setEnv, setup, SYS, type Kit } from './kit';

let k: Kit;
let o: Ctx;
const fake = fakeProvider();
const dom = {} as Record<string, string>;
let n = 0;

const outcome = (x: GateDecision) => (x.outcome === 'send' ? 'send' : x.reason);
const detail = (x: GateDecision) => (x.outcome === 'block' ? x.detail : '');
async function domain(name: string, values: Row = {}): Promise<string> {
  return (await create(o, 'SendingDomain', { Name: name, Purpose: 'Sending', Status: 'Verified', ...values }, SYS)).Id as string;
}
/** A broadcast already Sending the email, for asking the gate directly. */
async function sendingBroadcast(emailId: string): Promise<string> {
  return (await create(o, 'Broadcast', { Name: `Sender gate ${(n += 1)}`, EmailId: emailId, Status: 'Sending' }, SYS)).Id as string;
}
async function ask(emailId: string): Promise<GateDecision> {
  const c = await contact(o);
  const [d] = await evaluate(o, [{ source: { broadcastId: await sendingBroadcast(emailId) }, contactId: c.id, address: c.email, channel: 'Ses', now: NOW }]);
  return d!;
}
/** A person schedules and confirms a broadcast of the email to a fresh contact; it is snapshotted and dispatched. */
async function broadcastTo(emailId: string): Promise<{ person: { id: string; email: string }; send: Row }> {
  const person = await contact(o);
  const l = await create(o, 'List', { Name: `Sender list ${(n += 1)}`, Kind: 'Static' }, SYS);
  await addToList(o, l.Id as string, [person.id]);
  const b = await createBroadcast(o, { name: `Sender broadcast ${n}`, emailId, listId: l.Id as string });
  await updateBroadcast(o, b.Id as string, { scheduledAt: NOW.toISOString() });
  await scheduleBroadcast(o, b.Id as string);
  await snapshotBroadcast(o, b.Id as string, NOW);
  await dispatchDue(o, { now: NOW });
  const [send] = await rows<Row>(o.db, sql`select * from "send" where "broadcast_id" = ${b.Id as string}`);
  return { person, send: send! };
}

beforeAll(async () => {
  k = await setup();
  o = k.ctx;
  setEnv();
  setEmailChannel(fake);
  await updateSendingDomain(o, { domainId: k.ids.domain, fromLocalPart: 'hello', fromName: 'Example Co', allowedSenders: [{ localPart: 'news', name: 'News desk' }] });
  dom.second = await domain('updates.example.com', { FromLocalPart: 'team', FromName: 'Updates', AllowedSenders: [{ localPart: 'events', name: 'Events team' }] });
  dom.pending = await domain('pending.example.com', { Status: 'Pending' });
  dom.toDisable = await domain('old.example.com', { FromLocalPart: 'hello' });
}, 120_000);
afterAll(() => { setEmailChannel(null); restoreEnv(); });

describe('fix: a blank-domain email is held to the default domain\'s allowed senders at the gate', () => {
  it('blocks a sender the default domain does not allow, with the same reason as on a named domain; allowed ones pass', async () => {
    const e = await readyEmail(o, k.ids.news);
    await setEmailSender(o, { emailId: e.emailId, fromLocalPart: 'news' });
    expect(outcome(await ask(e.emailId))).toBe('send');
    // The default domain stops allowing "news" after the email was set up: the gate refuses it before merge.
    await updateSendingDomain(o, { domainId: k.ids.domain, allowedSenders: [{ localPart: 'events' }] });
    try {
      const blocked = await ask(e.emailId);
      expect(outcome(blocked)).toBe('domain_unverified');
      expect(detail(blocked)).toBe('news@mail.example.com is not an allowed sender on mail.example.com.');
      // A disallowed sender on a named domain blocks with the same reason.
      const named = await readyEmail(o, k.ids.news);
      await rows(o.db, sql`update "email" set "sending_domain_id" = ${dom.second!}, "from_local_part" = 'ceo' where "id" = ${named.emailId}`);
      expect(outcome(await ask(named.emailId))).toBe('domain_unverified');
      // The default's own FromLocalPart, an allowed sender and no sender at all still pass.
      for (const lp of ['hello', 'EVENTS', null]) {
        const ok = await readyEmail(o, k.ids.news);
        await rows(o.db, sql`update "email" set "from_local_part" = ${lp} where "id" = ${ok.emailId}`);
        expect(outcome(await ask(ok.emailId)), String(lp)).toBe('send');
      }
    } finally {
      await updateSendingDomain(o, { domainId: k.ids.domain, allowedSenders: [{ localPart: 'news', name: 'News desk' }] });
    }
  });

  it('a broadcast of such an email records a Blocked Send and nothing reaches the provider', async () => {
    const e = await readyEmail(o, k.ids.news);
    await rows(o.db, sql`update "email" set "from_local_part" = 'ceo' where "id" = ${e.emailId}`);
    const before = fake.accepted().length;
    const { person, send } = await broadcastTo(e.emailId);
    expect([send.status, send.block_reason]).toEqual(['Blocked', 'domain_unverified']);
    expect(fake.accepted().length).toBe(before);
    expect(sesTo(fake.accepted(), person.email)).toEqual([]);
  });
});

describe('done when: an allowed sender on a chosen verified domain; never an unverified or disabled one', () => {
  it('sends from the allowed sender on the chosen second domain, and the Send records that domain', async () => {
    const options = await senderOptions(o);
    expect(options.find((x) => x.id === dom.second)?.senders.map((s) => s.localPart)).toEqual(['team', 'events']);
    expect(options.some((x) => x.id === dom.pending)).toBe(false);
    const e = await readyEmail(o, k.ids.news);
    await setEmailSender(o, { emailId: e.emailId, sendingDomainId: dom.second, fromLocalPart: 'events' });
    const { person, send } = await broadcastTo(e.emailId);
    expect([send.status, send.sending_domain_id]).toEqual(['Sent', dom.second]);
    const [got] = sesTo(fake.accepted(), person.email);
    expect(got!.msg.from).toBe('Events team <events@updates.example.com>');
  });

  it('a sender the chosen domain does not allow cannot be picked', async () => {
    const e = await readyEmail(o, k.ids.news);
    expect(await code(setEmailSender(o, { emailId: e.emailId, sendingDomainId: dom.second, fromLocalPart: 'news' }))).toBe('VALIDATION');
    expect((await get(o, 'Email', e.emailId)).SendingDomainId ?? null).toBeNull();
  });

  it('an unverified domain cannot be chosen, and an email that names one is blocked at the gate, not sent from the default', async () => {
    const e = await readyEmail(o, k.ids.news);
    expect(await code(setEmailSender(o, { emailId: e.emailId, sendingDomainId: dom.pending }))).toBe('VALIDATION');
    await rows(o.db, sql`update "email" set "sending_domain_id" = ${dom.pending!} where "id" = ${e.emailId}`);
    const before = fake.accepted().length;
    const { send } = await broadcastTo(e.emailId);
    expect([send.status, send.block_reason]).toEqual(['Blocked', 'domain_unverified']);
    expect(fake.accepted().length).toBe(before);
  });

  it('a disabled domain cannot be chosen; its Ready emails go back to Draft and a send naming it is blocked', async () => {
    const e = await readyEmail(o, k.ids.news);
    await setEmailSender(o, { emailId: e.emailId, sendingDomainId: dom.toDisable });
    await disableDomain(o, dom.toDisable!);
    expect((await get(o, 'Email', e.emailId)).Status).toBe('Draft');
    const other = await readyEmail(o, k.ids.news);
    expect(await code(setEmailSender(o, { emailId: other.emailId, sendingDomainId: dom.toDisable }))).toBe('VALIDATION');
    expect((await senderOptions(o)).some((x) => x.id === dom.toDisable)).toBe(false);
    const blocked = await ask(e.emailId);
    expect(outcome(blocked)).toBe('domain_unverified');
    expect(detail(blocked)).toContain('old.example.com');
  });
});

describe('fix: DMARC readiness after a clean month clamps month-end dates', () => {
  const ready = (cleanSince: string, at: string) =>
    dmarcSteps({ Name: 'mail.example.com', Status: 'Verified', DmarcStage: 'None', CleanSince: cleanSince }, new Date(at))[1]!.ready;

  it('31 January plus a month is the last day of February (28th, or 29th in a leap year), not early March', () => {
    expect(ready('2026-01-31', '2026-02-27T23:59:59Z')).toBe(false);
    expect(ready('2026-01-31', '2026-02-28T00:00:00Z')).toBe(true);
    expect(ready('2028-01-31', '2028-02-28T23:59:59Z')).toBe(false);
    expect(ready('2028-01-31', '2028-02-29T00:00:00Z')).toBe(true);
    expect(ready('2026-03-31', '2026-04-30T00:00:00Z')).toBe(true);
    expect(ready('2026-12-31', '2027-01-30T23:59:59Z')).toBe(false);
    expect(ready('2026-12-31', '2027-01-31T00:00:00Z')).toBe(true);
  });

  it('other dates keep the same day of the next month', () => {
    expect(ready('2026-03-15', '2026-04-14T23:59:59Z')).toBe(false);
    expect(ready('2026-03-15', '2026-04-15T00:00:00Z')).toBe(true);
    expect(ready('2026-02-28', '2026-03-28T00:00:00Z')).toBe(true);
  });
});
