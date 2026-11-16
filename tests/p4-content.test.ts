import { randomInt } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { linkGet } from '../src/app/p/sms/l/handlers';
import { rows } from '../src/db/client';
import {
  createTextTemplate, followTextLink, markTextReady, previewText, renderText, updateTextTemplate,
} from '../src/marketing/sms-content';
import { textSettingsRow } from '../src/marketing/sms-setup';
import * as ledger from '../src/platform/ledger';
import { create, loadRaw, obj, update } from '../src/platform/records';
import { publicRoute } from '../src/public/route';
import { world, type World } from './helpers';

// 4.2 builds the real counter in parallel: a simple GSM-7 160/153 and UCS-2 70/67 counter stands in here.
vi.mock('../src/marketing/sms-segments', () => ({
  countSegments: (body: string) => {
    const ucs = /[^\x20-\x7e\n]/.test(body);
    const per = ucs ? (body.length > 70 ? 67 : 70) : (body.length > 160 ? 153 : 160);
    return { encoding: ucs ? 'Ucs2' : 'Gsm7', chars: body.length, segments: Math.max(1, Math.ceil(body.length / per)), perSegment: per,
      unicodeChars: ucs ? [...body].filter((c) => /[^\x20-\x7e\n]/.test(c)) : [] };
  },
}));

let w: World;
let seq = 0;
let settingsId = '';
const uniq = (p: string) => `${p}${++seq}-${Date.now().toString(36)}`;
const db = () => w.handle.db;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const HUMAN_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
const route = publicRoute(linkGet, { getDb: async () => db(), limit: 10_000 });
const req = (key: string, ua = HUMAN_UA) => new Request(`https://go.example.test/p/sms/l/${key}`, { headers: { 'user-agent': ua, 'x-forwarded-for': '203.0.113.9' } });
const phone = () => `+1555${String(1000000 + randomInt(8999999))}`;
const ALNUM = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
const newKey = () => Array.from({ length: 7 }, () => ALNUM[randomInt(ALNUM.length)]).join('');

beforeAll(async () => {
  process.env.OPS_BASE_URL = 'https://ops.example.test';
  w = await world();
  settingsId = (await textSettingsRow(w.owner)).Id as string;
  await update(w.owner, 'TextSettings', settingsId, { Enabled: true, SenderNumber: '+15550001111' }, { system: true });
});

const setSettings = (patch: Record<string, unknown>) => update(w.owner, 'TextSettings', settingsId, patch, { system: true });

async function contact(first = 'Dana') {
  return create(w.owner, 'Contact', { FirstName: first, LastName: uniq('Lee'), Email: `${uniq('c')}@example.com` });
}
async function template(body: string, extra: { campaignId?: string } = {}) {
  return createTextTemplate(w.owner, { name: uniq('Text'), body, ...extra });
}
interface SendOpts { shortKey?: string | null; phone?: string; templateId?: string; version?: number; body?: string; sentAt?: string; status?: string }
async function textSend(contactId: string, opts: SendOpts = {}) {
  const [id] = await ledger.append(w.owner, 'Send', [{
    ContactId: contactId, Medium: 'Text', ToPhone: opts.phone ?? phone(), Origin: 'Broadcast', Class: 'Marketing', Channel: 'Twilio',
    Status: opts.status ?? 'Queued', DedupeKey: uniq('dk'), ShortKey: opts.shortKey === undefined ? newKey() : opts.shortKey,
    TextTemplateId: opts.templateId ?? null, TextVersion: opts.version ?? null, TextBody: opts.body ?? null, SentAt: opts.sentAt ?? null,
  }]);
  return (await loadRaw(w.owner, obj('Send'), id!, { unscoped: true }))!;
}
async function render(tpl: Record<string, unknown>, c: Record<string, unknown>, opts: SendOpts = {}) {
  const send = await textSend(c.Id as string, { templateId: tpl.Id as string, version: tpl.Version as number, ...opts });
  const out = await renderText(w.owner, { send, contact: c, template: tpl });
  return { send, out, key: String(send.ShortKey) };
}

describe('templates', () => {
  it('create is a Draft at version 1; update bumps the version only when the body changes', async () => {
    const t = await template('Hello {{contact.FirstName}}');
    expect([t.Status, t.Version]).toEqual(['Draft', 1]);
    const same = await updateTextTemplate(w.owner, t.Id, { name: 'Renamed', allowRepeat: true });
    expect([same.Version, same.AllowRepeat]).toEqual([1, true]);
    const changed = await updateTextTemplate(w.owner, t.Id, { body: 'Hi {{contact.FirstName}}!' });
    expect(changed.Version).toBe(2);
  });

  it('writes need marketing.edit; a body that is not valid Liquid or is empty is refused', async () => {
    const nobody = { ...w.owner, actor: { ...w.owner.actor, grants: new Map() } };
    expect(await code(createTextTemplate(nobody, { name: 'x', body: 'y' }))).toBe('PERMISSION_DENIED');
    expect(await code(createTextTemplate(w.owner, { name: uniq('Bad'), body: 'Hello {% include "x" %}' }))).toBe('VALIDATION');
    expect(await code(createTextTemplate(w.owner, { name: uniq('Empty'), body: '   ' }))).toBe('VALIDATION');
  });

  it('Ready freezes the body, records the approver and the check results; updates then refuse', async () => {
    const t = await template('Join us {{contact.FirstName | default: "friend"}} https://example.com/events');
    const ready = await markTextReady(w.owner, t.Id);
    expect(ready.Status).toBe('Ready');
    expect(ready.ApprovedById).toBe(w.owner.actor.userId);
    expect(ready.ApprovedAt).toBeTruthy();
    const cr = ready.CheckResults as Record<string, unknown>;
    expect(cr).toMatchObject({ encoding: 'Gsm7', mergeFields: ['contact.FirstName'], links: ['https://example.com/events'] });
    expect(cr.segmentsWithOptOut as number).toBeGreaterThanOrEqual(cr.segments as number);
    expect(await code(updateTextTemplate(w.owner, t.Id, { body: 'changed' }))).toBe('VALIDATION');
  });

  it('Ready refuses a body that exceeds MaxSegments at the worst case (merge values of 40 characters)', async () => {
    await setSettings({ MaxSegments: 2 });
    try {
      // Three merge fields at 40 characters each push this past two segments; one short value would not.
      const over = await template(`${'x'.repeat(200)} {{contact.FirstName}} {{contact.LastName}} {{contact.Title}}`);
      expect(await code(markTextReady(w.owner, over.Id))).toBe('VALIDATION');
      expect((await rows(db(), sql`select "status" from "text_template" where "id" = ${over.Id}`))[0]!.status).toBe('Draft');
      const fine = await template(`${'x'.repeat(100)} {{contact.FirstName}}`);
      expect((await markTextReady(w.owner, fine.Id)).Status).toBe('Ready');
    } finally {
      await setSettings({ MaxSegments: 4 });
    }
  });
});

describe('render', () => {
  it('merge fields render and a missing value falls back', async () => {
    const c = await contact('Dana');
    const t = await template('Hi {{contact.FirstName}}, your title is {{contact.Title | default: "friend"}}.');
    const { out } = await render(t, c);
    expect(out.msg.body).toContain('Hi Dana, your title is friend.');
    expect(out.msg.from).toBe('+15550001111');
    expect(out.msg.statusCallback).toBe('https://ops.example.test/p/sms/status');
  });

  it('merge output is not HTML-escaped', async () => {
    const { out } = await render(await template('Hi {{contact.FirstName}}'), await contact('Tom & Jerry'));
    expect(out.msg.body).toContain('Hi Tom & Jerry');
    expect(out.msg.body).not.toContain('&amp;');
  });

  it('statusCallback prefers WebhookBaseUrl over OPS_BASE_URL', async () => {
    await setSettings({ WebhookBaseUrl: 'https://hooks.example.test/' });
    try {
      const { out } = await render(await template('hello'), await contact());
      expect(out.msg.statusCallback).toBe('https://hooks.example.test/p/sms/status');
    } finally {
      await setSettings({ WebhookBaseUrl: null });
    }
  });

  it('the brand prefix is added once', async () => {
    const c = await contact();
    const a = await render(await template('hello there'), c);
    expect(a.out.msg.body.startsWith('Example Co: hello there')).toBe(true);
    const b = await render(await template('Example Co: already prefixed'), c);
    expect(b.out.msg.body.startsWith('Example Co: already prefixed')).toBe(true);
    expect(b.out.msg.body.match(/Example Co:/g)).toHaveLength(1);
  });

  it('opt-out text goes on the first text, again after OptOutReminderDays, and not in between', async () => {
    const c = await contact();
    const t = await template('news');
    const p1 = phone();
    expect((await render(t, c, { phone: p1 })).out.msg.body.endsWith('Reply STOP to opt out.')).toBe(true);
    // A Sent text with the opt-out text 5 days ago: not added again.
    await textSend(c.Id, { phone: p1, status: 'Sent', body: 'Example Co: old. Reply STOP to opt out.', sentAt: '2026-11-07T15:00:00.000Z' });
    expect((await render(t, c, { phone: p1 })).out.msg.body).not.toContain('Reply STOP');
    // Another number is a first text.
    expect((await render(t, c, { phone: phone() })).out.msg.body).toContain('Reply STOP');
    // 40 days ago only: due again.
    const p2 = phone();
    await textSend(c.Id, { phone: p2, status: 'Sent', body: 'Example Co: old. Reply STOP to opt out.', sentAt: '2026-10-03T15:00:00.000Z' });
    expect((await render(t, c, { phone: p2 })).out.msg.body).toContain('Reply STOP');
    // A recent text without the opt-out text does not count.
    const p3 = phone();
    await textSend(c.Id, { phone: p3, status: 'Sent', body: 'Example Co: no footer', sentAt: '2026-11-10T15:00:00.000Z' });
    expect((await render(t, c, { phone: p3 })).out.msg.body).toContain('Reply STOP');
  });

  it('links become /p/sms/l/<key><n> with one TrackedLink per (template version, url), reused on the next render', async () => {
    const campaign = await create(w.owner, 'Campaign', { Name: uniq('Camp'), UtmCampaign: uniq('spring-texts') }, { system: true });
    const t = await template('See https://example.com/a and https://example.com/b?x=1 or https://example.com/a', { campaignId: campaign.Id });
    const one = await render(t, await contact());
    const base = `https://ops.example.test/p/sms/l/${one.key}`;
    expect(one.out.msg.body).toContain(`${base}0 and ${base}1 or ${base}0`);
    expect(one.out.msg.body).not.toContain('example.com');
    expect(one.out.linkIds).toHaveLength(2);
    const two = await render(t, await contact());
    expect(two.out.linkIds).toEqual(one.out.linkIds);
    const [row] = await rows<{ n: number }>(db(), sql`select count(*)::int as "n" from "tracked_link" where "id" in (${sql.join(one.out.linkIds.map((i) => sql`${i}`), sql`, `)})`);
    expect(row!.n).toBe(2);
  });

  it('a send without a ShortKey gets a generated 7-character key, returned in the tags', async () => {
    const c = await contact();
    const send = await textSend(c.Id as string, { shortKey: null });
    const t = await template('see https://example.com/x');
    const out = await renderText(w.owner, { send, contact: c, template: t });
    expect(out.msg.tags.shortKey).toMatch(/^[A-Za-z0-9]{7}$/);
    expect(out.msg.body).toContain(`/p/sms/l/${out.msg.tags.shortKey}0`);
  });

  it('count is taken on the final body: prefix, opt-out text and rewritten links included', async () => {
    const t = await template(`${'a'.repeat(120)} https://example.com/a-very-long/path/that-the-short-link-replaces?with=a&long=query&string=${'z'.repeat(80)}`);
    const { out } = await render(t, await contact());
    expect(out.count.chars).toBe(out.msg.body.length);
    expect(out.msg.body.length).toBeGreaterThan(160);
    expect(out.count.segments).toBe(2);
    expect(out.msg.body).not.toContain('a-very-long');
  });

  it('previewText renders without writing: sample or contact values, warnings for unknown fields and over-length', async () => {
    const before = (await rows<{ n: number }>(db(), sql`select count(*)::int as "n" from "tracked_link"`))[0]!.n;
    const c = await contact('Priya');
    const p = await previewText(w.owner, { body: 'Hi {{contact.FirstName}} {{contact.Shoe}} {{nope.thing}} https://example.com/p', contactId: c.Id as string });
    expect(p.body).toContain('Hi Priya');
    expect(p.warnings.join(' ')).toMatch(/contact\.Shoe/);
    expect(p.warnings.join(' ')).toMatch(/nope\.thing/);
    const sample = await previewText(w.owner, { body: 'Hi {{contact.FirstName}}' });
    expect(sample.body).toMatch(/^Example Co: Hi \S+/);
    const long = await previewText(w.owner, { body: 'y'.repeat(900) });
    expect(long.warnings.join(' ')).toMatch(/segment/i);
    expect((await rows<{ n: number }>(db(), sql`select count(*)::int as "n" from "tracked_link"`))[0]!.n).toBe(before);
  });
});

describe('/p/sms/l route', () => {
  async function linked(target = 'https://example.com/guide?ref=txt') {
    const campaign = await create(w.owner, 'Campaign', { Name: uniq('Camp'), UtmCampaign: 'text-launch' + uniq('') }, { system: true });
    const t = await template(`Read ${target}`, { campaignId: campaign.Id });
    const c = await contact();
    const r = await render(t, c);
    return { t, c, key: r.key, send: r.send, linkId: r.out.linkIds[0]!, utm: campaign.UtmCampaign as string };
  }

  it('redirects to the stored target with UTMs, no caching, and records one click per (send, link)', async () => {
    const x = await linked();
    const res = await route(req(`${x.key}0`));
    expect(res.status).toBe(302);
    expect(res.headers.get('cache-control')).toMatch(/no-store/);
    const loc = new URL(res.headers.get('location')!);
    expect(`${loc.origin}${loc.pathname}`).toBe('https://example.com/guide');
    expect(loc.searchParams.get('ref')).toBe('txt');
    expect(loc.searchParams.get('utm_source')).toBe('practice-ops');
    expect(loc.searchParams.get('utm_campaign')).toBe(x.utm);
    await route(req(`${x.key}0`));
    const events = await rows(db(), sql`select * from "message_event" where "send_id" = ${x.send.Id as string} and "type" = 'Clicked'`);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ provider_event_id: `click:${x.send.Id}:0`, link_index: 0, contact_id: x.c.Id });
    const web = await rows(db(), sql`select * from "web_event" where "type" = 'LinkClick' and "properties"->>'linkId' = ${x.linkId}`);
    expect(web.length).toBeGreaterThanOrEqual(1);
    const [s] = await rows(db(), sql`select "first_click_at" from "send" where "id" = ${x.send.Id as string}`);
    expect(s!.first_click_at).not.toBeNull();
  });

  it('emits one event.received TextClick signal for the contact', async () => {
    const x = await linked();
    await route(req(`${x.key}0`));
    await route(req(`${x.key}0`));
    const sigs = await rows(db(), sql`select * from "automation_signal" where "contact_id" = ${x.c.Id as string} and "kind" = 'event.received'`);
    expect(sigs).toHaveLength(1);
    expect(sigs[0]!.payload).toMatchObject({ type: 'TextClick', linkId: x.linkId, sendId: x.send.Id });
  });

  it('unknown or malformed keys, and a link index the text never had, are 404 and record nothing', async () => {
    const x = await linked();
    for (const k of ['zzzzzzz0', 'short', `${x.key}9`, `${x.key}0extra`, '..%2F..%2Fetc', `${x.key}-`]) {
      const res = await route(req(k));
      expect(res.status, k).toBe(404);
      expect(res.headers.get('location')).toBeNull();
      expect(res.headers.get('cache-control')).toMatch(/no-store/);
    }
    expect(await rows(db(), sql`select 1 from "message_event" where "send_id" = ${x.send.Id as string}`)).toHaveLength(0);
  });

  it('never redirects anywhere but the stored target, whatever the request carries', async () => {
    const x = await linked('https://example.com/safe');
    const res = await route(new Request(`https://go.example.test/p/sms/l/${x.key}0?to=https://evil.test&url=https://evil.test`,
      { headers: { 'user-agent': HUMAN_UA, 'x-forwarded-for': '203.0.113.9', referer: 'https://evil.test' } }));
    expect(new URL(res.headers.get('location')!).host).toBe('example.com');
  });

  it('a bot fetch redirects but does not set FirstClickAt or emit a signal', async () => {
    const x = await linked();
    const res = await route(req(`${x.key}0`, 'Mozilla/5.0 (compatible; Googlebot/2.1)'));
    expect(res.status).toBe(302);
    const [s] = await rows(db(), sql`select "first_click_at" from "send" where "id" = ${x.send.Id as string}`);
    expect(s!.first_click_at).toBeNull();
    expect(await rows(db(), sql`select 1 from "automation_signal" where "contact_id" = ${x.c.Id as string}`)).toHaveLength(0);
  });

  it('followTextLink works directly with the database', async () => {
    const x = await linked();
    const { location } = await followTextLink(db(), `${x.key}0`, { userAgent: HUMAN_UA });
    expect(location).toContain('https://example.com/guide');
    await expect(followTextLink(db(), 'nope', { userAgent: HUMAN_UA })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
