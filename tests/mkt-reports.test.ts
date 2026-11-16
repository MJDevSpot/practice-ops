/** Package 2.12: campaigns, members, UTM, reports, per-recipient outcomes, sender health, timeline source. */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { PAGE_SIZE, recipientPageFor } from '../src/app/(app)/marketing/reports/ops';
import { timeline } from '../src/crm/timeline';
import { rows, type Row } from '../src/db/client';
import { campaignCalendar, createCampaign, noteCampaignActivity, utmFor } from '../src/marketing/campaigns';
import { BLOCK_REASONS, DEFER_REASONS } from '../src/marketing/objects';
import { broadcastReport, reasonSentence, recipientOutcomes, senderHealth, sequenceReport } from '../src/marketing/reports';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));

let w: World;
let mkt: Ctx;
let plain: Ctx;
let n = 0;
const tag = () => `R${++n}-${Math.random().toString(36).slice(2, 8)}`;

beforeAll(async () => {
  w = await world();
  mkt = (await addUser(w, 'Marta', 'Marketing')).ctx;
  plain = (await addUser(w, 'Dana', 'Delivery lead')).ctx;
});

const contact = (input: Row = {}) => create(w.owner, 'Contact', { LastName: tag(), Email: `${tag().toLowerCase()}@example.test`, ...input });
async function broadcast(extra: Row = {}): Promise<Row> {
  const email = await create(w.owner, 'Email', { Name: tag(), Kind: 'Plain', Class: 'Marketing', Subject: 'Hello' }, { system: true });
  return create(w.owner, 'Broadcast', { Name: tag(), EmailId: email.Id, ...extra }, { system: true });
}
let dedupe = 0;
async function send(c: Row, extra: Row = {}): Promise<string> {
  const [id] = await ledger.append(w.owner, 'Send', [{
    ContactId: c.Id, ToAddress: c.Email ?? 'nobody@example.test', Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent',
    SentAt: '2026-11-10T10:00:00Z', DedupeKey: `d${++dedupe}-${tag()}`, ...extra,
  }]);
  return id!;
}
async function event(sendId: string, type: string, extra: Row = {}): Promise<void> {
  await ledger.append(w.owner, 'MessageEvent', [{
    SendId: sendId, Type: type, Source: 'Ses', ProviderEventId: `e${++dedupe}-${tag()}`, OccurredAt: '2026-11-10T11:00:00Z', ...extra,
  }]);
}

describe('broadcast report', () => {
  it('counts from the ledger and excludes bots and machine opens', async () => {
    const b = await broadcast();
    const [c1, c2, c3, c4] = [await contact(), await contact(), await contact(), await contact()];
    const s1 = await send(c1, { BroadcastId: b.Id, Variant: 'A', DeliveredAt: '2026-11-10T10:01:00Z', UnsubscribedAt: '2026-11-10T12:00:00Z' });
    const s2 = await send(c2, { BroadcastId: b.Id, Variant: 'B', DeliveredAt: '2026-11-10T10:01:00Z', RepliedAt: '2026-11-10T13:00:00Z' });
    await send(c3, { BroadcastId: b.Id, Status: 'Blocked', BlockReason: 'unsubscribed_all', SentAt: null });
    await send(c4, { BroadcastId: b.Id, Status: 'Queued', SentAt: null });
    await event(s1, 'Opened');
    await event(s1, 'Opened');
    await event(s1, 'Opened', { IsBot: true });
    await event(s1, 'Clicked', { LinkIndex: 0 });
    await event(s2, 'Opened', { IsMachineOpen: true });
    await event(s2, 'Clicked', { IsBot: true });
    await event(s2, 'Opened');
    const r = await broadcastReport(mkt, b.Id as string);
    expect(r.totals).toMatchObject({ recipients: 4, queued: 1, blocked: 1, sent: 2, delivered: 2, bounced: 0, complained: 0, opened: 2, clicked: 1, unsubscribed: 1, replied: 1 });
    expect(r.byVariant.A).toMatchObject({ sent: 1, opened: 1, clicked: 1, unsubscribed: 1 });
    expect(r.byVariant.B).toMatchObject({ sent: 1, opened: 1, clicked: 0, replied: 1 });
  });

  it('counts skips by block reason', async () => {
    const b = await broadcast();
    for (const reason of ['frequency_capped', 'frequency_capped', 'unengaged']) {
      await send(await contact(), { BroadcastId: b.Id, Status: 'Blocked', BlockReason: reason, SentAt: null });
    }
    const r = await broadcastReport(mkt, b.Id as string);
    expect(r.skips).toEqual({ frequency_capped: 2, unengaged: 1 });
    expect(r.totals.blocked).toBe(3);
  });

  it('needs marketing.view', async () => {
    const b = await broadcast();
    expect(await code(broadcastReport(plain, b.Id as string))).toBe('PERMISSION_DENIED');
  });
});

describe('sequence report', () => {
  it('rolls up per step', async () => {
    const seq = await create(w.owner, 'Sequence', { Name: tag(), Kind: 'Marketing' }, { system: true });
    const c1 = await contact();
    const c2 = await contact();
    const enrol = async (c: Row) => (await ledger.append(w.owner, 'Enrollment', [{
      SequenceId: seq.Id, ContactId: c.Id, Kind: 'Marketing', Status: 'Active', StepNumber: 1, EnrolledAt: '2026-11-01T00:00:00Z',
    }]))[0]!;
    const e1 = await enrol(c1);
    const e2 = await enrol(c2);
    const a = await send(c1, { Origin: 'Sequence', EnrollmentId: e1, StepNumber: 1, RepliedAt: '2026-11-10T13:00:00Z' });
    await send(c2, { Origin: 'Sequence', EnrollmentId: e2, StepNumber: 1, BouncedAt: '2026-11-10T10:05:00Z', BounceType: 'Hard' });
    await send(c1, { Origin: 'Sequence', EnrollmentId: e1, StepNumber: 2 });
    await event(a, 'Clicked');
    await event(a, 'Clicked', { IsBot: true });
    const r = await sequenceReport(mkt, seq.Id as string);
    expect(r.steps).toEqual([
      { stepNumber: 1, sent: 2, replied: 1, bounced: 1, unsubscribed: 0, clicked: 1 },
      { stepNumber: 2, sent: 1, replied: 0, bounced: 0, unsubscribed: 0, clicked: 0 },
    ]);
  });
});

describe('recipient outcomes', () => {
  it('has a plain sentence for every block and defer reason', () => {
    const seen = new Set<string>();
    for (const reason of [...BLOCK_REASONS, ...DEFER_REASONS]) {
      const s = reasonSentence(reason, '2026-11-12T00:00:00Z');
      expect(s.length, reason).toBeGreaterThan(15);
      expect(s, reason).toMatch(/\.$/);
      expect(s, reason).not.toMatch(/[a-z]+_[a-z_]+/);
      seen.add(s);
    }
    expect(seen.size).toBe(BLOCK_REASONS.length + DEFER_REASONS.length);
  });

  it('explains a skipped contact and returns the latest event', async () => {
    const b = await broadcast();
    const c = await contact();
    await ledger.append(w.owner, 'ConsentEvent', [{
      ContactId: c.Id, EmailAddress: String(c.Email).toLowerCase(), Action: 'OptOut', Source: 'OneClick', Wording: 'Unsubscribed from all marketing email.', OccurredAt: '2026-11-12T09:00:00Z',
    }]);
    await send(c, { BroadcastId: b.Id, Status: 'Blocked', BlockReason: 'unsubscribed_all', SentAt: null });
    const sent = await contact();
    const s = await send(sent, { BroadcastId: b.Id });
    await event(s, 'Delivered');
    await event(s, 'Opened', { OccurredAt: '2026-11-10T12:00:00Z' });
    const out = await recipientOutcomes(mkt, { broadcastId: b.Id as string });
    expect(out).toHaveLength(2);
    const skipped = out.find((r) => r.ContactId === c.Id)!;
    expect(skipped).toMatchObject({ ToAddress: c.Email, Status: 'Blocked', ReasonCode: 'unsubscribed_all' });
    expect(skipped.Reason).toBe('Skipped: this address unsubscribed from all marketing email on 12 Nov 2026.');
    const ok = out.find((r) => r.ContactId === sent.Id)!;
    expect(ok.ReasonCode).toBeNull();
    expect((ok.LatestEvent as Row).Type).toBe('Opened');
    expect(await recipientOutcomes(mkt, { broadcastId: b.Id as string, status: 'Blocked' })).toHaveLength(1);
    const [first] = await recipientOutcomes(mkt, { broadcastId: b.Id as string, limit: 1 });
    const [second] = await recipientOutcomes(mkt, { broadcastId: b.Id as string, limit: 1, offset: 1 });
    expect([first!.Id, second!.Id].sort()).toEqual(out.map((r) => r.Id).sort());
    expect(await recipientOutcomes(mkt, { broadcastId: b.Id as string, offset: 2 })).toHaveLength(0);
    expect(await code(recipientOutcomes(plain, { contactId: c.Id as string }))).toBe('PERMISSION_DENIED');
  });
});

describe('sender health', () => {
  it('returns the last days oldest first', async () => {
    const d = await create(w.owner, 'SendingDomain', { Name: `${tag().toLowerCase()}.test`, Purpose: 'Sending' }, { system: true });
    await ledger.append(w.owner, 'SenderHealthDaily', [
      { SendingDomainId: d.Id, Day: '2026-11-11', Sent: 20 }, { SendingDomainId: d.Id, Day: '2026-11-09', Sent: 10 }, { SendingDomainId: d.Id, Day: '2026-10-01', Sent: 5 },
    ]);
    const r = await senderHealth(mkt, { domainId: d.Id as string, days: 7 });
    expect(r.map((x) => x.Day)).toEqual(['2026-11-09', '2026-11-11']);
  });
});

describe('campaigns', () => {
  it('computes a unique lower-case UtmCampaign with a numeric suffix on collision', async () => {
    const name = `Spring Launch! ${tag()}`;
    const a = await createCampaign(mkt, { name });
    const b = await createCampaign(mkt, { name });
    const c = await createCampaign(mkt, { name });
    const base = String(a.UtmCampaign);
    expect(base).toMatch(/^spring-launch-r\d+-[a-z0-9]+$/);
    expect(b.UtmCampaign).toBe(`${base}-2`);
    expect(c.UtmCampaign).toBe(`${base}-3`);
  });

  it('needs marketing.edit', async () => {
    expect(await code(createCampaign(plain, { name: tag() }))).toBe('PERMISSION_DENIED');
  });

  it('builds utm values from the campaign and asset', async () => {
    const camp = await createCampaign(mkt, { name: 'Autumn Webinar' });
    expect(utmFor(camp, { kind: 'email', name: 'Welcome Email #1' })).toEqual({
      utm_source: 'practice-ops', utm_medium: 'email', utm_campaign: camp.UtmCampaign, utm_content: 'welcome-email-1',
    });
    expect(utmFor(null, { kind: 'email', name: 'Hi' }).utm_campaign).toBe('none');
  });

  it('only moves member status forward', async () => {
    const camp = await createCampaign(mkt, { name: tag() });
    const c = await contact();
    const note = (status: string) => noteCampaignActivity(w.owner, { campaignId: camp.Id as string, contactIds: [c.Id as string], status });
    const status = async () => (await rows<{ s: string }>(w.owner.db, sql`select "status" as s from "campaign_member" where "campaign_id" = ${camp.Id as string} and "contact_id" = ${c.Id as string}`)).map((r) => r.s);
    await note('Targeted');
    expect(await status()).toEqual(['Targeted']);
    await note('Engaged');
    expect(await status()).toEqual(['Engaged']);
    await note('Sent');
    expect(await status()).toEqual(['Engaged']);
    await note('Converted');
    expect(await status()).toEqual(['Converted']);
  });

  it('lists scheduled broadcasts and active sequences with their campaign', async () => {
    const camp = await createCampaign(mkt, { name: tag() });
    const inside = await broadcast({ CampaignId: camp.Id, ScheduledAt: '2031-03-10T15:00:00Z' });
    const outside = await broadcast({ ScheduledAt: '2031-05-10T15:00:00Z' });
    const seq = await create(w.owner, 'Sequence', { Name: tag(), Kind: 'Marketing', CampaignId: camp.Id }, { system: true });
    await w.owner.db.execute(sql`update "sequence" set "status" = 'Active' where "id" = ${seq.Id as string}`);
    const cal = await campaignCalendar(mkt, { from: '2031-03-01', to: '2031-03-31' });
    expect(cal.find((r) => r.Id === inside.Id)).toMatchObject({ Type: 'Broadcast', CampaignId: camp.Id, CampaignName: camp.Name });
    expect(cal.find((r) => r.Id === seq.Id)).toMatchObject({ Type: 'Sequence', CampaignId: camp.Id });
    expect(cal.find((r) => r.Id === outside.Id)).toBeUndefined();
  });
});

describe('timeline source', () => {
  it('shows SES sends with their latest event on a contact, account and deal, not Gmail sends', async () => {
    const acct = await create(w.owner, 'Account', { Name: tag() });
    const c = await contact({ AccountId: acct.Id });
    const [st] = await rows<{ pid: string; sid: string }>(w.owner.db, sql`select p."id" as pid, s."id" as sid from "pipeline" p
      join "pipeline_stage" s on s."pipeline_id" = p."id" where p."name" = 'Sales' and s."name" = 'Qualification' and not s."is_deleted"`);
    const deal = await create(w.owner, 'Deal', { Name: tag(), AccountId: acct.Id, PrimaryContactId: c.Id, PipelineId: st!.pid, StageId: st!.sid, CloseDate: '2026-12-15' });
    const ses = await send(c, { SentAt: '2026-11-10T10:00:00Z' });
    await send(c, { Channel: 'Gmail', Origin: 'Sequence', SentAt: '2026-11-10T11:00:00Z' });
    await event(ses, 'Delivered');
    await event(ses, 'Clicked', { OccurredAt: '2026-11-10T12:00:00Z' });
    for (const [type, id] of [['Contact', c.Id], ['Account', acct.Id], ['Deal', deal.Id]] as const) {
      const t = await timeline(mkt, { type, id: id as string });
      const items = t.items.filter((i) => i.kind === 'email-send');
      expect(items.map((i) => i.id), type).toEqual([ses]);
      expect(items[0]!.at).toBe('2026-11-10T10:00:00.000Z');
      expect((items[0]!.record.LatestEvent as Row).Type).toBe('Clicked');
    }
  });

  it('honours the before cursor', async () => {
    const c = await contact();
    const first = await send(c, { SentAt: '2026-11-01T10:00:00Z' });
    const second = await send(c, { SentAt: '2026-11-02T10:00:00Z' });
    const page1 = await timeline(mkt, { type: 'Contact', id: c.Id as string, limit: 1 });
    expect(page1.items.map((i) => i.id)).toEqual([second]);
    const page2 = await timeline(mkt, { type: 'Contact', id: c.Id as string, limit: 1, before: page1.next! });
    expect(page2.items.map((i) => i.id)).toEqual([first]);
  });

  it('is empty for a user who can see the contact but lacks marketing.view', async () => {
    const c = await contact();
    await send(c);
    // Delivery lead has crm.view but not marketing.view; give it row access through a deal-free path: crm.viewAll via the owner is not
    // needed because the timeline source is checked on its own permission, so use a context that reads the contact.
    const viewer: Ctx = { ...mkt, actor: { ...mkt.actor, grants: new Map([...mkt.actor.grants].filter(([k]) => k !== 'marketing.view')) } };
    const t = await timeline(viewer, { type: 'Contact', id: c.Id as string });
    expect(t.items.filter((i) => i.kind === 'email-send')).toHaveLength(0);
    const asMarketing = await timeline(mkt, { type: 'Contact', id: c.Id as string });
    expect(asMarketing.items.filter((i) => i.kind === 'email-send')).toHaveLength(1);
  });
  it('pages the reports recipient view 100 at a time', async () => {
    expect(PAGE_SIZE).toBe(100);
    const b = await broadcast();
    const c = await contact();
    await ledger.append(w.owner, 'Send', Array.from({ length: 101 }, () => ({
      ContactId: c.Id, ToAddress: c.Email, Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent',
      SentAt: '2026-11-10T10:00:00Z', DedupeKey: `pg${++dedupe}-${tag()}`, BroadcastId: b.Id,
    })));
    const one = await recipientPageFor(mkt, { broadcastId: b.Id as string, page: 1 });
    const two = await recipientPageFor(mkt, { broadcastId: b.Id as string, page: 2 });
    expect(one.rows).toHaveLength(100);
    expect(one.hasMore).toBe(true);
    expect(two.rows).toHaveLength(1);
    expect(two.hasMore).toBe(false);
    expect(new Set([...one.rows, ...two.rows].map((r) => r.Id)).size).toBe(101);
  });
});
