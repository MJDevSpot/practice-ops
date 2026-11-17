/** Package 6.A: deliverability alerts (rates per domain and per number, Warn and Pause, once per key per day) and operational events. */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { grantPermission } from '../src/domain/access';
import { evaluateAlerts, onOperationalEvent } from '../src/ops/alerts';
import { checkAutoPause, resumeBroadcast } from '../src/marketing/broadcast';
import { verifySendingDomain } from '../src/marketing/domains';
import { settingsRow } from '../src/marketing/setup';
import { listSchedules, tick, unschedule } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create, update } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const SYS = { system: true } as const;
const NOW = new Date('2026-11-12T15:00:00Z');
const D = 24 * 60 * 60_000;
const DAY = '2026-11-12';
let w: World;
let alice: string; // holds marketing.configure
let bob: string; // does not
let contactId: string;
let n = 0;
const tag = () => `a${++n}x${Math.random().toString(36).slice(2, 7)}`;

async function domain(): Promise<{ id: string; name: string }> {
  const name = `${tag()}.alerts.test`;
  const d = await create(w.owner, 'SendingDomain', { Name: name, Purpose: 'Sending', Status: 'Verified' }, SYS);
  return { id: d.Id as string, name };
}
async function emailBroadcast(status = 'Sending'): Promise<string> {
  const e = await create(w.owner, 'Email', { Name: `Alert email ${tag()}`, Kind: 'Plain', Class: 'Operational', Subject: 'Hello' }, SYS);
  return (await create(w.owner, 'Broadcast', { Name: `Alert broadcast ${tag()}`, EmailId: e.Id, Status: status }, SYS)).Id as string;
}
async function textBroadcast(): Promise<string> {
  const t = await create(w.owner, 'TextTemplate', { Name: `Alert text ${tag()}`, Body: 'A quick note from the team.' }, SYS);
  return (await create(w.owner, 'Broadcast', { Name: `Alert text broadcast ${tag()}`, Medium: 'Text', TextTemplateId: t.Id, Status: 'Sending' }, SYS)).Id as string;
}
type Events = { Bounced?: number; Complained?: number; Rejected?: number; Undelivered?: number };
/** Attaches events to distinct sends, starting at `offset` in the list. */
async function events(sendIds: string[], ev: Events, offset = 0): Promise<void> {
  const out: Row[] = [];
  let i = offset;
  for (const [type, count] of Object.entries(ev)) {
    for (let k = 0; k < (count ?? 0); k++) {
      out.push({ SendId: sendIds[i++]!, Type: type, Source: type === 'Undelivered' ? 'Twilio' : 'Ses', ProviderEventId: `pev:${tag()}`, OccurredAt: new Date(NOW.getTime() - D / 2).toISOString() });
    }
  }
  if (out.length) await ledger.append(w.owner, 'MessageEvent', out);
}
/** `total` email sends from the domain a day ago. */
async function seedEmail(domainId: string, total: number, ev: Events = {}, broadcastId?: string): Promise<string[]> {
  const ids = await ledger.append(w.owner, 'Send', Array.from({ length: total }, () => ({
    ContactId: contactId, ToAddress: 'seed@example.test', Origin: 'Broadcast', Class: 'Operational', Channel: 'Ses', Status: 'Sent', SendingDomainId: domainId,
    SentAt: new Date(NOW.getTime() - D).toISOString(), DedupeKey: `seed:${tag()}`, ...(broadcastId ? { BroadcastId: broadcastId } : {}),
  })));
  await events(ids, ev);
  return ids;
}
async function seedText(phone: string, total: number, o: { failed?: number; undelivered?: number } = {}, broadcastId?: string): Promise<void> {
  const failed = o.failed ?? 0;
  const ids = await ledger.append(w.owner, 'Send', Array.from({ length: total }, (_, i) => ({
    ContactId: contactId, ToPhone: '+15125550199', FromPhone: phone, Medium: 'Text', Origin: 'Broadcast', Class: 'Operational', Channel: 'Twilio',
    Status: i < failed ? 'Failed' : 'Sent', SentAt: new Date(NOW.getTime() - D).toISOString(), DedupeKey: `seed:${tag()}`, ...(broadcastId ? { BroadcastId: broadcastId } : {}),
  })));
  await events(ids, { Undelivered: o.undelivered ?? 0 }, failed);
}
const notified = (userId: string, targetId: string) => rows<Row>(w.handle.db, sql`select * from "notification" where "user_id" = ${userId} and "target_id" = ${targetId}`);
const stateOf = async (key: string) => (await rows<Row>(w.handle.db, sql`select * from "alert_state" where "key" = ${key}`))[0];
const broadcastOf = async (id: string) => (await rows<Row>(w.handle.db, sql`select "status", "paused_reason" from "broadcast" where "id" = ${id}`))[0]!;

beforeAll(async () => {
  w = await world(NOW.toISOString());
  const a = await addUser(w, 'Alice', 'Contributor');
  const b = await addUser(w, 'Bob', 'Contributor');
  alice = a.user.Id as string;
  bob = b.user.Id as string;
  await grantPermission(w.owner, { user: alice, permission: 'marketing.configure' });
  contactId = (await create(w.owner, 'Contact', { FirstName: 'Al', LastName: `Seed ${tag()}`, Email: `${tag()}@example.test` }, SYS)).Id as string;
});

describe('rates per sending domain', () => {
  it('warns at the warn rate, notifies holders only, and pauses nothing', async () => {
    const d = await domain();
    const bct = await emailBroadcast();
    await seedEmail(d.id, 200, { Bounced: 5 }, bct); // 250 bps: over 200 warn, under 500 pause
    const r = await evaluateAlerts(w.owner);
    expect(r.fired).toContain(`BounceRate:${d.name}:${DAY}`);
    expect(r.fired.filter((k) => k.includes(d.name))).toHaveLength(1);
    const s = await stateOf(`BounceRate:${d.name}:${DAY}`);
    expect(s).toMatchObject({ level: 'Warn' });
    expect(JSON.stringify(s!.detail)).toContain('250');
    const got = await notified(alice, d.id);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ kind: 'System' });
    expect(String(got[0]!.title) + String(got[0]!.body)).toContain(d.name);
    expect(await notified(bob, d.id)).toHaveLength(0);
    expect((await broadcastOf(bct)).status).toBe('Sending');
  });

  it('respects MinVolume', async () => {
    const d = await domain();
    await seedEmail(d.id, 150, { Bounced: 100 }); // a terrible rate over fewer than the 200 minimum
    const r = await evaluateAlerts(w.owner);
    expect(r.fired.filter((k) => k.includes(d.name))).toEqual([]);
    expect(await notified(alice, d.id)).toHaveLength(0);
  });

  it('pauses the domain Sending broadcasts through the existing path at the pause rate', async () => {
    const d = await domain();
    const other = await domain();
    const mine = await emailBroadcast();
    const theirs = await emailBroadcast();
    const draft = await emailBroadcast('Draft');
    await seedEmail(d.id, 200, { Bounced: 15 }, mine); // 750 bps
    await seedEmail(other.id, 200, {}, theirs);
    const r = await evaluateAlerts(w.owner);
    expect(r.fired).toContain(`BounceRate:${d.name}:${DAY}`);
    expect(await stateOf(`BounceRate:${d.name}:${DAY}`)).toMatchObject({ level: 'Pause' });
    const b = await broadcastOf(mine);
    expect(b.status).toBe('Paused');
    expect(String(b.paused_reason).length).toBeGreaterThan(10);
    expect((await broadcastOf(theirs)).status).toBe('Sending');
    expect((await broadcastOf(draft)).status).toBe('Draft');
    expect(await notified(alice, d.id)).toHaveLength(1);
    const audit = await rows<Row>(w.handle.db, sql`select 1 from "audit_event" where "record_id" = ${mine} and "action" = 'AutoPause'`);
    expect(audit.length).toBeGreaterThan(0);
  });

  it('computes complaint and block rates from events', async () => {
    const c = await domain();
    await seedEmail(c.id, 500, { Complained: 3 }); // 60 bps: over the 30 pause
    const k = await domain();
    await seedEmail(k.id, 200, { Rejected: 7 }); // 350 bps: over the 300 warn, under 1000
    const r = await evaluateAlerts(w.owner);
    expect(r.fired).toContain(`ComplaintRate:${c.name}:${DAY}`);
    expect(await stateOf(`ComplaintRate:${c.name}:${DAY}`)).toMatchObject({ level: 'Pause' });
    expect(r.fired).toContain(`BlockRate:${k.name}:${DAY}`);
    expect(await stateOf(`BlockRate:${k.name}:${DAY}`)).toMatchObject({ level: 'Warn' });
  });
});

describe('rates per text number', () => {
  it('warns on undelivered events, and pauses the number text broadcasts on failures', async () => {
    const warnPhone = '+15125550101';
    await seedText(warnPhone, 100, { undelivered: 4 }); // 400 bps: over 300 warn, under 1000 pause
    const bct = await textBroadcast();
    const other = await textBroadcast();
    const pausePhone = '+15125550102';
    await seedText(pausePhone, 100, { failed: 12 }, bct); // 1200 bps
    const r = await evaluateAlerts(w.owner);
    expect(r.fired).toContain(`TextFailRate:${warnPhone}:${DAY}`);
    expect(await stateOf(`TextFailRate:${warnPhone}:${DAY}`)).toMatchObject({ level: 'Warn' });
    expect(r.fired).toContain(`TextFailRate:${pausePhone}:${DAY}`);
    expect(await stateOf(`TextFailRate:${pausePhone}:${DAY}`)).toMatchObject({ level: 'Pause' });
    expect((await broadcastOf(bct)).status).toBe('Paused');
    expect(String((await broadcastOf(bct)).paused_reason).length).toBeGreaterThan(10);
    expect((await broadcastOf(other)).status).toBe('Sending');
  });

  it('respects MinVolume for numbers', async () => {
    const phone = '+15125550103';
    await seedText(phone, 60, { failed: 40 });
    const r = await evaluateAlerts(w.owner);
    expect(r.fired.filter((k) => k.includes(phone))).toEqual([]);
  });
});

describe('once per key per day', () => {
  it('sends one notification across two calls, again the next day, and escalates Warn to Pause', async () => {
    const d = await domain();
    const ids = await seedEmail(d.id, 200, { Bounced: 5 });
    const first = await evaluateAlerts(w.owner);
    expect(first.fired.filter((k) => k.includes(d.name))).toHaveLength(1);
    const again = await evaluateAlerts(w.owner, new Date(NOW.getTime() + 60 * 60_000));
    expect(again.fired.filter((k) => k.includes(d.name))).toEqual([]);
    expect(await notified(alice, d.id)).toHaveLength(1);
    expect(await rows(w.handle.db, sql`select 1 from "alert_state" where "key" like ${`%:${d.name}:%`}`)).toHaveLength(1);

    await events(ids, { Bounced: 12 }, 5); // now 17 of 200: 850 bps
    const worse = await evaluateAlerts(w.owner, new Date(NOW.getTime() + 2 * 60 * 60_000));
    expect(worse.fired).toContain(`BounceRate:${d.name}:${DAY}`);
    expect(await stateOf(`BounceRate:${d.name}:${DAY}`)).toMatchObject({ level: 'Pause' });
    expect(await notified(alice, d.id)).toHaveLength(2);

    const tomorrow = await evaluateAlerts(w.owner, new Date(NOW.getTime() + D));
    expect(tomorrow.fired).toContain(`BounceRate:${d.name}:2026-11-13`);
    expect(await notified(alice, d.id)).toHaveLength(3);
  });
});

describe('operational events', () => {
  it('notifies holders once per kind and id per day', async () => {
    const ids = { BroadcastPaused: `bct_${tag()}`, DomainVerifyFailed: `sdm_${tag()}`, MailboxNeedsAttention: `mbx_${tag()}` } as const;
    for (const [kind, id] of Object.entries(ids)) {
      await onOperationalEvent(w.owner, { kind: kind as keyof typeof ids, id });
      await onOperationalEvent(w.owner, { kind: kind as keyof typeof ids, id });
      expect(await notified(alice, id), kind).toHaveLength(1);
      expect(await notified(bob, id), kind).toHaveLength(0);
      expect(await stateOf(`${kind}:${id}:${DAY}`)).toMatchObject({ level: 'Event' });
      await onOperationalEvent(w.owner, { kind: kind as keyof typeof ids, id: `${id}-other` });
      expect(await notified(alice, `${id}-other`)).toHaveLength(1);
    }
    await onOperationalEvent({ ...w.owner, now: new Date(NOW.getTime() + D) }, { kind: 'BroadcastPaused', id: ids.BroadcastPaused });
    expect(await notified(alice, ids.BroadcastPaused)).toHaveLength(2);
  });

  it('titles say what happened and carry no person data', async () => {
    const id = `bct_${tag()}`;
    await onOperationalEvent(w.owner, { kind: 'BroadcastPaused', id });
    const [row] = await notified(alice, id);
    expect(String(row!.title).length).toBeGreaterThan(10);
    expect(String(row!.title) + String(row!.body)).not.toMatch(/@/);
  });
});

describe('mailbox scan', () => {
  it('notifies once per day for each mailbox that needs attention, and not for connected ones', async () => {
    const mk = (name: string, status: string) => create(w.owner, 'MailboxConnection', { Name: name, UserId: alice, Provider: 'Google', EmailAddress: `${tag()}@example.test`, Status: status }, SYS);
    const bad = await mk('Broken mailbox', 'Needs attention');
    const fine = await mk('Healthy mailbox', 'Connected');
    await evaluateAlerts(w.owner);
    await evaluateAlerts(w.owner, new Date(NOW.getTime() + 60 * 60_000));
    expect(await notified(alice, bad.Id as string)).toHaveLength(1);
    expect(await notified(bob, bad.Id as string)).toHaveLength(0);
    expect(await notified(alice, fine.Id as string)).toHaveLength(0);
  });
});

describe('a person resume', () => {
  it('stays resumed across later evaluations, including the next day', async () => {
    const d = await domain();
    const bct = await emailBroadcast();
    await seedEmail(d.id, 200, { Bounced: 15 }, bct); // 750 bps
    await evaluateAlerts(w.owner);
    expect((await broadcastOf(bct)).status).toBe('Paused');
    const resumedAt = new Date(NOW.getTime() + 30 * 60_000);
    await resumeBroadcast({ ...w.owner, now: resumedAt }, bct);
    expect((await broadcastOf(bct)).status).toBe('Sending');
    await evaluateAlerts(w.owner, new Date(NOW.getTime() + 60 * 60_000));
    expect((await broadcastOf(bct)).status).toBe('Sending');
    await evaluateAlerts(w.owner, new Date(NOW.getTime() + 26 * 60 * 60_000)); // a new day, rate still high
    expect((await broadcastOf(bct)).status).toBe('Sending');
  });

  it('is not paused again by sends from before the resume', async () => {
    const d = await domain();
    const bct = await emailBroadcast();
    await seedEmail(d.id, 200, { Bounced: 15 }, bct);
    await evaluateAlerts(w.owner);
    await resumeBroadcast({ ...w.owner, now: new Date(NOW.getTime() + 30 * 60_000) }, bct);
    // Same day, the alert escalates from Warn; nothing the broadcast sent since its resume exists, so it stays running.
    const dd = await domain();
    const other = await emailBroadcast();
    await seedEmail(dd.id, 200, { Bounced: 5 }, other);
    await evaluateAlerts(w.owner, new Date(NOW.getTime() + 60 * 60_000));
    expect((await broadcastOf(other)).status).toBe('Sending');
    expect((await broadcastOf(bct)).status).toBe('Sending');
  });
});

describe('hooks from the real paths', () => {
  it('notifies BroadcastPaused from the automatic broadcast pause', async () => {
    const s = await settingsRow(w.owner);
    await update(w.owner, 'MarketingSettings', s.Id as string, { PauseMinSample: 10 }, SYS);
    const d = await domain();
    const bct = await emailBroadcast();
    const ids = await seedEmail(d.id, 20, {}, bct);
    await ledger.update(w.owner, 'Send', ids.slice(0, 5), { ComplainedAt: new Date(NOW.getTime() - D / 2).toISOString() });
    const r = await checkAutoPause(w.owner, bct);
    expect(r.paused).toBe(true);
    expect(await notified(alice, bct)).toHaveLength(1);
    expect(await notified(bob, bct)).toHaveLength(0);
    await checkAutoPause(w.owner, bct); // already Paused: nothing more
    expect(await notified(alice, bct)).toHaveLength(1);
  });

  it('notifies DomainVerifyFailed from a failed verifySendingDomain', async () => {
    const d = await domain();
    await update(w.owner, 'SendingDomain', d.id, { DnsRecords: [{ host: `mail.${d.name}`, type: 'TXT', purpose: 'SPF', value: 'v=spf1 include:amazonses.com ~all' }] }, SYS).catch(() => undefined);
    const row = await verifySendingDomain(w.owner, d.id, { resolve: async () => [] });
    expect(row.Status).toBe('Failed');
    expect(await notified(alice, d.id)).toHaveLength(1);
    expect(await notified(bob, d.id)).toHaveLength(0);
    await verifySendingDomain(w.owner, d.id, { resolve: async () => [] });
    expect(await notified(alice, d.id)).toHaveLength(1);
  });
});

describe('job', () => {
  it('declares the p6.alerts schedule hourly: one slot per 60 minutes', async () => {
    expect(listSchedules()).toContain('p6.alerts');
    for (const name of listSchedules()) if (name !== 'p6.alerts') unschedule(name);
    const t0 = new Date('2026-11-12T16:05:00Z');
    expect((await tick(w.handle.db, { now: t0 })).scheduled).toBe(1);
    expect((await tick(w.handle.db, { now: new Date(t0.getTime() + 30 * 60_000) })).scheduled).toBe(0);
    expect((await tick(w.handle.db, { now: new Date(t0.getTime() + 60 * 60_000) })).scheduled).toBe(1);
  });
});
