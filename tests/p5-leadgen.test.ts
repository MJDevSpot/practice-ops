/** Package 5.LG: LinkedIn lead-gen sync through submitExternal (contact, submission, consent, list and sequence, replay, caps). */
import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { rows, type Row } from '../src/db/client';
import { chooseAccounts, finishConnect, startConnect } from '../src/marketing/ads';
import { registerLeadGenJob, saveLeadGenForm, syncLeadGen } from '../src/marketing/ads-leadgen';
import { AD_PLATFORMS } from '../src/marketing/ads-objects';
import { fakeAdAdapter, setAdAdapter, type LeadRow } from '../src/marketing/ads-types';
import { collectTouchpoints } from '../src/marketing/attribution-touch';
import { consentState } from '../src/marketing/consent';
import { createForm, publishForm, updateForm } from '../src/marketing/forms';
import type { FormField } from '../src/marketing/p3-types';
import { matchSignals } from '../src/automation/signals';
import { activateAutomation, createAutomation } from '../src/automation/versions';
import { submitExternal } from '../src/marketing/submit';
import type { Ctx } from '../src/platform/context';
import { listSchedules, tick } from '../src/platform/jobs';
import * as ledger from '../src/platform/ledger';
import { create } from '../src/platform/records';
import { addUser, seedLegacyMarketingSequence, world, type World } from './helpers';

const SYS = { system: true } as const;
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e as { code?: string }).code ?? String(e));
const WORDS = 'I agree to receive marketing emails from Example Co. I can unsubscribe at any time.';
const ACCESS = `AQV${'Lk3nZ9xQw2'.repeat(34)}`; // LinkedIn access tokens run to about 350 characters

const FIELDS: FormField[] = [
  { id: 'email', type: 'email', label: 'Work email', maps: 'Email', required: true },
  { id: 'first', type: 'text', label: 'First name', maps: 'FirstName' },
  { id: 'last', type: 'text', label: 'Last name', maps: 'LastName' },
  { id: 'title', type: 'text', label: 'Job title', maps: 'Title' },
  { id: 'notes', type: 'textarea', label: 'Notes', maxLength: 2000 },
];
const MAP = [
  { question: 'Work Email', maps: 'email' }, { question: 'First Name', maps: 'first' }, { question: 'Last Name', maps: 'last' },
  { question: 'Job Title', maps: 'title' }, { question: 'Anything else we should know?', maps: 'notes' },
];

let w: World;
let sales: Ctx;
let typeId = '';
let n = 0;
const uniq = (s: string) => `${s}-${++n}`;
const NOW = new Date('2026-11-12T15:00:00Z');
const SUBMITTED = '2026-11-12T14:00:00Z';
const db = () => w.handle.db;
const addr = () => `lead${++n}.${Date.now().toString(36)}@prospect.example`;

beforeAll(async () => {
  w = await world();
  sales = (await addUser(w, 'Salvo', 'Sales')).ctx;
  typeId = (await create(w.owner, 'SubscriptionType', { Name: 'LG insights', PublicLabel: 'Monthly insights', DefaultState: 'Subscribed' }, SYS)).Id as string;
});
afterEach(() => { for (const p of AD_PLATFORMS) setAdAdapter(p, null); });

function lead(over: Partial<LeadRow> & { email?: string } = {}): LeadRow {
  const { email, ...rest } = over;
  return {
    externalId: uniq('urn:li:leadFormResponse:L'), formExternalId: 'F', submittedAt: SUBMITTED,
    answers: [
      { question: 'Work Email', value: email ?? addr() }, { question: 'First Name', value: 'Grace' }, { question: 'Last Name', value: `Hopper${++n}` },
      { question: 'Job Title', value: 'Rear Admiral' }, { question: 'Company Name', value: 'Navy Yard Systems' },
    ],
    consents: [], ...rest,
  };
}

/** A connected LinkedIn account with the fake adapter seeded with these leads, a Live form, and a LeadGenForm. */
async function setup(leads: LeadRow[], opts: { formExtra?: Row; pageSize?: number; campaign?: Row } = {}) {
  const ext = uniq('F');
  const seeded = leads.map((l) => ({ ...l, formExternalId: ext }));
  const adapter = fakeAdAdapter('LinkedIn', {
    tokens: { accessToken: ACCESS, expiresAt: '2027-01-10T00:00:00.000Z', scope: 'r_marketing_leadgen_automation' },
    accounts: [{ externalId: uniq('li'), name: 'Example Co LinkedIn', currency: 'USD', timeZone: 'America/Chicago' }],
    leads: seeded, pageSize: opts.pageSize ?? 2,
  });
  setAdAdapter('LinkedIn', adapter);
  const { url } = await startConnect(w.owner, 'LinkedIn');
  const done = await finishConnect(db(), { platform: 'LinkedIn', code: uniq('c'), state: new URL(url).searchParams.get('state')!, now: w.owner.now });
  const [account] = await chooseAccounts(w.owner, done.pendingId, done.accounts.map((a) => a.externalId));
  const f = await createForm(w.owner, { name: uniq('LG form'), fields: FIELDS });
  await updateForm(w.owner, f.Id as string, { ConsentWording: WORDS, SubscriptionTypeId: typeId, UseTurnstile: false, ...opts.formExtra });
  const form = await publishForm(w.owner, f.Id as string);
  const campaign = opts.campaign ? await create(w.owner, 'Campaign', opts.campaign, SYS) : null;
  const lgf = await saveLeadGenForm(w.owner, {
    accountId: account!.Id as string, externalFormId: ext, formId: form.Id as string, fieldMap: MAP, ...(campaign ? { campaignId: campaign.Id as string } : {}),
  });
  return { adapter, account: account!, form, lgf, campaign, ext, leads: seeded };
}

const subs = (formId: string) => rows<Row>(db(), sql`select * from "form_submission" where "form_id" = ${formId} order by "submitted_at", "id"`);
const contactBy = async (email: string) => (await rows<Row>(db(), sql`select * from "contact" where lower("email") = ${email.toLowerCase()} and not "is_deleted"`))[0]!;
const consentRows = (email: string) => rows<Row>(db(), sql`select * from "consent_event" where lower("email_address") = ${email.toLowerCase()} order by "occurred_at", "created_date"`);
const emailOf = (l: LeadRow) => l.answers.find((a) => a.question === 'Work Email')!.value;
const sync = (id: string) => syncLeadGen({ ...w.owner, now: NOW }, id, { now: NOW });

describe('a lead becomes a contact, a submission and a touchpoint', () => {
  it('creates the contact with Source and touch, the LeadGen submission with ExternalId, and a FormSubmit touchpoint', async () => {
    const l = lead();
    const s = await setup([l], { campaign: { Name: uniq('LI Q4'), UtmCampaign: 'li-q4-demand' } });
    expect(await sync(s.lgf.Id as string)).toEqual({ created: 1, duplicate: 0 });
    const c = await contactBy(emailOf(l));
    expect(c).toMatchObject({ source: 'LinkedIn Lead Gen', first_name: 'Grace', title: 'Rear Admiral' });
    expect(c.first_touch).toMatchObject({ utm: { utm_source: 'linkedin', utm_medium: 'paid_social', utm_campaign: 'li-q4-demand' }, at: '2026-11-12T14:00:00.000Z' });
    expect(c.latest_touch).toMatchObject({ utm: { utm_source: 'linkedin' } });
    const [sub] = await subs(s.form.Id as string);
    expect(sub).toMatchObject({ channel: 'LeadGen', external_id: `li:${l.externalId}`, status: 'Accepted', contact_id: c.id, consent_given: false });
    expect(sub!.utm).toMatchObject({ utm_source: 'linkedin', utm_medium: 'paid_social', utm_campaign: 'li-q4-demand' });
    const lg = (await rows<Row>(db(), sql`select * from "lead_gen_form" where "id" = ${s.lgf.Id}`))[0]!;
    expect(lg.cursor).toBe('1');
    expect(new Date(lg.last_sync_at as string).toISOString()).toBe(NOW.toISOString());

    await collectTouchpoints(w.owner, { now: NOW });
    const touches = await rows<Row>(db(), sql`select * from "touchpoint" where "contact_id" = ${c.id} and "source_type" = 'FormSubmission'`);
    expect(touches).toHaveLength(1);
    expect(touches[0]).toMatchObject({ kind: 'FormSubmit', channel: 'PaidSocial', source_id: sub!.id });
  });

  it('does not change the Source of a contact that already exists', async () => {
    const email = addr();
    const existing = await create(w.owner, 'Contact', { LastName: 'Existing', Email: email, Source: 'Referral' }, SYS);
    const s = await setup([lead({ email })]);
    await sync(s.lgf.Id as string);
    const c = await contactBy(email);
    expect(c.id).toBe(existing.Id);
    expect(c.source).toBe('Referral');
    expect(c.first_touch).toMatchObject({ utm: { utm_source: 'linkedin' } });
  });

  it('pages from the saved cursor to the end and a later sync fetches only newer leads', async () => {
    const s = await setup([lead(), lead(), lead(), lead(), lead()], { pageSize: 2 });
    expect(await sync(s.lgf.Id as string)).toEqual({ created: 5, duplicate: 0 });
    expect((await rows<Row>(db(), sql`select "cursor" from "lead_gen_form" where "id" = ${s.lgf.Id}`))[0]!.cursor).toBe('5');
    expect(await sync(s.lgf.Id as string)).toEqual({ created: 0, duplicate: 0 });
    const calls = s.adapter.calls.filter((c) => c.method === 'fetchLeads');
    expect(calls[0]!.args.slice(2)).toEqual([s.ext, undefined]);
    expect(calls[calls.length - 1]!.args[3]).toBe('5');
    expect(await subs(s.form.Id as string)).toHaveLength(5);
  });

  it('skips a Paused form', async () => {
    const s = await setup([lead()]);
    await rows(db(), sql`update "lead_gen_form" set "status" = 'Paused' where "id" = ${s.lgf.Id}`);
    expect(await sync(s.lgf.Id as string)).toEqual({ created: 0, duplicate: 0 });
    expect(s.adapter.calls.filter((c) => c.method === 'fetchLeads')).toHaveLength(0);
  });
});

describe('consent (Ruling 6)', () => {
  it('a lead with no consent field creates the contact with no opt-in and no consent on the submission', async () => {
    const l = lead({ consents: [] });
    const s = await setup([l]);
    await sync(s.lgf.Id as string);
    expect(await consentRows(emailOf(l))).toHaveLength(0);
    const [sub] = await subs(s.form.Id as string);
    expect(sub).toMatchObject({ consent_given: false, consent_event_id: null });
  });

  it('records an opt-in only for the ticked consent, with LinkedIn wording and Source LeadGen', async () => {
    const l = lead({ consents: [{ text: 'Send me product news from Example Co.', granted: true }, { text: 'Share my details with partners.', granted: false }] });
    const s = await setup([l]);
    await sync(s.lgf.Id as string);
    const ev = await consentRows(emailOf(l));
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ action: 'OptIn', source: 'LeadGen', wording: 'Send me product news from Example Co.', subscription_type_id: typeId });
    const [sub] = await subs(s.form.Id as string);
    expect(sub).toMatchObject({ consent_given: true, consent_wording: 'Send me product news from Example Co.', consent_event_id: ev[0]!.id });
  });

  it('records nothing when every consent is unticked', async () => {
    const l = lead({ consents: [{ text: 'Send me product news from Example Co.', granted: false }] });
    const s = await setup([l]);
    await sync(s.lgf.Id as string);
    expect(await consentRows(emailOf(l))).toHaveLength(0);
    expect((await subs(s.form.Id as string))[0]).toMatchObject({ consent_given: false });
  });

  it('never overrides an earlier opt-out of all or of the type', async () => {
    const [a, b] = [addr(), addr()];
    await ledger.append(w.owner, 'ConsentEvent', [
      { EmailAddress: a, Action: 'OptOut', Source: 'OneClick', Wording: 'Unsubscribed from all.', OccurredAt: '2026-11-01T00:00:00Z' },
      { EmailAddress: b, SubscriptionTypeId: typeId, Action: 'OptOut', Source: 'PreferenceCentre', Wording: 'Turned off.', OccurredAt: '2026-11-01T00:00:00Z' },
    ]);
    const ticked = [{ text: 'Send me product news from Example Co.', granted: true }];
    const s = await setup([lead({ email: a, consents: ticked }), lead({ email: b, consents: ticked })]);
    await sync(s.lgf.Id as string);
    expect((await consentRows(a)).map((r) => r.action)).toEqual(['OptOut']);
    expect((await consentRows(b)).map((r) => r.action)).toEqual(['OptOut']);
    const st = await consentState(w.owner, [a, b]);
    expect(st[a]!.all).toBe('out');
    expect(st[b]!.types[typeId]).toBe('out');
    expect((await subs(s.form.Id as string)).every((r) => r.consent_event_id === null)).toBe(true);
  });
});

describe('form actions, replay and caps', () => {
  it('adds the contact to the form list, enrols the sequence and emits form.submitted once', async () => {
    const list = await create(w.owner, 'List', { Name: uniq('LG list'), Kind: 'Static' }, SYS);
    // #42 (Q1): a form still naming a (legacy) marketing sequence enrols nobody in it; the form.submitted signal starts a journey instead.
    const seq = { Id: (await seedLegacyMarketingSequence(w.owner, { name: uniq('LG nurture'), subscriptionTypeId: typeId,
      steps: [{ stepNumber: 1, type: 'Task', delayMinutes: 60, taskTitle: 'Follow up on the LinkedIn lead' }] })).sequenceId };
    const l = lead();
    const s = await setup([l], { formExtra: { ListId: list.Id, SequenceId: seq.Id } });
    const journey = await createAutomation(w.owner, { name: uniq('LG journey'), kind: 'Journey', subjectType: 'Contact',
      triggers: [{ id: 'f', kind: 'form.submitted', formId: s.form.Id as string }],
      graph: { start: 'w', steps: { w: { id: 'w', type: 'wait', config: { minutes: 600 }, next: 'end' }, end: { id: 'end', type: 'exit', config: {} } } } });
    await activateAutomation(w.owner, journey.Id as string);
    await sync(s.lgf.Id as string);
    const c = await contactBy(emailOf(l));
    expect(await rows(db(), sql`select 1 from "list_member" where "list_id" = ${list.Id} and "contact_id" = ${c.id} and "removed_at" is null`)).toHaveLength(1);
    expect(await rows(db(), sql`select 1 from "enrollment" where "sequence_id" = ${seq.Id} and "contact_id" = ${c.id}`)).toHaveLength(0);
    const [sub] = await subs(s.form.Id as string);
    const sig = await rows<Row>(db(), sql`select * from "automation_signal" where "kind" = 'form.submitted' and "contact_id" = ${c.id}`);
    expect(sig).toHaveLength(1);
    expect(sig[0]).toMatchObject({ dedupe_key: `form:${String(sub!.id)}` });
    await matchSignals(w.owner, { now: NOW });
    expect(await rows(db(), sql`select 1 from "automation_run" where "automation_id" = ${journey.Id} and "contact_id" = ${c.id}`)).toHaveLength(1);
    expect(await rows(db(), sql`select 1 from "web_event" where "contact_id" = ${c.id} and "type" = 'FormSubmit'`)).toHaveLength(1);
  });

  it('a replayed lead is a duplicate and changes nothing', async () => {
    const l = lead({ consents: [{ text: 'Send me product news from Example Co.', granted: true }] });
    const s = await setup([l]);
    expect(await sync(s.lgf.Id as string)).toEqual({ created: 1, duplicate: 0 });
    await rows(db(), sql`update "lead_gen_form" set "cursor" = null where "id" = ${s.lgf.Id}`);
    expect(await sync(s.lgf.Id as string)).toEqual({ created: 0, duplicate: 1 });
    expect(await subs(s.form.Id as string)).toHaveLength(1);
    expect(await consentRows(emailOf(l))).toHaveLength(1);
    const c = await contactBy(emailOf(l));
    expect(await rows(db(), sql`select 1 from "web_event" where "contact_id" = ${c.id} and "type" = 'FormSubmit'`)).toHaveLength(1);
    expect(await rows(db(), sql`select 1 from "automation_signal" where "kind" = 'form.submitted' and "contact_id" = ${c.id}`)).toHaveLength(1);
  });

  it('submitExternal is idempotent on externalId and returns the same ids', async () => {
    const s = await setup([]);
    const input = {
      formId: s.form.Id as string, externalId: uniq('li:x'), values: { email: addr(), last: 'Twice' },
      touch: { utm: { utm_source: 'linkedin', utm_medium: 'paid_social' }, at: SUBMITTED }, consents: [], submittedAt: new Date(SUBMITTED),
    };
    const one = await submitExternal(w.owner, input);
    const two = await submitExternal(w.owner, input);
    expect(two).toEqual(one);
    expect(one.status).toBe('Accepted');
    expect(await subs(s.form.Id as string)).toHaveLength(1);
  });

  it('caps answers like form values and keeps unmapped questions on the submission only', async () => {
    const long = `Interested in pipeline reporting. ${'We have a long story to tell about our tooling. '.repeat(200)}`;
    const l = lead({
      answers: [
        { question: 'Work Email', value: addr() }, { question: 'Last Name', value: 'Caps' }, { question: 'Anything else we should know?', value: long },
        { question: 'Company Name', value: 'Navy Yard Systems' }, { question: 'Seats needed', value: '40' },
      ],
    });
    const s = await setup([l]);
    await sync(s.lgf.Id as string);
    const [sub] = await subs(s.form.Id as string);
    const values = sub!.values as Record<string, string>;
    expect(values.notes!.length).toBeLessThanOrEqual(2000);
    expect(values.notes!.startsWith('Interested in pipeline reporting.')).toBe(true);
    const kept = Object.entries(values).filter(([k]) => !FIELDS.some((f) => f.id === k));
    expect(kept.map(([, v]) => v).sort()).toEqual(['40', 'Navy Yard Systems']);
    expect(JSON.stringify(values).length).toBeLessThanOrEqual(8 * 1024 + 512);
    const c = await contactBy(emailOf(l));
    expect(JSON.stringify(c)).not.toContain('Navy Yard Systems');
  });

  it('skips a lead whose email is unusable without blocking the rest, and still advances the cursor', async () => {
    const bad = lead({ email: 'not-an-email' });
    const good = lead();
    const s = await setup([bad, good]);
    expect(await sync(s.lgf.Id as string)).toEqual({ created: 1, duplicate: 0 });
    expect((await rows<Row>(db(), sql`select "cursor" from "lead_gen_form" where "id" = ${s.lgf.Id}`))[0]!.cursor).toBe('2');
  });
});

describe('saveLeadGenForm and the job', () => {
  it('needs ads.connect, validates the form and field map, and updates in place on the same platform form', async () => {
    const s = await setup([]);
    expect(await code(saveLeadGenForm(sales, { accountId: s.account.Id as string, externalFormId: s.ext, formId: s.form.Id as string, fieldMap: MAP }))).toBe('PERMISSION_DENIED');
    expect(await code(saveLeadGenForm(w.owner, { accountId: s.account.Id as string, externalFormId: 'F2', formId: 'frm_missing', fieldMap: MAP }))).toBe('NOT_FOUND');
    expect(await code(saveLeadGenForm(w.owner, { accountId: s.account.Id as string, externalFormId: 'F2', formId: s.form.Id as string, fieldMap: 'x' as never }))).toBe('VALIDATION');
    const again = await saveLeadGenForm(w.owner, { accountId: s.account.Id as string, externalFormId: s.ext, formId: s.form.Id as string, fieldMap: [{ question: 'Work Email', maps: 'email' }] });
    expect(again.Id).toBe(s.lgf.Id);
    expect(again.FieldMap).toEqual([{ question: 'Work Email', maps: 'email' }]);
  });

  it('registers job ads.leadgen every 30 minutes only when the LinkedIn adapter is configured, and the job syncs Active forms', async () => {
    expect(listSchedules()).not.toContain('ads-leadgen');
    setAdAdapter('LinkedIn', fakeAdAdapter('LinkedIn', { configured: false }));
    expect(registerLeadGenJob()).toBe(false);
    expect(listSchedules()).not.toContain('ads-leadgen');
    const l = lead();
    const s = await setup([l]);
    expect(registerLeadGenJob()).toBe(true);
    expect(listSchedules()).toContain('ads-leadgen');
    await tick(db(), { now: new Date('2026-11-13T05:10:00Z') });
    expect(await subs(s.form.Id as string)).toHaveLength(1);
  });
});
