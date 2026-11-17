/**
 * Phase 6 acceptance check 6 (package 6.X): deliverability alerts fire once per key per day and pause through the
 * existing path. A sending domain over the pause rate pauses its Sending broadcast with the same update and audit
 * action (`AutoPause`) the broadcast's own auto-pause makes, and notifies the alert recipients once; the hourly runs that
 * day add nothing; a person resumes it with the existing resume and it stays resumed; the next day is a new key.
 */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../../src/db/client';
import { grantPermission } from '../../src/domain/access';
import { resumeBroadcast } from '../../src/marketing/broadcast';
import { evaluateAlerts } from '../../src/ops/alerts';
import * as ledger from '../../src/platform/ledger';
import { create } from '../../src/platform/records';
import { addUser, world, type World } from '../helpers';

const SYS = { system: true } as const;
const NOW = new Date('2026-11-12T15:00:00Z');
const H = 3_600_000;
const D = 24 * H;
const at = (ms: number) => new Date(NOW.getTime() + ms);
let w: World;
let recipient: string;
let domainId = '';
const DOMAIN = 'mail.alerts-acceptance.test';
const KEY = `BounceRate:${DOMAIN}:2026-11-12`;
let broadcastId = '';

const notifications = () => rows<Row>(w.handle.db, sql`select * from "notification" where "user_id" = ${recipient} and "target_id" = ${domainId} order by "created_date"`);
const broadcast = async () => (await rows<Row>(w.handle.db, sql`select "status", "paused_reason" from "broadcast" where "id" = ${broadcastId}`))[0]!;

beforeAll(async () => {
  w = await world(NOW.toISOString());
  const u = await addUser(w, 'Morgan', 'Contributor');
  recipient = u.user.Id as string;
  await grantPermission(w.owner, { user: recipient, permission: 'marketing.configure' });
  domainId = (await create(w.owner, 'SendingDomain', { Name: DOMAIN, Purpose: 'Sending', Status: 'Verified' }, SYS)).Id as string;
  const email = await create(w.owner, 'Email', { Name: 'Alert acceptance email', Kind: 'Plain', Class: 'Operational', Subject: 'Hello' }, SYS);
  broadcastId = (await create(w.owner, 'Broadcast', { Name: 'Alert acceptance broadcast', EmailId: email.Id, Status: 'Sending' }, SYS)).Id as string;
  const contactId = (await create(w.owner, 'Contact', { FirstName: 'Al', LastName: 'Acceptance', Email: 'al.acceptance@example.test' }, SYS)).Id as string;
  const sends = await ledger.append(w.owner, 'Send', Array.from({ length: 200 }, (_, i) => ({
    ContactId: contactId, ToAddress: `r${i}@example.test`, Origin: 'Broadcast', Class: 'Operational', Channel: 'Ses', Status: 'Sent', SendingDomainId: domainId,
    BroadcastId: broadcastId, SentAt: new Date(NOW.getTime() - D).toISOString(), DedupeKey: `alert-accept:${i}`,
  })));
  // 15 hard bounces of 200: 750 basis points, over the default pause rate.
  await ledger.append(w.owner, 'MessageEvent', sends.slice(0, 15).map((s, i) => ({
    SendId: s, Type: 'Bounced', BounceType: 'Hard', Source: 'Ses', ProviderEventId: `alert-accept-pe-${i}`, OccurredAt: new Date(NOW.getTime() - D / 2).toISOString(),
  })));
}, 60_000);

describe('check 6: alerts fire once per key per day and pause through the existing path', () => {
  it('the first run fires the Pause alert, pauses the broadcast as an AutoPause and notifies once', async () => {
    const r = await evaluateAlerts(w.owner, NOW);
    expect(r.fired.filter((k) => k.includes(DOMAIN))).toEqual([KEY]);
    const [state] = await rows<Row>(w.handle.db, sql`select * from "alert_state" where "key" = ${KEY}`);
    expect(state).toMatchObject({ level: 'Pause' });
    const b = await broadcast();
    expect(b.status).toBe('Paused');
    expect(String(b.paused_reason)).toMatch(/\S{10,}/);
    const audit = await rows<Row>(w.handle.db, sql`select "action", "after" from "audit_event" where "record_id" = ${broadcastId} and "action" = 'AutoPause'`);
    expect(audit).toHaveLength(1);
    expect(await notifications()).toHaveLength(1);
  });

  it('the hourly runs the same day fire nothing more and notify no one again', async () => {
    for (let h = 1; h <= 3; h++) expect((await evaluateAlerts(w.owner, at(h * H))).fired.filter((k) => k.includes(DOMAIN))).toEqual([]);
    expect(await rows(w.handle.db, sql`select 1 from "alert_state" where "key" like ${`%:${DOMAIN}:%`}`)).toHaveLength(1);
    expect(await notifications()).toHaveLength(1);
  });

  it('a person resumes through the existing resume, and the broadcast stays resumed', async () => {
    await resumeBroadcast({ ...w.owner, now: at(4 * H) }, broadcastId);
    expect((await broadcast()).status).toBe('Sending');
    await evaluateAlerts(w.owner, at(5 * H));
    expect((await broadcast()).status).toBe('Sending');
    expect(await rows(w.handle.db, sql`select 1 from "audit_event" where "record_id" = ${broadcastId} and "action" = 'AutoPause'`)).toHaveLength(1);
  });

  it('the next day is a new key: one more alert and one more notification', async () => {
    const r = await evaluateAlerts(w.owner, at(D));
    expect(r.fired.filter((k) => k.includes(DOMAIN))).toEqual([`BounceRate:${DOMAIN}:2026-11-13`]);
    expect((await evaluateAlerts(w.owner, at(D + H))).fired.filter((k) => k.includes(DOMAIN))).toEqual([]);
    expect(await notifications()).toHaveLength(2);
    expect((await broadcast()).status).toBe('Sending');
  });
});
