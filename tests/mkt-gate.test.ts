/** Package 2.3: the send gate. One test per decision-table cell, order, stored exemptions, batching, tickets. */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/client';
import { assertTicket, evaluate, explain } from '../src/marketing/gate';
import type { GateDecision, GateInput, GateTicket, SendSource } from '../src/marketing/types';
import { settingsRow } from '../src/marketing/setup';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, remove, update } from '../src/platform/records';
import { world, type World } from './helpers';

const NOW = new Date('2026-11-12T15:00:00Z'); // Thursday 09:00 in Chicago
const SYS = { system: true } as const;
const iso = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const H = 3_600_000;
const D = 24 * H;
const code = (f: () => unknown) => { try { f(); return 'OK'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };

let w: World;
let ctx: Ctx;
let n = 0;
const ids = {} as Record<string, string>;

async function contact(extra: Record<string, unknown> = {}) {
  n += 1;
  const email = `person${n}@example.test`;
  const c = await create(ctx, 'Contact', { FirstName: 'P', LastName: `Gate${n}`, Email: email, ...extra }, SYS);
  return { id: c.Id as string, email };
}
async function email(name: string, values: Record<string, unknown> = {}) {
  return (await create(ctx, 'Email', { Name: name, Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: ids.news, ...values }, SYS)).Id as string;
}
async function broadcast(name: string, emailId: string, values: Record<string, unknown> = {}) {
  return (await create(ctx, 'Broadcast', { Name: name, EmailId: emailId, Status: 'Sending', ...values }, SYS)).Id as string;
}
async function enroll(sequenceId: string, contactId: string, kind: 'Marketing' | 'Sales', values: Record<string, unknown> = {}) {
  const [id] = await ledger.append(ctx, 'Enrollment', [{
    SequenceId: sequenceId, ContactId: contactId, Kind: kind, Status: 'Active', StepNumber: 1, EnrolledAt: NOW.toISOString(),
    MailboxConnectionId: kind === 'Sales' ? ids.mbx : undefined, ...values,
  }]);
  return id!;
}
async function sends(rowsIn: Record<string, unknown>[]) {
  return ledger.append(ctx, 'Send', rowsIn.map((r) => ({
    Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent', SentAt: iso(-H), DedupeKey: `k${(n += 1)}`, ...r,
  })));
}
const bc = (c: { id: string; email: string }, broadcastId = ids.bct!, extra: Partial<GateInput> = {}): GateInput =>
  ({ source: { broadcastId }, contactId: c.id, address: c.email, channel: 'Ses', now: NOW, ...extra });
const seq = (c: { id: string; email: string }, enrollmentId: string, stepNumber = 1, channel: 'Ses' | 'Gmail' = 'Gmail'): GateInput =>
  ({ source: { enrollmentId, stepNumber }, contactId: c.id, address: c.email, channel, now: NOW });
const ops = (c: { id: string; email: string }, emailId = ids.opsEmail!, recordId = `inv_${n}`): GateInput =>
  ({ source: { operational: true, emailId, recordType: 'Invoice', recordId }, contactId: c.id, address: c.email, channel: 'Ses', now: NOW });
const tst = (c: { id: string; email: string }, address = c.email): GateInput =>
  ({ source: { test: true, emailId: ids.mkt! }, contactId: c.id, address, channel: 'Ses', now: NOW });
async function one(input: GateInput): Promise<GateDecision> { return (await evaluate(ctx, [input]))[0]!; }
async function reason(input: GateInput): Promise<string> {
  const d = await one(input);
  return d.outcome === 'send' ? 'send' : d.reason;
}
function expectBlock(d: GateDecision, r: string) {
  expect(d.outcome === 'block' ? d.reason : d.outcome).toBe(r);
  if (d.outcome === 'block') expect(d.detail.length).toBeGreaterThan(10);
}

beforeAll(async () => {
  w = await world(NOW.toISOString());
  ctx = w.owner;
  const s = await settingsRow(ctx);
  ids.settings = s.Id;
  ids.domain = (await create(ctx, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS)).Id;
  ids.news = (await create(ctx, 'SubscriptionType', { Name: 'Gate news', PublicLabel: 'News', DefaultState: 'Subscribed' }, SYS)).Id;
  ids.partners = (await create(ctx, 'SubscriptionType', { Name: 'Gate partners', PublicLabel: 'Partners', DefaultState: 'NotSubscribed' }, SYS)).Id;
  ids.mkt = await email('Gate newsletter');
  ids.partnerEmail = await email('Partner update', { SubscriptionTypeId: ids.partners });
  ids.opsEmail = await email('Invoice ready', { Class: 'Operational', SubscriptionTypeId: null });
  ids.repeatEmail = await email('Evergreen', { AllowRepeat: true });
  ids.bct = await broadcast('Gate broadcast', ids.mkt);
  ids.bctExempt = await broadcast('Exempt broadcast', ids.mkt, { CapExempt: true, IncludeUnengaged: true });
  ids.bctOps = await broadcast('Ops to audience', ids.opsEmail);
  ids.bctPartner = await broadcast('Partner broadcast', ids.partnerEmail);
  ids.bctRepeat = await broadcast('Repeat broadcast', ids.repeatEmail);
  ids.bctThrottle = await broadcast('Throttled broadcast', ids.mkt, { ThrottlePerHour: 2 });
  const owner = ctx.actor.userId;
  await create(ctx, 'User', { FirstName: 'Seed', LastName: 'Tester', Email: 'tester@example.test', UserType: 'Contractor' });
  ids.mbx = (await create(ctx, 'MailboxConnection', {
    Name: 'owner gmail', UserId: owner, Provider: 'Google', EmailAddress: 'owner@example.test', Status: 'Connected',
    GrantedScopes: 'openid https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send',
  }, SYS)).Id;
  ids.mbxNoScope = (await create(ctx, 'MailboxConnection', {
    Name: 'read only', UserId: owner, Provider: 'Google', EmailAddress: 'readonly@example.test', Status: 'Connected',
    GrantedScopes: 'https://www.googleapis.com/auth/gmail.readonly',
  }, SYS)).Id;
  ids.mbxOff = (await create(ctx, 'MailboxConnection', {
    Name: 'gone', UserId: owner, Provider: 'Google', EmailAddress: 'gone@example.test', Status: 'Disconnected',
    GrantedScopes: 'https://www.googleapis.com/auth/gmail.send',
  }, SYS)).Id;
  ids.sales = (await create(ctx, 'Sequence', { Name: 'Gate outbound', Kind: 'Sales', Status: 'Active', MailboxDailyCap: 50 }, SYS)).Id;
  await create(ctx, 'SequenceStep', { Name: 's1', SequenceId: ids.sales, StepNumber: 1, Type: 'AutoEmail', DelayMinutes: 0, Body: 'Hi' }, SYS);
  await create(ctx, 'SequenceStep', { Name: 's2', SequenceId: ids.sales, StepNumber: 2, Type: 'AutoEmail', DelayMinutes: 60, Body: 'Again' }, SYS);
  ids.salesCapped = (await create(ctx, 'Sequence', { Name: 'Gate small mailbox', Kind: 'Sales', Status: 'Active', MailboxDailyCap: 3 }, SYS)).Id;
  await create(ctx, 'SequenceStep', { Name: 'c1', SequenceId: ids.salesCapped, StepNumber: 1, Type: 'AutoEmail', DelayMinutes: 0, Body: 'Hi' }, SYS);
  ids.salesWindow = (await create(ctx, 'Sequence', {
    Name: 'Gate business hours', Kind: 'Sales', Status: 'Active', SendWindow: { days: [1, 2, 3, 4, 5], startMinute: 600, endMinute: 1020 },
  }, SYS)).Id;
  await create(ctx, 'SequenceStep', { Name: 'w1', SequenceId: ids.salesWindow, StepNumber: 1, Type: 'AutoEmail', DelayMinutes: 0, Body: 'Hi' }, SYS);
  ids.nurture = (await create(ctx, 'Sequence', { Name: 'Gate nurture', Kind: 'Marketing', Status: 'Active', SubscriptionTypeId: ids.news }, SYS)).Id;
  await create(ctx, 'SequenceStep', { Name: 'n1', SequenceId: ids.nurture, StepNumber: 1, Type: 'AutoEmail', DelayMinutes: 0, EmailId: ids.mkt }, SYS);
  await create(ctx, 'SequenceStep', { Name: 'n2', SequenceId: ids.nurture, StepNumber: 2, Type: 'AutoEmail', DelayMinutes: 0, EmailId: ids.opsEmail }, SYS);
  ids.weekend = (await create(ctx, 'Sequence', {
    Name: 'Gate weekend', Kind: 'Marketing', Status: 'Active', SendWindow: { days: [6, 7], startMinute: 600, endMinute: 1020 },
  }, SYS)).Id;
  await create(ctx, 'SequenceStep', { Name: 'k1', SequenceId: ids.weekend, StepNumber: 1, Type: 'AutoEmail', DelayMinutes: 0, EmailId: ids.repeatEmail }, SYS);
});

describe('row 1: address valid, contact live', () => {
  it('broadcast blocks invalid_address and contact_deleted', async () => {
    const c = await contact();
    expectBlock(await one(bc(c, ids.bct, { address: 'not an address' })), 'invalid_address');
    const gone = await contact();
    await remove(ctx, 'Contact', gone.id, SYS);
    expectBlock(await one(bc(gone)), 'contact_deleted');
    expect(await reason(bc(c))).toBe('send');
  });
  it('sales sequence blocks the same', async () => {
    const c = await contact();
    const e = await enroll(ids.sales!, c.id, 'Sales');
    expectBlock(await one({ ...seq(c, e), address: 'x@' }), 'invalid_address');
    await remove(ctx, 'Contact', c.id, SYS);
    expectBlock(await one(seq(c, e)), 'contact_deleted');
  });
  it('operational blocks the same', async () => {
    const c = await contact();
    expectBlock(await one({ ...ops(c), address: '@nope' }), 'invalid_address');
    await remove(ctx, 'Contact', c.id, SYS);
    expectBlock(await one(ops(c)), 'contact_deleted');
  });
  it('test send checks only the address', async () => {
    const c = await contact();
    expectBlock(await one(tst(c, 'owner@@ops')), 'invalid_address');
  });
});

describe('row 2: seed list only (test sends)', () => {
  it('blocks an address that is neither a user nor in SeedList', async () => {
    const c = await contact();
    expectBlock(await one(tst(c)), 'not_seed_address');
  });
  it('allows a Practice Ops user and a SeedList address', async () => {
    const c = await contact();
    expect(await reason(tst(c, 'OWNER@example.test'))).toBe('send');
    await update(ctx, 'MarketingSettings', ids.settings!, { SeedList: ['seed@inbox.test'] }, SYS);
    expect(await reason(tst(c, 'seed@inbox.test'))).toBe('send');
    await update(ctx, 'MarketingSettings', ids.settings!, { SeedList: null }, SYS);
  });
  it('the other columns do not check the seed list', async () => {
    expect(await reason(bc(await contact()))).toBe('send');
  });
});

describe('row 3: channel ready', () => {
  it('blocks domain_unverified for broadcast, operational and test sends over SES', async () => {
    const c = await contact();
    await update(ctx, 'SendingDomain', ids.domain!, { Status: 'Pending' }, SYS);
    try {
      expectBlock(await one(bc(c)), 'domain_unverified');
      expectBlock(await one(ops(c)), 'domain_unverified');
      expectBlock(await one(tst(c, 'owner@example.test')), 'domain_unverified');
    } finally {
      await update(ctx, 'SendingDomain', ids.domain!, { Status: 'Verified' }, SYS);
    }
    expect(await reason(bc(c))).toBe('send');
  });
  it('blocks mailbox_unavailable for a sales sequence without a connected mailbox with the send scope', async () => {
    const a = await contact();
    expectBlock(await one(seq(a, await enroll(ids.sales!, a.id, 'Sales', { MailboxConnectionId: ids.mbxNoScope }))), 'mailbox_unavailable');
    const b = await contact();
    expectBlock(await one(seq(b, await enroll(ids.sales!, b.id, 'Sales', { MailboxConnectionId: ids.mbxOff }))), 'mailbox_unavailable');
    const c = await contact();
    expect(await reason(seq(c, await enroll(ids.sales!, c.id, 'Sales')))).toBe('send');
  });
});

describe('row 4: suppression', () => {
  it('blocks each suppression reason for a broadcast, case-insensitively', async () => {
    const pairs = [['HardBounce', 'suppressed_hard_bounce'], ['RepeatedSoftBounce', 'suppressed_soft_bounce'],
      ['Complaint', 'suppressed_complaint'], ['Manual', 'suppressed_manual']] as const;
    for (const [r, want] of pairs) {
      const c = await contact();
      await ledger.append(ctx, 'Suppression', [{ EmailAddress: c.email.toUpperCase(), Reason: r }]);
      expectBlock(await one(bc(c)), want);
    }
  });
  it('ignores a lifted suppression', async () => {
    const c = await contact();
    await ledger.append(ctx, 'Suppression', [{ EmailAddress: c.email, Reason: 'Manual', LiftedAt: iso(-D) }]);
    expect(await reason(bc(c))).toBe('send');
  });
  it('blocks sales, operational and test sends too', async () => {
    const c = await contact();
    await ledger.append(ctx, 'Suppression', [{ EmailAddress: c.email, Reason: 'HardBounce' }]);
    expectBlock(await one(seq(c, await enroll(ids.sales!, c.id, 'Sales'))), 'suppressed_hard_bounce');
    expectBlock(await one(ops(c)), 'suppressed_hard_bounce');
    await ledger.append(ctx, 'Suppression', [{ EmailAddress: 'tester@example.test', Reason: 'Complaint' }]);
    expectBlock(await one(tst(c, 'Tester@example.test')), 'suppressed_complaint');
  });
});

describe('row 5: consent', () => {
  const consent = (address: string, action: string, typeId: string | null, at: number, source = 'Manual') =>
    ledger.append(ctx, 'ConsentEvent', [{ EmailAddress: address, SubscriptionTypeId: typeId, Action: action, Source: source, Wording: 'test', OccurredAt: iso(at) }]);
  it('broadcast: opt-out of all blocks unsubscribed_all', async () => {
    const c = await contact();
    await consent(c.email.toUpperCase(), 'OptOut', null, -D);
    expectBlock(await one(bc(c)), 'unsubscribed_all');
  });
  it('broadcast: opt-out of the type blocks unsubscribed_topic', async () => {
    const c = await contact();
    await consent(c.email, 'OptOut', ids.news!, -D);
    expectBlock(await one(bc(c)), 'unsubscribed_topic');
  });
  it('broadcast: NotSubscribed default with no opt-in blocks not_subscribed; an opt-in allows', async () => {
    const c = await contact();
    expectBlock(await one(bc(c, ids.bctPartner)), 'not_subscribed');
    await consent(c.email, 'OptIn', ids.partners!, -H);
    expect(await reason(bc(c, ids.bctPartner))).toBe('send');
  });
  it('all-OptOut then a type OptIn from each source stays unsubscribed_all', async () => {
    for (const source of ['Import', 'Manual', 'PreferenceCentre', 'OneClick', 'Complaint', 'Agent', 'Default']) {
      const c = await contact();
      await consent(c.email, 'OptOut', null, -2 * D, 'OneClick');
      await consent(c.email, 'OptIn', ids.news!, -D, source);
      await consent(c.email, 'Resubscribe', ids.news!, -H, source);
      expect(await reason(bc(c))).toBe('unsubscribed_all');
    }
  });
  it('an all-scope OptIn from Import, Agent or Default does not clear an all OptOut; a Manual OptIn does', async () => {
    for (const source of ['Import', 'Agent', 'Default']) {
      const c = await contact();
      await consent(c.email, 'OptOut', null, -2 * D, 'OneClick');
      await consent(c.email, 'OptIn', null, -D, source);
      expect(await reason(bc(c))).toBe('unsubscribed_all');
    }
    const m = await contact();
    await consent(m.email, 'OptOut', null, -2 * D, 'OneClick');
    await consent(m.email, 'OptIn', null, -D, 'Manual');
    expect(await reason(bc(m))).toBe('send');
  });
  it('all-OptOut then all-Resubscribe is mailable', async () => {
    const c = await contact();
    await consent(c.email, 'OptOut', null, -2 * D, 'OneClick');
    await consent(c.email, 'Resubscribe', null, -D, 'PreferenceCentre');
    expect(await reason(bc(c))).toBe('send');
  });
  it('type OptOut then Import OptIn stays unsubscribed_topic', async () => {
    for (const source of ['Import', 'Agent', 'Default']) {
      const c = await contact();
      await consent(c.email, 'OptOut', ids.news!, -2 * D, 'PreferenceCentre');
      await consent(c.email, 'OptIn', ids.news!, -D, source);
      expect(await reason(bc(c))).toBe('unsubscribed_topic');
    }
  });
  it("type OptOut then the person's Resubscribe is mailable", async () => {
    const c = await contact();
    await consent(c.email, 'OptOut', ids.news!, -2 * D, 'PreferenceCentre');
    await consent(c.email, 'Resubscribe', ids.news!, -D, 'PreferenceCentre');
    expect(await reason(bc(c))).toBe('send');
    const d = await contact();
    await consent(d.email, 'OptOut', ids.news!, -2 * D, 'OneClick');
    await consent(d.email, 'OptIn', ids.news!, -D, 'OneClick');
    expect(await reason(bc(d))).toBe('send');
  });
  it('sales sequence uses the sequence type or all', async () => {
    const c = await contact();
    await consent(c.email, 'OptOut', null, -D);
    expectBlock(await one(seq(c, await enroll(ids.sales!, c.id, 'Sales'))), 'unsubscribed_all');
    const d = await contact();
    await consent(d.email, 'OptOut', ids.news!, -D);
    expect(await reason(seq(d, await enroll(ids.sales!, d.id, 'Sales')))).toBe('send');
  });
  it('marketing sequence blocks on the step email type', async () => {
    const c = await contact();
    await consent(c.email, 'OptOut', ids.news!, -D);
    expectBlock(await one(seq(c, await enroll(ids.nurture!, c.id, 'Marketing'), 1, 'Ses')), 'unsubscribed_topic');
  });
  it('operational ignores opt-out but not suppression; test sends skip consent', async () => {
    const c = await contact();
    await consent(c.email, 'OptOut', null, -D);
    expect(await reason(ops(c))).toBe('send');
    await consent('owner@example.test', 'OptOut', null, -D);
    expect(await reason(tst(c, 'owner@example.test'))).toBe('send');
    const u = await contact();
    await ledger.append(ctx, 'Suppression', [{ EmailAddress: u.email, Reason: 'Manual' }]);
    await consent(u.email, 'OptOut', null, -D);
    expectBlock(await one(ops(u)), 'suppressed_manual');
  });
});

describe('row 6: class rule', () => {
  it('an operational email via a broadcast is blocked operational_to_audience', async () => {
    expectBlock(await one(bc(await contact(), ids.bctOps)), 'operational_to_audience');
  });
  it('an operational email in a marketing sequence is blocked', async () => {
    const c = await contact();
    expectBlock(await one(seq(c, await enroll(ids.nurture!, c.id, 'Marketing'), 2, 'Ses')), 'operational_to_audience');
  });
  it('the operational path needs an Operational email and one recipient', async () => {
    const c = await contact();
    expectBlock(await one(ops(c, ids.mkt)), 'operational_to_audience');
    const a = await contact();
    const b = await contact();
    const [x, y] = await evaluate(ctx, [ops(a, ids.opsEmail, 'inv_same'), ops(b, ids.opsEmail, 'inv_same')]);
    expect(x!.outcome).toBe('send');
    expectBlock(y!, 'operational_to_audience');
  });
});

describe('row 7: unengaged', () => {
  it('broadcast blocks unengaged unless the stored broadcast includes unengaged', async () => {
    const c = await contact({ SendsSinceEngagement: 11 });
    expectBlock(await one(bc(c)), 'unengaged');
    expect(await reason(bc(c, ids.bctExempt))).toBe('send');
  });
  it('marketing sequence blocks unengaged', async () => {
    const c = await contact({ SendsSinceEngagement: 20 });
    expectBlock(await one(seq(c, await enroll(ids.nurture!, c.id, 'Marketing'), 1, 'Ses')), 'unengaged');
  });
  it('sales, operational and test skip it', async () => {
    const c = await contact({ SendsSinceEngagement: 50 });
    expect(await reason(seq(c, await enroll(ids.sales!, c.id, 'Sales')))).toBe('send');
    expect(await reason(ops(c))).toBe('send');
    expect(await reason(tst(c, 'owner@example.test'))).toBe('send');
  });
});

describe('row 8: no-repeat', () => {
  it('broadcast blocks already_sent unless Email.AllowRepeat', async () => {
    const c = await contact();
    await sends([{ ContactId: c.id, ToAddress: c.email, EmailId: ids.mkt, SentAt: iso(-30 * D) }]);
    expectBlock(await one(bc(c)), 'already_sent');
    await sends([{ ContactId: c.id, ToAddress: c.email, EmailId: ids.repeatEmail, SentAt: iso(-30 * D) }]);
    expect(await reason(bc(c, ids.bctRepeat))).toBe('send');
  });
  it('a queued or blocked row is not a repeat', async () => {
    const c = await contact();
    await sends([{ ContactId: c.id, ToAddress: c.email, EmailId: ids.mkt, Status: 'Blocked', SentAt: null }]);
    expect(await reason(bc(c))).toBe('send');
  });
  it('sales sequence blocks per (sequence, step, contact) unless a restart allowance covers the step', async () => {
    const c = await contact();
    const old = await enroll(ids.sales!, c.id, 'Sales', { Status: 'Exited' });
    await sends([{ ContactId: c.id, ToAddress: c.email, Origin: 'Sequence', Channel: 'Gmail', EnrollmentId: old, StepNumber: 1, SentAt: iso(-10 * D) }]);
    const e = await enroll(ids.sales!, c.id, 'Sales');
    expectBlock(await one(seq(c, e, 1)), 'already_sent');
    expect(await reason(seq(c, e, 2))).toBe('send');
    const d = await contact();
    const old2 = await enroll(ids.sales!, d.id, 'Sales', { Status: 'Exited' });
    await sends([{ ContactId: d.id, ToAddress: d.email, Origin: 'Sequence', Channel: 'Gmail', EnrollmentId: old2, StepNumber: 1, SentAt: iso(-10 * D) }]);
    const restart = await enroll(ids.sales!, d.id, 'Sales', { Variants: { allowRepeatFrom: 1 } });
    expect(await reason(seq(d, restart, 1))).toBe('send');
  });
  it('operational and test skip it', async () => {
    const c = await contact();
    await sends([{ ContactId: c.id, ToAddress: c.email, EmailId: ids.opsEmail, Origin: 'Operational', Class: 'Operational' }]);
    expect(await reason(ops(c))).toBe('send');
    await sends([{ ContactId: c.id, ToAddress: 'owner@example.test', EmailId: ids.mkt, Origin: 'Test' }]);
    expect(await reason(tst(c, 'owner@example.test'))).toBe('send');
  });
});

describe('row 9: frequency cap', () => {
  const four = (c: { id: string; email: string }, extra: Record<string, unknown> = {}) =>
    sends([1, 2, 3, 4].map((i) => ({ ContactId: c.id, ToAddress: c.email, EmailId: `eml_other${i}`, SentAt: iso(-i * D), ...extra })));
  it('broadcast blocks frequency_capped at FrequencyCapCount in the rolling window, counting Queued', async () => {
    const c = await contact();
    await sends([1, 2, 3].map((i) => ({ ContactId: c.id, ToAddress: c.email, EmailId: `eml_x${i}`, SentAt: iso(-i * D) })));
    await sends([{ ContactId: c.id, ToAddress: c.email, EmailId: 'eml_q', Status: 'Queued', SentAt: null, ScheduledFor: iso(-60_000) }]);
    expectBlock(await one(bc(c)), 'frequency_capped');
    const old = await contact();
    await four(old, { SentAt: iso(-8 * D) });
    expect(await reason(bc(old))).toBe('send');
  });
  it('reads CapExempt from the stored broadcast and ignores caller input', async () => {
    const c = await contact();
    await four(c);
    expect(await reason(bc(c, ids.bctExempt))).toBe('send');
    const forged = { broadcastId: ids.bct, capExempt: true, CapExempt: true, includeUnengaged: true } as unknown as SendSource;
    expectBlock(await one({ ...bc(c), source: forged }), 'frequency_capped');
    const u = await contact({ SendsSinceEngagement: 30 });
    expectBlock(await one({ ...bc(u), source: forged }), 'unengaged');
  });
  it('gmail and operational sends are not counted; sales, operational and test are not capped', async () => {
    const c = await contact();
    await four(c, { Channel: 'Gmail', Origin: 'Sequence' });
    await four(c, { Class: 'Operational', Origin: 'Operational' });
    expect(await reason(bc(c))).toBe('send');
    const d = await contact();
    await four(d);
    expect(await reason(seq(d, await enroll(ids.sales!, d.id, 'Sales')))).toBe('send');
    expect(await reason(ops(d))).toBe('send');
    expect(await reason(tst(d, 'owner@example.test'))).toBe('send');
  });
});

describe('row 10: quiet hours and send window', () => {
  it('broadcast defers quiet_hours in the contact time zone to the next allowed minute', async () => {
    const c = await contact({ TimeZone: 'Asia/Tokyo' }); // 00:00 Friday in Tokyo
    const d = await one(bc(c));
    expect(d.outcome === 'defer' && d.reason).toBe('quiet_hours');
    expect(d.outcome === 'defer' && d.retryAt.toISOString()).toBe('2026-11-12T23:00:00.000Z');
  });
  it('falls back to DefaultTimeZone (09:00 Chicago is allowed)', async () => {
    expect(await reason(bc(await contact()))).toBe('send');
    expect(await reason(bc(await contact({ TimeZone: 'Not/AZone' })))).toBe('send');
  });
  it('marketing sequence defers send_window to the next allowed day', async () => {
    const c = await contact();
    const d = await one(seq(c, await enroll(ids.weekend!, c.id, 'Marketing'), 1, 'Ses'));
    expect(d.outcome === 'defer' && d.reason).toBe('send_window');
    expect(d.outcome === 'defer' && d.retryAt.toISOString()).toBe('2026-11-14T16:00:00.000Z');
  });
  it('sales sequence defers send_window but ignores quiet hours', async () => {
    const c = await contact();
    const d = await one(seq(c, await enroll(ids.salesWindow!, c.id, 'Sales')));
    expect(d.outcome === 'defer' && d.reason).toBe('send_window');
    expect(d.outcome === 'defer' && d.retryAt.toISOString()).toBe('2026-11-12T16:00:00.000Z');
    const t = await contact({ TimeZone: 'Asia/Tokyo' });
    expect(await reason(seq(t, await enroll(ids.sales!, t.id, 'Sales')))).toBe('send');
  });
  it('operational and test are exempt', async () => {
    const c = await contact({ TimeZone: 'Asia/Tokyo' });
    expect(await reason(ops(c))).toBe('send');
    expect(await reason(tst(c, 'owner@example.test'))).toBe('send');
  });
});

describe('row 11: volume', () => {
  it('broadcast defers throttle at ThrottlePerHour until the oldest send leaves the hour', async () => {
    const a = await contact();
    await sends([{ ContactId: a.id, ToAddress: a.email, BroadcastId: ids.bctThrottle, EmailId: 'eml_t', SentAt: iso(-50 * 60_000) },
      { ContactId: a.id, ToAddress: a.email, BroadcastId: ids.bctThrottle, EmailId: 'eml_t', SentAt: iso(-10 * 60_000) }]);
    const d = await one(bc(await contact(), ids.bctThrottle));
    expect(d.outcome === 'defer' && d.reason).toBe('throttle');
    expect(d.outcome === 'defer' && d.retryAt.toISOString()).toBe(iso(10 * 60_000));
  });
  it('sales defers mailbox_cap on sent in 24 h plus scheduled in the next 24 h', async () => {
    const x = await contact();
    await sends([
      { ContactId: x.id, ToAddress: x.email, Origin: 'Sequence', Channel: 'Gmail', MailboxConnectionId: ids.mbx, SentAt: iso(-20 * H) },
      { ContactId: x.id, ToAddress: x.email, Origin: 'Sequence', Channel: 'Gmail', MailboxConnectionId: ids.mbx, SentAt: iso(-2 * H) },
      { ContactId: x.id, ToAddress: x.email, Origin: 'Sequence', Channel: 'Gmail', MailboxConnectionId: ids.mbx, Status: 'Queued', SentAt: null, ScheduledFor: iso(-5 * 60_000) },
      { ContactId: x.id, ToAddress: x.email, Origin: 'Sequence', Channel: 'Gmail', MailboxConnectionId: ids.mbx, SentAt: iso(-30 * H) },
    ]);
    const c = await contact();
    const d = await one(seq(c, await enroll(ids.salesCapped!, c.id, 'Sales')));
    expect(d.outcome === 'defer' && d.reason).toBe('mailbox_cap');
    expect(d.outcome === 'defer' && d.retryAt.toISOString()).toBe(iso(4 * H));
  });
  it('warm-up: SES marketing defers domain_daily_limit; operational counts but is never deferred', async () => {
    await update(ctx, 'SendingDomain', ids.domain!, { WarmupStartedOn: '2026-11-11', WarmupPlan: [5, 3] }, SYS);
    try {
      const a = await contact();
      await sends([1, 2].map(() => ({ ContactId: a.id, ToAddress: a.email, EmailId: 'eml_w', SendingDomainId: ids.domain, SentAt: iso(-H) })));
      const [p, q] = await evaluate(ctx, [bc(await contact()), bc(await contact())]);
      expect(p!.outcome).toBe('send');
      expect(q!.outcome === 'defer' && q!.reason).toBe('domain_daily_limit');
      expect(q!.outcome === 'defer' && q!.retryAt.toISOString()).toBe('2026-11-13T00:00:00.000Z');
      const [o, b] = await evaluate(ctx, [ops(await contact()), bc(await contact())]);
      expect(o!.outcome).toBe('send');
      expect(b!.outcome === 'defer' && b!.reason).toBe('domain_daily_limit');
      await sends([1, 2, 3].map(() => ({ ContactId: a.id, ToAddress: a.email, Origin: 'Operational', Class: 'Operational', SendingDomainId: ids.domain, SentAt: iso(-H) })));
      expect(await reason(ops(await contact()))).toBe('send');
    } finally {
      await update(ctx, 'SendingDomain', ids.domain!, { WarmupStartedOn: null, WarmupPlan: null }, SYS);
    }
  });
});

describe('order, explain, batching, tickets', () => {
  it('first block wins', async () => {
    const c = await contact({ SendsSinceEngagement: 40 });
    await ledger.append(ctx, 'Suppression', [{ EmailAddress: c.email, Reason: 'Complaint' }]);
    await ledger.append(ctx, 'ConsentEvent', [{ EmailAddress: c.email, Action: 'OptOut', Source: 'Complaint', Wording: 'complaint', OccurredAt: iso(-H) }]);
    expectBlock(await one(bc(c, ids.bctOps)), 'suppressed_complaint');
    expectBlock(await one(bc(c, ids.bctOps, { address: 'bad' })), 'invalid_address');
    await update(ctx, 'SendingDomain', ids.domain!, { Status: 'Failed' }, SYS);
    try { expectBlock(await one(bc(c, ids.bctOps)), 'domain_unverified'); } finally {
      await update(ctx, 'SendingDomain', ids.domain!, { Status: 'Verified' }, SYS);
    }
    const u = await contact({ SendsSinceEngagement: 40 });
    await ledger.append(ctx, 'ConsentEvent', [{ EmailAddress: u.email, Action: 'OptOut', Source: 'Manual', Wording: 'x', OccurredAt: iso(-H) }]);
    expectBlock(await one(bc(u, ids.bctOps)), 'unsubscribed_all');
    const v = await contact({ SendsSinceEngagement: 40 });
    expectBlock(await one(bc(v, ids.bctOps)), 'operational_to_audience');
  });
  it('explain gives plain sentences', async () => {
    const c = await contact({ SendsSinceEngagement: 40 });
    const e = await explain(ctx, bc(c));
    expect(e.outcome).toBe('block');
    expect(e.reasons[0]).toMatch(/engag/i);
    const ok = await explain(ctx, bc(await contact()));
    expect(ok.outcome).toBe('send');
    expect(ok.reasons.length).toBeGreaterThan(0);
  });
  it('evaluates 10,000 candidates with a fixed number of queries', async () => {
    const pool = [await contact(), await contact(), await contact(), await contact({ SendsSinceEngagement: 30 })];
    const sc = await contact();
    const enr = await enroll(ids.sales!, sc.id, 'Sales');
    const make = (count: number) => Array.from({ length: count }, (_, i): GateInput => {
      const c = pool[i % pool.length]!;
      const address = `bulk${i}@example.test`;
      if (i % 5 === 0) return { ...seq(sc, enr), address };
      if (i % 7 === 0) return { ...ops(c, ids.opsEmail, `inv_bulk${i}`), address };
      return { ...bc(c), address };
    });
    const db = ctx.db as unknown as { execute: (q: unknown) => Promise<unknown> };
    const orig = db.execute;
    let calls = 0;
    db.execute = function (this: unknown, q: unknown) { calls += 1; return orig.call(this, q); };
    try {
      calls = 0;
      const small = await evaluate(ctx, make(20));
      const few = calls;
      calls = 0;
      const big = await evaluate(ctx, make(10_000));
      expect(big).toHaveLength(10_000);
      expect(small).toHaveLength(20);
      expect(calls).toBe(few);
      expect(calls).toBeLessThanOrEqual(25);
      expect(big.filter((d) => d.outcome === 'block' && d.reason === 'unengaged').length).toBeGreaterThan(0);
    } finally {
      db.execute = orig;
    }
  }, 60_000);
  it('issues a ticket for (sendId, address) and assertTicket enforces it', async () => {
    const c = await contact();
    const d = await one({ ...bc(c), sendId: 'snd_abc' });
    expect(d.outcome).toBe('send');
    const t = (d as { ticket: GateTicket }).ticket;
    expect(t.sendId).toBe('snd_abc');
    expect(t.address).toBe(c.email);
    expect(t.issuedAt).toBe(NOW.toISOString());
    expect(code(() => assertTicket(t, 'snd_abc', c.email, new Date(NOW.getTime() + 60_000)))).toBe('OK');
    expect(code(() => assertTicket(t, 'snd_other', c.email, NOW))).toBe('PERMISSION_DENIED');
    expect(code(() => assertTicket(t, 'snd_abc', 'other@example.test', NOW))).toBe('PERMISSION_DENIED');
    expect(code(() => assertTicket(t, 'snd_abc', c.email, new Date(NOW.getTime() + 5 * 60_000 + 1)))).toBe('PERMISSION_DENIED');
    expect(code(() => assertTicket({ sendId: 'snd_abc', address: c.email } as unknown as GateTicket, 'snd_abc', c.email, NOW))).toBe('PERMISSION_DENIED');
    const noId = await one(bc(await contact()));
    expect(noId.outcome === 'send' && noId.ticket.sendId).toBe('');
  });
  it('never writes', async () => {
    const c = await contact();
    const count = async () => (await rows<{ n: number }>(ctx.db, sql`select count(*)::int as n from "send"`))[0]!.n;
    const n0 = await count();
    await evaluate(ctx, [bc(c), ops(c), tst(c, 'owner@example.test')]);
    expect(await count()).toBe(n0);
  });
});
