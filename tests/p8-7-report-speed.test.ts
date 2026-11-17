/** Package P8.7: the broadcast and campaign reports answer from fewer, grouped statements with exactly the old numbers. */
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Row } from '../src/db/client';
import { createTextTemplate } from '../src/marketing/sms-content';
import { _legacyBroadcastReport, _legacyCampaignReport, broadcastReport, campaignReport } from '../src/marketing/reports';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, remove } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let mkt: Ctx;
let plain: Ctx;
let n = 0;
const tag = () => `P87${++n}-${Math.random().toString(36).slice(2, 8)}`;
const ids: { camp: string; small: string; other: string; bcs: string[]; text: string; empty: string } = { camp: '', small: '', other: '', bcs: [], text: '', empty: '' };

async function contact(): Promise<Row> {
  return create(w.owner, 'Contact', { LastName: tag(), Email: `${tag().toLowerCase()}@example.test` });
}
async function send(c: Row, extra: Row): Promise<string> {
  const [id] = await ledger.append(w.owner, 'Send', [{
    ContactId: c.Id, ToAddress: c.Email, Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent',
    SentAt: '2026-11-10T10:00:00Z', DedupeKey: `p87-${tag()}`, ...extra,
  }]);
  return id!;
}
async function event(sendId: string, type: string, extra: Row = {}): Promise<void> {
  await ledger.append(w.owner, 'MessageEvent', [{ SendId: sendId, Type: type, Source: 'Ses', ProviderEventId: `p87e-${tag()}`, OccurredAt: '2026-11-10T11:00:00Z', ...extra }]);
}

beforeAll(async () => {
  w = await world();
  mkt = (await addUser(w, 'Marta', 'Marketing')).ctx;
  plain = (await addUser(w, 'Dana', 'Delivery lead')).ctx;
  const camp = (await create(w.owner, 'Campaign', { Name: tag() }, SYS)).Id as string;
  const small = (await create(w.owner, 'Campaign', { Name: tag() }, SYS)).Id as string;
  const other = (await create(w.owner, 'Campaign', { Name: tag() }, SYS)).Id as string;
  const email = (await create(w.owner, 'Email', { Name: tag(), Kind: 'Plain', Class: 'Marketing', Subject: 'Hello' }, SYS)).Id;
  const bc = async (extra: Row) => (await create(w.owner, 'Broadcast', { Name: tag(), EmailId: email, ...extra }, SYS)).Id as string;
  const tpl = (await createTextTemplate(w.owner, { name: tag(), body: 'A quick tip from the team this week.' })).Id as string;

  // Campaign: an A/B email (with null and empty variants), a busy email (every status, every outcome), an email with no
  // Sends, a text broadcast, a deleted broadcast, and broadcasts in other campaigns whose rows must not leak in.
  const ab = await bc({ CampaignId: camp, ScheduledAt: '2026-11-01T10:00:00Z', Status: 'Sent' });
  const busy = await bc({ CampaignId: camp, ScheduledAt: '2026-11-02T10:00:00Z', Status: 'Sent' });
  const empty = await bc({ CampaignId: camp });
  const text = (await create(w.owner, 'Broadcast', { Name: tag(), Medium: 'Text', TextTemplateId: tpl, CampaignId: camp, ScheduledAt: '2026-11-03T10:00:00Z' }, SYS)).Id as string;
  const gone = await bc({ CampaignId: camp });
  const smallOne = await bc({ CampaignId: small });
  const elsewhere = await bc({ CampaignId: other });
  ids.camp = camp; ids.small = small; ids.other = other; ids.bcs = [ab, busy, empty, text, smallOne, elsewhere]; ids.text = text; ids.empty = empty;

  const cs: Row[] = [];
  for (let i = 0; i < 6; i++) cs.push(await contact());

  // A/B: variants A, B, null and '' (the last two both report as "default"); human, machine and bot events.
  const a1 = await send(cs[0]!, { BroadcastId: ab, Variant: 'A', DeliveredAt: '2026-11-10T10:01:00Z' });
  const a2 = await send(cs[1]!, { BroadcastId: ab, Variant: 'A', DeliveredAt: '2026-11-10T10:01:00Z', RepliedAt: '2026-11-10T13:00:00Z' });
  const b1 = await send(cs[2]!, { BroadcastId: ab, Variant: 'B', DeliveredAt: '2026-11-10T10:01:00Z' });
  const d1 = await send(cs[3]!, { BroadcastId: ab, Variant: null });
  const d2 = await send(cs[4]!, { BroadcastId: ab, Variant: '' });
  await event(a1, 'Opened'); await event(a1, 'Opened'); await event(a1, 'Opened', { IsMachineOpen: true });
  await event(a1, 'Clicked', { LinkIndex: 0 }); await event(a1, 'Clicked', { LinkIndex: 1 }); await event(a1, 'Clicked', { LinkIndex: 0 });
  await event(a2, 'Opened', { IsMachineOpen: true }); // machine open only: not opened
  await event(a2, 'Clicked', { IsBot: true }); // bot click only: not clicked
  await event(b1, 'Opened', { IsBot: true }); await event(b1, 'Opened'); await event(b1, 'Delivered');
  await event(d1, 'Clicked'); // a click with no open
  await event(d2, 'Opened', { IsMachineOpen: true, IsBot: true });

  // Busy: every Send status, skip reasons including a null reason, bounce, complaint, unsubscribe, reply.
  const statuses = ['Queued', 'Blocked', 'Sending', 'Sent', 'Unknown', 'Failed', 'Cancelled'];
  for (const [i, st] of statuses.entries()) await send(cs[i % 6]!, { BroadcastId: busy, Status: st, SentAt: st === 'Sent' ? '2026-11-10T10:00:00Z' : null });
  for (const reason of ['unsubscribed_all', 'frequency_capped', 'frequency_capped', null, 'suppressed_hard_bounce']) {
    await send(cs[0]!, { BroadcastId: busy, Status: 'Blocked', BlockReason: reason, SentAt: null, Variant: reason === 'frequency_capped' ? 'B' : 'A' });
  }
  const bounced = await send(cs[1]!, { BroadcastId: busy, BouncedAt: '2026-11-10T10:02:00Z', BounceType: 'Hard' });
  const complained = await send(cs[2]!, { BroadcastId: busy, DeliveredAt: '2026-11-10T10:01:00Z', ComplainedAt: '2026-11-10T12:00:00Z' });
  const unsub = await send(cs[3]!, { BroadcastId: busy, DeliveredAt: '2026-11-10T10:01:00Z', UnsubscribedAt: '2026-11-10T12:00:00Z', Variant: 'B' });
  const replied = await send(cs[4]!, { BroadcastId: busy, DeliveredAt: '2026-11-10T10:01:00Z', RepliedAt: '2026-11-10T13:00:00Z' });
  await event(bounced, 'Bounced', { BounceType: 'Hard' });
  await event(complained, 'Opened'); await event(complained, 'Complained');
  await event(unsub, 'Opened'); await event(unsub, 'Clicked'); await event(unsub, 'Clicked'); await event(unsub, 'Unsubscribed');
  await event(replied, 'Opened', { IsMachineOpen: true }); await event(replied, 'Clicked');

  // Text: delivered, undelivered, a human and a bot click, a reply event, a STOP after the send.
  const tsend = async (c: Row, phone: string, extra: Row) => (await ledger.append(w.owner, 'Send', [{
    ContactId: c.Id, Medium: 'Text', ToPhone: phone, Origin: 'Broadcast', Class: 'Marketing', Channel: 'Twilio', Status: 'Sent',
    SentAt: '2026-11-10T10:00:00Z', DedupeKey: `p87t-${tag()}`, BroadcastId: text, ...extra,
  }]))[0]!;
  const t1 = await tsend(cs[0]!, '+15125550181', {});
  const t2 = await tsend(cs[1]!, '+15125550182', { Status: 'Failed' });
  const t3 = await tsend(cs[2]!, '+15125550183', {});
  await tsend(cs[3]!, '+15125550184', { Status: 'Blocked', BlockReason: 'no_text_consent', SentAt: null });
  await tsend(cs[4]!, '+15125550185', { Status: 'Queued', SentAt: null });
  await event(t1, 'Delivered', { Source: 'Twilio' }); await event(t1, 'Clicked', { Source: 'Own' }); await event(t1, 'Clicked', { Source: 'Own', IsBot: true });
  await event(t2, 'Undelivered', { Source: 'Twilio' });
  await event(t3, 'Delivered', { Source: 'Twilio' }); await event(t3, 'Replied', { Source: 'Twilio' });
  await ledger.append(w.owner, 'TextConsentEvent', [{ Phone: '+15125550183', Action: 'OptOut', Source: 'Keyword', Wording: 'STOP', OccurredAt: '2026-11-10T12:00:00Z' }]);

  // Deleted broadcast with Sends; other campaigns with Sends.
  await send(cs[5]!, { BroadcastId: gone });
  await remove(w.owner, 'Broadcast', gone, SYS);
  const s1 = await send(cs[5]!, { BroadcastId: smallOne, Variant: 'A' });
  await event(s1, 'Opened');
  const s2 = await send(cs[5]!, { BroadcastId: elsewhere });
  await event(s2, 'Clicked');
});

/** Runs fn with a ctx whose db records the SQL text of every statement. */
async function recorded<T>(fn: (ctx: Ctx) => Promise<T>): Promise<{ result: T; sql: string[] }> {
  const log: string[] = [];
  const dialect = new PgDialect();
  const db = new Proxy(mkt.db, {
    get(t, p, r) {
      const v = Reflect.get(t, p, r);
      if (p !== 'execute') return v;
      return (q: Parameters<typeof dialect.sqlToQuery>[0]) => { log.push(dialect.sqlToQuery(q).sql); return (v as (x: unknown) => unknown).call(t, q); };
    },
  });
  const result = await fn({ ...mkt, db } as Ctx);
  return { result, sql: log };
}

describe('P8.7: same numbers as the P7 reports', () => {
  it('every broadcast report equals the legacy report, key order included', async () => {
    for (const id of ids.bcs) {
      const now = await broadcastReport(mkt, id);
      const old = await _legacyBroadcastReport(mkt, id);
      expect(now, id).toEqual(old);
      expect(JSON.stringify(now), id).toBe(JSON.stringify(old));
    }
  });

  it('the seed exercises what it should (sanity on the legacy numbers)', async () => {
    const ab = await _legacyBroadcastReport(mkt, ids.bcs[0]!);
    expect(ab.totals).toMatchObject({ recipients: 5, opened: 2, clicked: 2, delivered: 3, replied: 1 });
    expect(Object.keys(ab.byVariant)).toEqual(['A', 'B', 'default']);
    const busy = await _legacyBroadcastReport(mkt, ids.bcs[1]!);
    expect(busy.skips).toEqual({ frequency_capped: 2, suppressed_hard_bounce: 1, unsubscribed_all: 1, unknown: 2 });
    expect(busy.totals).toMatchObject({ bounced: 1, complained: 1, unsubscribed: 1, replied: 1, opened: 2, clicked: 2 });
    const t = await _legacyBroadcastReport(mkt, ids.text);
    expect(t.totals).toMatchObject({ recipients: 5, sent: 3, delivered: 2, bounced: 1, clicked: 1, replied: 1, stopped: 1 });
    expect((await _legacyBroadcastReport(mkt, ids.empty)).totals.recipients).toBe(0);
  });

  it('every campaign report equals the legacy report, order and keys included', async () => {
    for (const id of [ids.camp, ids.small, ids.other]) {
      const now = await campaignReport(mkt, id);
      const old = await _legacyCampaignReport(mkt, id);
      expect(now, id).toEqual(old);
      expect(JSON.stringify(now), id).toBe(JSON.stringify(old));
    }
    expect((await campaignReport(mkt, ids.camp)).broadcasts).toHaveLength(4);
  });

  it('a campaign with no broadcasts reports none', async () => {
    const empty = (await create(w.owner, 'Campaign', { Name: tag() }, SYS)).Id as string;
    expect(await campaignReport(mkt, empty)).toEqual(await _legacyCampaignReport(mkt, empty));
  });

  it('permissions and missing records are unchanged', async () => {
    expect(await code(broadcastReport(plain, ids.bcs[0]!))).toBe('PERMISSION_DENIED');
    expect(await code(campaignReport(plain, ids.camp))).toBe('PERMISSION_DENIED');
    expect(await code(broadcastReport(mkt, 'bct_missing'))).toBe(await code(_legacyBroadcastReport(mkt, 'bct_missing')));
    expect(await code(campaignReport(mkt, 'cmp_missing'))).toBe('NOT_FOUND');
  });
});

describe('P8.7: fewer statements', () => {
  it('an email broadcast report reads message_event in one statement, not two', async () => {
    const { result, sql: log } = await recorded((c) => broadcastReport(c, ids.bcs[0]!));
    expect(result.totals.recipients).toBe(5);
    expect(log.filter((s) => /"message_event"/.test(s))).toHaveLength(1);
  });

  it('a campaign report runs a fixed number of statements, not a set per broadcast', async () => {
    const big = await recorded((c) => campaignReport(c, ids.camp));
    const one = await recorded((c) => campaignReport(c, ids.small));
    expect(big.result.broadcasts).toHaveLength(4);
    expect(one.result.broadcasts).toHaveLength(1);
    // The four-broadcast campaign (one text) costs at most one statement more than the one-broadcast campaign: the text one.
    expect(big.sql.length).toBeLessThanOrEqual(one.sql.length + 1);
    expect(big.sql.filter((s) => /"message_event"/.test(s)).length).toBeLessThanOrEqual(2);
  });
});
