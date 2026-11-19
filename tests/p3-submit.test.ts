/** Package 3.2: public form submit (hosted, embed, signed intake), contact match, consent, double opt-in, routes. */
import { createHmac, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { timeline } from '../src/crm/timeline';
import { fakeProvider, setEmailChannel } from '../src/integrations/ses';
import { HONEYPOT_FIELD, renderToken, setBotVerifier } from '../src/integrations/turnstile';
import { consentState } from '../src/marketing/consent';
import { confirmDoubleOptIn, doiToken } from '../src/marketing/doi';
import { createForm, publishForm, updateForm } from '../src/marketing/forms';
import type { FormField } from '../src/marketing/p3-types';
import { matchSignals } from '../src/automation/signals';
import { activateAutomation, createAutomation } from '../src/automation/versions';
import { matchOrCreateContact, submitForm, submitIntake } from '../src/marketing/submit';
import type { Ctx } from '../src/platform/context';
import * as ledger from '../src/platform/ledger';
import { create, get, update } from '../src/platform/records';
import {
  confirmGet, confirmPost, embedScriptGet, formPageGet, intakePost, submitOptions, submitPost,
} from '../src/app/p/f/handlers';
import { publicRoute } from '../src/public/route';
import { seedLegacyMarketingSequence, world, type World } from './helpers';

const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
const LINKS = 'https://ops.example.test';
const SITE = 'https://www.example.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const WORDS = 'Yes, send me Example Co’s monthly insights. I can unsubscribe at any time — see our privacy notice.';

let w: World;
let ctx: Ctx;
let provider: ReturnType<typeof fakeProvider>;
let n = 0;
let typeId = '';
let opsEmailId = '';
const env = { ...process.env };

const FIELDS: FormField[] = [
  { id: 'email', type: 'email', label: 'Work email', maps: 'Email', required: true },
  { id: 'first', type: 'text', label: 'First name', maps: 'FirstName' },
  { id: 'last', type: 'text', label: 'Last name', maps: 'LastName' },
  { id: 'title', type: 'text', label: 'Job title', maps: 'Title' },
  { id: 'phone', type: 'phone', label: 'Phone', maps: 'Phone' },
  { id: 'message', type: 'textarea', label: 'How can we help?', maxLength: 2000 },
  { id: 'src', type: 'hidden', label: 'Source', hiddenSource: 'utm_source' },
  { id: 'consent', type: 'consent', label: 'Monthly insights' },
];

const now = () => new Date('2026-11-12T15:00:00Z');
const ip = () => `203.0.113.${(n % 250) + 1}`;
const vid = () => randomBytes(16).toString('base64url').slice(0, 22);
const ck = () => randomBytes(12).toString('base64url');
const rendered = () => renderToken(new Date(now().getTime() - 15_000));
const addr = () => `lead${++n}.${Date.now().toString(36)}@prospect.example`;

async function liveForm(extra: Row = {}): Promise<Row> {
  n += 1;
  const f = await createForm(ctx, { name: `Contact us ${n}`, fields: FIELDS });
  await updateForm(ctx, f.Id as string, {
    ConsentWording: WORDS, SubscriptionTypeId: typeId, AllowedOrigins: ['www.example.com'], SuccessMessage: 'Thanks, we will be in touch.',
    UseTurnstile: false, ...extra,
  });
  return publishForm(ctx, f.Id as string);
}

async function opsEmail(): Promise<string> {
  n += 1;
  const email = await create(ctx, 'Email', { Name: `Confirm ${n}`, Kind: 'Plain', Class: 'Operational', Subject: 'Confirm your subscription' }, SYS);
  const v = await create(ctx, 'EmailVersion', {
    Name: `v${n}`, EmailId: email.Id, VersionNumber: 1, Document: {}, Subject: 'Confirm your subscription',
    Html: '<html><body><p>Hi {{ contact.FirstName | default: "there" }}, please confirm your subscription.</p></body></html>', Text: 'Please confirm.',
  }, SYS);
  await update(ctx, 'Email', email.Id as string, { CurrentVersionId: v.Id }, SYS);
  return email.Id as string;
}

type Input = Parameters<typeof submitForm>[1];
const browser = (form: Row, values: Record<string, unknown>, extra: Partial<Input> = {}): Input => ({
  key: form.Key as string, values: { [HONEYPOT_FIELD]: '', ...values }, renderedAt: rendered(), clientKey: ck(), ip: ip(), origin: LINKS,
  pageUrl: `${LINKS}/p/f/${String(form.Key)}?utm_source=linkedin&utm_medium=social&utm_campaign=q4-insights&gclid=abc123#top`,
  referrer: 'https://www.linkedin.com/feed/', now: now(), ...extra,
});

const subs = (formId: string) => rows<Row>(ctx.db, sql`select * from "form_submission" where "form_id" = ${formId} order by "submitted_at", "id"`);
const contactsByEmail = (email: string) => rows<Row>(ctx.db, sql`select * from "contact" where lower("email") = ${email.toLowerCase()} and not "is_deleted"`);
const signals = (contactId: string) => rows<Row>(ctx.db, sql`select * from "automation_signal" where "kind" = 'form.submitted' and "contact_id" = ${contactId}`);
const consentRows = (email: string) => rows<Row>(ctx.db, sql`select * from "consent_event" where lower("email_address") = ${email.toLowerCase()} order by "occurred_at", "created_date"`);

function sign(body: string, at: Date, secret = process.env.OPS_FORM_INTAKE_SECRET!): string {
  const t = Math.floor(at.getTime() / 1000);
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}
/** A realistic ~2 KB intake body from the website worker. */
function intakeBody(formKey: string, email: string, extra: Row = {}): string {
  const message = `We run a 40-person consultancy and are evaluating how to tighten our pipeline reporting. ${'Context about our current tooling and goals. '.repeat(30)}`.slice(0, 1600);
  return JSON.stringify({
    formKey, values: { email, first: 'Riley', last: 'Intake', title: 'Operations Director', message, consent: true },
    utm: { utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'brand' }, pageUrl: 'https://www.example.com/contact?utm_source=google&utm_medium=cpc&email=leak@x.test',
    visitorId: vid(), submittedAt: '2026-11-12T14:59:50Z', ...extra,
  });
}

beforeAll(async () => {
  w = await world();
  ctx = w.owner;
  typeId = (await create(ctx, 'SubscriptionType', { Name: 'P3 insights', PublicLabel: 'Monthly insights', DefaultState: 'Subscribed' }, SYS)).Id as string;
  await create(ctx, 'SendingDomain', { Name: 'mail.example.com', Purpose: 'Sending', Status: 'Verified', IsDefault: true }, SYS);
  opsEmailId = await opsEmail();
});
beforeEach(() => {
  provider = fakeProvider();
  setEmailChannel(provider);
  process.env.MKT_SANDBOX_INBOX = 'sandbox@example.test';
  process.env.OPS_BASE_URL = LINKS;
  process.env.OPS_FORM_INTAKE_SECRET = 'intake-secret-for-tests-0123456789abcdef';
  setBotVerifier(null);
});
afterEach(() => {
  process.env = { ...env };
  setBotVerifier(null);
});

describe('browser submit: hosted and embed', () => {
  it('hosted page creates an Accepted submission, a contact, a FormSubmit web event and binds the visitor', async () => {
    const form = await liveForm();
    const email = addr();
    const visitorId = vid();
    const out = await submitForm(ctx.db, browser(form, { email: email.toUpperCase(), first: 'Ada', last: 'Lovelace', title: 'CTO', message: 'Hello <b>there</b>', consent: true }, { visitorId }));
    expect(out.status).toBe('Accepted');
    expect(out.message).toBe('Thanks, we will be in touch.');
    const [s] = await subs(form.Id as string);
    expect(s).toMatchObject({ channel: 'Hosted', status: 'Accepted', visitor_id: visitorId, consent_given: true });
    expect(s!.page_url).toBe(`${LINKS}/p/f/${String(form.Key)}?utm_source=linkedin&utm_medium=social&utm_campaign=q4-insights&gclid=abc123`);
    expect(s!.utm).toMatchObject({ utm_source: 'linkedin', utm_medium: 'social', utm_campaign: 'q4-insights' });
    expect((s!.values as Row).src).toBe('linkedin');
    expect((s!.values as Row)[HONEYPOT_FIELD]).toBeUndefined();
    const [c] = await contactsByEmail(email);
    expect(c).toMatchObject({ email: email.toLowerCase(), first_name: 'Ada', last_name: 'Lovelace', title: 'CTO', source: 'Form' });
    expect(c!.first_touch).toMatchObject({ utm: { utm_source: 'linkedin' } });
    expect(s!.contact_id).toBe(c!.id);
    const ev = await rows<Row>(ctx.db, sql`select * from "web_event" where "event_key" = ${`form:${String(s!.id)}`}`);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: 'FormSubmit', name: 'FormSubmit', source: 'Form', contact_id: c!.id, visitor_id: visitorId });
    expect(String(ev[0]!.url)).toContain('gclid=abc123'); // Phase 5 keeps ad click ids
    const [v] = await rows<Row>(ctx.db, sql`select * from "visitor" where "visitor_id" = ${visitorId}`);
    expect(v).toMatchObject({ contact_id: c!.id, identified_by: 'Form' });
    expect((await get(ctx, 'Form', form.Id as string)).Submissions).toBe(1);
  });

  it('a known visitor\'s first visit is the contact\'s FirstTouch, not the form page', async () => {
    const form = await liveForm();
    const email = addr();
    const visitorId = vid();
    await ledger.append(ctx, 'Visitor', [{
      VisitorId: visitorId, FirstSeenAt: new Date(now().getTime() - 7_200_000).toISOString(),
      FirstTouch: { utm: { utm_source: 'google', utm_medium: 'organic' }, referrer: 'https://www.google.com/', landingPath: '/services' },
    }]);
    await submitForm(ctx.db, browser(form, { email, last: 'Toucher' }, { visitorId }));
    const [c] = await contactsByEmail(email);
    expect(c!.first_touch).toEqual({ utm: { utm_source: 'google', utm_medium: 'organic' }, referrer: 'https://www.google.com/', landingPath: '/services' });
    expect(new Date(c!.first_seen_at).getTime()).toBe(now().getTime() - 7_200_000);
    // Without a visitor the form page is the first touch.
    const other = addr();
    await submitForm(ctx.db, browser(form, { email: other, last: 'Pager' }));
    expect((await contactsByEmail(other))[0]!.first_touch).toMatchObject({ utm: { utm_source: 'linkedin' }, landingPath: `/p/f/${String(form.Key)}` });
  });

  it('embed from an allowed origin is an Embed submission; any other origin is refused and records nothing', async () => {
    const form = await liveForm();
    const email = addr();
    expect((await submitForm(ctx.db, browser(form, { email, last: 'Embed' }, { origin: SITE, pageUrl: `${SITE}/pricing?utm_source=newsletter` }))).status).toBe('Accepted');
    expect((await subs(form.Id as string))[0]).toMatchObject({ channel: 'Embed' });
    expect(await code(submitForm(ctx.db, browser(form, { email: addr() }, { origin: 'https://evil.example' })))).toBe('PERMISSION_DENIED');
    expect(await code(submitForm(ctx.db, browser(form, { email: addr() }, { origin: '' })))).toBe('PERMISSION_DENIED');
    expect(await subs(form.Id as string)).toHaveLength(1);
  });

  it('the same client key twice is one submission and one signal', async () => {
    const form = await liveForm();
    const email = addr();
    const input = browser(form, { email, last: 'Twice' });
    await submitForm(ctx.db, input);
    const again = await submitForm(ctx.db, { ...input });
    expect(again.status).toBe('Accepted');
    expect(await subs(form.Id as string)).toHaveLength(1);
    const [c] = await contactsByEmail(email);
    expect(await signals(c!.id as string)).toHaveLength(1);
  });

  it('refuses a draft or unknown form, a bad email and a missing required field without recording', async () => {
    const draft = await createForm(ctx, { name: `Draft ${++n}`, fields: FIELDS });
    expect(await code(submitForm(ctx.db, browser(draft, { email: addr() })))).toBe('NOT_FOUND');
    const form = await liveForm();
    expect(await code(submitForm(ctx.db, browser(form, { email: 'not-an-email' })))).toBe('VALIDATION');
    expect(await code(submitForm(ctx.db, browser(form, { first: 'NoEmail' })))).toBe('VALIDATION');
    expect(await subs(form.Id as string)).toHaveLength(0);
  });

  it('caps visitor text and keeps only known fields', async () => {
    const form = await liveForm();
    await submitForm(ctx.db, browser(form, { email: addr(), last: 'Caps', message: 'x'.repeat(5000), injected: 'drop me', title: 'a\u0000b' }));
    const [s] = await subs(form.Id as string);
    const v = s!.values as Row;
    expect(String(v.message)).toHaveLength(2000);
    expect(v.injected).toBeUndefined();
    expect(v.title).toBe('ab');
  });

  it('rate limits per IP hash', async () => {
    const form = await liveForm();
    const fixed = '198.51.100.77';
    let last = 'OK';
    for (let i = 0; i < 12; i++) last = await code(submitForm(ctx.db, browser(form, { email: addr(), last: 'Rate' }, { ip: fixed })));
    expect(last).toBe('RATE_LIMITED');
    const stored = await rows<Row>(ctx.db, sql`select "bucket" from "rate_limit" where "bucket" like 'form:%'`);
    expect(stored.some((r) => String(r.bucket).includes(fixed))).toBe(false);
  });
});

describe('spam', () => {
  it('honeypot, too-fast and Turnstile failures record Spam with no contact, no signal and no web event', async () => {
    const form = await liveForm();
    const e1 = addr(); const e2 = addr(); const e3 = addr();
    await submitForm(ctx.db, browser(form, { email: e1, [HONEYPOT_FIELD]: 'http://spam.example' }));
    await submitForm(ctx.db, browser(form, { email: e2 }, { renderedAt: renderToken(new Date(now().getTime() - 500)) }));
    const tform = await liveForm({ UseTurnstile: true });
    const token = `0.${randomBytes(560).toString('base64url')}`;
    setBotVerifier({ verify: async (t) => ({ ok: t !== token, reason: 'invalid-input-response' }) });
    await submitForm(ctx.db, browser(tform, { email: e3 }, { botToken: token }));
    const all = [...(await subs(form.Id as string)), ...(await subs(tform.Id as string))];
    expect(all.map((s) => [s.status, s.spam_reason])).toEqual([['Spam', 'Honeypot'], ['Spam', 'TooFast'], ['Spam', 'Turnstile']]);
    expect(all.every((s) => s.contact_id === null)).toBe(true);
    for (const e of [e1, e2, e3]) expect(await contactsByEmail(e)).toHaveLength(0);
    const ev = await rows(ctx.db, sql`select 1 from "web_event" where "event_key" in (${sql.join(all.map((s) => sql`${`form:${String(s.id)}`}`), sql`, `)})`);
    expect(ev).toHaveLength(0);
    const sig = await rows(ctx.db, sql`select 1 from "automation_signal" where "dedupe_key" in (${sql.join(all.map((s) => sql`${`form:${String(s.id)}`}`), sql`, `)})`);
    expect(sig).toHaveLength(0);
  });

  it('a passing Turnstile token is accepted', async () => {
    const form = await liveForm({ UseTurnstile: true });
    const token = `0.${randomBytes(560).toString('base64url')}`;
    setBotVerifier({ verify: async (t) => ({ ok: t === token }) });
    expect((await submitForm(ctx.db, browser(form, { email: addr(), last: 'Human' }, { botToken: token, renderedAt: '' }))).status).toBe('Accepted');
  });
});

describe('contact match', () => {
  it('matches an existing contact by email case-insensitively and fills only blank fields', async () => {
    const form = await liveForm();
    const email = addr();
    const existing = await create(ctx, 'Contact', { FirstName: 'Grace', LastName: 'Hopper', Email: email.toUpperCase(), Source: 'Referral' }, SYS);
    await submitForm(ctx.db, browser(form, { email, first: 'Gracie', last: 'Changed', title: 'Rear Admiral', phone: '+1 512 555 0100' }));
    const all = await contactsByEmail(email);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: existing.Id, first_name: 'Grace', last_name: 'Hopper', title: 'Rear Admiral', phone: '+1 512 555 0100', source: 'Referral' });
  });

  it('matchOrCreateContact creates once and then matches', async () => {
    const form = await liveForm();
    const email = addr();
    const a = await matchOrCreateContact(ctx, { email, last: 'Direct' }, form, { utm_source: 'x' });
    const b = await matchOrCreateContact(ctx, { email: email.toUpperCase(), first: 'Late' }, form, { utm_source: 'y' });
    expect(a.created).toBe(true);
    expect(b).toEqual({ contactId: a.contactId, created: false });
    const [c] = await contactsByEmail(email);
    expect(c).toMatchObject({ first_name: 'Late', last_name: 'Direct', source: 'Form' });
    expect(c!.first_touch).toMatchObject({ utm: { utm_source: 'x' } });
  });
});

describe('consent (Ruling 1)', () => {
  it('a ticked box stores the exact wording on the submission and an OptIn with Source Form', async () => {
    const form = await liveForm();
    const email = addr();
    await submitForm(ctx.db, browser(form, { email, last: 'Consent', consent: 'on' }));
    const [s] = await subs(form.Id as string);
    expect(s!.consent_wording).toBe(WORDS);
    const ev = await consentRows(email);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ action: 'OptIn', source: 'Form', wording: WORDS, subscription_type_id: typeId });
    expect(s!.consent_event_id).toBe(ev[0]!.id);
  });

  it('an unticked box records nothing', async () => {
    const form = await liveForm();
    const email = addr();
    await submitForm(ctx.db, browser(form, { email, last: 'NoTick' }));
    expect((await subs(form.Id as string))[0]).toMatchObject({ consent_given: false, consent_event_id: null });
    expect(await consentRows(email)).toHaveLength(0);
  });

  it('never overrides an earlier opt-out of the type or of all', async () => {
    const form = await liveForm();
    const e1 = addr(); const e2 = addr();
    await ledger.append(ctx, 'ConsentEvent', [
      { EmailAddress: e1, SubscriptionTypeId: typeId, Action: 'OptOut', Source: 'PreferenceCentre', Wording: 'Turned off.', OccurredAt: '2026-11-01T00:00:00Z' },
      { EmailAddress: e2, Action: 'OptOut', Source: 'OneClick', Wording: 'Unsubscribed from all.', OccurredAt: '2026-11-01T00:00:00Z' },
    ]);
    for (const e of [e1, e2]) expect((await submitForm(ctx.db, browser(form, { email: e, last: 'Out', consent: true }))).status).toBe('Accepted');
    for (const s of await subs(form.Id as string)) expect(s).toMatchObject({ consent_given: true, consent_event_id: null, status: 'Accepted' });
    expect((await consentRows(e1)).map((r) => r.action)).toEqual(['OptOut']);
    expect((await consentRows(e2)).map((r) => r.action)).toEqual(['OptOut']);
    const st = await consentState(ctx, [e1, e2]);
    expect(st[e1]!.types[typeId]).toBe('out');
    expect(st[e2]!.all).toBe('out');
  });

  it('a FormSubmit emits one event.received signal for the contact (3.W)', async () => {
    const form = await liveForm();
    await submitForm(ctx.db, browser(form, { email: addr(), last: 'Signal' }));
    const [s] = await subs(form.Id as string);
    const got = await rows<Row>(ctx.db, sql`select * from "automation_signal" where "kind" = 'event.received' and "contact_id" = ${s!.contact_id}`);
    expect(got).toHaveLength(1);
    expect(got[0]!.dedupe_key).toBe(`ev:form:${String(s!.id)}`);
  });

  it('a required consent box must be ticked', async () => {
    const form = await liveForm({ ConsentRequired: true });
    expect(await code(submitForm(ctx.db, browser(form, { email: addr(), last: 'Req' })))).toBe('VALIDATION');
  });
});

describe('double opt-in', () => {
  it('holds the submission PendingConfirm, sends the Operational confirmation through the gate, and confirms once', async () => {
    const list = await create(ctx, 'List', { Name: `DOI list ${++n}`, Kind: 'Static' }, SYS);
    const form = await liveForm({ DoubleOptIn: true, ConfirmEmailId: opsEmailId, ListId: list.Id });
    const email = addr();
    const out = await submitForm(ctx.db, browser(form, { email, first: 'Dee', last: 'Oh', consent: true }));
    expect(out.status).toBe('PendingConfirm');
    const [s] = await subs(form.Id as string);
    expect(s).toMatchObject({ status: 'PendingConfirm', consent_given: true, consent_wording: WORDS, consent_event_id: null });
    expect(await consentRows(email)).toHaveLength(0);
    const sends = await rows<Row>(ctx.db, sql`select * from "send" where "contact_id" = ${s!.contact_id}`);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ origin: 'Operational', class: 'Operational', email_id: opsEmailId, status: 'Sent' });
    expect(provider.accepted()).toHaveLength(1);
    expect(await signals(s!.contact_id as string)).toHaveLength(0);
    expect(await rows(ctx.db, sql`select 1 from "list_member" where "list_id" = ${list.Id} and "contact_id" = ${s!.contact_id}`)).toHaveLength(0);

    const token = doiToken(s!.id as string, email);
    const r = await confirmDoubleOptIn(ctx.db, token, now());
    expect(r).toEqual({ address: email, confirmed: true, globalOptOut: false });
    const [s2] = await subs(form.Id as string);
    expect(s2).toMatchObject({ status: 'Confirmed' });
    expect(s2!.confirmed_at).not.toBeNull();
    const ev = await consentRows(email);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ action: 'OptIn', source: 'DoubleOptIn', wording: WORDS, subscription_type_id: typeId });
    expect(s2!.consent_event_id).toBe(ev[0]!.id);
    expect(await signals(s!.contact_id as string)).toHaveLength(1);
    expect(await rows(ctx.db, sql`select 1 from "list_member" where "list_id" = ${list.Id} and "contact_id" = ${s!.contact_id}`)).toHaveLength(1);

    expect(await confirmDoubleOptIn(ctx.db, token, now())).toEqual({ address: email, confirmed: true, globalOptOut: false });
    expect(await consentRows(email)).toHaveLength(1);
    expect(await signals(s!.contact_id as string)).toHaveLength(1);
  });

  it('a pending submission is what the gate reads for doi_pending: it stays PendingConfirm until the link is used', async () => {
    const form = await liveForm({ DoubleOptIn: true, ConfirmEmailId: opsEmailId });
    const email = addr();
    await submitForm(ctx.db, browser(form, { email, last: 'Pending', consent: true }));
    const pending = await rows(ctx.db, sql`select 1 from "form_submission" s join "form" f on f."id" = s."form_id"
      where s."status" = 'PendingConfirm' and f."double_opt_in" and s."contact_id" in (select "id" from "contact" where lower("email") = ${email})`);
    expect(pending).toHaveLength(1);
  });

  it('confirm clears an opt-out of the type but never an all-scope opt-out', async () => {
    const form = await liveForm({ DoubleOptIn: true, ConfirmEmailId: opsEmailId });
    const e1 = addr(); const e2 = addr();
    await ledger.append(ctx, 'ConsentEvent', [
      { EmailAddress: e1, SubscriptionTypeId: typeId, Action: 'OptOut', Source: 'PreferenceCentre', Wording: 'Turned off.', OccurredAt: '2026-11-01T00:00:00Z' },
      { EmailAddress: e2, Action: 'OptOut', Source: 'OneClick', Wording: 'Unsubscribed from all.', OccurredAt: '2026-11-01T00:00:00Z' },
    ]);
    await submitForm(ctx.db, browser(form, { email: e1, last: 'TypeOut', consent: true }));
    await submitForm(ctx.db, browser(form, { email: e2, last: 'AllOut', consent: true }));
    const [s1, s2] = await subs(form.Id as string);
    expect(await confirmDoubleOptIn(ctx.db, doiToken(s1!.id as string, e1), now())).toMatchObject({ confirmed: true, globalOptOut: false });
    expect(await confirmDoubleOptIn(ctx.db, doiToken(s2!.id as string, e2), now())).toMatchObject({ confirmed: true, globalOptOut: true });
    const st = await consentState(ctx, [e1, e2]);
    expect(st[e1]!.types[typeId]).toBe('in');
    expect(st[e2]!.all).toBe('out');
    expect(st[e2]!.types[typeId]).toBe('out');
  });

  it('the confirmation email carries a working links.confirm link (3.W)', async () => {
    n += 1;
    const email0 = await create(ctx, 'Email', { Name: `Confirm link ${n}`, Kind: 'Plain', Class: 'Operational', Subject: 'Confirm your subscription' }, SYS);
    const v = await create(ctx, 'EmailVersion', {
      Name: `v${n}`, EmailId: email0.Id, VersionNumber: 1, Document: {}, Subject: 'Confirm your subscription',
      Html: '<html><body><p><a href="{{ links.confirm }}">Confirm</a></p></body></html>', Text: 'Confirm: {{ links.confirm }}',
    }, SYS);
    await update(ctx, 'Email', email0.Id as string, { CurrentVersionId: v.Id }, SYS);
    const list = await create(ctx, 'List', { Name: `DOI link list ${n}`, Kind: 'Static' }, SYS);
    const form = await liveForm({ DoubleOptIn: true, ConfirmEmailId: email0.Id, ListId: list.Id });
    const email = addr();
    await submitForm(ctx.db, browser(form, { email, last: 'Link', consent: true }));
    const msgs = provider.accepted();
    expect(msgs).toHaveLength(1);
    const m = /href="([^"]+)"/.exec(String(msgs[0]!.msg.html));
    expect(m![1]).toMatch(new RegExp(`^${LINKS}/p/f/confirm/`));
    expect(String(msgs[0]!.msg.text)).toContain(m![1]!);
    const token = decodeURIComponent(m![1]!.slice(`${LINKS}/p/f/confirm/`.length));
    expect(await confirmDoubleOptIn(ctx.db, token, now())).toMatchObject({ address: email, confirmed: true });
    const [s] = await subs(form.Id as string);
    expect(s).toMatchObject({ status: 'Confirmed' });
    const members = await rows<Row>(ctx.db, sql`select "source" from "list_member" where "list_id" = ${list.Id} and "contact_id" = ${s!.contact_id}`);
    expect(members).toEqual([{ source: 'Form' }]);
  });

  it('a tampered or mismatched token confirms nothing', async () => {
    const form = await liveForm({ DoubleOptIn: true, ConfirmEmailId: opsEmailId });
    const email = addr();
    await submitForm(ctx.db, browser(form, { email, last: 'Tamper', consent: true }));
    const [s] = await subs(form.Id as string);
    const good = doiToken(s!.id as string, email);
    expect(await code(confirmDoubleOptIn(ctx.db, `${good.slice(0, -2)}xx`, now()))).toBe('UNAUTHENTICATED');
    expect(await code(confirmDoubleOptIn(ctx.db, doiToken(s!.id as string, 'someone@else.example'), now()))).toBe('UNAUTHENTICATED');
    expect((await subs(form.Id as string))[0]).toMatchObject({ status: 'PendingConfirm' });
  });
});

describe('signed intake', () => {
  it('creates an Intake submission and a contact; a replayed signature is a no-op', async () => {
    const form = await liveForm();
    const email = addr();
    const body = intakeBody(form.Key as string, email);
    expect(body.length).toBeGreaterThan(1800);
    const sig = sign(body, now());
    const a = await submitIntake(ctx.db, body, sig, { now: now() });
    expect(a.status).toBe('Accepted');
    const b = await submitIntake(ctx.db, body, sig, { now: new Date(now().getTime() + 60_000) });
    expect(b).toEqual(a);
    const all = await subs(form.Id as string);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ channel: 'Intake', status: 'Accepted', page_url: 'https://www.example.com/contact?utm_source=google&utm_medium=cpc' });
    expect(all[0]!.utm).toMatchObject({ utm_source: 'google', utm_campaign: 'brand' });
    const [c] = await contactsByEmail(email);
    expect(c).toMatchObject({ first_name: 'Riley', last_name: 'Intake', source: 'Form' });
    expect(await signals(c!.id as string)).toHaveLength(1);
  });

  it('refuses a bad, missing or stale signature and a missing secret', async () => {
    const form = await liveForm();
    const body = intakeBody(form.Key as string, addr());
    expect(await code(submitIntake(ctx.db, body, null, { now: now() }))).toBe('UNAUTHENTICATED');
    expect(await code(submitIntake(ctx.db, body, sign(body, now(), 'wrong-secret-wrong-secret-wrong-secret'), { now: now() }))).toBe('UNAUTHENTICATED');
    expect(await code(submitIntake(ctx.db, body, sign(body, new Date(now().getTime() - 6 * 60_000)), { now: now() }))).toBe('UNAUTHENTICATED');
    expect(await code(submitIntake(ctx.db, `${body} `, sign(body, now()), { now: now() }))).toBe('UNAUTHENTICATED');
    expect(await code(submitIntake(ctx.db, body, 't=abc,v1=zz', { now: now() }))).toBe('UNAUTHENTICATED');
    delete process.env.OPS_FORM_INTAKE_SECRET;
    expect(await code(submitIntake(ctx.db, body, sign(body, now(), 'x'.repeat(40)), { now: now() }))).toBe('UNAVAILABLE');
    expect(await subs(form.Id as string)).toHaveLength(0);
  });
});

describe('form actions, signal and timeline', () => {
  it('applies ListId and SequenceId (through enroll) and emits form.submitted once with the submission dedupe key', async () => {
    const list = await create(ctx, 'List', { Name: `Form list ${++n}`, Kind: 'Static' }, SYS);
    // #42 (Q1): a form still naming a (legacy) marketing sequence enrols nobody in it; the form.submitted signal starts a journey instead.
    const seq = { Id: (await seedLegacyMarketingSequence(ctx, { name: `Form nurture ${n}`, subscriptionTypeId: typeId,
      steps: [{ stepNumber: 1, type: 'Task', delayMinutes: 60, taskTitle: 'Follow up on the form' }] })).sequenceId };
    const form = await liveForm({ ListId: list.Id, SequenceId: seq.Id });
    const journey = await createAutomation(ctx, { name: `Form journey ${n}`, kind: 'Journey', subjectType: 'Contact',
      triggers: [{ id: 'f', kind: 'form.submitted', formId: form.Id as string }],
      graph: { start: 'w', steps: { w: { id: 'w', type: 'wait', config: { minutes: 600 }, next: 'end' }, end: { id: 'end', type: 'exit', config: {} } } } });
    await activateAutomation(ctx, journey.Id as string);
    const email = addr();
    await submitForm(ctx.db, browser(form, { email, first: 'Seq', last: 'Uence', consent: true }));
    const [s] = await subs(form.Id as string);
    const cid = s!.contact_id as string;
    expect(await rows(ctx.db, sql`select 1 from "list_member" where "list_id" = ${list.Id} and "contact_id" = ${cid} and "removed_at" is null`)).toHaveLength(1);
    expect(await rows(ctx.db, sql`select 1 from "enrollment" where "sequence_id" = ${seq.Id} and "contact_id" = ${cid}`)).toHaveLength(0);
    const sig = await signals(cid);
    expect(sig).toHaveLength(1);
    expect(sig[0]).toMatchObject({ dedupe_key: `form:${String(s!.id)}`, subject_type: 'Contact', subject_id: cid });
    expect((sig[0]!.payload as Row).formId).toBe(form.Id);
    // The marketing path now: the journey on the form's form.submitted trigger takes the contact in, once.
    await matchSignals(ctx, { now: now() });
    expect(await rows(ctx.db, sql`select 1 from "automation_run" where "automation_id" = ${journey.Id} and "contact_id" = ${cid}`)).toHaveLength(1);
  });

  it("notifies the form's chosen users of an accepted submission, in the app, pointing at the contact", async () => {
    const [owner] = await rows<{ id: string }>(ctx.db, sql`select "id" from "app_user" where "id" = ${ctx.actor.userId}`);
    const form = await liveForm({ NotifyUserIds: [owner!.id, 'usr_missing'] });
    await submitForm(ctx.db, browser(form, { email: addr(), first: 'Note', last: 'Ify', consent: true }));
    const [s] = await subs(form.Id as string);
    const notes = await rows<{ user_id: string; target_id: string; title: string }>(ctx.db,
      sql`select "user_id", "target_id", "title" from "notification" where "target_type" = 'Contact' and "target_id" = ${s!.contact_id as string}`);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ user_id: owner!.id, target_id: s!.contact_id });
    expect(notes[0]!.title).toContain(String(form.Name));
  });

  it('the contact timeline shows the form with UTM source, medium, campaign, page, referrer and consent', async () => {
    const form = await liveForm();
    const email = addr();
    await submitForm(ctx.db, browser(form, { email, last: 'Timeline', consent: true }));
    const [c] = await contactsByEmail(email);
    const t = await timeline(ctx, { type: 'Contact', id: c!.id as string });
    const item = t.items.find((i) => i.kind === 'form-submission');
    expect(item).toBeDefined();
    expect(item!.record).toMatchObject({
      FormName: form.Name, UtmSource: 'linkedin', UtmMedium: 'social', UtmCampaign: 'q4-insights', ConsentGiven: true,
      PageUrl: `${LINKS}/p/f/${String(form.Key)}?utm_source=linkedin&utm_medium=social&utm_campaign=q4-insights&gclid=abc123`, Referrer: 'https://www.linkedin.com/feed/',
    });
  });
});

describe('public routes', () => {
  const h = () => ({ db: ctx.db, ip: ip(), now: now() });

  it('hosted page renders the live form with escaped labels, a render token, a client key and the honeypot', async () => {
    const f = await createForm(ctx, { name: `Escape ${++n}`, fields: [{ id: 'email', type: 'email', label: 'Email <script>alert(1)</script>', maps: 'Email', required: true }] });
    const form = await publishForm(ctx, f.Id as string);
    const res = (await formPageGet(new Request(`${LINKS}/p/f/${String(form.Key)}`), h())) as Response;
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain(`name="${HONEYPOT_FIELD}"`);
    expect(html).toMatch(/name="renderedAt" value="[^"]+"/);
    expect(html).toMatch(/name="clientKey" value="[^"]+"/);
    const gone = (await formPageGet(new Request(`${LINKS}/p/f/nope-nope-nope`), h())) as Response;
    expect(gone.status).toBe(404);
  });

  it('submit route: CORS only for AllowedOrigins, JSON for embed, HTML for the hosted page', async () => {
    const form = await liveForm();
    const pre = (await submitOptions(new Request(`${LINKS}/p/f/s/${String(form.Key)}`, { method: 'OPTIONS', headers: { origin: SITE } }), h())) as Response;
    expect(pre.headers.get('access-control-allow-origin')).toBe(SITE);
    const bad = (await submitOptions(new Request(`${LINKS}/p/f/s/${String(form.Key)}`, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }), h())) as Response;
    expect(bad.headers.get('access-control-allow-origin')).toBeNull();

    const json = JSON.stringify({ values: { email: addr(), last: 'Route', [HONEYPOT_FIELD]: '' }, renderedAt: rendered(), clientKey: ck(), pageUrl: `${SITE}/contact` });
    const res = (await submitPost(new Request(`${LINKS}/p/f/s/${String(form.Key)}`, {
      method: 'POST', body: json, headers: { origin: SITE, 'content-type': 'application/json', 'user-agent': UA },
    }), h())) as Response;
    expect(res.headers.get('access-control-allow-origin')).toBe(SITE);
    expect(await res.json()).toMatchObject({ ok: true, data: { status: 'Accepted' } });

    const fd = new URLSearchParams({ email: addr(), last: 'Hosted', renderedAt: rendered(), clientKey: ck(), [HONEYPOT_FIELD]: '' });
    const page = (await submitPost(new Request(`${LINKS}/p/f/s/${String(form.Key)}`, {
      method: 'POST', body: fd.toString(), headers: { origin: LINKS, 'content-type': 'application/x-www-form-urlencoded', 'user-agent': UA },
    }), h())) as Response;
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Thanks, we will be in touch.');
    expect(await subs(form.Id as string)).toHaveLength(2);
  });

  it('intake route checks the signature header', async () => {
    const form = await liveForm();
    const body = intakeBody(form.Key as string, addr());
    const route = publicRoute(intakePost, { getDb: async () => ctx.db, limit: 1000 });
    const bad = await route(new Request(`${LINKS}/p/f/intake`, { method: 'POST', body, headers: { 'x-forwarded-for': ip() } }));
    expect(bad.status).toBe(401);
    const t = Math.floor(Date.now() / 1000);
    const sig = `t=${t},v1=${createHmac('sha256', process.env.OPS_FORM_INTAKE_SECRET!).update(`${t}.${body}`).digest('hex')}`;
    const ok = await route(new Request(`${LINKS}/p/f/intake`, { method: 'POST', body, headers: { 'x-ops-signature': sig, 'x-forwarded-for': ip() } }));
    expect(await ok.json()).toMatchObject({ ok: true, data: { status: 'Accepted' } });
  });

  it('embed.js is served as JavaScript and the confirm page confirms only on POST', async () => {
    const js = (await embedScriptGet(new Request(`${LINKS}/p/f/embed.js?k=abc`), h())) as Response;
    expect(js.headers.get('content-type')).toContain('javascript');
    expect(await js.text()).toContain('/p/f/s/');

    const form = await liveForm({ DoubleOptIn: true, ConfirmEmailId: opsEmailId });
    const email = addr();
    await submitForm(ctx.db, browser(form, { email, last: 'Click', consent: true }));
    const [s] = await subs(form.Id as string);
    const token = doiToken(s!.id as string, email);
    const url = `${LINKS}/p/f/confirm/${encodeURIComponent(token)}`;
    const get1 = (await confirmGet(new Request(url), h())) as Response;
    expect(get1.status).toBe(200);
    expect((await subs(form.Id as string))[0]).toMatchObject({ status: 'PendingConfirm' });
    const post = (await confirmPost(new Request(url, { method: 'POST' }), h())) as Response;
    expect(post.status).toBe(200);
    expect((await subs(form.Id as string))[0]).toMatchObject({ status: 'Confirmed' });
    const badRes = (await confirmGet(new Request(`${LINKS}/p/f/confirm/garbage`), h())) as Response;
    expect(badRes.status).toBe(400);
  });
});
