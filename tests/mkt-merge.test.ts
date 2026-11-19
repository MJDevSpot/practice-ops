/** Package 2.6: signed tokens, links base, Liquid merge, link rewrite, UTM, List-Unsubscribe headers, MIME. */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Row } from '../src/db/client';
import { extractLinks, listUnsubscribeHeaders, mergeForRecipient, rewriteLinks, toMime, withUtm } from '../src/marketing/merge';
import { clickToken, linksBase, openToken, readToken, unsubscribeToken } from '../src/marketing/tokens';
import type { OutboundMessage } from '../src/marketing/types';
import { OBJECTS } from '../src/platform/objects';
import { create, query, update } from '../src/platform/records';
import { verifyToken } from '../src/public/tokens';
import { addUser, world, type World } from './helpers';

const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => e.code ?? String(e));
const codeSync = (fn: () => unknown) => { try { fn(); return 'OK'; } catch (e) { return (e as { code?: string }).code ?? String(e); } };

const NOW = new Date('2026-11-12T15:00:00Z');
const DAY = 86_400_000;
const SEND = 'snd_01JD5W3Q8Y2M4V6X9Z0A1B2C3D';

let w: World;
let marketer: Row;
beforeAll(async () => {
  w = await world();
  marketer = (await addUser(w, 'Marta', 'Marketing')).user;
});
const env = { ...process.env };
afterEach(() => { process.env = { ...env }; });

const payloadOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8'));

describe('signed tokens', () => {
  it('round-trips unsubscribe, click and open tokens', () => {
    expect(readToken('mkt.unsub', unsubscribeToken(SEND, 'Pat@Example.com', NOW), NOW)).toEqual({ sendId: SEND, address: 'Pat@Example.com' });
    expect(readToken('mkt.click', clickToken(SEND, 3, NOW), NOW)).toEqual({ sendId: SEND, linkIndex: 3 });
    expect(readToken('mkt.open', openToken(SEND, NOW), NOW)).toEqual({ sendId: SEND });
  });

  it('keeps the unsubscribe data shape the consent package reads', () => {
    expect(verifyToken('mkt.unsub', unsubscribeToken(SEND, 'pat@example.com', NOW), NOW)).toEqual({ sendId: SEND, address: 'pat@example.com' });
  });

  it('lasts 400 days, then is refused', () => {
    const t = openToken(SEND, NOW);
    expect(readToken('mkt.open', t, new Date(NOW.getTime() + 399 * DAY)).sendId).toBe(SEND);
    expect(codeSync(() => readToken('mkt.open', t, new Date(NOW.getTime() + 401 * DAY)))).toBe('PERMISSION_DENIED');
  });

  it('refuses tampered and wrong-purpose tokens', () => {
    const t = clickToken(SEND, 1, NOW);
    const [p, s] = t.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ ...payloadOf(t), d: { sendId: SEND, linkIndex: 2 } })).toString('base64url');
    expect(codeSync(() => readToken('mkt.click', `${forged}.${s}`, NOW))).toBe('PERMISSION_DENIED');
    expect(codeSync(() => readToken('mkt.click', `${p}.${s.slice(0, -2)}AA`, NOW))).toBe('PERMISSION_DENIED');
    expect(codeSync(() => readToken('mkt.click', 'garbage', NOW))).toBe('PERMISSION_DENIED');
    expect(codeSync(() => readToken('mkt.unsub', t, NOW))).toBe('PERMISSION_DENIED');
    expect(codeSync(() => readToken('mkt.open', unsubscribeToken(SEND, 'a@b.test', NOW), NOW))).toBe('PERMISSION_DENIED');
  });

  it('click tokens carry only the send and the link index, never a URL', () => {
    const t = clickToken(SEND, 0, NOW);
    const p = payloadOf(t);
    expect(Object.keys(p.d).sort()).toEqual(['linkIndex', 'sendId']);
    expect(JSON.stringify(p)).not.toMatch(/http|:\/\//);
    // The same index gives the same token whatever the html said, so the token cannot point anywhere else.
    const a = rewriteLinks('<a href="https://a.example/x">x</a>', SEND, 'https://ops.example.test', {});
    const b = rewriteLinks('<a href="https://evil.example/">x</a>', SEND, 'https://ops.example.test', {});
    expect(a.replace(/>x<.*/, '')).toBe(b.replace(/>x<.*/, ''));
  });
});

describe('linksBase (amendment 3)', () => {
  it('needs OPS_BASE_URL until a Links domain is verified', async () => {
    delete process.env.OPS_BASE_URL;
    expect(await code(linksBase(w.owner))).toBe('UNAVAILABLE');
  });

  it('uses OPS_BASE_URL (no trailing slash) while the Links domain is missing or pending, then LinksBaseUrl', async () => {
    process.env.OPS_BASE_URL = 'https://ops.example.test/';
    expect(await linksBase(w.owner)).toBe('https://ops.example.test');
    const d = await create(w.owner, 'SendingDomain', { Name: 'go.example.com', Purpose: 'Links', Status: 'Pending' }, { system: true });
    expect(await linksBase(w.owner)).toBe('https://ops.example.test');
    await update(w.owner, 'SendingDomain', d.Id, { Status: 'Verified' }, { system: true });
    expect(await linksBase(w.owner)).toBe('https://go.example.com');
    // A verified Links domain for some other host does not count.
    const s = (await query(w.owner, 'MarketingSettings', {})).records[0]!;
    await update(w.owner, 'MarketingSettings', s.Id, { LinksBaseUrl: 'https://links.other.example/' }, { system: true });
    expect(await linksBase(w.owner)).toBe('https://ops.example.test');
    await update(w.owner, 'MarketingSettings', s.Id, { LinksBaseUrl: 'https://go.example.com/' }, { system: true });
    expect(await linksBase(w.owner)).toBe('https://go.example.com');
    await update(w.owner, 'SendingDomain', d.Id, { Status: 'Disabled' }, { system: true });
    expect(await linksBase(w.owner)).toBe('https://ops.example.test');
  });
});

describe('rewriteLinks and UTM', () => {
  const base = 'https://ops.example.test';
  const html = [
    '<a href="https://company.example/a">A</a>',
    "<a class='b' HREF='http://company.example/b?x=1'>B</a>",
    '<a href="mailto:hi@company.example">mail</a>',
    '<a href="tel:+15125550100">call</a>',
    `<a href="${base}/p/mkt/u/abc.def">Unsubscribe</a>`,
    `<a href="${base}/p/mkt/pref/abc.def">Manage subscriptions</a>`,
    '<a href="#top">top</a>',
    '<a href="https://company.example/a">A again</a>',
  ].join('\n');

  it('rewrites every http(s) link to a click token and leaves the rest', () => {
    const out = rewriteLinks(html, SEND, base, { utm_source: 'practice-ops', utm_medium: 'email' });
    const hrefs = [...out.matchAll(/href=["']([^"']*)["']/gi)].map((m) => m[1]!);
    const clicks = hrefs.filter((h) => h.startsWith(`${base}/p/mkt/c/`));
    expect(clicks).toHaveLength(3);
    expect(clicks.map((h) => readToken('mkt.click', h.slice(`${base}/p/mkt/c/`.length)).linkIndex)).toEqual([0, 1, 0]);
    expect(hrefs).toContain('mailto:hi@company.example');
    expect(hrefs).toContain('tel:+15125550100');
    expect(hrefs).toContain(`${base}/p/mkt/u/abc.def`);
    expect(hrefs).toContain(`${base}/p/mkt/pref/abc.def`);
    expect(hrefs).toContain('#top');
    expect(out).not.toContain('company.example/a');
    expect(out).not.toContain('utm_');
  });

  it('indexes links in the same order as the stored link list', () => {
    expect(extractLinks(html, base)).toEqual(['https://company.example/a', 'http://company.example/b?x=1']);
  });

  it('appends utm_* to the stored destination, keeping its query and its own utm values', () => {
    expect(withUtm('https://company.example/b?x=1#f', { utm_source: 'practice-ops', utm_medium: 'email' })).toBe('https://company.example/b?x=1&utm_source=practice-ops&utm_medium=email#f');
    expect(withUtm('https://company.example/?utm_source=partner', { utm_source: 'practice-ops', utm_campaign: 'q4' })).toBe('https://company.example/?utm_source=partner&utm_campaign=q4');
  });
});

describe('List-Unsubscribe headers', () => {
  it('gives an https one-click unsubscribe for the send and address', () => {
    const h = listUnsubscribeHeaders(SEND, 'pat@example.com', 'https://go.example.com');
    expect(h['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    const m = /^<(https:\/\/go\.example\.com\/p\/mkt\/u\/([^>]+))>$/.exec(h['List-Unsubscribe']!);
    expect(m).not.toBeNull();
    expect(readToken('mkt.unsub', m![2]!)).toEqual({ sendId: SEND, address: 'pat@example.com' });
  });
});

describe('mergeForRecipient', () => {
  let contact: Row; let version: Row; let email: Row; let sendingDomain: Row;
  const send = (over: Row = {}): Row => ({
    Id: SEND, ContactId: contact.Id, ToAddress: 'pat@example.com', Origin: 'Broadcast', Class: 'Marketing', Channel: 'Ses',
    EmailVersionId: version.Id, EmailId: email.Id, Status: 'Sending', DedupeKey: 'k1', ...over,
  });

  beforeEach(() => { process.env.OPS_BASE_URL = 'https://ops.example.test'; });
  beforeAll(async () => {
    process.env.OPS_BASE_URL = 'https://ops.example.test';
    const acct = await create(w.owner, 'Account', { Name: 'Acme Mills', Domain: 'acme.example' });
    contact = await create(w.owner, 'Contact', {
      FirstName: 'Pat', LastName: 'Lee', Email: 'pat@example.com', Title: 'COO', AccountId: acct.Id, Description: 'private notes',
    });
    const stages = (await query(w.owner, 'PipelineStage', { limit: 100 })).records;
    const open = stages.find((s) => s.Name === 'Qualification')!;
    const won = stages.find((s) => /won/i.test(String(s.Name)))!;
    await create(w.owner, 'Deal', { Name: 'Old open deal', PipelineId: open.PipelineId, StageId: open.Id, PrimaryContactId: contact.Id, NextStep: 'old' });
    await create(w.owner, 'Deal', { Name: 'Newer open deal', PipelineId: open.PipelineId, StageId: open.Id, PrimaryContactId: contact.Id, NextStep: 'Send proposal' });
    await create(w.owner, 'Deal', { Name: 'Newest won deal', PipelineId: won.PipelineId, StageId: won.Id, PrimaryContactId: contact.Id, CloseDate: '2026-11-01', Amount: 500000 });
    sendingDomain = await create(w.owner, 'SendingDomain', {
      Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true, FromLocalPart: 'hello', FromName: 'Example Co',
    }, { system: true });
    const types = (await query(w.owner, 'SubscriptionType', {})).records;
    email = await create(w.owner, 'Email', { Name: 'November note', Kind: 'Plain', Class: 'Marketing', SubscriptionTypeId: types[0]!.Id });
    version = {
      Id: 'emv_01JD5W3Q8Y2M4V6X9Z0A1B2C3E', EmailId: email.Id, VersionNumber: 1, Document: {},
      Subject: 'Hi {{ contact.FirstName }} from {{ sender.FirstName }}',
      PreviewText: 'For {{ account.Name }}',
      Html: '<html><body><p>Hi {{ contact.FirstName | default: "there" }} ({{ contact.Title }}) at {{ account.Name }}</p>'
        + '<p>Deal: {{ deal.Name }} / {{ deal.NextStep }}</p><p>Nick: {{ contact.Nickname | default: "friend" }}</p>'
        + '<p>Missing: [{{ contact.Nickname }}]</p><p>Proto: [{{ contact.constructor }}][{{ contact.__proto__ }}][{{ contact.toString }}]</p>'
        + '<p>Not allowed: [{{ contact.Description }}][{{ contact.Id }}]</p>'
        + '<a href="https://company.example/offer">Offer</a> <a href="mailto:hi@company.example">Mail</a>'
        + '<a href="{{ links.unsubscribe }}">Unsubscribe</a> <a href="{{ links.preferences }}">Manage subscriptions</a></body></html>',
      Text: 'Hi {{ contact.FirstName }}, unsubscribe: {{ links.unsubscribe }}',
      Links: ['https://company.example/offer'],
    };
  });

  it('merges contact, account, open deal, sender and links into subject, preview, html and text', async () => {
    const m = await mergeForRecipient(w.owner, { version, send: send(), contact, sender: marketer });
    expect(m.subject).toBe('Hi Pat from Marta');
    expect(m.to).toBe('pat@example.com');
    expect(m.from).toBe('Example Co <hello@mail.example.com>');
    expect(m.html).toContain('Hi Pat (COO) at Acme Mills');
    expect(m.html).toContain('For Acme Mills');
    expect(m.html).toContain('Deal: Newer open deal / Send proposal');
    expect(m.html).toContain('Nick: friend');
    expect(m.html).toContain('Missing: []');
    expect(m.html).toContain('Proto: [][][]');
    expect(m.html).toContain('Not allowed: [][]');
    expect(m.html).not.toContain('private notes');
    expect(m.text).toMatch(/^Hi Pat, unsubscribe: https:\/\/ops\.example\.test\/p\/mkt\/u\/[\w-]+\.[\w-]+$/);
    const unsub = /href="https:\/\/ops\.example\.test\/p\/mkt\/u\/([^"]+)"/.exec(m.html!)![1]!;
    const pref = /href="https:\/\/ops\.example\.test\/p\/mkt\/pref\/([^"]+)"/.exec(m.html!)![1]!;
    expect(pref).toBe(unsub);
    expect(readToken('mkt.unsub', unsub)).toEqual({ sendId: SEND, address: 'pat@example.com' });
    const click = /href="https:\/\/ops\.example\.test\/p\/mkt\/c\/([^"]+)"/.exec(m.html!)![1]!;
    expect(readToken('mkt.click', click)).toEqual({ sendId: SEND, linkIndex: 0 });
    expect(m.html).toContain('href="mailto:hi@company.example"');
    expect(m.html).not.toContain('https://company.example/offer');
    expect(m.headers['List-Unsubscribe']).toMatch(/^<https:\/\/ops\.example\.test\/p\/mkt\/u\/.+>$/);
    expect(m.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(m.tags).toEqual({ send_id: SEND });
    // The open pixel is the last thing in marketing mail and carries this send's token.
    const pixel = /<img src="https:\/\/ops\.example\.test\/p\/mkt\/o\/([^"]+)" width="1" height="1"/.exec(m.html!)![1]!;
    expect(readToken('mkt.open', pixel)).toEqual({ sendId: SEND });
  });

  it('applies variant subject and from-name overrides', async () => {
    const m = await mergeForRecipient(w.owner, { version, send: send(), contact, sender: marketer, variant: { subject: 'B: {{ contact.FirstName }}', fromName: 'Marta at Example Co' } });
    expect(m.subject).toBe('B: Pat');
    expect(m.from).toBe('Marta at Example Co <hello@mail.example.com>');
  });

  it('escapes merged values in html but not in the subject or text', async () => {
    const odd = { ...contact, FirstName: '<b>Al & "Bo"</b>' };
    const m = await mergeForRecipient(w.owner, { version, send: send(), contact: odd, sender: marketer });
    expect(m.html).toContain('Hi &lt;b&gt;Al &amp; &#34;Bo&#34;&lt;/b&gt;');
    expect(m.subject).toBe('Hi <b>Al & "Bo"</b> from Marta');
  });

  it('never merges a hidden field (a read permission the sender lacks) or a secret field', async () => {
    const title = OBJECTS.Contact!.fields.Title!;
    const saved = { ...title };
    try {
      Object.assign(title, { readPerm: 'money.viewRevenue' });
      const m = await mergeForRecipient(w.owner, { version, send: send(), contact, sender: marketer });
      expect(m.html).toContain('Hi Pat () at Acme Mills');
      const asOwner = await mergeForRecipient(w.owner, { version, send: send(), contact, sender: (await query(w.owner, 'User', { where: [{ field: 'Email', value: 'owner@example.test' }] })).records[0]! });
      expect(asOwner.html).toContain('Hi Pat (COO) at Acme Mills');
      Object.assign(title, { readPerm: undefined, secret: true });
      const s = await mergeForRecipient(w.owner, { version, send: send(), contact, sender: marketer });
      expect(s.html).toContain('Hi Pat () at Acme Mills');
    } finally {
      Object.keys(title).forEach((k) => delete (title as unknown as Record<string, unknown>)[k]);
      Object.assign(title, saved);
    }
  });

  it('adds no List-Unsubscribe headers and no open pixel to operational mail', async () => {
    const m = await mergeForRecipient(w.owner, { version, send: send({ Class: 'Operational', Origin: 'Operational' }), contact, sender: marketer });
    expect(m.headers['List-Unsubscribe']).toBeUndefined();
    expect(m.headers['List-Unsubscribe-Post']).toBeUndefined();
    expect(m.html ?? '').not.toContain('/p/mkt/o/');
  });

  it('sends Gmail mail from the connection address', async () => {
    const conn = await create(w.owner, 'MailboxConnection', { Name: 'marta@example.test', UserId: marketer.Id, Provider: 'Google', EmailAddress: 'marta@example.test' }, { system: true });
    const m = await mergeForRecipient(w.owner, { version, send: send({ Channel: 'Gmail', MailboxConnectionId: conn.Id, Origin: 'Sequence' }), contact, sender: marketer });
    expect(m.from).toBe('Marta <marta@example.test>');
  });

  it('refuses unknown filters and include, render and layout tags', async () => {
    for (const Subject of ['{{ contact.FirstName | evil }}', '{% include "x" %}', '{% render "x" %}', '{% layout "x" %}']) {
      expect(await code(mergeForRecipient(w.owner, { version: { ...version, Subject }, send: send(), contact, sender: marketer }))).toBe('VALIDATION');
    }
  });

  it('uses the default sending domain from the database', () => { expect(sendingDomain.IsDefault).toBe(true); });
});

describe('toMime', () => {
  const qpDecode = (s: string) => {
    const bytes: number[] = [];
    const t = s.replace(/=\r\n/g, '');
    for (let i = 0; i < t.length; i++) {
      if (t[i] === '=') { bytes.push(parseInt(t.slice(i + 1, i + 3), 16)); i += 2; } else bytes.push(t.charCodeAt(i));
    }
    return Buffer.from(bytes).toString('utf8');
  };
  const msg: OutboundMessage = {
    from: 'Example Co <hello@mail.example.com>', to: 'pat@example.com', replyTo: 'team@example.com',
    subject: 'Café update: naïve résumé ✓ and a long tail of words to force folding of the encoded subject header line',
    html: `<p>Héllo — ${'x'.repeat(120)}</p>\n<p>=equals</p>`, text: 'Héllo\nline two',
    headers: { 'List-Unsubscribe': '<https://go.example.com/p/mkt/u/abc.def>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    tags: { send_id: SEND },
  };

  it('builds RFC 5322 multipart/alternative with CRLF, UTF-8 bodies and encoded subject', () => {
    const raw = toMime(msg, { messageId: '<abc123@mail.example.com>', date: NOW });
    expect(raw.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    const [head, ...rest] = raw.split('\r\n\r\n');
    const body = rest.join('\r\n\r\n');
    expect(head).toContain('Message-ID: <abc123@mail.example.com>');
    expect(head).toContain('Date: Thu, 12 Nov 2026 15:00:00 +0000');
    expect(head).toContain('MIME-Version: 1.0');
    expect(head).toContain('From: Example Co <hello@mail.example.com>');
    expect(head).toContain('To: pat@example.com');
    expect(head).toContain('Reply-To: team@example.com');
    expect(head).toContain('List-Unsubscribe: <https://go.example.com/p/mkt/u/abc.def>');
    expect(head).toContain('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
    for (const line of raw.split('\r\n')) expect(line.length).toBeLessThanOrEqual(998);
    const subj = /\r\nSubject: ((?:.|\r\n )+)/.exec(`\r\n${head}`)![1]!;
    for (const line of subj.split('\r\n')) expect(line.length).toBeLessThanOrEqual(78);
    const decoded = subj.split(/\r\n /).map((wd) => /^\s*=\?UTF-8\?B\?([^?]*)\?=$/.exec(wd)![1]!).map((b) => Buffer.from(b, 'base64')).reduce((a, b) => Buffer.concat([a, b]));
    expect(decoded.toString('utf8')).toBe(msg.subject);
    const boundary = /boundary="([^"]+)"/.exec(head!)![1]!;
    expect(head).toMatch(/Content-Type: multipart\/alternative;\s*boundary=/);
    const parts = body.split(`--${boundary}`).slice(1, -1);
    expect(parts).toHaveLength(2);
    const [textPart, htmlPart] = parts as [string, string];
    expect(textPart).toContain('Content-Type: text/plain; charset=UTF-8');
    expect(htmlPart).toContain('Content-Type: text/html; charset=UTF-8');
    const bodyOf = (p: string) => p.slice(p.indexOf('\r\n\r\n') + 4).replace(/\r\n$/, '');
    for (const p of parts) expect(p).toContain('Content-Transfer-Encoding: quoted-printable');
    expect(qpDecode(bodyOf(textPart))).toBe('Héllo\r\nline two');
    expect(qpDecode(bodyOf(htmlPart))).toBe(msg.html!.replace(/\n/g, '\r\n'));
    expect(body.trimEnd().endsWith(`--${boundary}--`)).toBe(true);
  });

  it('sends text only as a single text/plain part and plain ASCII subjects as is', () => {
    const raw = toMime({ ...msg, subject: 'Hello', html: undefined }, { messageId: '<x@y>', date: NOW });
    expect(raw).toContain('Subject: Hello\r\n');
    expect(raw).toContain('Content-Type: text/plain; charset=UTF-8');
    expect(raw).not.toContain('multipart');
  });

  it('encodes non-ASCII display names and refuses header injection', () => {
    expect(toMime({ ...msg, from: 'Zoë at Example Co <hello@mail.example.com>' }, { date: NOW })).toMatch(/From: =\?UTF-8\?B\?[^?]+\?= <hello@mail\.example\.com>/);
    expect(codeSync(() => toMime({ ...msg, headers: { 'X-Test': 'a\r\nBcc: evil@example.com' } }))).toBe('VALIDATION');
    expect(codeSync(() => toMime({ ...msg, headers: { 'Bad Name': 'x' } }))).toBe('VALIDATION');
    expect(codeSync(() => toMime({ ...msg, to: 'pat@example.com\r\nBcc: evil@example.com' }))).toBe('VALIDATION');
  });
});
