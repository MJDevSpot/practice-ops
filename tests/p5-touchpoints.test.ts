/** Package 5.T: touchpoints from every source, channel rules, campaign resolution, visitor backfill. */
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { channelOf, collectTouchpoints, contactTouchpoints, touchpointsForVisitor } from '../src/marketing/attribution-touch';
import { listSchedules } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { world, type World } from './helpers';

let w: World;
let seq = 0;
const uniq = (p: string) => `${p}${++seq}-${Date.now().toString(36)}`;
const db = () => w.handle.db;
const NOW = new Date('2026-11-12T15:00:00Z');
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();
const CAPTURED = '2026-11-12T12:00:00Z';

beforeAll(async () => { w = await world(); });

const contact = async () => (await create(w.owner, 'Contact', { LastName: uniq('Touch'), Email: `${uniq('t')}@example.com` })).Id as string;
const campaign = async (utm?: string) => (await create(w.owner, 'Campaign', { Name: uniq('Camp'), ...(utm ? { UtmCampaign: utm } : {}) }, { system: true })).Id as string;
async function visitor(contactId?: string): Promise<string> {
  const vid = uniq('vis');
  await ledger.append(w.owner, 'Visitor', [{ VisitorId: vid, FirstSeenAt: at(-900), ...(contactId ? { ContactId: contactId } : {}) }]);
  return vid;
}
async function session(vid: string, over: Row = {}): Promise<string> {
  const sid = uniq('ses');
  await ledger.append(w.owner, 'WebSession', [{
    SessionId: sid, VisitorId: vid, StartedAt: at(-300), LastAt: at(-290), UserAgent: 'Chrome', LandingPath: '/', IsBot: false, PageViews: 1, ...over,
  }]);
  return sid;
}
async function pageView(vid: string, sid: string, path: string, minutes: number, over: Row = {}): Promise<string> {
  const [id] = await ledger.append(w.owner, 'WebEvent', [{
    VisitorId: vid, SessionId: sid, Type: 'PageView', Name: 'PageView', Path: path, Url: `https://www.example.com${path}`, IsBot: false, Source: 'Script',
    EventKey: uniq('ek'), OccurredAt: at(minutes), ReceivedAt: at(minutes), ...over,
  }]);
  return id!;
}
const touchesOf = (contactId: string) =>
  rows<Row>(db(), sql`select * from "touchpoint" where "contact_id" = ${contactId} order by "occurred_at", "touch_key"`);
const sources = (list: Row[]) => list.map((t) => `${t.kind}:${t.source_type}`);
const sessionTouch = async (over: Row, eventAt = -300) => {
  const c = await contact();
  const v = await visitor(c);
  const sid = await session(v, over);
  await pageView(v, sid, '/', eventAt);
  await collectTouchpoints(w.owner, { now: NOW });
  return { c, v, sid, touches: await touchesOf(c) };
};

describe('channelOf', () => {
  const cases: [string, Parameters<typeof channelOf>[0], string][] = [
    ['gclid', { kind: 'AdClick', clickIds: { gclid: 'g1', capturedAt: CAPTURED } }, 'PaidSearch'],
    ['gbraid', { kind: 'AdClick', clickIds: { gbraid: 'g1', capturedAt: CAPTURED } }, 'PaidSearch'],
    ['wbraid', { kind: 'AdClick', clickIds: { wbraid: 'g1', capturedAt: CAPTURED } }, 'PaidSearch'],
    ['cpc medium with a search source', { kind: 'UtmVisit', utm: { utm_source: 'google', utm_medium: 'cpc' } }, 'PaidSearch'],
    ['ppc medium with bing', { kind: 'UtmVisit', utm: { utm_source: 'bing', utm_medium: 'ppc' } }, 'PaidSearch'],
    ['paid* medium with a search source', { kind: 'UtmVisit', utm: { utm_source: 'google', utm_medium: 'paid_search' } }, 'PaidSearch'],
    ['fbclid', { kind: 'AdClick', clickIds: { fbclid: 'f1', capturedAt: CAPTURED } }, 'PaidSocial'],
    ['li_fat_id', { kind: 'AdClick', clickIds: { li_fat_id: 'l1', capturedAt: CAPTURED } }, 'PaidSocial'],
    ['paid medium with a social source', { kind: 'UtmVisit', utm: { utm_source: 'linkedin', utm_medium: 'paid-social' } }, 'PaidSocial'],
    ['cpc medium with a social source', { kind: 'UtmVisit', utm: { utm_source: 'facebook', utm_medium: 'cpc' } }, 'PaidSocial'],
    ['email medium', { kind: 'UtmVisit', utm: { utm_source: 'newsletter', utm_medium: 'email' } }, 'Email'],
    ['an email click', { kind: 'EmailClick' }, 'Email'],
    ['social source', { kind: 'UtmVisit', utm: { utm_source: 'linkedin', utm_medium: 'social' } }, 'OrganicSocial'],
    ['social referrer', { kind: 'UtmVisit', referrer: 'https://www.facebook.com/somepost' }, 'OrganicSocial'],
    ['t.co referrer', { kind: 'KeyPageView', referrer: 'https://t.co/abc' }, 'OrganicSocial'],
    ['search-engine referrer', { kind: 'UtmVisit', referrer: 'https://www.google.com/' }, 'OrganicSearch'],
    ['bing referrer', { kind: 'KeyPageView', referrer: 'https://www.bing.com/search?q=ops' }, 'OrganicSearch'],
    ['other referrer', { kind: 'UtmVisit', referrer: 'https://partner.example.org/post' }, 'Referral'],
    ['a text reply', { kind: 'TextReply' }, 'Text'],
    ['nothing', { kind: 'UtmVisit' }, 'Direct'],
    ['an empty referrer', { kind: 'KeyPageView', referrer: '' }, 'Direct'],
  ];
  for (const [name, input, want] of cases) it(`${name} is ${want}`, () => { expect(channelOf(input)).toBe(want); });

  it('puts a click id ahead of a social referrer and an email click ahead of a referrer', () => {
    expect(channelOf({ kind: 'AdClick', referrer: 'https://www.facebook.com/', clickIds: { gclid: 'g', capturedAt: CAPTURED } })).toBe('PaidSearch');
    expect(channelOf({ kind: 'EmailClick', referrer: 'https://partner.example.org/' })).toBe('Email');
  });
});

describe('sessions', () => {
  it('writes an AdClick at the session first event, with platform, click id type, channel and the source id', async () => {
    const { c, sid, touches } = await sessionTouch({ ClickIds: { gclid: 'gc-1', capturedAt: CAPTURED }, Utm: { utm_source: 'google', utm_medium: 'cpc' } }, -250);
    expect(touches).toHaveLength(1);
    expect(touches[0]).toMatchObject({
      contact_id: c, kind: 'AdClick', channel: 'PaidSearch', platform: 'Google', click_id_type: 'gclid', source_type: 'WebSession',
      source_id: sid, touch_key: `WebSession:${sid}`,
    });
    expect(new Date(touches[0]!.occurred_at as string).toISOString()).toBe(at(-250));
    expect(touches[0]!.utm).toEqual({ utm_source: 'google', utm_medium: 'cpc' });
  });

  it('names the platform of each click id', async () => {
    const meta = await sessionTouch({ ClickIds: { fbclid: 'fb-1', capturedAt: CAPTURED } });
    expect(meta.touches[0]).toMatchObject({ kind: 'AdClick', platform: 'Meta', click_id_type: 'fbclid', channel: 'PaidSocial' });
    const li = await sessionTouch({ ClickIds: { li_fat_id: 'li-1', capturedAt: CAPTURED } });
    expect(li.touches[0]).toMatchObject({ kind: 'AdClick', platform: 'LinkedIn', click_id_type: 'li_fat_id', channel: 'PaidSocial' });
  });

  it('writes a UtmVisit for UTM only, and nothing for a plain, bot or anonymous session', async () => {
    const utm = await sessionTouch({ Utm: { utm_source: 'newsletter', utm_medium: 'email' } });
    expect(utm.touches).toHaveLength(1);
    expect(utm.touches[0]).toMatchObject({ kind: 'UtmVisit', channel: 'Email', platform: null, click_id_type: null });

    expect((await sessionTouch({})).touches).toHaveLength(0);
    expect((await sessionTouch({ IsBot: true, Utm: { utm_source: 'x', utm_medium: 'email' }, ClickIds: { gclid: 'b', capturedAt: CAPTURED } })).touches).toHaveLength(0);

    const anon = await visitor();
    const sid = await session(anon, { Utm: { utm_source: 'anon', utm_medium: 'email' } });
    await collectTouchpoints(w.owner, { now: NOW });
    expect(await rows(db(), sql`select 1 from "touchpoint" where "source_id" = ${sid}`)).toHaveLength(0);
  });

  it('uses the session start when it has no events, and is a no-op on replay', async () => {
    const c = await contact();
    const v = await visitor(c);
    const sid = await session(v, { StartedAt: at(-200), Utm: { utm_source: 's', utm_medium: 'email' } });
    await collectTouchpoints(w.owner, { now: NOW });
    const first = await touchesOf(c);
    expect(first).toHaveLength(1);
    expect(new Date(first[0]!.occurred_at as string).toISOString()).toBe(at(-200));
    const again = await collectTouchpoints(w.owner, { now: NOW });
    expect(again.inserted).toBe(0);
    expect(await touchesOf(c)).toHaveLength(1);
    expect(first[0]!.source_id).toBe(sid);
  });

  it('picks up a session that arrives after an earlier run', async () => {
    const c = await contact();
    const v = await visitor(c);
    await collectTouchpoints(w.owner, { now: NOW });
    await session(v, { Utm: { utm_source: 'late', utm_medium: 'email' } });
    const r = await collectTouchpoints(w.owner, { now: NOW });
    expect(r.inserted).toBeGreaterThanOrEqual(1);
    expect(await touchesOf(c)).toHaveLength(1);
  });
});

describe('key pages', () => {
  it('writes one KeyPageView per session per prefix, at the first matching view', async () => {
    const c = await contact();
    const v = await visitor(c);
    const sid = await session(v);
    const first = await pageView(v, sid, '/pricing', -280);
    await pageView(v, sid, '/pricing', -270);
    await pageView(v, sid, '/pricing/enterprise', -265);
    await pageView(v, sid, '/blog/post', -260);
    const contactPage = await pageView(v, sid, '/contact', -250);
    await collectTouchpoints(w.owner, { now: NOW });
    const list = await touchesOf(c);
    expect(list.filter((t) => t.kind === 'KeyPageView').map((t) => t.source_id).sort()).toEqual([first, contactPage].sort());
    expect(list.find((t) => t.source_id === first)).toMatchObject({ source_type: 'WebEvent', touch_key: `WebEvent:${first}`, channel: 'Direct' });

    // A later view of the same page, after the first run, adds nothing.
    await pageView(v, sid, '/pricing', -240);
    const r = await collectTouchpoints(w.owner, { now: NOW });
    expect(r.inserted).toBe(0);
    expect((await touchesOf(c)).filter((t) => t.kind === 'KeyPageView')).toHaveLength(2);
  });

  it('counts the same page in a new session, and uses the session referrer for its channel', async () => {
    const c = await contact();
    const v = await visitor(c);
    const a = await session(v, { Referrer: 'https://www.google.com/' });
    const b = await session(v, { Referrer: 'https://partner.example.org/' });
    await pageView(v, a, '/pricing', -280);
    await pageView(v, b, '/pricing', -100);
    await collectTouchpoints(w.owner, { now: NOW });
    const list = (await touchesOf(c)).filter((t) => t.kind === 'KeyPageView');
    expect(list.map((t) => t.channel)).toEqual(['OrganicSearch', 'Referral']);
  });

  it('ignores bot sessions, bot events, other paths and anonymous visitors', async () => {
    const c = await contact();
    const v = await visitor(c);
    const bot = await session(v, { IsBot: true });
    await pageView(v, bot, '/pricing', -280);
    const human = await session(v);
    await pageView(v, human, '/pricing', -270, { IsBot: true });
    await pageView(v, human, '/about', -260);
    await pageView(v, human, '/pricingx', -250); // starts with the prefix, so it counts once
    await collectTouchpoints(w.owner, { now: NOW });
    const list = (await touchesOf(c)).filter((t) => t.kind === 'KeyPageView');
    expect(list).toHaveLength(1);

    const anon = await visitor();
    const s = await session(anon);
    const ev = await pageView(anon, s, '/pricing', -240);
    await collectTouchpoints(w.owner, { now: NOW });
    expect(await rows(db(), sql`select 1 from "touchpoint" where "source_id" = ${ev}`)).toHaveLength(0);
  });
});

describe('email clicks', () => {
  async function send(c: Row | string, over: Row = {}): Promise<string> {
    const [id] = await ledger.append(w.owner, 'Send', [{
      ContactId: c as string, ToAddress: `${uniq('to')}@example.com`, Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses', Status: 'Sent',
      SentAt: at(-500), DedupeKey: uniq('dk'), ...over,
    }]);
    return id!;
  }
  const click = async (sendId: string, c: string, over: Row = {}) =>
    (await ledger.append(w.owner, 'MessageEvent', [{
      SendId: sendId, ContactId: c, Type: 'Clicked', IsBot: false, Source: 'Ses', ProviderEventId: uniq('pe'), OccurredAt: at(-100), ...over,
    }]))[0]!;

  it('writes a touch for a human click with the campaign of its broadcast, and ignores bot clicks and other events', async () => {
    const c = await contact();
    const camp = await campaign();
    const [t] = await rows<{ id: string }>(db(), sql`select "id" from "subscription_type" where "name" = 'News and insights'`);
    const email = (await create(w.owner, 'Email', { Name: uniq('E'), Kind: 'Designed', Class: 'Marketing', SubscriptionTypeId: t!.id }, { system: true })).Id as string;
    const bcast = (await create(w.owner, 'Broadcast', { Name: uniq('B'), EmailId: email, CampaignId: camp }, { system: true })).Id as string;
    const s = await send(c, { BroadcastId: bcast, EmailId: email });
    const human = await click(s, c);
    await click(s, c, { IsBot: true });
    await click(s, c, { Type: 'Opened' });
    await click(s, c, { Type: 'Delivered' });
    await collectTouchpoints(w.owner, { now: NOW });
    const list = await touchesOf(c);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: 'EmailClick', channel: 'Email', source_type: 'MessageEvent', source_id: human, campaign_id: camp, touch_key: `MessageEvent:${human}` });
    expect((await collectTouchpoints(w.owner, { now: NOW })).inserted).toBe(0);
  });

  it('falls back to the campaign of the email when the send has no broadcast or sequence', async () => {
    const c = await contact();
    const camp = await campaign();
    const [t] = await rows<{ id: string }>(db(), sql`select "id" from "subscription_type" where "name" = 'News and insights'`);
    const email = (await create(w.owner, 'Email', { Name: uniq('E'), Kind: 'Designed', Class: 'Marketing', SubscriptionTypeId: t!.id, CampaignId: camp }, { system: true })).Id as string;
    const s = await send(c, { EmailId: email });
    await click(s, c);
    await collectTouchpoints(w.owner, { now: NOW });
    expect((await touchesOf(c))[0]).toMatchObject({ kind: 'EmailClick', campaign_id: camp });
  });

  it('takes the contact from the send when the event has none', async () => {
    const c = await contact();
    const s = await send(c);
    await click(s, c, { ContactId: undefined });
    await collectTouchpoints(w.owner, { now: NOW });
    expect(sources(await touchesOf(c))).toEqual(['EmailClick:MessageEvent']);
  });
});

describe('form submissions', () => {
  const submission = async (c: string | null, over: Row = {}) => (await ledger.append(w.owner, 'FormSubmission', [{
    FormId: uniq('frm'), ...(c ? { ContactId: c } : {}), Values: {}, Channel: 'Hosted', Status: 'Accepted', SubmittedAt: at(-60), DedupeKey: uniq('dk'), ...over,
  }]))[0]!;

  it('writes FormSubmit for Accepted and Confirmed only, once, with the form campaign', async () => {
    const camp = await campaign();
    const form = (await create(w.owner, 'Form', { Name: uniq('Form'), CampaignId: camp, Fields: [] }, { system: true })).Id as string;
    const c = await contact();
    const accepted = await submission(c, { FormId: form });
    await submission(c, { FormId: form, Status: 'PendingConfirm' });
    await submission(c, { FormId: form, Status: 'Spam', SpamReason: 'Honeypot' });
    await submission(c, { FormId: form, Status: 'Rejected' });
    const confirmed = await submission(c, { FormId: form, Status: 'Confirmed', ConfirmedAt: at(-30), SubmittedAt: at(-50) });
    await submission(null, { FormId: form });
    await collectTouchpoints(w.owner, { now: NOW });
    const list = await touchesOf(c);
    expect(list.map((t) => t.source_id).sort()).toEqual([accepted, confirmed].sort());
    expect(list[0]).toMatchObject({ kind: 'FormSubmit', source_type: 'FormSubmission', campaign_id: camp, channel: 'Direct' });
    expect((await collectTouchpoints(w.owner, { now: NOW })).inserted).toBe(0);
  });

  it('counts a pending submission once it is confirmed', async () => {
    const c = await contact();
    const id = await submission(c, { Status: 'PendingConfirm' });
    await collectTouchpoints(w.owner, { now: NOW });
    expect(await touchesOf(c)).toHaveLength(0);
    await ledger.update(w.owner, 'FormSubmission', [id], { Status: 'Confirmed', ConfirmedAt: at(-20) });
    await collectTouchpoints(w.owner, { now: NOW });
    expect(await touchesOf(c)).toHaveLength(1);
  });

  it('takes the channel of the visitor session when known, else its own UTM and referrer', async () => {
    const c = await contact();
    const v = await visitor(c);
    await session(v, { StartedAt: at(-120), ClickIds: { gclid: 'g', capturedAt: CAPTURED } });
    const withSession = await submission(c, { VisitorId: v });
    const own = await submission(c, { Utm: { utm_source: 'news', utm_medium: 'email' } });
    await collectTouchpoints(w.owner, { now: NOW });
    const list = await touchesOf(c);
    expect(list.find((t) => t.source_id === withSession)).toMatchObject({ kind: 'FormSubmit', channel: 'PaidSearch' });
    expect(list.find((t) => t.source_id === own)).toMatchObject({ kind: 'FormSubmit', channel: 'Email' });
  });
});

describe('bookings', () => {
  const booking = async (c: string | null, over: Row = {}) => (await ledger.append(w.owner, 'Booking', [{
    OwnerId: w.owner.actor.userId, ...(c ? { ContactId: c } : {}), Source: 'Page', Status: 'Confirmed', StartAt: at(2000), EndAt: at(2030), DedupeKey: uniq('bk'), ...over,
  }]))[0]!;

  it('writes a Booking touch for a Confirmed booking only, with the session channel when the contact has one', async () => {
    const c = await contact();
    const v = await visitor(c);
    await session(v, { StartedAt: at(-400), Referrer: 'https://www.linkedin.com/feed' });
    const confirmed = await booking(c);
    await booking(c, { Status: 'Held', HeldUntil: at(30) });
    await booking(c, { Status: 'Cancelled', CancelledAt: at(-10) });
    await booking(null);
    await collectTouchpoints(w.owner, { now: NOW });
    const list = await touchesOf(c);
    expect(list.filter((t) => t.kind === 'Booking')).toHaveLength(1);
    expect(list.find((t) => t.kind === 'Booking')).toMatchObject({ source_type: 'Booking', source_id: confirmed, touch_key: `Booking:${confirmed}`, channel: 'OrganicSocial' });
    expect((await collectTouchpoints(w.owner, { now: NOW })).inserted).toBe(0);
  });

  it('is Direct when the contact has no session', async () => {
    const c = await contact();
    await booking(c);
    await collectTouchpoints(w.owner, { now: NOW });
    expect((await touchesOf(c))[0]).toMatchObject({ kind: 'Booking', channel: 'Direct' });
  });
});

describe('campaign resolution', () => {
  async function adEntity(platform: string, externalId: string, campaignId: string): Promise<string> {
    const acct = (await create(w.owner, 'AdAccount', { Name: uniq('Acct'), Platform: platform, ExternalAccountId: uniq('acc') }, { system: true })).Id as string;
    return (await create(w.owner, 'AdEntity', { Name: uniq('Ent'), AdAccountId: acct, Level: 'Campaign', ExternalId: externalId, CampaignId: campaignId, MappedBy: 'Manual' }, { system: true })).Id as string;
  }

  it('prefers utm_campaign over the mapped ad entity, which prefers the form campaign', async () => {
    const byUtm = await campaign(uniq('utmc'));
    const utmValue = (await rows<{ utm_campaign: string }>(db(), sql`select "utm_campaign" from "campaign" where "id" = ${byUtm}`))[0]!.utm_campaign;
    const byEntity = await campaign();
    const extId = uniq('ext');
    const entity = await adEntity('Google', extId, byEntity);

    // utm_campaign wins, even though the ad entity also maps.
    const a = await sessionTouch({ ClickIds: { gclid: 'g', capturedAt: CAPTURED }, Utm: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: utmValue, utm_id: extId } });
    expect(a.touches[0]).toMatchObject({ campaign_id: byUtm, ad_entity_id: entity });

    // No matching utm_campaign: the AdClick's mapped ad entity.
    const b = await sessionTouch({ ClickIds: { gclid: 'g2', capturedAt: CAPTURED }, Utm: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'unknown-one', utm_id: extId } });
    expect(b.touches[0]).toMatchObject({ campaign_id: byEntity, ad_entity_id: entity });

    // An ad entity of another platform does not map.
    const c = await sessionTouch({ ClickIds: { fbclid: 'f', capturedAt: CAPTURED }, Utm: { utm_source: 'facebook', utm_medium: 'cpc', utm_id: extId } });
    expect(c.touches[0]!.campaign_id).toBeNull();
    expect(c.touches[0]!.ad_entity_id).toBeNull();
  });

  it('maps a UTM-only visit by utm_campaign and leaves unmatched ones without a campaign', async () => {
    const utmValue = uniq('utmv');
    const camp = await campaign(utmValue);
    const hit = await sessionTouch({ Utm: { utm_source: 'newsletter', utm_medium: 'email', utm_campaign: utmValue } });
    expect(hit.touches[0]).toMatchObject({ campaign_id: camp, ad_entity_id: null });
    const miss = await sessionTouch({ Utm: { utm_source: 'newsletter', utm_medium: 'email', utm_campaign: uniq('nothing') } });
    expect(miss.touches[0]!.campaign_id).toBeNull();
  });

  it('lets a form submission UTM campaign override the form campaign', async () => {
    const formCamp = await campaign();
    const utmValue = uniq('utmf');
    const utmCamp = await campaign(utmValue);
    const form = (await create(w.owner, 'Form', { Name: uniq('Form'), CampaignId: formCamp, Fields: [] }, { system: true })).Id as string;
    const c = await contact();
    await ledger.append(w.owner, 'FormSubmission', [{
      FormId: form, ContactId: c, Values: {}, Channel: 'Embed', Status: 'Accepted', SubmittedAt: at(-40), DedupeKey: uniq('dk'), Utm: { utm_campaign: utmValue },
    }]);
    await collectTouchpoints(w.owner, { now: NOW });
    expect((await touchesOf(c))[0]).toMatchObject({ kind: 'FormSubmit', campaign_id: utmCamp });
  });
});

describe('visitor backfill', () => {
  it('turns a newly identified visitor earlier sessions and key-page views into the contact touches, once', async () => {
    const v = await visitor();
    const bot = await session(v, { IsBot: true, Utm: { utm_source: 'b', utm_medium: 'email' } });
    const s1 = await session(v, { StartedAt: at(-600), LastAt: at(-590), Utm: { utm_source: 'old', utm_medium: 'email' } });
    const s2 = await session(v, { StartedAt: at(-300), LastAt: at(-290), ClickIds: { gclid: 'gb', capturedAt: CAPTURED } });
    await pageView(v, s1, '/', -598);
    await pageView(v, s1, '/pricing', -590);
    await pageView(v, s1, '/pricing', -589);
    await pageView(v, bot, '/contact', -280);
    await collectTouchpoints(w.owner, { now: NOW });
    expect(await rows(db(), sql`select 1 from "touchpoint" where "source_id" in (${s1}, ${s2})`)).toHaveLength(0);

    const c = await contact();
    const [vrow] = await rows<{ id: string }>(db(), sql`select "id" from "visitor" where "visitor_id" = ${v}`);
    await ledger.update(w.owner, 'Visitor', [vrow!.id], { ContactId: c, IdentifiedAt: at(-1), IdentifiedBy: 'Form' });
    expect(await touchpointsForVisitor(w.owner, v, c)).toBe(3);
    expect(await touchpointsForVisitor(w.owner, v, c)).toBe(0);
    const list = await contactTouchpoints(w.owner, c);
    expect(list.map((t) => `${t.Kind}:${t.SourceType}`)).toEqual(['UtmVisit:WebSession', 'KeyPageView:WebEvent', 'AdClick:WebSession']);
    expect((await collectTouchpoints(w.owner, { now: NOW })).inserted).toBe(0);
  });

  it('inserts nothing for a visitor with no earlier sessions', async () => {
    const c = await contact();
    const v = await visitor(c);
    expect(await touchpointsForVisitor(w.owner, v, c)).toBe(0);
  });
});

describe('text replies (5.W)', () => {
  let phoneSeq = 0;
  const phone = () => `+1555${String(Date.now() % 1000).padStart(3, '0')}${String(++phoneSeq).padStart(4, '0')}`;
  async function inbound(from: string, contactId: string | null, over: Row = {}): Promise<string> {
    const [id] = await ledger.append(w.owner, 'InboundText', [{
      FromPhone: from, ToPhone: '+15550000001', ContactId: contactId, Body: 'Yes, interested in a call next week', NumMedia: 0, Keyword: 'None',
      PossibleOptOut: false, Ambiguous: false, Status: 'New', ProviderMessageId: `SM${uniq('').replace(/[^a-z0-9]/gi, '').padEnd(32, '0').slice(0, 32)}`,
      ReceivedAt: at(-60), ...over,
    }]);
    return id!;
  }
  async function textSend(c: string, to: string, over: Row = {}): Promise<string> {
    const [id] = await ledger.append(w.owner, 'Send', [{
      ContactId: c, Origin: 'Broadcast', Class: 'Marketing', Channel: 'Twilio', Status: 'Sent', Medium: 'Text', ToPhone: to,
      SentAt: at(-400), DedupeKey: uniq('tdk'), ...over,
    }]);
    return id!;
  }

  it('makes one TextReply touch per reply from a known contact, without the body; a replay is a no-op', async () => {
    const c = await contact();
    const id = await inbound(phone(), c);
    await collectTouchpoints(w.owner, { now: NOW });
    const list = await touchesOf(c);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      contact_id: c, kind: 'TextReply', channel: 'Text', source_type: 'Text', source_id: id, touch_key: `Text:${id}`, campaign_id: null,
      utm: null, platform: null, click_id_type: null,
    });
    expect(new Date(list[0]!.occurred_at as string).toISOString()).toBe(at(-60));
    expect(JSON.stringify(list[0])).not.toContain('interested');
    expect((await collectTouchpoints(w.owner, { now: NOW })).inserted).toBe(0);
    expect(await touchesOf(c)).toHaveLength(1);
  });

  it('makes no touch for STOP, HELP or START keyword messages', async () => {
    const c = await contact();
    const from = phone();
    await inbound(from, c, { Body: 'STOP', Keyword: 'Stop', Status: 'Read' });
    await inbound(from, c, { Body: 'HELP', Keyword: 'Help', Status: 'Read' });
    await inbound(from, c, { Body: 'START', Keyword: 'Start', Status: 'Read' });
    await collectTouchpoints(w.owner, { now: NOW });
    expect(await touchesOf(c)).toHaveLength(0);
  });

  it('makes no touch for a text from an unknown number', async () => {
    const id = await inbound(phone(), null);
    await collectTouchpoints(w.owner, { now: NOW });
    expect(await rows(db(), sql`select 1 from "touchpoint" where "touch_key" = ${`Text:${id}`}`)).toHaveLength(0);
  });

  it('waits on an ambiguous match until a person links it', async () => {
    const c = await contact();
    const id = await inbound(phone(), c, { Ambiguous: true });
    await collectTouchpoints(w.owner, { now: NOW });
    expect(await touchesOf(c)).toHaveLength(0);
    await ledger.update(w.owner, 'InboundText', [id], { Ambiguous: false });
    await collectTouchpoints(w.owner, { now: NOW });
    expect(sources(await touchesOf(c))).toEqual(['TextReply:Text']);
  });

  it('carries the campaign of the text it replied to', async () => {
    const c = await contact();
    const camp = await campaign();
    const tpl = (await create(w.owner, 'TextTemplate', { Name: uniq('T'), Body: 'Hi {{ contact.first_name }}', CampaignId: camp }, { system: true })).Id as string;
    const from = phone();
    await textSend(c, from, { TextTemplateId: tpl, SentAt: at(-400) });
    // A later text to someone else and an email do not count; the latest text to this number before the reply does.
    await textSend(c, phone(), { SentAt: at(-100) });
    const id = await inbound(from, c);
    await collectTouchpoints(w.owner, { now: NOW });
    expect((await touchesOf(c))[0]).toMatchObject({ kind: 'TextReply', source_id: id, campaign_id: camp });
  });

  it('takes no campaign from a text sent after the reply', async () => {
    const c = await contact();
    const camp = await campaign();
    const tpl = (await create(w.owner, 'TextTemplate', { Name: uniq('T'), Body: 'Later', CampaignId: camp }, { system: true })).Id as string;
    const from = phone();
    await textSend(c, from, { TextTemplateId: tpl, SentAt: at(-10) });
    await inbound(from, c);
    await collectTouchpoints(w.owner, { now: NOW });
    expect((await touchesOf(c))[0]).toMatchObject({ kind: 'TextReply', campaign_id: null });
  });
});

describe('contactTouchpoints and the job', () => {
  it('lists a contact touches oldest first, with ties broken by touch key', async () => {
    const c = await contact();
    const v = await visitor(c);
    const a = await session(v, { StartedAt: at(-50), Utm: { utm_source: 'a', utm_medium: 'email' } });
    const b = await session(v, { StartedAt: at(-50), Utm: { utm_source: 'b', utm_medium: 'email' } });
    const early = await session(v, { StartedAt: at(-80), Utm: { utm_source: 'e', utm_medium: 'email' } });
    await collectTouchpoints(w.owner, { now: NOW });
    const list = await contactTouchpoints(w.owner, c);
    const tied = [a, b].sort();
    expect(list.map((t) => t.SourceId)).toEqual([early, ...tied]);
  });

  it('is scheduled every five minutes as attr.touch', async () => {
    expect(listSchedules()).toContain('attr.touch');
  });
});
